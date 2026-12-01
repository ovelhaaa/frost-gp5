# 01 — Architecture Audit: Frost DSP Core for WebAssembly

## 1. Reference Firmware & Repository State

- **Upstream Repository**: `https://github.com/freelender/frost-gp5`
- **Firmware Version (`firmware/version.h`)**: `0.1.1` (`FROST_VERSION "0.1.1"`, `CMakeLists.txt` `project(Frost VERSION 0.1.1 LANGUAGES C)`)
- **Git Commit Reference**: Working tree imported without `.git` metadata directory (snapshot corresponding to Frost `0.1.1` with beta.14 stereo/SL-100/PING/CALI-EQ, beta.15 splicing pitch shifters, and `effects/drives2` SD-1/MT-2/HM-2/FZ-2 — 66 registered DSP effects, IDs `0..65`).
- **License Preservation**: Original project `LICENSE` and `THIRD_PARTY_NOTICES.md` remain intact at repository root.

---

## 2. Core DSP Architecture Summary

### 2.1 Build System (`CMakeLists.txt`)
The root `CMakeLists.txt` cleanly separates pure portable C99 DSP from hardware firmware:
- **`frost_dsp` (STATIC, C99)**: 41 C translation units:
  - Engine: `engine/chain.c`, `engine/preset.c`, `engine/effect.c`
  - Shared DSP primitives: `effects/common/frost_dsp.c`
  - Effect modules (37 `.c` files): `gain`, `noise_gate`, `eq`, `cabinet_ir/ir.c`, `overdrive`, `delay`, `modulation`, `chorus`, `flanger`, `reverb/reverb.c`, `reverb/reverb16.c`, `drives`, `dynamics`, `modulators`, `octave`, `drop_tune`, `delays`, `reverbs/reverbs.c`, `reverbs/reverbs16.c`, `ns1x`, `multiband`, `highpass`, `lowpass`, `autowah`, `treble_boost`, `extras`, `cali_eq`, `pingpong`, `sl100`, `drives2`, `foxx`, `tape`, `vintage_fuzz`, `acoustic`, `amp_heads`, `fcm/fcm_effect.c`, `fcm/fcm_transfer.c`.
  - Additional standalone portable DSP module (included by `firmware/dsp/firmware.h`): `effects/tuner/tuner.c` (two-pass YIN chromatic tuner, zero heap).
- **`frost_control` (STATIC, C99)**: Wire protocol libraries (`firmware/protocol/slots.c`, `preset_transfer.c`, `preset_read.c`, `policy.c`).
- **Compiler Flags**: `-std=c99 -Wall -Wextra -Werror -ffp-contract=off` (strict IEEE-754 floating-point contraction disabled so host and ARM Cortex-M4F agree numerically).

### 2.2 Sample Rate, Block Size & Audio Formats
- **Native Sample Rate**: Fixed **`44100.0f` Hz** (`FROST_FS` in `effects/common/frost_dsp.h`, validated in `engine/preset.c` `p->sample_rate != 44100u`). All filter coefficients, LFO rates, delay buffers, pitch shift windows, and IR convolutions assume 44,100 Hz.
- **Native Hardware Block Size**: **`64` samples** (`GP5_BLOCK = 64`, `FROST_SIDE_BLOCK = 64u`, `FROST_IR_FFT_BLOCK = 64u`, `FCMI_BLOCK = 64u`, `FROST_TAIL_BLOCK = 64u`, `FROST_IR_BLOCK_MAX = 64u`).
- **Audio Sample Format**: 32-bit IEEE float (`float`) normalized internally within `[-16.0f, +16.0f]` (`FROST_SIGNAL_LIMIT = 16.0f`). Non-finite or out-of-range samples trigger `frost_chain_guarded_fault`, resetting histories, silencing the block, and incrementing `chain.faults`.
- **Mono & Stereo Processing (`engine/stereo.h`, `engine/chain.c`)**:
  - The core chain processes a mono mid signal.
  - Stereo effects (currently `FROST_PINGPONG`, ID `60`) write the L/R difference signal into `frost_side[0..63]` via `frost_side_write(v)` when `frost_stereo_output == 1` and `frost_side_route_ok == 1`.
  - Output reconstruction: `L = mid + side`, `R = mid - side`.
  - **Stereo Fold Rule (`frost_side_route`)**: If any non-empty slot after a stereo block is NOT in `{DELAY, REVERB, MODULATION}` (e.g. an amp, drive, cab, pitch, or dynamics block follows it), `frost_side_route_ok` is set to `0` and the stereo block folds back to mono.

