# M1 — Preset Integrity & DSP State Synchronization

**Repository**: `ovelhaaa/frost-gp5` (`wasm/` + `web-lab/`)  
**Firmware / DSP Core**: Frost `v0.1.1` (unmodified upstream C99 core)  
**WASM Binding API**: `FROST_WASM_API_VERSION = 2` (`catalogSchemaVersion = 2`)  
**WASM Artifact**: `web-lab/public/wasm/frost_dsp.wasm` (`173,476` bytes, SHA-256 `d6e09cf30333e28dd9c4cdc049d420110bf720c9020594b98461810581b6c36e`)  

---

## 1. Executive Summary & Root Causes Fixed

Milestone M1 resolves structural integration defects between the Frost Web Lab frontend (`web-lab/`), the real-time `AudioWorklet`, and the C99 WebAssembly bindings (`wasm/bindings/`) while keeping all upstream Frost DSP sources (`engine/`, `effects/`, `firmware/`, `CMakeLists.txt`, `presets/factory.json`, `web/`) completely untouched and preserving 76/76 bit-exact Native-vs-WASM numerical parity.

| Area | Pre-M1 Defect | Structural M1 Fix |
|---|---|---|
| **M1.1 Factory Preset Parser** | `loadFactoryPresets()` read `p.slots` instead of official `p.chain`, silently returning 20 empty chains and dropping all 80 effect blocks. | Added strict `frost-factory-presets` v2 parser in `web-lab/src/presets/schema.ts` reading `chain`, preserving order, resolving official integer effect IDs, filling remaining slots with `FROST_EMPTY`, defaulting only omitted parameters, and rejecting invalid schemas instead of emitting empty rigs. `wasm/scripts/build_wasm.sh` automatically synchronizes `/presets/factory.json` → `/web-lab/public/presets/factory.json`. |
| **M1.2 Parameter Domains & Scaling** | Magnitude heuristic (`Math.abs(val) <= max / scale`) mis-scaled small integer values in EQ bands, LFO rates, and decibel controls. | Eliminated heuristics completely. Official `presets/factory.json` stores integer control-domain values matching `engine/control_catalog.h`. Centralized deterministic `controlToPhysical()`, `physicalToControl()`, `snapControlValue()`, `controlDecimalPlaces()` (fixing 2-decimal display for `scale >= 100`), and `formatControlValue()`. Nonlinear DSP conversion remains exclusively in C (`frost_control_to_dsp`). |
| **M1.3 Centralized Validation** | Duplicate ad-hoc checks across UI, DB, and audio layers allowed silent failures and inconsistent slot/workspace rules. | Created single-source `validateRig()` in `web-lab/src/presets/validator.ts` enforcing 6 slots, permutation order, `preCount` bounds, exact GP-5 Stage-5 workspace limits (2 IR, 1 Delay, 3 Mod/Pitch/FCM, 1 Reverb), and explicit fatal errors vs non-fatal warnings (including missing custom IR references without silent fallback). |
| **M1.4 Transition-Safe Edits & Atomic Commits** | Structural mutations triggered `frost_chain_request_route()` while individual parameter/IR edits targeted `active` slots or dropped silently during the 256-sample crossfade. | Added WASM API v2 transactional staging built directly on Frost's native `FrostPreset` + `frost_chain_request_preset()` (`stage_reset/slot/order/control/ir/diagnostic_ir`, `commit_staged(h, rev, cold)`), plus type-tagged pending parameter/IR queues for individual edits during active transitions. |
| **M1.5 UI ↔ AudioWorklet ↔ WASM Sync** | UI optimistically mutated React state and displayed "Preset Loaded" before the worklet or WASM applied or confirmed the rig. | Implemented revision-tracked transactional protocol (`applyRigTx` → `txResult` with `appliedRevision`, `pendingRevision`, `dspActual`, `inTransition`, `loadedIrCount`, `lastError`, `rejectedOps`). UI displays real sync state (`LOCAL`, `APPLYING #N`, `DSP SYNCED #N`, `DSP REJECTED`, `DRIFT`), compares UI vs DSP introspection via `computeRigDrift()`, and surfaces a live **DSP Sync & Diagnostics** panel. |
| **M1.6 IR Loading & Validation** | Unvalidated taps/NaNs/L1 norm could fail silently; missing custom IRs could silently degrade; built-in diagnostic IR was ambiguous. | Added strict WASM IR validation (slot must be `FROST_IR`, taps in `1..512`, finite samples, L1 norm `<= 8.0`, max 2 IR slots), transition-safe IR queueing, explicit missing-custom-IR warning banner in `EffectEditorPanel` with zero silent substitution, and clear labeling of `frost_test_ir` as `Frost Diagnostic FIR (512t synthetic, not a cab capture)`. |
| **M1.7 Individual Ops, Dry Edit Target & Session Migration** | `DRY` mode could ambiguously edit Engine A/B; pre-M1 IndexedDB sessions persisted broken empty factory rigs; `activePresetId` was shared between A and B. | Separated `activePresetIdA` and `activePresetIdB`, added explicit `dryEditTarget` (`MONITOR DRY · EDITING A/B`), upgraded IndexedDB session schema to `v2`, and implemented pure `migrateSessionState()` to transparently recover pre-M1 empty-factory sessions while preserving custom rigs and legitimate empty rigs. |
| **M1.8 Online/Offline Consistency** | `wasmOffline.ts` duplicated rig setup and risked diverging from live AudioWorklet application. | Unified `wasmOffline.ts` on the same v2 staged `commit_staged(..., cold=1)` transactional API with zero external limiter, matching live DSP state deterministically. |
| **M1.9 WASM Binary Identity & Compatibility** | Stale or mismatched `.wasm` binaries could instantiate without version checks or clear diagnostics. | Exported `frost_wasm_get_api_version()`, `frost_wasm_get_dsp_version_ptr/len()`, generated `frost_dsp.meta.json` (SHA-256, byte length, API version, firmware version) and embedded `frostWasmBytes.ts`, and validated every loaded binary via `verifyWasmBinaryCompatibility()`. |

