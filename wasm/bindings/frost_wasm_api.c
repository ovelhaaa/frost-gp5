/*
 * Frost DSP Lab — WebAssembly C Integration API (v2)
 *
 * Wraps the unmodified Frost C99 DSP core (engine/ + effects/) behind explicit
 * multi-instance handles so dual engines (A/B) coexist without heap allocation
 * in the audio path and without modifying any original firmware DSP files.
 *
 * M1 Structural Guarantees:
 *   - Atomic rig snapshot staging & commit via Frost's native FrostPreset and
 *     frost_chain_request_preset() so chain types, order, parameters, bypass
 *     states, and IR coefficients commit together inside silence.
 *   - Type-tagged pending edits during 256-sample route transitions so
 *     frost_wasm_set_control_value() resolves against pending_types and stale
 *     edits can never be applied to a replaced incompatible effect.
 *   - Queued IR loading during transitions & explicit error reporting (no
 *     silent rejections).
 *   - Full defensive validation of order permutations, slot/type bounds,
 *     parameters, workspace limits, and IR L1 norms on both cold and hot paths.
 */
#include "frost_wasm_api.h"

#include <string.h>
#include <math.h>

#include "firmware/version.h"
#include "engine/chain.h"
#include "engine/control_catalog.h"
#include "engine/load_budget.h"
#include "effects/common/frost_dsp.h"
#include "effects/eq/tone.h"
#include "effects/fcm/fcm_effect.h"
#include "effects/tuner/tuner.h"
#include "firmware/protocol/fcm_wire.h"
#include "tests/fixtures/diagnostic_ir.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define FROST_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define FROST_EXPORT
#endif

extern void frost_side_route(const FrostChain *s, const FrostAmpStage *amp);

/* Per-engine global 3-band EQ (mirrors firmware/dsp/global_eq.h per instance) */
typedef struct {
    float delta[3];
    float z[2];
    float side_z[2];
    int8_t db[3];
    uint8_t active;
} FrostEngineGlobalEq;

typedef struct {
    int in_use;
    FrostChain chain;
    FrostDelay delay_workspace;
    FrostModulation modulation_pool[FROST_MOD_WORKSPACES];
    FrostReverbWorkspace reverb_workspace;
    FrostIRFFT ir_fft_pool[FROST_IR_WORKSPACES];
    float side_buf[FROST_SIDE_BLOCK];

    /* Saved copies of Frost's process-global DSP state for multi-instance isolation */
    unsigned stereo_output;
    unsigned side_route_ok;
    unsigned side_slot;
    unsigned side_used_last;
    unsigned ir_bypass;
    unsigned ir_bypass_pending;
    FrostFcmRx fcm_rx;

    /* Per-engine FCM model bank (64 slots x 400 bytes, mirrors controller flash) */
    FrostFcmRecord fcm_bank[FROST_FCM_MODELS];
    uint64_t fcm_present_mask;

    /* Global audio controls */
    float in_gain;
    float in_gain_target;
    float out_gain;
    float out_gain_target;
    float bypass_mix;
    unsigned global_bypass;
    float bpm;
    FrostEngineGlobalEq geq;

    /* Chromatic tuner (dedicated memory so delay history is untouched) */
    FrostTuner tuner;
    float tuner_mem[(FROST_TUNER_BYTES + 3u) / 4u];

    /* Transactional rig staging (built on FrostPreset) */
    FrostPreset staged;
    uint8_t staged_ir_present[FROST_SLOTS];
    unsigned staged_ir_taps[FROST_SLOTS];
    float staged_ir_coeffs[FROST_SLOTS][FROST_IR_MAX];

    /* Superseding queued atomic preset when a transition is already active */
    uint8_t pending_preset_queued;
    FrostPreset queued_preset;
    uint32_t queued_revision;

    /* Revision tracking for transactional UI <-> DSP confirmation */
    uint32_t applied_revision;
    uint32_t pending_revision;
    uint32_t active_transition_revision;

    /* Queued individual edits during 256-sample route transitions (type-tagged) */
    uint8_t pending_enable_mask;
    uint8_t pending_enable_val[FROST_SLOTS];
    uint8_t pending_enable_type[FROST_SLOTS];

    uint8_t pending_param_mask[FROST_SLOTS];
    float pending_param_val[FROST_SLOTS][FROST_PARAMETERS];
    uint8_t pending_param_type[FROST_SLOTS][FROST_PARAMETERS];

    uint8_t pending_ir_mask;
    unsigned pending_ir_taps[FROST_SLOTS];
    float pending_ir_coeffs[FROST_SLOTS][FROST_IR_MAX];

    uint8_t pending_ir_bypass_queued;
    uint8_t pending_ir_bypass_val;

    uint8_t pending_route_flag;
    unsigned pending_route_types[FROST_SLOTS];
    unsigned pending_route_order[FROST_SLOTS];
    unsigned pending_route_pre;

    /* Pre-allocated linear-memory IO buffers (no malloc in audio thread) */
    float in_l[FROST_WASM_MAX_BLOCK];
    float in_r[FROST_WASM_MAX_BLOCK];
    float out_l[FROST_WASM_MAX_BLOCK];
    float out_r[FROST_WASM_MAX_BLOCK];
    float ir_scratch[FROST_IR_MAX];
    uint8_t fcm_scratch[FROST_FCM_RECORD_BYTES];

    /* Telemetry & error state */
    uint32_t nonfinite_count;
    int last_error;
} FrostEngine;

static FrostEngine g_engines[FROST_WASM_MAX_ENGINES];
static const char g_dsp_version[] = FROST_VERSION;

static inline int is_finite_f(float x) {
    union { float f; uint32_t u; } v;
    v.f = x;
    return (v.u & 0x7f800000u) != 0x7f800000u;
}

static FrostEngine *get_engine(int handle) {
    if (handle < 1 || handle > FROST_WASM_MAX_ENGINES) return 0;
    FrostEngine *e = &g_engines[handle - 1];
    return e->in_use ? e : 0;
}

/* ---- Defensive Validation Helpers ---- */

static int check_types_constraints(const unsigned *types) {
    unsigned i, irs = 0, delays = 0, mods = 0, reverbs = 0;
    for (i = 0; i < FROST_SLOTS; ++i) {
        unsigned t = types[i];
        if (t == FROST_EMPTY) continue;
        if (!frost_effect_find(t)) return FROST_ERR_INVALID_TYPE;
        if (t == FROST_IR && ++irs > FROST_IR_WORKSPACES) return FROST_ERR_LIMIT_IR;
        if (frost_type_is_delay(t) && ++delays > FROST_DELAY_WORKSPACES) return FROST_ERR_LIMIT_DELAY;
        if (frost_type_is_modulation(t) && ++mods > FROST_MOD_WORKSPACES) return FROST_ERR_LIMIT_MOD;
        if (frost_type_is_reverb(t) && ++reverbs > FROST_REVERB_WORKSPACES) return FROST_ERR_LIMIT_REVERB;
    }
    return FROST_ERR_OK;
}

static int validate_order_array(const unsigned *order, unsigned pre_count) {
    unsigned i, mask = 0;
    if (pre_count > FROST_SLOTS) return FROST_ERR_INVALID_ORDER;
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (order[i] >= FROST_SLOTS) return FROST_ERR_INVALID_ORDER;
        if (mask & (1u << order[i])) return FROST_ERR_INVALID_ORDER;
        mask |= (1u << order[i]);
    }
    return mask == ((1u << FROST_SLOTS) - 1u) ? FROST_ERR_OK : FROST_ERR_INVALID_ORDER;
}

static int validate_ir_coeffs(const float *coeffs, unsigned taps) {
    unsigned i;
    float sum = 0.0f;
    if (!coeffs || taps == 0u || taps > FROST_IR_MAX) return FROST_ERR_INVALID_IR;
    for (i = 0; i < taps; ++i) {
        float v = coeffs[i];
        if (!is_finite_f(v)) return FROST_ERR_INVALID_IR;
        sum += v < 0.0f ? -v : v;
    }
    if (sum > 8.0f) return FROST_ERR_INVALID_IR;
    return FROST_ERR_OK;
}

