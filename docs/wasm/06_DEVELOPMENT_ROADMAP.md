# 06 — Development Roadmap

## Completed Foundations (v0.1.1-lab + M1)
- Unmodified C99 Frost DSP compiled to zero-import standalone WebAssembly (`frost_dsp.wasm`, 173 KB, API v2) with multi-instance handle isolation and binary SHA-256/API compatibility verification.
- 76/76 bit-exact Native C99 vs WASM parity suite across all 66 effects, chains, stereo routing, 512-tap FFT IR, and FCM captures.
- **M1 — Preset Integrity & DSP State Synchronization** (`docs/wasm/M1_PRESET_INTEGRITY_AND_DSP_SYNC.md`): official `frost-factory-presets` v2 parser (20/20 factory presets, 80/80 blocks), deterministic parameter domain scaling without heuristics, centralized GP-5 rig validator, transactional `FrostPreset` staging & transition-safe queues, UI ↔ AudioWorklet ↔ WASM revision confirmation with live DSP introspection/drift diagnostics, strict IR validation, IndexedDB v2 session migration, and unified online/offline WASM execution.
- Real-time `AudioWorkletProcessor` with dual A/B engine handles, windowed-sinc sample-rate adapter, 64-sample framing, signal generator, live metering, FFT spectrum, Frost chromatic tuner, and WAV recording.
- Offline reference WASM WAV renderer, WAV→512-tap IR converter with diagnostics, 400-byte `.fcm` loader, IndexedDB persistence, and Frost factory presets.

## Planned Next Phases

### Phase A — Integrated Browser `.nam` → `.fcm` Converter Worker
- Wrap Frost's existing pure-JS `.nam` fitter (`web/converter/`) in a dedicated Web Worker inside `web-lab/` so users can drop `.nam` files directly into the FCM panel, view fit ESR/residual metrics, and store the resulting 400-byte `.fcm` directly into IndexedDB.

### Phase B — Bidirectional Valeton GP-5 Hardware Sync (WebMIDI)
- Bridge Frost DSP Lab presets directly with the existing WebMIDI protocol in `web/` so tones auditioned and level-matched in the browser WASM lab can be pushed straight to a connected Valeton GP-5 running Frost firmware.

### Phase C — Optional Extended Lab Mode (Non-GP-5-Constrained)
- Add an explicit opt-in **Extended Mode** build flag (`FROST_SLOTS=10`, expanded workspace pools) clearly separated from **GP-5 Hardware Compatibility Mode**, for research and sound-design experiments beyond pedal SRAM limits.

### Phase D — Advanced Audio Measurement Tools
- Add live impulse-response deconvolution sweep measurement (measured transfer function overlay alongside theoretical parameter models) and LUFS integrated loudness matching in addition to RMS matching.