---

## 2. Parameter Domain Architecture & Scaled Parameter Audit (M1.2)

Frost uses three strictly separated parameter domains:

1. **Control Integer Domain** (`int16_t`, stored in `presets/factory.json`, `FrostPreset`, MIDI, and `web-lab` state): e.g., `-25` for `EQ-7 6.4K`, `210` for `TREM RATE`.
2. **Physical Display Domain** (UI rendering only): `controlToPhysical(intVal, scale) = intVal / scale` with `controlDecimalPlaces(scale)` (`scale=1` → 0 decimals, `scale=10` → 1 decimal, `scale=100` → 2 decimals).
3. **Internal DSP Float Domain** (C99 core only): computed exclusively inside WASM via `frost_control_to_dsp(effect_id, param_idx, control_int)` and inverse `frost_control_from_dsp()`.

All **14** scaled parameters (`scale > 1`) present across the 20 official factory presets were audited directly against live WASM (`frost_wasm_control_to_dsp` / `frost_wasm_control_from_dsp`) in `wasm/tests/test_m1_factory_audio.mjs` and `web-lab/src/presets/presets.test.ts`:

| # | Preset | Effect | Param | `scale` | JSON Value | Control Int | UI Display | WASM DSP Float |
|---:|---|---|---|---:|---:|---:|---|---:|
| 10 | Vintage Trem | `TREM` | `RATE` | 100 | `210` | `210` | `2.10 Hz` | `2.1` |
| 13 | Brown Crunch | `PHASE` | `SPEED` | 100 | `42` | `42` | `0.42 Hz` | `0.42` |
| 14 | Modern Rhythm | `EQ-7` | `100` | 10 | `-20` | `-20` | `-2.0 dB` | `-2.0` |
| 14 | Modern Rhythm | `EQ-7` | `200` | 10 | `-10` | `-10` | `-1.0 dB` | `-1.0` |
| 14 | Modern Rhythm | `EQ-7` | `400` | 10 | `0` | `0` | `0.0 dB` | `0.0` |
| 14 | Modern Rhythm | `EQ-7` | `800` | 10 | `5` | `5` | `+0.5 dB` | `0.5` |
| 14 | Modern Rhythm | `EQ-7` | `1.6K` | 10 | `0` | `0` | `0.0 dB` | `0.0` |
| 14 | Modern Rhythm | `EQ-7` | `3.2K` | 10 | `-10` | `-10` | `-1.0 dB` | `-1.0` |
| 14 | Modern Rhythm | `EQ-7` | `6.4K` | 10 | `-25` | `-25` | `-2.5 dB` | `-2.5` |
| 14 | Modern Rhythm | `EQ-7` | `LEVEL` | 10 | `0` | `0` | `0.0 dB` | `0.0` |
| 16 | Singing Lead | `BOOST` | `GAIN` | 10 | `60` | `60` | `+6.0 dB` | `6.0` |
| 18 | Liquid Vibe | `VIBE` | `SPEED` | 100 | `110` | `110` | `1.10 Hz` | `1.1` |
| 19 | Funk Filter | `ENVWAH` | `RATE` | 100 | `100` | `100` | `1.00 Hz` | `1.0` |
| 20 | Ambient Bloom | `WARM` | `RATE` | 100 | `42` | `42` | `0.42 Hz` | `0.42` |