static int validate_param_for_type(unsigned type, unsigned param, float dsp_val) {
    const FrostEffect *d = frost_effect_find(type);
    const FrostParameter *p;
    if (!d) return FROST_ERR_INVALID_TYPE;
    if (param >= d->parameter_count) return FROST_ERR_INVALID_PARAM;
    if (!is_finite_f(dsp_val)) return FROST_ERR_INVALID_VALUE;
    p = &d->parameters[param];
    if (dsp_val < p->minimum || dsp_val > p->maximum) return FROST_ERR_INVALID_VALUE;
    if ((p->flags & FROST_PARAM_STEPPED) && dsp_val != (float)(int)dsp_val) return FROST_ERR_INVALID_VALUE;
    return FROST_ERR_OK;
}

/* Effective target slot type accounting for queued presets, queued routes, and active transitions */
static unsigned engine_effective_slot_type(const FrostEngine *e, unsigned slot) {
    if (slot >= FROST_SLOTS) return FROST_EMPTY;
    if (e->pending_preset_queued) return (unsigned)e->queued_preset.types[slot];
    if (e->pending_route_flag) return e->pending_route_types[slot];
    if (e->chain.transition != FROST_ROUTE_IDLE) return e->chain.pending_types[slot];
    return e->chain.slots[slot].type;
}

static void engine_effective_route(const FrostEngine *e, unsigned *types, unsigned *order, unsigned *pre_count) {
    unsigned i;
    if (e->pending_preset_queued) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            types[i] = (unsigned)e->queued_preset.types[i];
            order[i] = (unsigned)e->queued_preset.order[i];
        }
        *pre_count = e->queued_preset.pre_count;
    } else if (e->pending_route_flag) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            types[i] = e->pending_route_types[i];
            order[i] = e->pending_route_order[i];
        }
        *pre_count = e->pending_route_pre;
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            types[i] = e->chain.pending_types[i];
            order[i] = e->chain.pending_order[i];
        }
        *pre_count = e->chain.pending_pre_count;
    } else {
        for (i = 0; i < FROST_SLOTS; ++i) {
            types[i] = e->chain.slots[i].type;
            order[i] = e->chain.order[i];
        }
        *pre_count = e->chain.pre_count;
    }
}

static void engine_clear_individual_queues(FrostEngine *e) {
    e->pending_enable_mask = 0;
    memset(e->pending_param_mask, 0, sizeof(e->pending_param_mask));
    e->pending_ir_mask = 0;
    e->pending_route_flag = 0;
}

/* Bind/unbind Frost's process-global DSP state to/from this engine instance */
static void engine_enter_globals(FrostEngine *e) {
    frost_side = e->side_buf;
    frost_stereo_output = e->stereo_output;
    frost_side_route_ok = e->side_route_ok;
    frost_side_slot = e->side_slot;
    frost_ir_bypass = e->ir_bypass;
    frost_ir_bypass_pending = e->ir_bypass_pending;
    frost_fcm_rx = e->fcm_rx;
}

static void engine_leave_globals(FrostEngine *e) {
    e->side_route_ok = frost_side_route_ok;
    e->side_slot = frost_side_slot;
    e->ir_bypass = frost_ir_bypass;
    e->ir_bypass_pending = frost_ir_bypass_pending;
    e->fcm_rx = frost_fcm_rx;
}

static void geq_init(FrostEngineGlobalEq *g) {
    unsigned j;
    for (j = 0; j < 3; ++j) { g->delta[j] = 0.0f; g->db[j] = 0; }
    g->z[0] = g->z[1] = 0.0f;
    g->side_z[0] = g->side_z[1] = 0.0f;
    g->active = 0;
}

static void geq_process(FrostEngineGlobalEq *s, float *x, float *side, unsigned n, unsigned use_side) {
    float step[3], gain[3], z[2];
    unsigned i, j, settled = 1, flat = 1;
    if (!n || !s->active) {
        if (use_side) { s->side_z[0] = s->side_z[1] = 0.0f; }
        return;
    }
    z[0] = s->z[0];
    z[1] = s->z[1];
    if (s->active == 2u) {
        for (j = 0; j < 3; ++j) {
            float target = frost_db_to_gain((float)s->db[j]) - 1.0f;
            float d = target - s->delta[j];
            if (d < 0.00001f && d > -0.00001f) s->delta[j] = target;
            else settled = 0;
            step[j] = 0.25f * (target - s->delta[j]) / (float)n;
            if (s->db[j]) flat = 0;
        }
        if (settled) {
            s->active = flat ? 0u : 1u;
            if (flat) {
                s->z[0] = s->z[1] = 0.0f;
                s->side_z[0] = s->side_z[1] = 0.0f;
                return;
            }
        }
    }
    if (s->active == 1u) {
        gain[0] = 1.0f + s->delta[0];
        gain[1] = 1.0f + s->delta[1];
        gain[2] = 1.0f + s->delta[2];
        for (i = 0; i < n; ++i) {
            x[i] = frost_tone_sample(x[i], gain, z);
            if (!(x[i] >= -16.0f && x[i] <= 16.0f)) { geq_init(s); return; }
        }
    } else {
        for (i = 0; i < n; ++i) {
            for (j = 0; j < 3; ++j) gain[j] = 1.0f + s->delta[j] + step[j] * (float)(i + 1u);
            x[i] = frost_tone_sample(x[i], gain, z);
            if (!(x[i] >= -16.0f && x[i] <= 16.0f)) { geq_init(s); return; }
        }
        for (j = 0; j < 3; ++j) s->delta[j] += step[j] * (float)n;
    }
    s->z[0] = z[0];
    s->z[1] = z[1];
    if (use_side && s->active) {
        gain[0] = 1.0f + s->delta[0];
        gain[1] = 1.0f + s->delta[1];
        gain[2] = 1.0f + s->delta[2];
        for (i = 0; i < n; ++i) {
            side[i] = frost_tone_sample(side[i], gain, s->side_z);
            if (!(side[i] >= -16.0f && side[i] <= 16.0f)) side[i] = 0.0f;
        }
    }
}

/* Activate the FCM bank record matching any active FROST_FCM slot's MODEL param */
static void engine_sync_fcm_rx(FrostEngine *e) {
    unsigned i;
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (e->chain.slots[i].type == FROST_FCM) {
            unsigned idx = (unsigned)(e->chain.slots[i].target[0] + 0.5f);
            if (idx < FROST_FCM_MODELS && (e->fcm_present_mask & (UINT64_C(1) << idx))) {
                if (e->fcm_rx.state != FROST_FCM_RX_HELD || e->fcm_rx.index != idx ||
                    e->fcm_rx.crc != e->fcm_bank[idx].crc32) {
                    e->fcm_rx.state = FROST_FCM_RX_HELD;
                    e->fcm_rx.index = idx;
                    e->fcm_rx.crc = e->fcm_bank[idx].crc32;
                    e->fcm_rx.next = FROST_FCM_RECORD_WORDS;
                    e->fcm_rx.rec = e->fcm_bank[idx];
                    ++e->fcm_rx.epoch;
                }
            } else if (e->fcm_rx.state != FROST_FCM_RX_EMPTY) {
                e->fcm_rx.state = FROST_FCM_RX_EMPTY;
                e->fcm_rx.index = 0;
                e->fcm_rx.crc = 0;
                e->fcm_rx.next = 0;
                ++e->fcm_rx.epoch;
            }
            return;
        }
    }
}

static void engine_reset_staged(FrostEngine *e) {
    unsigned i;
    memset(&e->staged, 0, sizeof(e->staged));
    e->staged.version = FROST_PRESET_VERSION_EXTENDED;
    e->staged.sample_rate = 44100u;
    e->staged.pre_count = FROST_SLOTS;
    for (i = 0; i < FROST_SLOTS; ++i) {
        e->staged.types[i] = (uint8_t)FROST_EMPTY;
        e->staged.order[i] = (uint8_t)i;
        e->staged.enabled[i] = 0u;
        e->staged.bypass[i] = 0u;
        e->staged_ir_present[i] = 0u;
        e->staged_ir_taps[i] = 0u;
    }
}

