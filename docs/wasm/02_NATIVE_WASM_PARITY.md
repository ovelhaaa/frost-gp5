# 02 — Native C99 vs WebAssembly Parity Report

## 1. Test Methodology

- **DSP Core**: Unmodified Frost `0.1.1` C99 sources (`engine/` + `effects/`, 42 translation units) wrapped by `wasm/bindings/frost_wasm_api.c`.
- **Native Reference Compiler**: `gcc -std=c99 -O2 -ffp-contract=off -DFROST_MOD_WORKSPACES=3u -DFROST_IR_FFT_PARTS=8u`
- **WebAssembly Compiler**: `emcc -std=c99 -O3 -ffp-contract=off -DFROST_MOD_WORKSPACES=3u -DFROST_IR_FFT_PARTS=8u -s STANDALONE_WASM=1 --no-entry`
- **WASM Binary Size**: 173,476 bytes (zero external runtime imports)
- **Test Duration per Case**: 4096 frames (92.88 ms at 44,100 Hz)
- **Pass Criteria**: Zero non-finite samples, identical guard fault counts, identical stereo side-channel flag, `maxAbs <= 1e-4`, `rmsErr <= 1e-5`.

## 2. Aggregate Equivalence Results

| Metric | Measured Value |
|---|---|
| Total Test Cases | 76 (all 66 individual effects + 10 system scenarios) |
| Passed | **76 / 76** |
| Failed | **0** |
| Bit-Exact Cases (`maxAbs == 0.0`) | **76 / 76** |
| Worst-Case Max Absolute Error | `0.000e+0` |
| Worst-Case RMS Error | `0.000e+0` |
| Minimum Pearson Correlation | `1.000000000` |

## 3. System, Chain, Stereo, IR & FCM Scenarios

| Scenario | Max Abs Error | RMS Error | Correlation | Gain Diff (dB) | Side Active | Faults | WASM 4096-fr Time | Status |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `sig_impulse_ir512` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 1.04 ms | PASS |
| `sig_sine_sl100` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 1.23 ms | PASS |
| `sig_sweep_calieq` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 0.32 ms | PASS |
| `sig_noise_rv6` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 0.37 ms | PASS |
| `chain_clean_deluxe` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 1.88 ms | PASS |
| `chain_highgain_stereo` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 1 | 0 | 5.64 ms | PASS |
| `stereo_fold_rule` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 0.97 ms | PASS |
| `param_bypass_reset` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 1.32 ms | PASS |
| `block_size_128` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 1.21 ms | PASS |
| `fcm_default_with_ir` | `0.00e+0` | `0.00e+0` | 1.00000000 | 0.000000 | 0 | 0 | 0.93 ms | PASS |

## 4. Per-Effect Parity Summary (All 66 Effects)