---

## 3. All 20 Factory Presets — Real WASM Audio Render Report

Executed via `node wasm/tests/test_m1_factory_audio.mjs` at `44,100 Hz`, `blockSize = 64`, `132,300` frames (`3.0 s`) per preset against `frost_dsp.wasm` (SHA-256 `d6e09cf30333e28dd9c4cdc049d420110bf720c9020594b98461810581b6c36e`). Source artifact: `docs/wasm/m1-test-report.json`.

- **Presets parsed & rendered**: `20 / 20`
- **Effect blocks loaded**: `80 / 80`
- **DSP faults / non-finite samples**: `0` / `0`
- **Unique output audio SHA-256 hashes**: `20 / 20`
- **Minimum pairwise RMS difference**: `0.013293` (`Twin Sparkle` vs `Funk Filter`)
- **Parameter-change audio audibility checks**:
  - `Deluxe Clean` → `US-DLX.GAIN = 90`: RMS diff `0.260210`
  - `Modern Rhythm` → `EQ-7.800 = 120 (+12.0 dB)`: RMS diff `0.129204`
  - `Vintage Trem` → `TREM.DEPTH = 100`: RMS diff `0.025734`

| # | Preset | Blocks | Signal Chain | IRs | Peak | Peak (dBFS) | RMS L/R | Dry Diff RMS | Faults | Output SHA-256 (16 hex) |
|---:|---|---:|---|---:|---:|---:|---:|---:|---:|---|
| 1 | Acoustic | 3 | `BLEND -> ACOUST -> SPACE` | 0 | `0.746752` | `-2.54` | `0.105130` | `0.059340` | 0 | `5e27b8fb217fc11e` |
| 2 | Deluxe Clean | 4 | `BLEND -> US-DLX -> IR -> SPRING` | 1 | `0.326305` | `-9.73` | `0.076744` | `0.073481` | 0 | `d2bcc36ef4c4b065` |
| 3 | Twin Sparkle | 3 | `US-DBL -> IR -> SPACE` | 1 | `0.187013` | `-14.56` | `0.037106` | `0.049726` | 0 | `4a166c339ac6ed69` |
| 4 | Jazz Club | 3 | `JAZZ -> IR -> SPACE` | 1 | `0.247667` | `-12.12` | `0.052795` | `0.064296` | 0 | `39d5af55eb857df6` |
| 5 | Nashville Snap | 5 | `SQUASH -> US-DLX -> IR -> BBD -> SPRING` | 1 | `0.252556` | `-11.95` | `0.059873` | `0.061780` | 0 | `1a6bab1ef5a263ec` |
| 6 | Brit Jangle | 4 | `BLEND -> CHIME -> IR -> SPACE` | 1 | `0.366879` | `-8.71` | `0.081338` | `0.080420` | 0 | `edd8a772430abbc3` |
| 7 | Edge of Chime | 4 | `HORSE -> CHIME -> IR -> TAPE` | 1 | `0.386672` | `-8.25` | `0.094999` | `0.092350` | 0 | `1eb53739eb887c81` |
| 8 | Blues Breakup | 4 | `BLUESY -> US-DLX -> IR -> SPRING` | 1 | `0.333260` | `-9.54` | `0.104777` | `0.104375` | 0 | `64f8197869744218` |
| 9 | Texas Drive | 4 | `SCREAM -> US-DLX -> IR -> SPRING` | 1 | `0.248937` | `-12.08` | `0.064744` | `0.063596` | 0 | `a103de9dd0a05a60` |
| 10 | Vintage Trem | 4 | `US-DLX -> IR -> TREM -> SPRING` | 1 | `0.254748` | `-11.88` | `0.047774` | `0.057980` | 0 | `e8563127330b89b3` |
| 11 | Classic Crunch | 3 | `UK-800 -> IR -> SPACE` | 1 | `0.358253` | `-8.92` | `0.108593` | `0.112404` | 0 | `767dd6c144344e0c` |
| 12 | Arena Rock | 4 | `UK-800 -> IR -> DIGI -> SPACE` | 1 | `0.301980` | `-10.40` | `0.091644` | `0.097494` | 0 | `e2a6d0ebf1ba2a0b` |
| 13 | Brown Crunch | 4 | `PHASE -> BROWN -> IR -> TAPE` | 1 | `0.305297` | `-10.31` | `0.078474` | `0.089116` | 0 | `4f70ab63ea139172` |
| 14 | Modern Rhythm | 4 | `NOISE -> CALI -> IR -> EQ-7` | 1 | `0.292458` | `-10.68` | `0.087596` | `0.092637` | 0 | `0cd2e7b9e617e721` |
| 15 | Tight Metal | 4 | `NOISEX -> SCREAM -> BROWN -> IR` | 1 | `0.241496` | `-12.34` | `0.071286` | `0.081024` | 0 | `8224da6223ddff25` |
| 16 | Singing Lead | 5 | `BOOST -> UK-800 -> IR -> DIGI -> SPACE` | 1 | `0.325910` | `-9.74` | `0.101590` | `0.105701` | 0 | `886bda88f5d175da` |
| 17 | Fuzz Sunset | 4 | `FACE -> US-DLX -> IR -> TAPE` | 1 | `0.253352` | `-11.93` | `0.086258` | `0.085827` | 0 | `1f821b0c4031b21c` |
| 18 | Liquid Vibe | 5 | `VIBE -> US-DLX -> IR -> DIGI -> SPACE` | 1 | `0.268657` | `-11.42` | `0.055193` | `0.068158` | 0 | `39e0e2b15dbfcf36` |
| 19 | Funk Filter | 4 | `BLEND -> ENVWAH -> JAZZ -> IR` | 1 | `0.171759` | `-15.30` | `0.036266` | `0.047014` | 0 | `2a5ab790d6dd1eca` |
| 20 | Ambient Bloom | 5 | `US-DBL -> IR -> WARM -> TAPE -> SPACE` | 1 | `0.136914` | `-17.27` | `0.033448` | `0.055482` | 0 | `0629de0a6e726619` |