static void engine_init_internal(FrostEngine *e) {
    unsigned i;
    memset(e, 0, sizeof(*e));
    e->in_use = 1;
    e->stereo_output = 1u;
    e->side_route_ok = 1u;
    e->side_slot = FROST_SLOTS;
    e->ir_bypass = 0u;
    e->ir_bypass_pending = 2u;
    e->in_gain = e->in_gain_target = 1.0f;
    e->out_gain = e->out_gain_target = 1.0f;
    e->bypass_mix = 0.0f;
    e->global_bypass = 0u;
    e->bpm = 120.0f;
    geq_init(&e->geq);
    engine_reset_staged(e);

    engine_enter_globals(e);
    frost_chain_init(&e->chain);
    (void)frost_chain_bind_delay(&e->chain, &e->delay_workspace);
    (void)frost_chain_bind_modulation(&e->chain, e->modulation_pool);
    (void)frost_chain_bind_reverb(&e->chain, &e->reverb_workspace);
    (void)frost_chain_bind_ir_fft(&e->chain, e->ir_fft_pool, FROST_IR_WORKSPACES);

    /* Start with 6 empty slots so callers have explicit, deterministic control */
    {
        unsigned empty_types[FROST_SLOTS];
        for (i = 0; i < FROST_SLOTS; ++i) empty_types[i] = FROST_EMPTY;
        (void)frost_chain_configure(&e->chain, empty_types, FROST_SLOTS);
    }
    engine_leave_globals(e);
}

static void engine_flush_pending(FrostEngine *e) {
    unsigned i, j;
    if (e->chain.transition != FROST_ROUTE_IDLE) return;

    /* An active transition just finished -> mark its revision as applied */
    if (e->applied_revision != e->active_transition_revision) {
        e->applied_revision = e->active_transition_revision;
    }

    /* Priority 1: A newer full transactional FrostPreset superseded while busy */
    if (e->pending_preset_queued) {
        e->pending_preset_queued = 0;
        if (frost_chain_request_preset(&e->chain, &e->queued_preset)) {
            e->active_transition_revision = e->queued_revision;
            if (e->chain.transition != FROST_ROUTE_IDLE) return;
        } else {
            e->last_error = FROST_ERR_INVALID_PRESET;
        }
    }

    /* Priority 2: A queued individual route change */
    if (e->pending_route_flag) {
        e->pending_route_flag = 0;
        (void)frost_chain_request_route(&e->chain, e->pending_route_types,
                                        e->pending_route_order, e->pending_route_pre);
        if (e->chain.transition != FROST_ROUTE_IDLE) return;
    }

    /* Priority 3: Type-safe queued parameters, enables, and IR loads */
    for (i = 0; i < FROST_SLOTS; ++i) {
        unsigned cur_type = e->chain.slots[i].type;
        if (e->pending_param_mask[i]) {
            for (j = 0; j < FROST_PARAMETERS; ++j) {
                if (e->pending_param_mask[i] & (1u << j)) {
                    if (cur_type == (unsigned)e->pending_param_type[i][j]) {
                        (void)frost_chain_set(&e->chain, i, j, e->pending_param_val[i][j]);
                    }
                }
            }
            e->pending_param_mask[i] = 0;
        }
        if (e->pending_enable_mask & (1u << i)) {
            if (cur_type == (unsigned)e->pending_enable_type[i] && cur_type != FROST_EMPTY) {
                (void)frost_chain_enable(&e->chain, i, e->pending_enable_val[i]);
            }
            e->pending_enable_mask &= (uint8_t)~(1u << i);
        }
        if (e->pending_ir_mask & (1u << i)) {
            if (cur_type == FROST_IR) {
                (void)frost_chain_load_ir(&e->chain, i, e->pending_ir_coeffs[i], e->pending_ir_taps[i]);
            }
            e->pending_ir_mask &= (uint8_t)~(1u << i);
        }
    }

    /* Priority 4: Queued global IR bypass toggle */
    if (e->pending_ir_bypass_queued) {
        e->pending_ir_bypass_queued = 0;
        (void)frost_chain_request_ir_bypass(&e->chain, e->pending_ir_bypass_val);
    }
}

/* ---- Core Metadata & Identity ---- */

FROST_EXPORT int frost_wasm_api_version(void) { return FROST_WASM_API_VERSION; }
FROST_EXPORT int frost_wasm_get_native_sample_rate(void) { return 44100; }
FROST_EXPORT int frost_wasm_get_native_block_size(void) { return (int)FROST_SIDE_BLOCK; }
FROST_EXPORT int frost_wasm_get_slot_count(void) { return (int)FROST_SLOTS; }
FROST_EXPORT int frost_wasm_get_effect_count(void) { return (int)FROST_EFFECTS; }
FROST_EXPORT int frost_wasm_get_engine_state_bytes(void) { return (int)sizeof(FrostEngine); }
FROST_EXPORT int frost_wasm_get_chain_cycle_budget(void) { return (int)FROST_LOAD_BUDGET_CYCLES; }
FROST_EXPORT int frost_wasm_get_max_ir_workspaces(void) { return (int)FROST_IR_WORKSPACES; }
FROST_EXPORT int frost_wasm_get_max_delay_workspaces(void) { return (int)FROST_DELAY_WORKSPACES; }
FROST_EXPORT int frost_wasm_get_max_mod_workspaces(void) { return (int)FROST_MOD_WORKSPACES; }
FROST_EXPORT int frost_wasm_get_max_reverb_workspaces(void) { return (int)FROST_REVERB_WORKSPACES; }
FROST_EXPORT const char *frost_wasm_get_dsp_version_ptr(void) { return g_dsp_version; }
FROST_EXPORT int frost_wasm_get_dsp_version_len(void) { return (int)(sizeof(g_dsp_version) - 1u); }

/* ---- Lifecycle ---- */

FROST_EXPORT int frost_wasm_create_engine(void) {
    int i;
    for (i = 0; i < FROST_WASM_MAX_ENGINES; ++i) {
        if (!g_engines[i].in_use) {
            engine_init_internal(&g_engines[i]);
            return i + 1;
        }
    }
    return 0;
}

FROST_EXPORT void frost_wasm_destroy_engine(int handle) {
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    engine_enter_globals(e);
    (void)frost_chain_bind_ir_fft(&e->chain, 0, 0);
    engine_leave_globals(e);
    memset(e, 0, sizeof(*e));
}

FROST_EXPORT int frost_wasm_prepare(int handle, int sample_rate, int max_block_size) {
    FrostEngine *e = get_engine(handle);
    if (!e) return 0;
    if (sample_rate != 44100 || max_block_size < 1 || max_block_size > FROST_WASM_MAX_BLOCK) {
        e->last_error = FROST_ERR_INVALID_VALUE;
        return 0;
    }
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT void frost_wasm_reset(int handle) {
    unsigned i;
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    engine_enter_globals(e);
    for (i = 0; i < FROST_SLOTS; ++i) {
        frost_instance_reset_history(&e->chain.slots[i]);
    }
    e->chain.faults = 0;
    e->nonfinite_count = 0;
    e->geq.z[0] = e->geq.z[1] = 0.0f;
    e->geq.side_z[0] = e->geq.side_z[1] = 0.0f;
    engine_leave_globals(e);
}

FROST_EXPORT void frost_wasm_hard_reset(int handle) {
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    engine_enter_globals(e);
    (void)frost_chain_bind_ir_fft(&e->chain, 0, 0);
    engine_leave_globals(e);
    engine_init_internal(e);
}

/* ---- IO Buffers ---- */

FROST_EXPORT float *frost_wasm_get_input_l_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->in_l : 0;
}
FROST_EXPORT float *frost_wasm_get_input_r_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->in_r : 0;
}
FROST_EXPORT float *frost_wasm_get_output_l_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->out_l : 0;
}
FROST_EXPORT float *frost_wasm_get_output_r_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->out_r : 0;
}
FROST_EXPORT float *frost_wasm_get_ir_scratch_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->ir_scratch : 0;
}
FROST_EXPORT uint8_t *frost_wasm_get_fcm_scratch_ptr(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->fcm_scratch : 0;
}

/* ---- Audio Processing ---- */

