/*
 * Frost DSP Lab — Native C99 Reference Parity Runner
 *
 * Executes deterministic audio test cases against the exact same frost_wasm_api.c
 * and Frost C99 DSP core compiled natively with gcc (-ffp-contract=off),
 * writing raw binary IEEE-754 float32 stereo outputs for sample-by-sample
 * comparison against the Emscripten WebAssembly build.
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "frost_wasm_api.h"
#include "engine/metadata.h"

#define TEST_FRAMES 4096

static uint32_t g_rng = 0x12345678u;
static float next_noise(void) {
    uint32_t x = g_rng;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    g_rng = x;
    return ((float)(x & 0xFFFFu) / 32768.0f - 1.0f) * 0.25f;
}

static void fill_signal(int sig_type, float *buf, int n) {
    int i;
    g_rng = 0x12345678u;
    for (i = 0; i < n; ++i) {
        double t = (double)i / 44100.0;
        switch (sig_type) {
            case 0: /* Impulse */
                buf[i] = (i == 64) ? 0.5f : 0.0f;
                break;
            case 1: /* 440 Hz sine */
                buf[i] = (float)(0.25 * sin(2.0 * 3.14159265358979323846 * 440.0 * t));
                break;
            case 2: /* Multitone (guitar chord-like fundamentals) */
                buf[i] = (float)(0.10 * sin(2.0 * 3.14159265358979323846 * 110.0 * t)
                               + 0.08 * sin(2.0 * 3.14159265358979323846 * 220.0 * t)
                               + 0.07 * sin(2.0 * 3.14159265358979323846 * 329.63 * t)
                               + 0.05 * sin(2.0 * 3.14159265358979323846 * 440.0 * t)
                               + 0.04 * sin(2.0 * 3.14159265358979323846 * 1318.5 * t));
                break;
            case 3: /* Log sweep 60 Hz -> 8000 Hz */
                {
                    double dur = (double)n / 44100.0;
                    double k = log(8000.0 / 60.0) / dur;
                    double phase = 2.0 * 3.14159265358979323846 * 60.0 * (exp(k * t) - 1.0) / k;
                    buf[i] = (float)(0.22 * sin(phase));
                }
                break;
            case 4: /* Deterministic white noise */
            default:
                buf[i] = next_noise();
                break;
        }
    }
}

static void run_process(int h, const float *in_sig, float *out_l, float *out_r, int total, int block_size) {
    float *il = frost_wasm_get_input_l_ptr(h);
    float *ir = frost_wasm_get_input_r_ptr(h);
    float *ol = frost_wasm_get_output_l_ptr(h);
    float *or_ = frost_wasm_get_output_r_ptr(h);
    int off = 0;
    while (off < total) {
        int n = total - off;
        if (n > block_size) n = block_size;
        memcpy(il, in_sig + off, (size_t)n * sizeof(float));
        memcpy(ir, in_sig + off, (size_t)n * sizeof(float));
        frost_wasm_process(h, n, 0);
        memcpy(out_l + off, ol, (size_t)n * sizeof(float));
        memcpy(out_r + off, or_, (size_t)n * sizeof(float));
        off += n;
    }
}

static void write_case(FILE *f, const char *name, const float *l, const float *r, int n, int faults, int side_used) {
    uint32_t name_len = (uint32_t)strlen(name);
    uint32_t frames = (uint32_t)n;
    int32_t meta[2] = { faults, side_used };
    fwrite(&name_len, 4, 1, f);
    fwrite(name, 1, name_len, f);
    fwrite(&frames, 4, 1, f);
    fwrite(meta, 4, 2, f);
    fwrite(l, sizeof(float), (size_t)n, f);
    fwrite(r, sizeof(float), (size_t)n, f);
}