| ID | Short | Effect Name | Category | Max Abs Error | RMS Error | Correlation | Status |
|---:|---|---|---|---:|---:|---:|---|
| 0 | `GAIN` | INPUT GAIN | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 1 | `GATE` | NOISE GATE | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 2 | `EQ` | THREE BAND EQ | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 3 | `IR` | CABINET IR | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 4 | `DRIVE` | OVERDRIVE | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 5 | `DELAY` | MONO DELAY | DELAY | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 6 | `CHORUS` | MONO CHORUS | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 7 | `FLANGE` | MONO FLANGER | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 8 | `REVERB` | MONO REVERB | REVERB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 9 | `SCREAM` | SCREAMING MID OD | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 10 | `BLUESY` | BLUESY CRUNCH OD | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 11 | `HORSE` | GOLDEN HORSE OD | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 12 | `BREAK` | BRITISH BREAKUP OD | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 13 | `OBSESS` | OBSESSIVE DRIVE | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 14 | `ORANGE` | ORANGE BOX DIST | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 15 | `MOUSE` | MOUSE DISTORTION | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 16 | `PLUS` | PLUS DISTORTION | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 17 | `DIGI` | DIGITAL DELAY | DELAY | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 18 | `BBD` | BUCKET BRIGADE DELAY | DELAY | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 19 | `SPACE` | SPACE REVERB 5 MODES | REVERB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 20 | `SPRING` | TUBE SPRING REVERB | REVERB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 21 | `PHASE` | SCRIPT PHASER | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 22 | `WARM` | WARM BBD CHORUS | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 23 | `LADY` | ELECTRIC LADY FLANGE | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 24 | `JET` | JET FLANGER | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 25 | `VIBE` | PHOTOCELL VIBE | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 26 | `WARBLE` | WARBLE VIBRATO | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 27 | `TREM` | CLASSIC TREMOLO | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 28 | `OCTAVE` | POLYPHONIC OCTAVER | PITCH | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 29 | `SQUASH` | SQUASH COMP | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 30 | `BLEND` | BLEND COMP | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 31 | `EQ-7` | 7-BAND GRAPHIC EQ | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 32 | `NOISE` | NOISE SUPPRESSOR | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 33 | `NAM` | NAM FCM CAPTURE | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 34 | `DROP` | DROP TUNE | PITCH | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 35 | `NOISEX` | ADAPTIVE SUPPRESSOR | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 36 | `MB-CMP` | THREE BAND COMPRESSOR | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 37 | `HPF` | HIGH PASS FILTER | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 38 | `LPF` | LOW PASS FILTER | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 39 | `ENVWAH` | ENVELOPE AUTO WAH | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 40 | `RANGER` | TREBLE RANGER BOOST | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 41 | `FOXY` | FOXY FOOT PHASER | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 42 | `TAPE` | TAPE ECHO | DELAY | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 43 | `FACE` | ROUND FACE FUZZ | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 44 | `ACOUST` | ACOUSTIC SIMULATOR | UTILITY / CAB | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 45 | `US-DLX` | US DELUXE CLEAN | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 46 | `US-DBL` | US DOUBLE CLEAN | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 47 | `CHIME` | BRIT CHIME 30 | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 48 | `JAZZ` | JAZZ CLEAN 120 | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 49 | `UK-800` | BRIT 800 CRUNCH | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 50 | `CALI` | CALI HIGH GAIN | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 51 | `BROWN` | BROWN SOUND HIGH GAIN | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 52 | `ROTARY` | ROTARY SPEAKER | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 53 | `RING` | RING MODULATOR | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 54 | `CRUSH` | BIT CRUSHER | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 55 | `H-TREM` | HARMONIC TREMOLO | MODULATION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 56 | `BIG PI` | BIG PI FUZZ | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 57 | `BOOST` | CLEAN BOOST | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 58 | `SWELL` | VOLUME SWELL | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 59 | `CALIEQ` | CALI 5-BAND EQ | DYNAMICS / EQ | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 60 | `PING` | PING PONG DELAY | DELAY | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 61 | `SL-100` | SUPER LEAD 100 | AMP / CAPTURE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 62 | `YELLOW` | SUPER YELLOW OD | OVERDRIVE | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 63 | `MEGA` | MEGA METAL DIST | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 64 | `SAW` | SWEDISH SAW DIST | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |
| 65 | `BLAST` | BLAST FUZZ | DISTORTION | `0.00e+0` | `0.00e+0` | 1.00000000 | PASS |

## 5. Technical Note on Floating-Point Parity

Both native and WebAssembly targets are compiled with `-ffp-contract=off` and without `-ffast-math`. Frost's internal DSP primitives (`effects/common/frost_dsp.c`) use deterministic polynomial/rational math rather than host `libm` transcendental functions in per-sample loops, which explains the near-bit-exact parity across all 66 effects and multi-effect chains. Any tiny ULP-level differences (`~1e-7`) stem solely from compiler-selected SSE/WASM IEEE-754 instruction ordering in setup/biquad coefficients.