FROST_EXPORT int frost_wasm_process(int handle, int num_frames, int is_stereo_input) {
    FrostEngine *e = get_engine(handle);
    unsigned offset = 0, total, ok_all = 1u;
    if (!e || num_frames < 0 || num_frames > FROST_WASM_MAX_BLOCK) return 0;
    if (num_frames == 0) return 1;
    total = (unsigned)num_frames;

    engine_sync_fcm_rx(e);
    engine_enter_globals(e);

    while (offset < total) {
        unsigned n = total - offset;
        float dry[FROST_SIDE_BLOCK], wet[FROST_SIDE_BLOCK];
        float dry_l[FROST_SIDE_BLOCK], dry_r[FROST_SIDE_BLOCK];
        unsigned i;
        float g_in, g_out;

        if (n > FROST_SIDE_BLOCK) n = FROST_SIDE_BLOCK;

        engine_flush_pending(e);

        /* Input gain glide (matches firmware/dsp/firmware.h) */
        g_in = e->in_gain;
        if (g_in != e->in_gain_target) {
            float d = e->in_gain_target - g_in;
            g_in = (d < 1e-4f && d > -1e-4f) ? e->in_gain_target : g_in + 0.25f * d;
            e->in_gain = g_in;
        }
        g_out = e->out_gain;
        if (g_out != e->out_gain_target) {
            float d = e->out_gain_target - g_out;
            g_out = (d < 1e-4f && d > -1e-4f) ? e->out_gain_target : g_out + 0.25f * d;
            e->out_gain = g_out;
        }

        for (i = 0; i < n; ++i) {
            float l = e->in_l[offset + i];
            float r = is_stereo_input ? e->in_r[offset + i] : l;
            if (!is_finite_f(l)) { l = 0.0f; ++e->nonfinite_count; }
            if (!is_finite_f(r)) { r = 0.0f; ++e->nonfinite_count; }
            dry_l[i] = l * g_in;
            dry_r[i] = r * g_in;
            dry[i] = is_stereo_input ? 0.5f * (dry_l[i] + dry_r[i]) : dry_l[i];
        }

        if (e->tuner.active) {
            frost_tuner_block(&e->tuner, dry, n);
            for (i = 0; i < n; ++i) {
                e->out_l[offset + i] = 0.0f;
                e->out_r[offset + i] = 0.0f;
            }
            e->side_used_last = 0;
        } else {
            int ok;
            frost_side_used = 0;
            ok = frost_chain_process_guarded(&e->chain, dry, wet, n, 0);
            if (!ok) {
                ok_all = 0u;
                for (i = 0; i < n; ++i) wet[i] = 0.0f;
                frost_side_used = 0;
            } else {
                if (e->geq.active) {
                    geq_process(&e->geq, wet, frost_side, n, frost_side_used);
                }
            }

            /* Global bypass crossfade (preserves stereo dry when bypassed) */
            if (e->global_bypass || e->bypass_mix > 0.0f) {
                float target = e->global_bypass ? 1.0f : 0.0f;
                float mix = e->bypass_mix;
                float step = (target - mix) / (float)n;
                for (i = 0; i < n; ++i) {
                    float wl, wr, ol, or_;
                    mix += step;
                    wl = frost_side_used ? (wet[i] + frost_side[i]) : wet[i];
                    wr = frost_side_used ? (wet[i] - frost_side[i]) : wet[i];
                    ol = (wl + mix * (dry_l[i] - wl)) * g_out;
                    or_ = (wr + mix * (dry_r[i] - wr)) * g_out;
                    if (!is_finite_f(ol)) { ol = 0.0f; ++e->nonfinite_count; }
                    if (!is_finite_f(or_)) { or_ = 0.0f; ++e->nonfinite_count; }
                    e->out_l[offset + i] = ol;
                    e->out_r[offset + i] = or_;
                }
                e->bypass_mix = target;
            } else {
                for (i = 0; i < n; ++i) {
                    float ol = (frost_side_used ? (wet[i] + frost_side[i]) : wet[i]) * g_out;
                    float or_ = (frost_side_used ? (wet[i] - frost_side[i]) : wet[i]) * g_out;
                    if (!is_finite_f(ol)) { ol = 0.0f; ++e->nonfinite_count; }
                    if (!is_finite_f(or_)) { or_ = 0.0f; ++e->nonfinite_count; }
                    e->out_l[offset + i] = ol;
                    e->out_r[offset + i] = or_;
                }
            }
            e->side_used_last = frost_side_used;
        }

        engine_flush_pending(e);
        offset += n;
    }

    engine_leave_globals(e);
    return (int)ok_all;
}

/* ---- Atomic Transactional Rig Staging (FrostPreset) ---- */