---

## 4. Automated Verification Matrix

All suites below were executed directly against the compiled M1 codebase:

| Verification Suite | Command | Result |
|---|---|---|
| TypeScript Type Check | `npm run lint` | Passed (0 errors) |
| Production Bundle Build | `npm run build` | Passed (`dist/` built cleanly) |
| Preset Parser, Scaling, Validator, Migration & Compatibility Unit Tests | `npm run test:presets` | **7/7 passed** |
| WASM Dynamic Transitions, IR Validation, Fault Recovery & Dual-Engine Integration | `node --test wasm/tests/test_m1_integration.mjs` | **6/6 passed** |
| 20-Preset Real WASM Audio Render & 14-Param Audit | `node wasm/tests/test_m1_factory_audio.mjs` | **20/20 presets, 80/80 blocks, 20/20 unique hashes, 0 faults** |
| Native C99 vs WASM Numerical Parity | `npm run test:parity` | **76/76 bit-exact** (`worst maxAbs=0.000e+0`, `worst rmsErr=0.000e+0`) |
| Upstream Native CMake Build | `CC=clang cmake -S . -B build/native-check && cmake --build build/native-check` | **100% passed** (`libfrost_dsp.a`, `libfrost_control.a`) |
| Real Browser E2E Verification (Playwright Chromium, 1440×900) | Live interaction across Acoustic → Deluxe Clean → Start Audio (WASM AudioWorklet) → Modern Rhythm (`EQ-7 -2.0/-2.5 dB`) → Vintage Trem (`TREM 2.10 Hz → 2.40 Hz`) → Diagnostics (`v0.1.1 · API v2`, `CONFIRMED`, `0 diffs`) → `ENG B` / `DRY` (`MONITOR DRY · EDITING B`) → Reload IndexedDB persistence | **Passed (0 console errors, 0 page errors)** |
