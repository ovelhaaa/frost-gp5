/**
 * Frost DSP Lab — Main-Thread Audio Engine Controller
 *
 * Bridges React UI with the real-time AudioWorkletProcessor running frost_dsp.wasm:
 *  - AudioContext created/resumed strictly on explicit user gesture
 *  - Live Input (getUserMedia with AEC/AGC/NS explicitly disabled + settings verification)
 *  - Audio Player (local audio decode, play/pause/stop, loop + A-B loop region, seek, waveform)
 *  - Signal Generator controls (inside Worklet)
 *  - Dual-engine A/B synchronization, Dry/Wet comparison, Level Match, WAV Recording
 *  - Live AnalyserNode for true measured FFT spectrum display
 */
import type {
  AudioSafetyConfig,
  CompareMode,
  CustomFcmAsset,
  CustomIrAsset,
  EngineRigState,
  GeneratorConfig,
  LiveInputConfig,
  SourceMode,
  TelemetryData,
} from '../types/frost';
import { encodeStereoWav, type WavBitDepth } from './wavEncoder';
import { decodeFrostWasmBytes } from '../engine/frostWasmBytes';

function hasWasmMagic(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 8) return false;
  const b = new Uint8Array(buf, 0, 4);
  return b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;
}

export interface PlayerState {
  loaded: boolean;
  fileName: string;
  duration: number;
  sampleRate: number;
  channels: number;
  playing: boolean;
  position: number;
  loop: boolean;
  loopStart: number; // 0..1 normalized
  loopEnd: number;   // 0..1 normalized
  level: number;     // 0..2 linear
  peaks: number[];   // downsampled waveform preview (200 bins)
}

export interface EngineReadyInfo {
  apiVersion: number;
  nativeSampleRate: number;
  nativeBlockSize: number;
  hostSampleRate: number;
  resampled: boolean;
  engineStateBytes: number;
  wasmMemoryBytes: number;
  cycleBudget: number;
  latencySamples: number;
}

export class FrostAudioEngine {
  public ctx: AudioContext | null = null;
  public worklet: AudioWorkletNode | null = null;
  public analyser: AnalyserNode | null = null;
  public wasmBytes: ArrayBuffer | null = null;
  public readyInfo: EngineReadyInfo | null = null;

  private liveStream: MediaStream | null = null;
  private liveSource: MediaStreamAudioSourceNode | null = null;
  private playerBuffer: AudioBuffer | null = null;
  private playerSource: AudioBufferSourceNode | null = null;
  private playerGain: GainNode | null = null;
  private playerStartCtxTime = 0;
  private playerStartOffset = 0;

  private recChunksL: Float32Array[] = [];
  private recChunksR: Float32Array[] = [];
  private recResolve: ((blob: Blob | null) => void) | null = null;

  public onTelemetry?: (data: TelemetryData) => void;
  public onStatusChange?: (status: 'idle' | 'starting' | 'running' | 'suspended' | 'error', msg?: string) => void;
  public onEngineError?: (engine: 'A' | 'B', code: number) => void;
  public onPlayerUpdate?: (state: PlayerState) => void;

  public playerState: PlayerState = {
    loaded: false,
    fileName: '',
    duration: 0,
    sampleRate: 44100,
    channels: 2,
    playing: false,
    position: 0,
    loop: true,
    loopStart: 0,
    loopEnd: 1,
    level: 0.85,
    peaks: [],
  };

  private posTimer: number | null = null;

  public async preloadWasm(): Promise<ArrayBuffer> {
    if (this.wasmBytes && hasWasmMagic(this.wasmBytes)) return this.wasmBytes;
    try {
      const res = await fetch('./wasm/frost_dsp.wasm');
      if (res.ok) {
        const buf = await res.arrayBuffer();
        if (hasWasmMagic(buf)) {
          this.wasmBytes = buf;
          return this.wasmBytes;
        }
      }
    } catch {
      // Fall through to bundled Emscripten-compiled frost_dsp.wasm bytes
    }
    const embedded = decodeFrostWasmBytes();
    if (!hasWasmMagic(embedded)) {
      throw new Error('Bundled frost_dsp.wasm binary is corrupted (missing WASM magic header).');
    }
    this.wasmBytes = embedded;
    return this.wasmBytes;
  }