FROST_EXPORT int frost_wasm_stage_reset(int handle) {
    FrostEngine *e = get_engine(handle);
    if (!e) return 0;
    engine_reset_staged(e);
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_stage_slot(int handle, int slot, int effect_type, int enabled, int bypass_policy) {
    FrostEngine *e = get_engine(handle);
    const FrostEffect *d = 0;
    unsigned j;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (enabled != 0 && enabled != 1) { e->last_error = FROST_ERR_INVALID_VALUE; return 0; }
    if (bypass_policy < 0 || bypass_policy > (int)FROST_BYPASS_CUT_AND_SUSPEND) {
        e->last_error = FROST_ERR_INVALID_POLICY;
        return 0;
    }
    if ((unsigned)effect_type != FROST_EMPTY) {
        d = frost_effect_find((unsigned)effect_type);
        if (!d) { e->last_error = FROST_ERR_INVALID_TYPE; return 0; }
    } else if (enabled != 0) {
        e->last_error = FROST_ERR_INVALID_VALUE;
        return 0;
    }

    e->staged.types[slot] = (uint8_t)effect_type;
    e->staged.enabled[slot] = (uint8_t)enabled;
    e->staged.bypass[slot] = (uint8_t)bypass_policy;
    e->staged_ir_present[slot] = 0u;
    e->staged_ir_taps[slot] = 0u;
    for (j = 0; j < FROST_PARAMETERS; ++j) {
        e->staged.parameters[slot][j] = (d && j < d->parameter_count) ? d->parameters[j].initial : 0.0f;
    }
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_stage_order(int handle, int o0, int o1, int o2, int o3, int o4, int o5, int pre_count) {
    FrostEngine *e = get_engine(handle);
    unsigned order[FROST_SLOTS], i;
    int err;
    if (!e) return 0;
    if (o0 < 0 || o1 < 0 || o2 < 0 || o3 < 0 || o4 < 0 || o5 < 0 || pre_count < 0) {
        e->last_error = FROST_ERR_INVALID_ORDER;
        return 0;
    }
    order[0] = (unsigned)o0; order[1] = (unsigned)o1; order[2] = (unsigned)o2;
    order[3] = (unsigned)o3; order[4] = (unsigned)o4; order[5] = (unsigned)o5;
    err = validate_order_array(order, (unsigned)pre_count);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    for (i = 0; i < FROST_SLOTS; ++i) e->staged.order[i] = (uint8_t)order[i];
    e->staged.pre_count = (unsigned)pre_count;
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_stage_control(int handle, int slot, int param, int knob_value) {
    FrostEngine *e = get_engine(handle);
    unsigned type;
    float dsp_val;
    int err;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (param < 0 || param >= (int)FROST_PARAMETERS) { e->last_error = FROST_ERR_INVALID_PARAM; return 0; }
    type = (unsigned)e->staged.types[slot];
    if (type == FROST_EMPTY || type >= FROST_EFFECTS) { e->last_error = FROST_ERR_INVALID_TYPE; return 0; }
    dsp_val = frost_control_to_dsp(type, (unsigned)param, knob_value);
    err = validate_param_for_type(type, (unsigned)param, dsp_val);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    e->staged.parameters[slot][param] = dsp_val;
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_stage_ir(int handle, int slot, int taps) {
    FrostEngine *e = get_engine(handle);
    int err;
    unsigned i;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if ((unsigned)e->staged.types[slot] != FROST_IR) { e->last_error = FROST_ERR_NOT_IR_SLOT; return 0; }
    if (taps < 1 || taps > (int)FROST_IR_MAX) { e->last_error = FROST_ERR_INVALID_IR; return 0; }
    err = validate_ir_coeffs(e->ir_scratch, (unsigned)taps);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    for (i = 0; i < (unsigned)taps; ++i) e->staged_ir_coeffs[slot][i] = e->ir_scratch[i];
    for (; i < FROST_IR_MAX; ++i) e->staged_ir_coeffs[slot][i] = 0.0f;
    e->staged_ir_taps[slot] = (unsigned)taps;
    e->staged_ir_present[slot] = 1u;
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_stage_diagnostic_ir(int handle, int slot, int taps) {
    FrostEngine *e = get_engine(handle);
    unsigned i;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if ((unsigned)e->staged.types[slot] != FROST_IR) { e->last_error = FROST_ERR_NOT_IR_SLOT; return 0; }
    if (taps == 1) {
        e->ir_scratch[0] = 1.0f;
        return frost_wasm_stage_ir(handle, slot, 1);
    }
    if (taps < 1 || taps > (int)FROST_IR_MAX) { e->last_error = FROST_ERR_INVALID_IR; return 0; }
    for (i = 0; i < (unsigned)taps; ++i) e->ir_scratch[i] = frost_test_ir[i];
    return frost_wasm_stage_ir(handle, slot, taps);
}

FROST_EXPORT int frost_wasm_commit_staged(int handle, uint32_t revision, int cold) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], order[FROST_SLOTS], i, j, ir_bank = 0u;
    int err, ok = 0;
    if (!e) return 0;

    for (i = 0; i < FROST_SLOTS; ++i) {
        types[i] = (unsigned)e->staged.types[i];
        order[i] = (unsigned)e->staged.order[i];
    }
    err = check_types_constraints(types);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    err = validate_order_array(order, e->staged.pre_count);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }

    /* Pack staged IRs in ascending stable slot-ID order matching engine/preset.c */
    for (i = 0; i < FROST_PRESET_IRS; ++i) {
        e->staged.ir_taps[i] = 0u;
        memset(e->staged.ir_coefficients[i], 0, sizeof(e->staged.ir_coefficients[i]));
    }
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (types[i] == FROST_IR) {
            if (ir_bank >= FROST_PRESET_IRS) { e->last_error = FROST_ERR_LIMIT_IR; return 0; }
            if (!e->staged_ir_present[i] || e->staged_ir_taps[i] == 0u) {
                e->last_error = FROST_ERR_INVALID_IR;
                return 0;
            }
            err = validate_ir_coeffs(e->staged_ir_coeffs[i], e->staged_ir_taps[i]);
            if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
            e->staged.ir_taps[ir_bank] = e->staged_ir_taps[i];
            for (j = 0; j < e->staged_ir_taps[i]; ++j) {
                e->staged.ir_coefficients[ir_bank][j] = e->staged_ir_coeffs[i][j];
            }
            ++ir_bank;
        }
    }

    e->staged.version = FROST_PRESET_VERSION_EXTENDED;
    e->staged.sample_rate = 44100u;

    /* Validate all parameters upfront before touching live state */
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (types[i] == FROST_EMPTY) {
            if (e->staged.enabled[i] != 0u) { e->last_error = FROST_ERR_INVALID_VALUE; return 0; }
            for (j = 0; j < FROST_PARAMETERS; ++j) e->staged.parameters[i][j] = 0.0f;
        } else {
            const FrostEffect *d = frost_effect_find(types[i]);
            if (!d) { e->last_error = FROST_ERR_INVALID_TYPE; return 0; }
            for (j = 0; j < d->parameter_count; ++j) {
                err = validate_param_for_type(types[i], j, e->staged.parameters[i][j]);
                if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
            }
            for (; j < FROST_PARAMETERS; ++j) e->staged.parameters[i][j] = 0.0f;
        }
    }

    engine_clear_individual_queues(e);
    engine_enter_globals(e);

    if (cold || !e->chain.started) {
        /* Cold atomic configure: instant with zero fade */
        e->chain.started = 0;
        e->chain.transition = FROST_ROUTE_IDLE;
        e->chain.pending_preset_active = 0;
        ok = frost_chain_configure(&e->chain, types, FROST_SLOTS);
        if (ok) {
            unsigned b = 0u;
            for (i = 0; i < FROST_SLOTS; ++i) {
                FrostInstance *sl = &e->chain.slots[i];
                e->chain.order[i] = order[i];
                sl->bypass_policy = e->staged.bypass[i];
                if (types[i] != FROST_EMPTY) {
                    const FrostEffect *d = frost_effect_find(types[i]);
                    sl->wet = sl->wet_target = sl->current[FROST_PARAMETERS] = (float)e->staged.enabled[i];
                    sl->suspended = (sl->bypass_policy == FROST_BYPASS_CUT_AND_SUSPEND && !e->staged.enabled[i]) ? 1u : 0u;
                    for (j = 0; d && j < d->parameter_count; ++j) {
                        sl->target[j] = sl->current[j] = e->staged.parameters[i][j];
                    }
                    if (types[i] == FROST_IR) {
                        if (!frost_chain_load_ir(&e->chain, i, e->staged.ir_coefficients[b], e->staged.ir_taps[b])) {
                            ok = 0;
                            break;
                        }
                        ++b;
                    }
                }
            }
            e->chain.pre_count = e->staged.pre_count;
            /* Refresh stereo side-routing state */
            if (ok) {
                frost_side_route(&e->chain, 0);
                e->pending_preset_queued = 0;
                e->applied_revision = revision;
                e->pending_revision = revision;
                e->active_transition_revision = revision;
            }
        }
        if (!ok) e->last_error = FROST_ERR_INVALID_PRESET;
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        /* Transition already in flight: store superseding atomic preset */
        e->queued_preset = e->staged;
        e->queued_revision = revision;
        e->pending_preset_queued = 1;
        e->pending_revision = revision;
        ok = 1;
    } else {
        /* Running & idle: commit atomically inside Frost's native 256-sample silent fade */
        ok = frost_chain_request_preset(&e->chain, &e->staged);
        if (ok) {
            e->pending_preset_queued = 0;
            e->pending_revision = revision;
            e->active_transition_revision = revision;
        } else {
            e->last_error = FROST_ERR_INVALID_PRESET;
        }
    }

    engine_leave_globals(e);
    if (ok) e->last_error = FROST_ERR_OK;
    return ok;
}

FROST_EXPORT uint32_t frost_wasm_get_applied_revision(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->applied_revision : 0u;
}

FROST_EXPORT uint32_t frost_wasm_get_pending_revision(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->pending_revision : 0u;
}

/* ---- Chain & Routing ---- */

FROST_EXPORT int frost_wasm_check_slot_admit(int handle, int slot, int effect_type) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], order[FROST_SLOTS], pre_count;
    if (!e) return FROST_ERR_INVALID_HANDLE;
    if (slot < 0 || slot >= (int)FROST_SLOTS) return FROST_ERR_INVALID_SLOT;
    engine_effective_route(e, types, order, &pre_count);
    types[slot] = (unsigned)effect_type;
    return check_types_constraints(types);
}

FROST_EXPORT int frost_wasm_configure_cold(int handle, int t0, int t1, int t2, int t3, int t4, int t5) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS];
    int err, ok;
    if (!e) return 0;
    types[0] = (unsigned)t0; types[1] = (unsigned)t1; types[2] = (unsigned)t2;
    types[3] = (unsigned)t3; types[4] = (unsigned)t4; types[5] = (unsigned)t5;
    err = check_types_constraints(types);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    engine_enter_globals(e);
    e->chain.started = 0;
    e->chain.transition = FROST_ROUTE_IDLE;
    e->chain.pending_preset_active = 0;
    ok = frost_chain_configure(&e->chain, types, FROST_SLOTS);
    engine_leave_globals(e);
    engine_clear_individual_queues(e);
    e->pending_preset_queued = 0;
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_INVALID_TYPE;
    return ok;
}

