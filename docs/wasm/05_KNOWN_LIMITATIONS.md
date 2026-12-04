# 05 — Known Limitations & Technical Boundaries

## 1. Fixed 44,100 Hz Native DSP Sample Rate
Frost's C99 DSP core (`FROST_FS = 44100.0f`) hardcodes filter coefficients, delay ring sizes, LFO rates, and IR sample spacing for **44,100 Hz**. When a host audio interface or browser `AudioContext` runs at another rate (commonly **48,000 Hz** on desktop/mobile OS mixers):
- Frost DSP Lab inserts an 8-tap Blackman-windowed sinc resampler at both the input (`hostRate → 44100`) and output (`44100 → hostRate`) inside the `AudioWorkletProcessor`.
- This preserves exact pitch, delay timing, filter cutoffs, and IR timbre, at the cost of a small additional adapter latency (reported live in Telemetry) and slight high-frequency roll-off near Nyquist compared to running the host OS device natively at 44.1 kHz.

## 2. Browser AudioWorklet & Live Input Latency
- Web Audio `AudioWorklet` processes in 128-frame quanta; Frost DSP runs in exact 64-sample blocks (`FROST_SIDE_BLOCK = 64`), requiring a 64-sample ring-buffer alignment stage (~1.45 ms at 44.1 kHz).
- Total round-trip live guitar latency depends on the host OS audio stack (CoreAudio on macOS typically achieves low latency; Windows WASAPI shared mode adds OS buffer overhead because browsers do not expose ASIO drivers directly).
- Even though `echoCancellation: false`, `autoGainControl: false`, and `noiseSuppression: false` are explicitly requested, some OS/browser combinations may override or omit `MediaStreamTrack.getSettings()` flags; actual reported track settings are shown transparently in the Live Input bar.

## 3. Hardware Compatibility Mode Constraints
By design, Frost DSP Lab faithfully enforces the exact Frost GP-5 Stage-5 chain architecture:
- Maximum **6 slots**
- Workspace pools: max **2 Cabinet IRs** (512 taps each), **1 Delay**, **3 Modulation/Pitch/FCM**, **1 Reverb**
- **Stereo Fold Rule**: Only `PING` (`FROST_PINGPONG`, ID 60) generates a stereo side-channel, and placing any non-Delay/Reverb/Modulation block after it folds stereo back to mono (indicated clearly in the Signal Chain Bar).
- GP-5 Cortex-M4F cycle estimates (`250,000` cycle budget) are displayed as hardware reference telemetry so patches built in the Lab remain portable to a physical Valeton GP-5; they do not represent desktop browser CPU utilization (which is measured separately as Host Block Avg/Peak ms).

## 4. FCM Captures vs Raw `.nam` Neural Networks
- Frost's `FCM` effect (ID 33) runs a deterministic 400-byte SnapTone-class parametric capture (`FcmiModel`: pre/mid/post biquad cascades + 2x oversampled asymmetric exponential saturation), **not** an arbitrary WaveNet/LSTM PyTorch `.nam` neural network.
- Frost DSP Lab supports loading local **400-byte `.fcm`** files (validated via Frost's exact CRC-32) alongside Frost's built-in MIT-licensed default capture. Converting raw `.nam` files to `.fcm` currently requires Frost's converter (`web/converter/` or CLI `tools/`), and the resulting `.fcm` is an approximation of the source capture.

## 5. Offline Rendering vs Live Monitoring Limiter
- The optional **Monitoring Safety Limiter** (`Lim` toggle in the Top Bar) operates strictly outside the Frost DSP core to protect user headphones/monitors during live experimentation.
- **Offline Reference Renders** (`Offline Render`) and the **Native-vs-WASM Parity Suite** never apply this external limiter so rendered WAVs reflect the unmodified Frost C99 DSP output. Both live AudioWorklet and offline renders use the same WASM API v2 staged transaction path.

## 6. Built-In Diagnostic IR (`frost_test_ir`) vs Real Cabinet Captures
- The built-in 512-tap FIR (`frost_test_ir`) bundled in `frost_wasm_api.c` is a **synthetic diagnostic bandpass/decay impulse** (`Frost Diagnostic FIR (512t synthetic, not a cab capture)`), intended to guarantee deterministic IR convolution verification out of the box when no user `.wav` cabinet IR has been imported yet.
- Presets referencing a missing user-imported custom IR (`customIrId`) are explicitly flagged in the Cabinet IR editor instead of silently substituting `frost_test_ir`. Import real 44.1 kHz guitar cabinet `.wav` IRs into the local IR library for authentic speaker cabinet voicing.