  public async start(
    rigA: EngineRigState,
    rigB: EngineRigState,
    customIrs: Map<string, CustomIrAsset>,
    customFcms: CustomFcmAsset[],
    safety: AudioSafetyConfig,
    sourceMode: SourceMode,
    genConfig: GeneratorConfig
  ): Promise<EngineReadyInfo> {
    if (this.ctx && this.worklet && this.readyInfo) {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }
      this.onStatusChange?.('running');
      return this.readyInfo;
    }

    this.onStatusChange?.('starting');
    try {
      const wasmBytes = await this.preloadWasm();

      // Request 44.1 kHz (Frost native rate); browser may honor or fall back to hardware rate (e.g., 48 kHz)
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({
        sampleRate: 44100,
        latencyHint: 'interactive',
      });
      this.ctx = ctx;

      await ctx.audioWorklet.addModule('./worklets/frost-processor.js');

      const worklet = new AudioWorkletNode(ctx, 'frost-dsp-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      this.worklet = worklet;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.72;
      this.analyser = analyser;

      const playerGain = ctx.createGain();
      playerGain.gain.value = this.playerState.level;
      this.playerGain = playerGain;
      playerGain.connect(worklet);

      worklet.connect(analyser);
      analyser.connect(ctx.destination);

      const readyPromise = new Promise<EngineReadyInfo>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('WASM AudioWorklet initialization timeout')), 8000);
        worklet.port.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg) return;
          if (msg.type === 'ready') {
            window.clearTimeout(timeout);
            this.readyInfo = msg as EngineReadyInfo;
            resolve(this.readyInfo);
          } else if (msg.type === 'error') {
            window.clearTimeout(timeout);
            reject(new Error(msg.message || 'WASM AudioWorklet error'));
          } else if (msg.type === 'telemetry') {
            this.onTelemetry?.(msg as TelemetryData);
          } else if (msg.type === 'engineError') {
            this.onEngineError?.(msg.engine, msg.code);
          } else if (msg.type === 'recChunk') {
            if (msg.l && msg.l.length > 0) {
              this.recChunksL.push(msg.l);
              this.recChunksR.push(msg.r);
            }
            if (msg.final && this.recResolve) {
              const finish = this.recResolve;
              this.recResolve = null;
              finish(this.finalizeRecordingWav(24));
            }
          }
        };
      });

      const wasmCopy = wasmBytes.slice(0);
      worklet.port.postMessage({ type: 'init', wasmBytes: wasmCopy }, [wasmCopy]);
      const info = await readyPromise;

      // Sync initial configuration to both engines
      this.setSafety(safety);
      this.setSourceMode(sourceMode);
      this.setGenerator(genConfig);
      this.syncFcmBank('A', customFcms);
      this.syncFcmBank('B', customFcms);
      this.applyRigSnapshot('A', rigA, customIrs, true);
      this.applyRigSnapshot('B', rigB, customIrs, true);

      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      this.onStatusChange?.('running');
      return info;
    } catch (err) {
      if (this.ctx) {
        try { await this.ctx.close(); } catch {}
      }
      this.ctx = null;
      this.worklet = null;
      this.analyser = null;
      this.playerGain = null;
      this.readyInfo = null;
      const msg = err instanceof Error ? err.message : String(err);
      this.onStatusChange?.('error', msg);
      throw err;
    }
  }

  public async suspend(): Promise<void> {
    if (this.ctx && this.ctx.state === 'running') {
      await this.ctx.suspend();
      this.onStatusChange?.('suspended');
    }
  }

  public post(msg: Record<string, unknown>): void {
    this.worklet?.port.postMessage(msg);
  }

  public syncFcmBank(engine: 'A' | 'B', customFcms: CustomFcmAsset[]): void {
    customFcms.forEach((fcm, idx) => {
      if (idx < 64 && fcm.bytes.length === 400) {
        this.post({
          type: 'loadFcm',
          engine,
          modelIndex: idx,
          bytes: new Uint8Array(fcm.bytes),
        });
      }
    });
  }

  public applyRigSnapshot(
    engine: 'A' | 'B',
    rig: EngineRigState,
    customIrs: Map<string, CustomIrAsset>,
    cold = false
  ): void {
    const snapshot = {
      ...rig,
      slots: rig.slots.map((s) => ({
        effectId: s.effectId,
        enabled: s.enabled,
        params: s.params,
        hasCustomIr: Boolean(s.irAssetId && s.irAssetId !== 'diagnostic'),
      })),
    };
    this.post({ type: 'applyChainSnapshot', engine, snapshot, cold });

    // Push custom or identity IRs for any IR slot
    rig.slots.forEach((s, slotIdx) => {
      if (s.effectId === 3) {
        if (s.irAssetId === 'identity') {
          this.post({ type: 'loadDiagnosticIr', engine, slot: slotIdx, taps: 1 });
        } else if (s.irAssetId && customIrs.has(s.irAssetId)) {
          const ir = customIrs.get(s.irAssetId)!;
          this.post({ type: 'loadIr', engine, slot: slotIdx, taps: new Float32Array(ir.taps) });
        } else {
          this.post({ type: 'loadDiagnosticIr', engine, slot: slotIdx, taps: 512 });
        }
      }
    });
  }

  public setSlotEffect(engine: 'A' | 'B', slot: number, effectId: number): void {
    this.post({ type: 'setSlotEffect', engine, slot, effectId });
  }

  public setSlotEnabled(engine: 'A' | 'B', slot: number, enabled: boolean): void {
    this.post({ type: 'setSlotEnabled', engine, slot, enabled });
  }

  public moveSlot(engine: 'A' | 'B', fromPos: number, toPos: number): void {
    this.post({ type: 'moveSlot', engine, fromPos, toPos });
  }

  public setControl(engine: 'A' | 'B', slot: number, param: number, value: number): void {
    this.post({ type: 'setControl', engine, slot, param, value });
  }

  public setGlobal(engine: 'A' | 'B', patch: Record<string, unknown>): void {
    this.post({ type: 'setGlobal', engine, ...patch });
  }

  public loadIrTaps(engine: 'A' | 'B', slot: number, taps: Float32Array): void {
    this.post({ type: 'loadIr', engine, slot, taps });
  }

  public loadDiagnosticIr(engine: 'A' | 'B', slot: number, taps = 512): void {
    this.post({ type: 'loadDiagnosticIr', engine, slot, taps });
  }

  public resetEngine(engine: 'A' | 'B'): void {
    this.post({ type: 'reset', engine });
  }

  public setSourceMode(mode: SourceMode): void {
    this.post({ type: 'setSourceMode', mode });
  }

  public setCompareMode(mode: CompareMode): void {
    this.post({ type: 'setCompareMode', mode });
  }

  public setLevelMatch(gain: number): void {
    this.post({ type: 'setLevelMatch', gain });
  }

  public setSafety(safety: AudioSafetyConfig): void {
    this.post({
      type: 'setSafety',
      masterGain: safety.masterGain,
      muted: safety.muted,
      limiter: safety.limiterEnabled,
    });
  }

  public setGenerator(cfg: GeneratorConfig & { triggerImpulse?: boolean }): void {
    this.post({ type: 'setGenerator', ...cfg });
  }

  public clearClips(): void {
    this.post({ type: 'clearClips' });
  }

  /* ---- Live Input (getUserMedia with DSP constraints explicitly disabled) ---- */

  public async listInputDevices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }

  public async enableLiveInput(cfg: LiveInputConfig): Promise<LiveInputConfig['actualSettings']> {
    if (!this.ctx || !this.worklet) throw new Error('Start audio engine first before enabling Live Input.');
    this.disableLiveInput();

    const constraints: MediaStreamConstraints = {
      audio: {
        deviceId: cfg.deviceId ? { exact: cfg.deviceId } : undefined,
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false,
        channelCount: cfg.channelMode === 'stereo' ? 2 : 1,
        sampleRate: { ideal: 44100 },
      },
      video: false,
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.liveStream = stream;
    const track = stream.getAudioTracks()[0];
    const s = track?.getSettings ? track.getSettings() : {};

    const src = this.ctx.createMediaStreamSource(stream);
    src.connect(this.worklet);
    this.liveSource = src;

    this.post({ type: 'setLiveConfig', channelMode: cfg.channelMode, gain: cfg.gain });
    this.setSourceMode('live');

    return {
      sampleRate: s.sampleRate,
      channelCount: s.channelCount,
      echoCancellation: s.echoCancellation,
      autoGainControl: s.autoGainControl,
      noiseSuppression: s.noiseSuppression,
      latency: (s as Record<string, number | undefined>).latency,
    };
  }

  public updateLiveConfig(channelMode: LiveInputConfig['channelMode'], gain: number): void {
    this.post({ type: 'setLiveConfig', channelMode, gain });
  }

  public disableLiveInput(): void {
    if (this.liveSource) {
      try { this.liveSource.disconnect(); } catch {}
      this.liveSource = null;
    }
    if (this.liveStream) {
      this.liveStream.getTracks().forEach((t) => t.stop());
      this.liveStream = null;
    }
  }

  /* ---- Audio Player (local files + synthetic Karplus-Strong DI test loop) ---- */

  private computePeaks(buf: AudioBuffer, bins = 200): number[] {
    const ch = buf.getChannelData(0);
    const step = Math.max(1, Math.floor(ch.length / bins));
    const peaks: number[] = [];
    for (let b = 0; b < bins; b++) {
      let max = 0;
      const start = b * step;
      const end = Math.min(ch.length, start + step);
      for (let i = start; i < end; i++) {
        const a = Math.abs(ch[i]);
        if (a > max) max = a;
      }
      peaks.push(max);
    }
    return peaks;
  }

  public async loadAudioFile(file: File): Promise<PlayerState> {
    const ctx = this.ctx || new AudioContext({ sampleRate: 44100 });
    const tempCtx = !this.ctx;
    try {
      const ab = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab);
      this.stopPlayer();
      this.playerBuffer = decoded;
      this.playerState = {
        ...this.playerState,
        loaded: true,
        fileName: file.name,
        duration: decoded.duration,
        sampleRate: decoded.sampleRate,
        channels: decoded.numberOfChannels,
        playing: false,
        position: 0,
        loopStart: 0,
        loopEnd: 1,
        peaks: this.computePeaks(decoded),
      };
      this.onPlayerUpdate?.({ ...this.playerState });
      return this.playerState;
    } finally {
      if (tempCtx) await ctx.close();
    }
  }

  /**
   * Generates a clean, dry synthetic plucked guitar DI test riff (Karplus-Strong string model)
   * purely as an audio test source so users can audition all 66 Frost amps/pedals immediately
   * without uploading a file. Clearly labeled in the UI as a synthetic test DI source.
   */
  public loadSyntheticDiRiff(): PlayerState {
    const sr = 44100;
    const dur = 6.4;
    const total = Math.round(sr * dur);
    const ctx = this.ctx || new AudioContext({ sampleRate: sr });
    const buf = ctx.createBuffer(2, total, sr);
    const chL = buf.getChannelData(0);
    const chR = buf.getChannelData(1);

    // Simple dry guitar progression: E2 power chord -> G2 -> A2 -> C3 -> D3 arpeggiated plucks
    const events: Array<[number, number, number]> = [
      // [timeSec, freqHz, velocity]
      [0.0, 82.41, 0.55], [0.02, 123.47, 0.42], [0.04, 164.81, 0.36],
      [0.40, 82.41, 0.48], [0.60, 164.81, 0.35], [0.80, 196.0, 0.42],
      [1.20, 146.83, 0.38], [1.40, 123.47, 0.36],
      [1.60, 98.0, 0.52], [1.62, 146.83, 0.40], [1.64, 196.0, 0.34],
      [2.00, 98.0, 0.46], [2.20, 246.94, 0.36], [2.40, 293.66, 0.40],
      [2.80, 246.94, 0.35], [3.00, 196.0, 0.34],
      [3.20, 110.0, 0.55], [3.22, 164.81, 0.42], [3.24, 220.0, 0.38],
      [3.60, 110.0, 0.48], [3.80, 220.0, 0.36], [4.00, 261.63, 0.40],
      [4.40, 220.0, 0.36], [4.60, 164.81, 0.35],
      [4.80, 130.81, 0.52], [4.82, 196.0, 0.40], [4.84, 261.63, 0.35],
      [5.40, 146.83, 0.52], [5.42, 220.0, 0.40], [5.44, 293.66, 0.36],
      [5.95, 196.0, 0.36], [6.15, 164.81, 0.32],
    ];

    let rng = 0x2468ace1 >>> 0;
    const rand = () => {
      rng = (rng ^ (rng << 13)) >>> 0;
      rng = (rng ^ (rng >>> 17)) >>> 0;
      rng = (rng ^ (rng << 5)) >>> 0;
      return (rng & 0xffff) / 32768.0 - 1.0;
    };

    for (const [startSec, freq, vel] of events) {
      const startIdx = Math.round(startSec * sr);
      const period = Math.max(20, Math.round(sr / freq));
      const ring = new Float32Array(period);
      for (let i = 0; i < period; i++) ring[i] = rand() * vel;
      // Gentle body pre-filter on excitation
      let lp = 0;
      for (let i = 0; i < period; i++) {
        lp = lp * 0.45 + ring[i] * 0.55;
        ring[i] = lp;
      }
      const noteLen = Math.min(total - startIdx, Math.round(sr * 1.4));
      let idx = 0;
      let prev = 0;
      for (let n = 0; n < noteLen; n++) {
        const cur = ring[idx];
        const next = 0.9965 * 0.5 * (cur + prev);
        prev = cur;
        ring[idx] = next;
        idx = (idx + 1) % period;
        const env = n < 44 ? n / 44 : 1.0;
        const s = cur * env * 0.55;
        chL[startIdx + n] += s;
        chR[startIdx + n] += s;
      }
    }

    // Peak normalize to -6 dBFS so guitar pickup headroom is realistic
    let peak = 0;
    for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(chL[i]));
    if (peak > 1e-4) {
      const scale = 0.42 / peak;
      for (let i = 0; i < total; i++) {
        chL[i] *= scale;
        chR[i] *= scale;
      }
    }

    this.stopPlayer();
    this.playerBuffer = buf;
    this.playerState = {
      ...this.playerState,
      loaded: true,
      fileName: 'Synthetic Guitar DI Test Loop (44.1 kHz)',
      duration: buf.duration,
      sampleRate: buf.sampleRate,
      channels: 2,
      playing: false,
      position: 0,
      loopStart: 0,
      loopEnd: 1,
      peaks: this.computePeaks(buf),
    };
    this.onPlayerUpdate?.({ ...this.playerState });
    return this.playerState;
  }

  public getPlayerBuffer(): AudioBuffer | null {
    return this.playerBuffer;
  }

  public playPlayer(fromPosSec?: number): void {
    if (!this.ctx || !this.playerGain || !this.playerBuffer) return;
    this.stopPlayerNodeOnly();

    const dur = this.playerBuffer.duration;
    const loopStartSec = this.playerState.loopStart * dur;
    const loopEndSec = Math.max(loopStartSec + 0.05, this.playerState.loopEnd * dur);
    const startSec = typeof fromPosSec === 'number'
      ? Math.max(0, Math.min(dur - 0.01, fromPosSec))
      : this.playerState.position >= dur - 0.02 ? loopStartSec : this.playerState.position;

    const src = this.ctx.createBufferSource();
    src.buffer = this.playerBuffer;
    src.loop = this.playerState.loop;
    src.loopStart = loopStartSec;
    src.loopEnd = loopEndSec;
    src.connect(this.playerGain);
    src.onended = () => {
      if (this.playerSource === src && !this.playerState.loop) {
        this.playerState.playing = false;
        this.playerState.position = 0;
        this.stopPosTimer();
        this.onPlayerUpdate?.({ ...this.playerState });
      }
    };

    this.playerStartCtxTime = this.ctx.currentTime;
    this.playerStartOffset = startSec;
    this.playerSource = src;
    this.setSourceMode('player');
    src.start(0, startSec);

    this.playerState.playing = true;
    this.playerState.position = startSec;
    this.onPlayerUpdate?.({ ...this.playerState });
    this.startPosTimer();
  }

  public pausePlayer(): void {
    if (!this.playerState.playing) return;
    this.updateCurrentPosition();
    this.stopPlayerNodeOnly();
    this.playerState.playing = false;
    this.stopPosTimer();
    this.onPlayerUpdate?.({ ...this.playerState });
  }

  public stopPlayer(): void {
    this.stopPlayerNodeOnly();
    this.playerState.playing = false;
    this.playerState.position = this.playerState.loopStart * this.playerState.duration;
    this.stopPosTimer();
    this.onPlayerUpdate?.({ ...this.playerState });
  }

  public seekPlayer(normPos: number): void {
    if (!this.playerBuffer) return;
    const sec = Math.max(0, Math.min(1, normPos)) * this.playerBuffer.duration;
    this.playerState.position = sec;
    if (this.playerState.playing) {
      this.playPlayer(sec);
    } else {
      this.onPlayerUpdate?.({ ...this.playerState });
    }
  }

  public setPlayerLoop(loop: boolean, loopStart?: number, loopEnd?: number): void {
    this.playerState.loop = loop;
    if (typeof loopStart === 'number') this.playerState.loopStart = Math.max(0, Math.min(0.95, loopStart));
    if (typeof loopEnd === 'number') this.playerState.loopEnd = Math.max(this.playerState.loopStart + 0.05, Math.min(1, loopEnd));
    if (this.playerSource && this.playerBuffer) {
      this.playerSource.loop = this.playerState.loop;
      this.playerSource.loopStart = this.playerState.loopStart * this.playerBuffer.duration;
      this.playerSource.loopEnd = this.playerState.loopEnd * this.playerBuffer.duration;
    }
    this.onPlayerUpdate?.({ ...this.playerState });
  }

  public setPlayerLevel(level: number): void {
    this.playerState.level = Math.max(0, Math.min(2, level));
    if (this.playerGain) this.playerGain.gain.value = this.playerState.level;
    this.onPlayerUpdate?.({ ...this.playerState });
  }

  private stopPlayerNodeOnly(): void {
    if (this.playerSource) {
      try { this.playerSource.stop(); } catch {}
      try { this.playerSource.disconnect(); } catch {}
      this.playerSource = null;
    }
  }

  private updateCurrentPosition(): void {
    if (!this.ctx || !this.playerBuffer || !this.playerState.playing) return;
    const elapsed = this.ctx.currentTime - this.playerStartCtxTime;
    const dur = this.playerBuffer.duration;
    let pos = this.playerStartOffset + elapsed;
    if (this.playerState.loop) {
      const ls = this.playerState.loopStart * dur;
      const le = Math.max(ls + 0.05, this.playerState.loopEnd * dur);
      if (pos >= le) {
        pos = ls + ((pos - ls) % (le - ls));
      }
    } else if (pos > dur) {
      pos = dur;
    }
    this.playerState.position = pos;
  }

  private startPosTimer(): void {
    this.stopPosTimer();
    this.posTimer = window.setInterval(() => {
      this.updateCurrentPosition();
      this.onPlayerUpdate?.({ ...this.playerState });
    }, 60);
  }

  private stopPosTimer(): void {
    if (this.posTimer !== null) {
      window.clearInterval(this.posTimer);
      this.posTimer = null;
    }
  }

  /* ---- Real-Time WAV Recording ---- */

  public startRecording(): void {
    this.recChunksL = [];
    this.recChunksR = [];
    this.post({ type: 'setRecording', active: true });
  }

  public stopRecording(): Promise<Blob | null> {
    return new Promise((resolve) => {
      this.recResolve = resolve;
      this.post({ type: 'setRecording', active: false });
      window.setTimeout(() => {
        if (this.recResolve) {
          const fn = this.recResolve;
          this.recResolve = null;
          fn(this.finalizeRecordingWav(24));
        }
      }, 1000);
    });
  }

  private finalizeRecordingWav(bitDepth: WavBitDepth): Blob | null {
    const total = this.recChunksL.reduce((acc, c) => acc + c.length, 0);
    if (total === 0) return null;
    const left = new Float32Array(total);
    const right = new Float32Array(total);
    let off = 0;
    for (let i = 0; i < this.recChunksL.length; i++) {
      left.set(this.recChunksL[i], off);
      right.set(this.recChunksR[i], off);
      off += this.recChunksL[i].length;
    }
    this.recChunksL = [];
    this.recChunksR = [];
    return encodeStereoWav(left, right, this.ctx?.sampleRate || 44100, bitDepth);
  }

  public getSpectrumData(dest: Float32Array): boolean {
    if (!this.analyser) return false;
    this.analyser.getFloatFrequencyData(dest as Float32Array<ArrayBuffer>);
    return true;
  }
}