FROST_EXPORT int frost_wasm_set_slot_effect(int handle, int slot, int effect_type) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], order[FROST_SLOTS], pre_count, i;
    int err, ok;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    engine_effective_route(e, types, order, &pre_count);
    types[slot] = (unsigned)effect_type;
    err = check_types_constraints(types);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }

    /* Clear any queued edits for the replaced slot */
    e->pending_param_mask[slot] = 0;
    e->pending_enable_mask &= (uint8_t)~(1u << slot);
    e->pending_ir_mask &= (uint8_t)~(1u << slot);
    e->pending_preset_queued = 0;

    engine_enter_globals(e);
    if (!e->chain.started) {
        /* Cold path: configure immediately preserving order & other slots' params/enable/IR */
        unsigned old_en[FROST_SLOTS], old_t[FROST_SLOTS], j;
        float old_p[FROST_SLOTS][FROST_PARAMETERS];
        unsigned old_ir_taps[FROST_SLOTS];
        float old_ir_coeffs[FROST_SLOTS][FROST_IR_MAX];
        for (i = 0; i < FROST_SLOTS; ++i) {
            old_t[i] = e->chain.slots[i].type;
            old_en[i] = (unsigned)(e->chain.slots[i].wet_target >= 0.5f);
            old_ir_taps[i] = 0u;
            for (j = 0; j < FROST_PARAMETERS; ++j) old_p[i][j] = e->chain.slots[i].target[j];
            if (old_t[i] == FROST_IR && e->chain.slots[i].state.ir) {
                old_ir_taps[i] = e->chain.slots[i].state.ir->taps;
                for (j = 0; j < old_ir_taps[i]; ++j) old_ir_coeffs[i][j] = e->chain.slots[i].state.ir->coefficients[j];
            }
        }
        ok = frost_chain_configure(&e->chain, types, FROST_SLOTS);
        if (ok) {
            for (i = 0; i < FROST_SLOTS; ++i) {
                e->chain.order[i] = order[i];
                if (i != (unsigned)slot && old_t[i] == types[i] && types[i] != FROST_EMPTY) {
                    const FrostEffect *d = frost_effect_find(types[i]);
                    e->chain.slots[i].wet = e->chain.slots[i].wet_target = (float)old_en[i];
                    for (j = 0; d && j < d->parameter_count; ++j) {
                        e->chain.slots[i].target[j] = e->chain.slots[i].current[j] = old_p[i][j];
                    }
                    if (types[i] == FROST_IR && old_ir_taps[i] > 0u) {
                        (void)frost_chain_load_ir(&e->chain, i, old_ir_coeffs[i], old_ir_taps[i]);
                    }
                }
            }
            if (types[slot] != FROST_EMPTY) {
                e->chain.slots[slot].wet = e->chain.slots[slot].wet_target = 1.0f;
            }
            frost_side_route(&e->chain, 0);
        }
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            e->pending_route_types[i] = types[i];
            e->pending_route_order[i] = order[i];
        }
        e->pending_route_pre = pre_count;
        e->pending_route_flag = 1;
        if (types[slot] != FROST_EMPTY) {
            e->pending_enable_mask |= (uint8_t)(1u << slot);
            e->pending_enable_val[slot] = 1u;
            e->pending_enable_type[slot] = (uint8_t)types[slot];
        }
        ok = 1;
    } else {
        ok = frost_chain_request_route(&e->chain, types, order, pre_count);
        if (ok && types[slot] != FROST_EMPTY) {
            e->pending_enable_mask |= (uint8_t)(1u << slot);
            e->pending_enable_val[slot] = 1u;
            e->pending_enable_type[slot] = (uint8_t)types[slot];
        }
    }
    engine_leave_globals(e);
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_BUSY;
    return ok;
}

FROST_EXPORT int frost_wasm_set_slot_enabled(int handle, int slot, int enabled) {
    FrostEngine *e = get_engine(handle);
    unsigned eff_type;
    int ok;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (enabled != 0 && enabled != 1) { e->last_error = FROST_ERR_INVALID_VALUE; return 0; }

    eff_type = engine_effective_slot_type(e, (unsigned)slot);
    if (eff_type == FROST_EMPTY) {
        if (enabled == 0) { e->last_error = FROST_ERR_OK; return 1; }
        e->last_error = FROST_ERR_INVALID_SLOT;
        return 0;
    }

    if (e->pending_preset_queued) {
        e->queued_preset.enabled[slot] = (uint8_t)enabled;
        e->last_error = FROST_ERR_OK;
        return 1;
    }
    if (e->chain.transition != FROST_ROUTE_IDLE || e->pending_route_flag) {
        e->pending_enable_mask |= (uint8_t)(1u << slot);
        e->pending_enable_val[slot] = (uint8_t)enabled;
        e->pending_enable_type[slot] = (uint8_t)eff_type;
        e->last_error = FROST_ERR_OK;
        return 1;
    }
    ok = frost_chain_enable(&e->chain, (unsigned)slot, (unsigned)enabled);
    if (ok && !e->chain.started) {
        e->chain.slots[slot].wet = (float)enabled;
    }
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_INVALID_SLOT;
    return ok;
}

FROST_EXPORT int frost_wasm_move_slot(int handle, int from_pos, int to_pos) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], order[FROST_SLOTS], pre_count, i, moved;
    int ok;
    if (!e) return 0;
    if (from_pos < 0 || from_pos >= (int)FROST_SLOTS || to_pos < 0 || to_pos >= (int)FROST_SLOTS) {
        e->last_error = FROST_ERR_INVALID_SLOT;
        return 0;
    }
    if (from_pos == to_pos) { e->last_error = FROST_ERR_OK; return 1; }
    engine_effective_route(e, types, order, &pre_count);
    moved = order[from_pos];
    if (from_pos < to_pos) {
        for (i = (unsigned)from_pos; i < (unsigned)to_pos; ++i) order[i] = order[i + 1];
    } else {
        for (i = (unsigned)from_pos; i > (unsigned)to_pos; --i) order[i] = order[i - 1];
    }
    order[to_pos] = moved;

    if (e->pending_preset_queued) {
        for (i = 0; i < FROST_SLOTS; ++i) e->queued_preset.order[i] = (uint8_t)order[i];
        e->last_error = FROST_ERR_OK;
        return 1;
    }

    engine_enter_globals(e);
    if (!e->chain.started) {
        for (i = 0; i < FROST_SLOTS; ++i) e->chain.order[i] = order[i];
        frost_side_route(&e->chain, 0);
        ok = 1;
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            e->pending_route_types[i] = types[i];
            e->pending_route_order[i] = order[i];
        }
        e->pending_route_pre = pre_count;
        e->pending_route_flag = 1;
        ok = 1;
    } else {
        ok = frost_chain_request_route(&e->chain, types, order, pre_count);
    }
    engine_leave_globals(e);
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_BUSY;
    return ok;
}

FROST_EXPORT int frost_wasm_set_route(int handle,
                                      int t0, int t1, int t2, int t3, int t4, int t5,
                                      int o0, int o1, int o2, int o3, int o4, int o5,
                                      int pre_count) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], order[FROST_SLOTS], i;
    int err, ok;
    if (!e) return 0;
    if (o0 < 0 || o1 < 0 || o2 < 0 || o3 < 0 || o4 < 0 || o5 < 0 || pre_count < 0) {
        e->last_error = FROST_ERR_INVALID_ORDER;
        return 0;
    }
    types[0] = (unsigned)t0; types[1] = (unsigned)t1; types[2] = (unsigned)t2;
    types[3] = (unsigned)t3; types[4] = (unsigned)t4; types[5] = (unsigned)t5;
    order[0] = (unsigned)o0; order[1] = (unsigned)o1; order[2] = (unsigned)o2;
    order[3] = (unsigned)o3; order[4] = (unsigned)o4; order[5] = (unsigned)o5;
    err = check_types_constraints(types);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }
    err = validate_order_array(order, (unsigned)pre_count);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }

    /* Drop stale pending edits for any slot whose effective type changes */
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (engine_effective_slot_type(e, i) != types[i]) {
            e->pending_param_mask[i] = 0;
            e->pending_enable_mask &= (uint8_t)~(1u << i);
            e->pending_ir_mask &= (uint8_t)~(1u << i);
        }
    }
    e->pending_preset_queued = 0;

    engine_enter_globals(e);
    if (!e->chain.started) {
        ok = frost_chain_configure(&e->chain, types, FROST_SLOTS);
        if (ok) {
            for (i = 0; i < FROST_SLOTS; ++i) e->chain.order[i] = order[i];
            e->chain.pre_count = (unsigned)pre_count;
            frost_side_route(&e->chain, 0);
        }
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        for (i = 0; i < FROST_SLOTS; ++i) {
            e->pending_route_types[i] = types[i];
            e->pending_route_order[i] = order[i];
        }
        e->pending_route_pre = (unsigned)pre_count;
        e->pending_route_flag = 1;
        ok = 1;
    } else {
        ok = frost_chain_request_route(&e->chain, types, order, (unsigned)pre_count);
    }
    engine_leave_globals(e);
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_BUSY;
    return ok;
}

FROST_EXPORT int frost_wasm_set_bypass_policy(int handle, int slot, int policy) {
    FrostEngine *e = get_engine(handle);
    int ok;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (policy < 0 || policy > (int)FROST_BYPASS_CUT_AND_SUSPEND) {
        e->last_error = FROST_ERR_INVALID_POLICY;
        return 0;
    }
    engine_enter_globals(e);
    if (!e->chain.started) ok = frost_chain_set_bypass_policy(&e->chain, (unsigned)slot, (unsigned)policy);
    else ok = frost_chain_request_bypass_policy(&e->chain, (unsigned)slot, (unsigned)policy);
    engine_leave_globals(e);
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_BUSY;
    return ok;
}