### 2.3 Signal Chain, Slots & Workspace Constraints (`engine/metadata.h`, `engine/chain.h`)
- **Slot Count**: `FROST_SLOT_COUNT = 6u` (`FROST_SLOTS = 6u`).
- **Routing**: Arbitrary slot permutation `order[6]` + `pre_count` boundary (`0..6`) for optional external `FrostAmpStage`.
- **Transitions**: Route/preset/policy changes execute a glitch-free 128-sample linear fade-out (`FROST_ROUTE_OUT`), commit/reset at silence, and 128-sample linear fade-in (`FROST_ROUTE_IN`).
- **Zero Dynamic Allocation**: All state and large delay/reverb/IR/modulation buffers are caller-owned structs bound at cold initialization:
  - `FROST_IR_WORKSPACES = 2u` (`FrostIR`, max `512` taps each; optional `FrostIRFFT` partitioned overlap-save 128-pt real FFT, 64-sample partitions, zero added latency).
  - `FROST_DELAY_WORKSPACES = 1u` (`FrostDelay`, 70.8 KB ring supporting 800 ms PCM16 or 500 ms float16).
  - `FROST_MOD_WORKSPACES = 2u` default (or `3u` when `FROST_IR_LINK` / `-DFROST_MOD_WORKSPACES=3u` is set, as on the GP-5 stage-5 firmware so `AMP + CE-2 + DROP` fit simultaneously). Shared by `CHORUS`, `FLANGER`, `CE2`, `MISTRESS`, `M117`, `VB2`, `POG`, `FCM`, `DROP`.
  - `FROST_REVERB_WORKSPACES = 1u` (`FrostReverb` float or `FrostReverb16` int16 when `FROST_REVERB_INT16` is defined).
- **Hardware Cycle Budget (`engine/load_budget.h`)**: Per-effect Cortex-M4F cycle maxima per 64-sample block (`FROST_LOAD_BASE_CYCLES = 20,000`, `FROST_LOAD_BUDGET_CYCLES = 250,000` out of `278,494` deadline cycles, plus per-mode costs for `FROST_RV6` SPACE reverb).

### 2.4 Effect Registry & Parameter Descriptors
- **DSP Table (`engine/effect.c`)**: `const FrostEffect frost_effects[66]` containing name, `parameter_count` (`<= 8`), `FrostParameter[]` (`minimum`, `maximum`, `initial`, `flags` including `FROST_PARAM_STEPPED`), state/workspace sizes, `reset`, and `sample`.
- **UI Control Catalog (`engine/control_catalog.h`, `engine/library.h`, `engine/human_controls.h`)**: Data-only shared header defining `frost_control_effects[66]` (short name, full title, unit, scaled integer min/max/step/initial/scale, discrete labels), `frost_category_names[9]`, `frost_picker_types`, `frost_control_hint()`, and exact invertible conversion functions `frost_control_to_dsp()` / `frost_control_from_dsp()`.
- **Existing JSON Exporter**: `tools/export_effects.c` + `tools/export_effects.py` exports `web/effects.json` directly from `engine/control_catalog.h`.

### 2.5 Amplifiers, Captures (FCM) & Cabinet IRs
- **Algorithmic Amp Heads (8 models)**:
  - 7 shared-kernel amp heads (`effects/amp_heads/amp_heads.c`): `US-DLX` (45), `US-DBL` (46), `CHIME` (47), `JAZZ` (48), `UK-800` (49), `CALI` (50), `BROWN` (51).
  - 1 dedicated 3-channel high-gain lead head (`effects/sl100/sl100.c`): `SL-100` (61).
- **Frost Capture Model — FCM (`effects/fcm/`, ID `33`)**:
  - SnapTone-class neural-capture approximation: 2-stage asymmetric exponential saturation with 2x 20-tap oversampling + pre/mid/post IIR biquad cascades (up to 4 SOS each) + envelope bias + 3-band post-tone stack.
  - Binary format: `FrostFcmRecord` = **400 bytes** (`name[16]` + `FcmiModel` 380 B + zlib `crc32` 4 B).
  - Built-in default capture: `frost_fcm_default_model` (`effects/fcm/fcm_default_model.h`, MIT-licensed NAM Core example converted).
  - Existing browser `.nam` (NAM A2 / WaveNet / LSTM) -> `.fcm` converter already exists in `web/converter/`!
  - Important factual note: Frost does **not** run raw arbitrary `.nam` neural networks directly inside the DSP; `.nam` captures must be converted/fitted to the 400-byte `.fcm` format (which is an approximation of the source capture).
- **Cabinet IR (`effects/cabinet_ir/ir.c`, ID `3`)**:
  - Up to `512` taps at `44.1 kHz`, L1 coefficient sum `<= 8.0f`, individual taps `[-8.0f, +8.0f]`, with built-in 12 dB/oct `LOW CUT` (20..400 Hz) and `HIGH CUT` (1000..19999 Hz) filters (`frost_ir_cut_block`).
  - Supports both direct-form FIR and zero-latency uniform-partitioned overlap-save FFT convolution (`FrostIRFFT`, 64-sample partitions, 128-pt real FFT; `FROST_IR_FFT_PARTS = 8` covers all 512 taps).
  - Existing browser WAV -> 512-tap 44.1 kHz normalized IR converter exists in `web/ir.js` (ported from `tools/cab_ir.py`).
  - Built-in diagnostic FIR exists in `tests/fixtures/diagnostic_ir.h` (synthetic diagnostic FIR, not a commercial cabinet capture).

