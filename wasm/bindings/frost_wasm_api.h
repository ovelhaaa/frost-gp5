#ifndef FROST_WASM_API_H
#define FROST_WASM_API_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FROST_WASM_API_VERSION 2
#define FROST_WASM_MAX_ENGINES 4
#define FROST_WASM_MAX_BLOCK 512

/* Error codes returned by frost_wasm_get_last_error / frost_wasm_check_slot_admit */
enum {
    FROST_ERR_OK = 0,
    FROST_ERR_INVALID_HANDLE = 1,
    FROST_ERR_INVALID_SLOT = 2,
    FROST_ERR_INVALID_TYPE = 3,
    FROST_ERR_INVALID_PARAM = 4,
    FROST_ERR_INVALID_VALUE = 5,
    FROST_ERR_BUSY = 6,
    FROST_ERR_LIMIT_IR = 7,
    FROST_ERR_LIMIT_DELAY = 8,
    FROST_ERR_LIMIT_MOD = 9,
    FROST_ERR_LIMIT_REVERB = 10,
    FROST_ERR_INVALID_IR = 11,
    FROST_ERR_INVALID_FCM = 12,
    FROST_ERR_POOL_FULL = 13,
    FROST_ERR_DSP_BUDGET = 14,
    FROST_ERR_INVALID_ORDER = 15,
    FROST_ERR_INVALID_PRESET = 16,
    FROST_ERR_NOT_IR_SLOT = 17,
    FROST_ERR_STALE_REVISION = 18,
    FROST_ERR_INVALID_POLICY = 19
};

/* Core metadata & binary identity */
int frost_wasm_api_version(void);
int frost_wasm_get_native_sample_rate(void);
int frost_wasm_get_native_block_size(void);
int frost_wasm_get_slot_count(void);
int frost_wasm_get_effect_count(void);
int frost_wasm_get_engine_state_bytes(void);
int frost_wasm_get_chain_cycle_budget(void);
int frost_wasm_get_max_ir_workspaces(void);
int frost_wasm_get_max_delay_workspaces(void);
int frost_wasm_get_max_mod_workspaces(void);
int frost_wasm_get_max_reverb_workspaces(void);
const char *frost_wasm_get_dsp_version_ptr(void);
int frost_wasm_get_dsp_version_len(void);

/* Lifecycle */
int frost_wasm_create_engine(void);
void frost_wasm_destroy_engine(int handle);
int frost_wasm_prepare(int handle, int sample_rate, int max_block_size);
void frost_wasm_reset(int handle);
void frost_wasm_hard_reset(int handle);

/* Pre-allocated linear-memory IO buffers (zero allocation in audio callback) */
float *frost_wasm_get_input_l_ptr(int handle);
float *frost_wasm_get_input_r_ptr(int handle);
float *frost_wasm_get_output_l_ptr(int handle);
float *frost_wasm_get_output_r_ptr(int handle);
float *frost_wasm_get_ir_scratch_ptr(int handle);
uint8_t *frost_wasm_get_fcm_scratch_ptr(int handle);

/* Real-time audio processing (internal 64-sample Frost framing) */
int frost_wasm_process(int handle, int num_frames, int is_stereo_input);

/* Atomic transactional rig staging (commits via FrostPreset inside silent fade) */
int frost_wasm_stage_reset(int handle);
int frost_wasm_stage_slot(int handle, int slot, int effect_type, int enabled, int bypass_policy);
int frost_wasm_stage_order(int handle, int o0, int o1, int o2, int o3, int o4, int o5, int pre_count);
int frost_wasm_stage_control(int handle, int slot, int param, int knob_value);
int frost_wasm_stage_ir(int handle, int slot, int taps);
int frost_wasm_stage_diagnostic_ir(int handle, int slot, int taps);
int frost_wasm_commit_staged(int handle, uint32_t revision, int cold);
uint32_t frost_wasm_get_applied_revision(int handle);
uint32_t frost_wasm_get_pending_revision(int handle);

/* Chain & routing */
int frost_wasm_configure_cold(int handle, int t0, int t1, int t2, int t3, int t4, int t5);
int frost_wasm_set_slot_effect(int handle, int slot, int effect_type);
int frost_wasm_set_slot_enabled(int handle, int slot, int enabled);
int frost_wasm_move_slot(int handle, int from_pos, int to_pos);
int frost_wasm_set_route(int handle,
                         int t0, int t1, int t2, int t3, int t4, int t5,
                         int o0, int o1, int o2, int o3, int o4, int o5,
                         int pre_count);
int frost_wasm_set_bypass_policy(int handle, int slot, int policy);
int frost_wasm_get_slot_effect(int handle, int slot);
int frost_wasm_get_slot_enabled(int handle, int slot);
int frost_wasm_get_slot_order(int handle, int pos);
int frost_wasm_get_slot_bypass_policy(int handle, int slot);
int frost_wasm_get_pre_count(int handle);
int frost_wasm_get_transition_state(int handle);
int frost_wasm_check_slot_admit(int handle, int slot, int effect_type);

/* Parameters */
int frost_wasm_set_parameter(int handle, int slot, int param, float dsp_value);
float frost_wasm_get_parameter(int handle, int slot, int param);
int frost_wasm_set_control_value(int handle, int slot, int param, int knob_value);
int frost_wasm_get_control_value(int handle, int slot, int param);
float frost_wasm_control_to_dsp(int effect_type, int param, int knob_value);
int frost_wasm_control_from_dsp(int effect_type, int param, float dsp_value);

/* Global engine controls */
void frost_wasm_set_input_gain_db(int handle, float db);
void frost_wasm_set_output_gain_db(int handle, float db);
void frost_wasm_set_bpm(int handle, float bpm);
float frost_wasm_get_bpm(int handle);
void frost_wasm_set_bypass(int handle, int bypassed);
void frost_wasm_set_stereo_output(int handle, int stereo);
void frost_wasm_set_ir_bypass(int handle, int bypassed);
void frost_wasm_set_global_eq(int handle, int bass_db, int mid_db, int treble_db);

/* Built-in Frost chromatic tuner */
void frost_wasm_set_tuner_enabled(int handle, int enabled);
float frost_wasm_get_tuner_freq(int handle);
float frost_wasm_get_tuner_clarity(int handle);
uint32_t frost_wasm_get_tuner_seq(int handle);

/* IR & FCM assets */
int frost_wasm_load_ir(int handle, int slot, int taps);
int frost_wasm_load_diagnostic_ir(int handle, int slot, int taps);
int frost_wasm_get_slot_ir_taps(int handle, int slot);
int frost_wasm_get_loaded_ir_count(int handle);
int frost_wasm_load_fcm(int handle, int model_index);
int frost_wasm_clear_fcm(int handle, int model_index);
int frost_wasm_has_fcm(int handle, int model_index);

/* Effect catalog & resource introspection */
int frost_wasm_get_effect_param_count(int effect_type);
int frost_wasm_get_effect_workspace_class(int effect_type);
int frost_wasm_get_effect_category(int effect_type);
int frost_wasm_get_effect_is_stereo(int effect_type);
int frost_wasm_get_effect_cycle_cost(int effect_type);
int frost_wasm_get_chain_cycle_estimate(int handle);
int frost_wasm_get_fault_count(int handle);
int frost_wasm_get_nonfinite_count(int handle);
int frost_wasm_get_side_route_ok(int handle);
int frost_wasm_get_side_used(int handle);
int frost_wasm_get_last_error(int handle);

#ifdef __cplusplus
}
#endif

#endif