FROST_EXPORT int frost_wasm_get_slot_effect(int handle, int slot) {
    FrostEngine *e = get_engine(handle);
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS) return (int)FROST_EMPTY;
    return (int)e->chain.slots[slot].type;
}

FROST_EXPORT int frost_wasm_get_slot_enabled(int handle, int slot) {
    FrostEngine *e = get_engine(handle);
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS) return 0;
    return e->chain.slots[slot].wet_target >= 0.5f ? 1 : 0;
}

FROST_EXPORT int frost_wasm_get_slot_order(int handle, int pos) {
    FrostEngine *e = get_engine(handle);
    if (!e || pos < 0 || pos >= (int)FROST_SLOTS) return -1;
    return (int)e->chain.order[pos];
}

FROST_EXPORT int frost_wasm_get_slot_bypass_policy(int handle, int slot) {
    FrostEngine *e = get_engine(handle);
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS) return 0;
    return (int)e->chain.slots[slot].bypass_policy;
}

FROST_EXPORT int frost_wasm_get_pre_count(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->chain.pre_count : 0;
}

FROST_EXPORT int frost_wasm_get_transition_state(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->chain.transition : 0;
}

/* ---- Parameters ---- */

FROST_EXPORT int frost_wasm_set_parameter(int handle, int slot, int param, float dsp_value) {
    FrostEngine *e = get_engine(handle);
    unsigned eff_type;
    int err, ok;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (param < 0 || param >= (int)FROST_PARAMETERS) { e->last_error = FROST_ERR_INVALID_PARAM; return 0; }

    eff_type = engine_effective_slot_type(e, (unsigned)slot);
    err = validate_param_for_type(eff_type, (unsigned)param, dsp_value);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }

    if (e->pending_preset_queued) {
        e->queued_preset.parameters[slot][param] = dsp_value;
        e->last_error = FROST_ERR_OK;
        return 1;
    }
    if (e->chain.transition != FROST_ROUTE_IDLE || e->pending_route_flag) {
        e->pending_param_mask[slot] |= (uint8_t)(1u << param);
        e->pending_param_val[slot][param] = dsp_value;
        e->pending_param_type[slot][param] = (uint8_t)eff_type;
        e->last_error = FROST_ERR_OK;
        return 1;
    }
    ok = frost_chain_set(&e->chain, (unsigned)slot, (unsigned)param, dsp_value);
    if (ok && !e->chain.started) {
        e->chain.slots[slot].current[param] = dsp_value;
    }
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_INVALID_VALUE;
    return ok;
}

FROST_EXPORT float frost_wasm_get_parameter(int handle, int slot, int param) {
    FrostEngine *e = get_engine(handle);
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS || param < 0 || param >= (int)FROST_PARAMETERS) return 0.0f;
    return e->chain.slots[slot].target[param];
}

FROST_EXPORT float frost_wasm_control_to_dsp(int effect_type, int param, int knob_value) {
    return frost_control_to_dsp((unsigned)effect_type, (unsigned)param, knob_value);
}

FROST_EXPORT int frost_wasm_control_from_dsp(int effect_type, int param, float dsp_value) {
    return frost_control_from_dsp((unsigned)effect_type, (unsigned)param, dsp_value);
}

FROST_EXPORT int frost_wasm_set_control_value(int handle, int slot, int param, int knob_value) {
    FrostEngine *e = get_engine(handle);
    unsigned type;
    float dsp_val;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (param < 0 || param >= (int)FROST_PARAMETERS) { e->last_error = FROST_ERR_INVALID_PARAM; return 0; }
    type = engine_effective_slot_type(e, (unsigned)slot);
    if (type >= FROST_EFFECTS) { e->last_error = FROST_ERR_INVALID_TYPE; return 0; }
    dsp_val = frost_control_to_dsp(type, (unsigned)param, knob_value);
    return frost_wasm_set_parameter(handle, slot, param, dsp_val);
}

FROST_EXPORT int frost_wasm_get_control_value(int handle, int slot, int param) {
    FrostEngine *e = get_engine(handle);
    unsigned type;
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS || param < 0 || param >= (int)FROST_PARAMETERS) return 0;
    type = e->chain.slots[slot].type;
    if (type >= FROST_EFFECTS) return 0;
    return frost_control_from_dsp(type, (unsigned)param, e->chain.slots[slot].target[param]);
}

/* ---- Global Controls ---- */

FROST_EXPORT void frost_wasm_set_input_gain_db(int handle, float db) {
    FrostEngine *e = get_engine(handle);
    if (!e || !is_finite_f(db)) return;
    if (db < -24.0f) db = -24.0f;
    if (db > 24.0f) db = 24.0f;
    e->in_gain_target = frost_db_to_gain(db);
    if (!e->chain.started) e->in_gain = e->in_gain_target;
}

FROST_EXPORT void frost_wasm_set_output_gain_db(int handle, float db) {
    FrostEngine *e = get_engine(handle);
    if (!e || !is_finite_f(db)) return;
    if (db < -60.0f) db = -60.0f;
    if (db > 12.0f) db = 12.0f;
    e->out_gain_target = (db <= -59.5f) ? 0.0f : frost_db_to_gain(db);
    if (!e->chain.started) e->out_gain = e->out_gain_target;
}

FROST_EXPORT void frost_wasm_set_bpm(int handle, float bpm) {
    FrostEngine *e = get_engine(handle);
    if (!e || !is_finite_f(bpm)) return;
    if (bpm < 30.0f) bpm = 30.0f;
    if (bpm > 300.0f) bpm = 300.0f;
    e->bpm = bpm;
}

FROST_EXPORT float frost_wasm_get_bpm(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->bpm : 120.0f;
}

FROST_EXPORT void frost_wasm_set_bypass(int handle, int bypassed) {
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    e->global_bypass = bypassed ? 1u : 0u;
    if (!e->chain.started) e->bypass_mix = e->global_bypass ? 1.0f : 0.0f;
}

FROST_EXPORT void frost_wasm_set_stereo_output(int handle, int stereo) {
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    e->stereo_output = stereo ? 1u : 0u;
}

FROST_EXPORT void frost_wasm_set_ir_bypass(int handle, int bypassed) {
    FrostEngine *e = get_engine(handle);
    unsigned val = bypassed ? 1u : 0u;
    if (!e) return;
    engine_enter_globals(e);
    if (!e->chain.started) {
        frost_ir_bypass = val;
        e->pending_ir_bypass_queued = 0;
    } else if (e->chain.transition != FROST_ROUTE_IDLE) {
        /* Commit inside the active silent fade via Frost's native frost_ir_bypass_pending */
        frost_ir_bypass_pending = val;
        e->pending_ir_bypass_queued = 0;
    } else {
        if (!frost_chain_request_ir_bypass(&e->chain, val)) {
            e->pending_ir_bypass_queued = 1;
            e->pending_ir_bypass_val = (uint8_t)val;
        }
    }
    engine_leave_globals(e);
}

FROST_EXPORT void frost_wasm_set_global_eq(int handle, int bass_db, int mid_db, int treble_db) {
    FrostEngine *e = get_engine(handle);
    int vals[3], i;
    if (!e) return;
    vals[0] = bass_db; vals[1] = mid_db; vals[2] = treble_db;
    for (i = 0; i < 3; ++i) {
        if (vals[i] < -12) vals[i] = -12;
        if (vals[i] > 12) vals[i] = 12;
        if (e->geq.db[i] != (int8_t)vals[i]) e->geq.active = 2u;
        e->geq.db[i] = (int8_t)vals[i];
    }
}

/* ---- Chromatic Tuner ---- */

FROST_EXPORT void frost_wasm_set_tuner_enabled(int handle, int enabled) {
    FrostEngine *e = get_engine(handle);
    if (!e) return;
    if (enabled && !e->tuner.active) {
        (void)frost_tuner_start(&e->tuner, e->tuner_mem, (unsigned)sizeof(e->tuner_mem));
    } else if (!enabled && e->tuner.active) {
        frost_tuner_stop(&e->tuner);
    }
}

FROST_EXPORT float frost_wasm_get_tuner_freq(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->tuner.freq : 0.0f;
}

FROST_EXPORT float frost_wasm_get_tuner_clarity(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->tuner.clarity : 0.0f;
}

FROST_EXPORT uint32_t frost_wasm_get_tuner_seq(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->tuner.seq : 0u;
}

/* ---- IR & FCM Assets ---- */