### 2.6 Presets (`engine/preset.h`, `engine/preset.c`, `presets/factory.json`)
- Native `FrostPreset` struct supports Version 1 (legacy 9 effects, 3 params) and Version 2 (all 66 effects, 8 params/slot, order, enabled, bypass policy, up to 2 embedded 512-tap IRs, `sample_rate = 44100`).
- `presets/factory.json` contains curated factory presets (Acoustic, Deluxe Clean, Twin Sparkle, etc.) referencing stable numeric effect IDs and human parameter names.

---

## 3. WASM Compatibility & Hardware Dependency Analysis

| Component | Location | WASM Status | Notes / Adapter Needed |
|---|---|---|---|
| Core DSP Engine (`chain.c`, `effect.c`, `preset.c`) | `engine/` | **Direct Compile** | 100% portable C99. Hardware placement macros (`FROST_HOT`, `FROST_AUDIO_RAM`, `FROST_OVL`, etc. in `hot_code.h`) automatically expand to empty when `__arm__`/`GP5_FIRMWARE` are undefined. |
| All 66 DSP Effects | `effects/*/*.c` | **Direct Compile** | Zero ARM assembly when `__arm__` is undefined (`frost_half_store_inl`/`frost_half_load_inl` have portable integer IEEE-754 paths). Zero `libm` dependency inside per-sample loops (`frost_dsp.c` uses deterministic polynomial/rational math). |
| Chromatic Tuner | `effects/tuner/tuner.c` | **Direct Compile** | Pure C99 YIN pitch detector; caller-owned float buffer. |
| Global 3-Band EQ | `firmware/dsp/global_eq.h` | **Adapter** | Uses a static global `frost_global_eq` in header; wrapped per-instance inside WASM engine handle. |
| Global DSP State (`frost_side`, `frost_ir_bypass`, `frost_fcm_rx`) | `engine/effect.c`, `effects/fcm/fcm_effect.c` | **Adapter (Context Switch)** | Original DSP uses process-global variables for stereo side-channel, IR bypass, and FCM received record. The WASM C API saves/restores these per `FrostEngine` handle so two independent instances (A/B) coexist without mutating any original DSP source files. |
| GP-5 Peripherals (ADC/DAC DMA, UART, MIDI USB, Flash Overlays, DWT Cycle Counter, Controller IR Link) | `firmware/controller/`, `firmware/dsp/firmware.h`, `link_rx/tx`, `ir_link.h` | **GP-5 Hardware Only (Excluded)** | Not needed in browser. Replaced by Web Audio `AudioWorklet` transport and WASM C API. |
| Existing Frost Studio Web App | `web/` | **Preserved Separately** | WebMIDI hardware editor in `web/` left untouched to prevent regressions. Reusable pure-JS utilities (`web/ir.js`, `web/converter/`) can be leveraged for WAV IR and `.nam` -> `.fcm` import. |
| Existing WASM Infrastructure | Repository-wide | **None Present** | No prior Emscripten/WASM target existed in the repository. Created fresh under `wasm/` and `web-lab/`. |

---

## 4. Key Architectural Decisions for Frost DSP Lab

1. **Zero Modification to Original DSP**: `engine/*.c`, `effects/*/*.c`, `CMakeLists.txt`, and `firmware/` remain untouched. All WASM bindings and multi-instance context adapters live in `wasm/`.
2. **Exact 64-Sample Internal Framing**: The `AudioWorkletProcessor` adapts any browser quantum (typically 128 frames) and any browser sample rate (e.g. 48 kHz -> 44.1 kHz via windowed-sinc / polyphase resampling) into exact **64-sample 44.1 kHz blocks** before calling `frost_wasm_process()`, guaranteeing exact FFT IR, stereo side-channel, and tail behavior.
3. **Full 66-Effect Catalog + Hardware Compatibility Mode**: Compiled with `-DFROST_MOD_WORKSPACES=3u` and `-DFROST_IR_FFT_PARTS=8u` (matching stage-5 GP-5 capabilities: 3 modulation workspaces, 512-tap zero-latency FFT IR) and `-ffp-contract=off` (no `-ffast-math`).
4. **Dual-Engine A/B Support**: Explicit opaque handles (`FrostEngine*`) allow two completely independent Frost DSP engines (A and B) to live simultaneously inside a single WASM linear memory space with fixed pre-allocated memory (`ALLOW_MEMORY_GROWTH=0`).
5. **Single Source of Truth for Effect Metadata**: Effect descriptors, ranges, hints, categories, workspace classes, and GP-5 cycle estimates are queried directly from the compiled C headers (`engine/control_catalog.h`, `engine/metadata.h`, `engine/load_budget.h`) via exported WASM introspection functions and build-time JSON generation.