int main(int argc, char **argv) {
    const char *out_path = argc > 1 ? argv[1] : "build/parity_native.bin";
    FILE *f = fopen(out_path, "wb");
    float sig_impulse[TEST_FRAMES], sig_sine[TEST_FRAMES], sig_multi[TEST_FRAMES], sig_sweep[TEST_FRAMES], sig_noise[TEST_FRAMES];
    float out_l[TEST_FRAMES], out_r[TEST_FRAMES];
    int e, h;
    char name[64];

    if (!f) { fprintf(stderr, "Cannot open %s\n", out_path); return 1; }

    fill_signal(0, sig_impulse, TEST_FRAMES);
    fill_signal(1, sig_sine, TEST_FRAMES);
    fill_signal(2, sig_multi, TEST_FRAMES);
    fill_signal(3, sig_sweep, TEST_FRAMES);
    fill_signal(4, sig_noise, TEST_FRAMES);

    /* 1. All 66 individual effects on multitone signal (block=64) */
    for (e = 0; e < FROST_EFFECTS; ++e) {
        h = frost_wasm_create_engine();
        frost_wasm_configure_cold(h, e, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
        frost_wasm_set_slot_enabled(h, 0, 1);
        if (e == FROST_IR) {
            frost_wasm_load_diagnostic_ir(h, 0, 512);
        }
        run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 64);
        snprintf(name, sizeof(name), "effect_%02d", e);
        write_case(f, name, out_l, out_r, TEST_FRAMES,
                   frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
        frost_wasm_destroy_engine(h);
    }

    /* 2. Signal suite on representative effects (impulse, sine, sweep, noise) */
    {
        const float *sigs[4] = { sig_impulse, sig_sine, sig_sweep, sig_noise };
        const char *snames[4] = { "sig_impulse_ir512", "sig_sine_sl100", "sig_sweep_calieq", "sig_noise_rv6" };
        const int effs[4] = { FROST_IR, FROST_SL100, FROST_CALI_EQ, FROST_RV6 };
        int k;
        for (k = 0; k < 4; ++k) {
            h = frost_wasm_create_engine();
            frost_wasm_configure_cold(h, effs[k], FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
            frost_wasm_set_slot_enabled(h, 0, 1);
            if (effs[k] == FROST_IR) frost_wasm_load_diagnostic_ir(h, 0, 512);
            run_process(h, sigs[k], out_l, out_r, TEST_FRAMES, 64);
            write_case(f, snames[k], out_l, out_r, TEST_FRAMES,
                       frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
            frost_wasm_destroy_engine(h);
        }
    }

    /* 3. Multi-effect Chain A: Clean Deluxe + IR + Spring Reverb */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_DYNACOMP, FROST_DELUXE, FROST_IR, FROST_SPRING, FROST_EMPTY, FROST_EMPTY);
    frost_wasm_set_slot_enabled(h, 0, 1);
    frost_wasm_set_slot_enabled(h, 1, 1);
    frost_wasm_set_slot_enabled(h, 2, 1);
    frost_wasm_set_slot_enabled(h, 3, 1);
    frost_wasm_load_diagnostic_ir(h, 2, 512);
    run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 64);
    write_case(f, "chain_clean_deluxe", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    /* 4. Multi-effect Chain B (Stereo): NS1X -> TS -> SL100 -> IR -> PingPong -> RV6 */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_NS1X, FROST_TS, FROST_SL100, FROST_IR, FROST_PINGPONG, FROST_RV6);
    for (e = 0; e < 6; ++e) frost_wasm_set_slot_enabled(h, e, 1);
    frost_wasm_load_diagnostic_ir(h, 3, 512);
    frost_wasm_set_stereo_output(h, 1);
    run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 64);
    write_case(f, "chain_highgain_stereo", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    /* 5. Stereo fold rule: PingPong BEFORE SL100 -> must fold to mono (L==R) */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_PINGPONG, FROST_SL100, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
    frost_wasm_set_slot_enabled(h, 0, 1);
    frost_wasm_set_slot_enabled(h, 1, 1);
    frost_wasm_set_stereo_output(h, 1);
    run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 64);
    write_case(f, "stereo_fold_rule", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    /* 6. Parameter change mid-stream + bypass toggle + reset */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_OVERDRIVE, FROST_DELAY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
    frost_wasm_set_slot_enabled(h, 0, 1);
    frost_wasm_set_slot_enabled(h, 1, 1);
    {
        float *il = frost_wasm_get_input_l_ptr(h);
        float *ir = frost_wasm_get_input_r_ptr(h);
        float *ol = frost_wasm_get_output_l_ptr(h);
        float *or_ = frost_wasm_get_output_r_ptr(h);
        int off = 0;
        while (off < TEST_FRAMES) {
            if (off == 1024) frost_wasm_set_control_value(h, 0, 0, 90);
            if (off == 2048) frost_wasm_set_bypass(h, 1);
            if (off == 2560) { frost_wasm_set_bypass(h, 0); frost_wasm_reset(h); }
            memcpy(il, sig_multi + off, 64 * sizeof(float));
            memcpy(ir, sig_multi + off, 64 * sizeof(float));
            frost_wasm_process(h, 64, 0);
            memcpy(out_l + off, ol, 64 * sizeof(float));
            memcpy(out_r + off, or_, 64 * sizeof(float));
            off += 64;
        }
    }
    write_case(f, "param_bypass_reset", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    /* 7. Block size invariance (block=128 vs block=64) */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_JCM800, FROST_IR, FROST_CE2, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
    frost_wasm_set_slot_enabled(h, 0, 1);
    frost_wasm_set_slot_enabled(h, 1, 1);
    frost_wasm_set_slot_enabled(h, 2, 1);
    frost_wasm_load_diagnostic_ir(h, 1, 512);
    run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 128);
    write_case(f, "block_size_128", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    /* 8. FCM Capture (built-in MIT default model) */
    h = frost_wasm_create_engine();
    frost_wasm_configure_cold(h, FROST_FCM, FROST_IR, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY, FROST_EMPTY);
    frost_wasm_set_slot_enabled(h, 0, 1);
    frost_wasm_set_slot_enabled(h, 1, 1);
    frost_wasm_load_diagnostic_ir(h, 1, 512);
    run_process(h, sig_multi, out_l, out_r, TEST_FRAMES, 64);
    write_case(f, "fcm_default_with_ir", out_l, out_r, TEST_FRAMES,
               frost_wasm_get_fault_count(h), frost_wasm_get_side_used(h));
    frost_wasm_destroy_engine(h);

    fclose(f);
    printf("[Parity Native] Wrote all reference vectors to %s\n", out_path);
    return 0;
}