FROST_EXPORT int frost_wasm_load_ir(int handle, int slot, int taps) {
    FrostEngine *e = get_engine(handle);
    unsigned eff_type, i;
    int err, ok;
    if (!e) return 0;
    if (slot < 0 || slot >= (int)FROST_SLOTS) { e->last_error = FROST_ERR_INVALID_SLOT; return 0; }
    if (taps < 1 || taps > (int)FROST_IR_MAX) { e->last_error = FROST_ERR_INVALID_IR; return 0; }

    eff_type = engine_effective_slot_type(e, (unsigned)slot);
    if (eff_type != FROST_IR) { e->last_error = FROST_ERR_NOT_IR_SLOT; return 0; }

    err = validate_ir_coeffs(e->ir_scratch, (unsigned)taps);
    if (err != FROST_ERR_OK) { e->last_error = err; return 0; }

    if (e->pending_preset_queued) {
        /* Update the exact IR bank inside the queued atomic FrostPreset */
        unsigned bank = 0u, found = 0u;
        for (i = 0; i < FROST_SLOTS; ++i) {
            if ((unsigned)e->queued_preset.types[i] == FROST_IR) {
                if (i == (unsigned)slot) { found = 1u; break; }
                ++bank;
            }
        }
        if (!found || bank >= FROST_PRESET_IRS) { e->last_error = FROST_ERR_NOT_IR_SLOT; return 0; }
        e->queued_preset.ir_taps[bank] = (unsigned)taps;
        for (i = 0; i < (unsigned)taps; ++i) e->queued_preset.ir_coefficients[bank][i] = e->ir_scratch[i];
        for (; i < FROST_IR_MAX; ++i) e->queued_preset.ir_coefficients[bank][i] = 0.0f;
        e->last_error = FROST_ERR_OK;
        return 1;
    }

    if (e->chain.transition != FROST_ROUTE_IDLE || e->pending_route_flag) {
        /* Queue IR load so it executes immediately upon route transition completion */
        for (i = 0; i < (unsigned)taps; ++i) e->pending_ir_coeffs[slot][i] = e->ir_scratch[i];
        for (; i < FROST_IR_MAX; ++i) e->pending_ir_coeffs[slot][i] = 0.0f;
        e->pending_ir_taps[slot] = (unsigned)taps;
        e->pending_ir_mask |= (uint8_t)(1u << slot);
        e->last_error = FROST_ERR_OK;
        return 1;
    }

    engine_enter_globals(e);
    ok = frost_chain_load_ir(&e->chain, (unsigned)slot, e->ir_scratch, (unsigned)taps);
    engine_leave_globals(e);
    e->last_error = ok ? FROST_ERR_OK : FROST_ERR_INVALID_IR;
    return ok;
}

FROST_EXPORT int frost_wasm_load_diagnostic_ir(int handle, int slot, int taps) {
    FrostEngine *e = get_engine(handle);
    unsigned i;
    if (!e) return 0;
    if (taps == 1) {
        e->ir_scratch[0] = 1.0f;
        return frost_wasm_load_ir(handle, slot, 1);
    }
    if (taps < 1 || taps > (int)FROST_IR_MAX) { e->last_error = FROST_ERR_INVALID_IR; return 0; }
    for (i = 0; i < (unsigned)taps; ++i) e->ir_scratch[i] = frost_test_ir[i];
    return frost_wasm_load_ir(handle, slot, taps);
}

FROST_EXPORT int frost_wasm_get_slot_ir_taps(int handle, int slot) {
    FrostEngine *e = get_engine(handle);
    if (!e || slot < 0 || slot >= (int)FROST_SLOTS) return 0;
    if (e->chain.slots[slot].type != FROST_IR || !e->chain.slots[slot].state.ir) return 0;
    return (int)e->chain.slots[slot].state.ir->taps;
}

FROST_EXPORT int frost_wasm_get_loaded_ir_count(int handle) {
    FrostEngine *e = get_engine(handle);
    int count = 0;
    unsigned i;
    if (!e) return 0;
    for (i = 0; i < FROST_SLOTS; ++i) {
        if (e->chain.slots[i].type == FROST_IR && e->chain.slots[i].state.ir &&
            e->chain.slots[i].state.ir->taps > 0u) {
            ++count;
        }
    }
    return count;
}

FROST_EXPORT int frost_wasm_load_fcm(int handle, int model_index) {
    FrostEngine *e = get_engine(handle);
    FrostFcmRecord rec;
    uint32_t computed_crc;
    if (!e || model_index < 0 || model_index >= (int)FROST_FCM_MODELS) {
        if (e) e->last_error = FROST_ERR_INVALID_FCM;
        return 0;
    }
    memcpy(&rec, e->fcm_scratch, sizeof(rec));
    computed_crc = frost_fcm_crc32(&rec, (unsigned)(sizeof(rec) - sizeof(rec.crc32)));
    if (rec.crc32 != computed_crc ||
        rec.model.n_pre > FCMI_MAX_SOS ||
        rec.model.n_mid > FCMI_MAX_SOS ||
        rec.model.n_post > FCMI_MAX_SOS) {
        e->last_error = FROST_ERR_INVALID_FCM;
        return 0;
    }
    e->fcm_bank[model_index] = rec;
    e->fcm_present_mask |= (UINT64_C(1) << (unsigned)model_index);
    engine_sync_fcm_rx(e);
    e->last_error = FROST_ERR_OK;
    return 1;
}

FROST_EXPORT int frost_wasm_clear_fcm(int handle, int model_index) {
    FrostEngine *e = get_engine(handle);
    if (!e || model_index < 0 || model_index >= (int)FROST_FCM_MODELS) return 0;
    e->fcm_present_mask &= ~(UINT64_C(1) << (unsigned)model_index);
    memset(&e->fcm_bank[model_index], 0, sizeof(FrostFcmRecord));
    engine_sync_fcm_rx(e);
    return 1;
}

FROST_EXPORT int frost_wasm_has_fcm(int handle, int model_index) {
    FrostEngine *e = get_engine(handle);
    if (!e || model_index < 0 || model_index >= (int)FROST_FCM_MODELS) return 0;
    return (e->fcm_present_mask & (UINT64_C(1) << (unsigned)model_index)) ? 1 : 0;
}

/* ---- Introspection ---- */

FROST_EXPORT int frost_wasm_get_effect_param_count(int effect_type) {
    const FrostEffect *d = frost_effect_find((unsigned)effect_type);
    return d ? (int)d->parameter_count : 0;
}

FROST_EXPORT int frost_wasm_get_effect_workspace_class(int effect_type) {
    return (int)frost_type_workspace((unsigned)effect_type);
}

FROST_EXPORT int frost_wasm_get_effect_category(int effect_type) {
    return (int)frost_type_category((unsigned)effect_type);
}

FROST_EXPORT int frost_wasm_get_effect_is_stereo(int effect_type) {
    return (int)frost_type_is_stereo((unsigned)effect_type);
}

FROST_EXPORT int frost_wasm_get_effect_cycle_cost(int effect_type) {
    if (effect_type < 0 || effect_type >= (int)FROST_EFFECTS) return 0;
    return (int)frost_load_cost[effect_type];
}

FROST_EXPORT int frost_wasm_get_chain_cycle_estimate(int handle) {
    FrostEngine *e = get_engine(handle);
    unsigned types[FROST_SLOTS], modes[FROST_SLOTS], i;
    if (!e) return 0;
    for (i = 0; i < FROST_SLOTS; ++i) {
        types[i] = e->chain.slots[i].type;
        modes[i] = (types[i] == FROST_RV6) ? (unsigned)(e->chain.slots[i].target[3] + 0.5f) : FROST_LOAD_MODE_UNKNOWN;
    }
    return (int)frost_load_estimate_modes(types, modes);
}

FROST_EXPORT int frost_wasm_get_fault_count(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->chain.faults : 0;
}

FROST_EXPORT int frost_wasm_get_nonfinite_count(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->nonfinite_count : 0;
}

FROST_EXPORT int frost_wasm_get_side_route_ok(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->side_route_ok : 0;
}

FROST_EXPORT int frost_wasm_get_side_used(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? (int)e->side_used_last : 0;
}

FROST_EXPORT int frost_wasm_get_last_error(int handle) {
    FrostEngine *e = get_engine(handle);
    return e ? e->last_error : FROST_ERR_INVALID_HANDLE;
}
