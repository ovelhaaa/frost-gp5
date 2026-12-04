/**
 * Frost DSP Lab — Main-Thread Audio Engine Controller (M1 Transactional Sync)
 *
 * Bridges React UI with the real-time AudioWorkletProcessor running frost_dsp.wasm:
 *  - Concurrency-safe start() (single in-flight init promise; never duplicates AudioContext)
 *  - Strict WASM binary identity & compatibility check before use (M1.10)
 *  - Transactional applyRigTransaction() with requestId, revision, superseding, timeout,
 *    and UI-vs-DSP introspection drift detection (M1.5, M1.6)
 *  - Full pre-start state synchronization on Start Audio (M1.8)
 *  - Live Input, Audio Player, Synthetic DI Test Loop, Signal Generator, A/B, WAV Capture
 */
import type {
  AudioSafetyConfig,
  CompareMode,
  CustomFcmAsset,
  CustomIrAsset,
  DspActualRigState,
  EngineRigState,
  EngineSyncState,
  FrostCatalog,
  GeneratorConfig,
  LiveInputConfig,
  SourceMode,
  TelemetryData,
  WasmCompatibilityReport,
} from '../types/frost';
import {
  FROST_EMPTY,
  FROST_ERROR_NAMES,
  FROST_IR_ID,
  FROST_SLOTS,
} from '../types/frost';
import { encodeStereoWav, type WavBitDepth } from './wavEncoder';
import { decodeFrostWasmBytes } from '../engine/frostWasmBytes';
import { verifyWasmBinaryCompatibility } from '../engine/wasmCompatibility';
import { validateRig } from '../presets/validator';

export interface PlayerState {
  loaded: boolean;
  fileName: string;
  duration: number;
  sampleRate: number;
  channels: number;
  playing: boolean;
  position: number;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  level: number;
  peaks: number[];
}

export interface EngineReadyInfo {
  apiVersion: number;
  dspVersion: string;
  effectCount: number;
  slotCount: number;
  nativeSampleRate: number;
  nativeBlockSize: number;
  hostSampleRate: number;
  resampled: boolean;
  engineStateBytes: number;
  wasmMemoryBytes: number;
  cycleBudget: number;
  latencySamples: number;
}

export interface ApplyRigResult {
  status: 'offline-local' | 'confirmed' | 'rejected' | 'superseded' | 'timeout';
  engine: 'A' | 'B';
  requestId: number;
  revision: number;
  errorCode: number;
  reason?: string;
  actualState?: DspActualRigState | null;
  driftFields: string[];
}

interface PendingTxEntry {
  requestId: number;
  revision: number;
  desiredRig: EngineRigState;
  timer: number;
  resolve: (res: ApplyRigResult) => void;
}

function createInitialSyncState(): EngineSyncState {
  return {
    status: 'offline-local',
    requestedRevision: 0,
    confirmedRevision: 0,
    lastRequestId: 0,
    lastErrorCode: 0,
    lastErrorMessage: null,
    rejectedCount: 0,
    actualState: null,
    driftFields: [],
  };
}

/**
 * Compare desired UI rig state against actual WASM DSP introspection state.
 * Returns empty array when 100% synchronized.
 */
export function computeRigDrift(desired: EngineRigState, actual: DspActualRigState | null): string[] {
  if (!actual) return [];
  const diffs: string[] = [];
  for (let pos = 0; pos < FROST_SLOTS; pos++) {
    if (desired.order[pos] !== actual.order[pos]) {
      diffs.push(`order[${pos}]: ui=${desired.order[pos]} dsp=${actual.order[pos]}`);
    }
  }
  for (let i = 0; i < FROST_SLOTS; i++) {
    const ds = desired.slots[i];
    const as = actual.slots[i];
    if (!as) {
      diffs.push(`slot[${i}]: missing in DSP state`);
      continue;
    }
    if (ds.effectId !== as.effectId) {
      diffs.push(`slot[${i}].effectId: ui=${ds.effectId} dsp=${as.effectId}`);
      continue;
    }
    if (ds.effectId !== FROST_EMPTY) {
      if (ds.enabled !== as.enabled) {
        diffs.push(`slot[${i}].enabled: ui=${ds.enabled} dsp=${as.enabled}`);
      }
      for (let p = 0; p < ds.params.length; p++) {
        if (p < as.params.length && ds.params[p] !== as.params[p]) {
          diffs.push(`slot[${i}].p[${p}]: ui=${ds.params[p]} dsp=${as.params[p]}`);
        }
      }
      if (ds.effectId === FROST_IR_ID && as.irTaps <= 0) {
        diffs.push(`slot[${i}].irTaps: dsp=0`);
      }
    }
  }
  return diffs;
}

export class FrostAudioEngine {
  public ctx: AudioContext | null = null;
  public worklet: AudioWorkletNode | null = null;
  public analyser: AnalyserNode | null = null;
  public wasmBytes: ArrayBuffer | null = null;
  public wasmReport: WasmCompatibilityReport | null = null;
  public readyInfo: EngineReadyInfo | null = null;

  public syncState: Record<'A' | 'B', EngineSyncState> = {
    A: createInitialSyncState(),
    B: createInitialSyncState(),
  };

  private startPromise: Promise<EngineReadyInfo> | null = null;
  private nextRequestId = 1;
  private revisionCounter: Record<'A' | 'B', number> = { A: 0, B: 0 };
  private pendingTx: Record<'A' | 'B', PendingTxEntry | null> = { A: null, B: null };
  private desiredRig: Record<'A' | 'B', EngineRigState | null> = { A: null, B: null };
  private lastSentControl = new Map<string, number>();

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
  public onEngineError?: (engine: 'A' | 'B', code: number, op?: string) => void;
  public onPlayerUpdate?: (state: PlayerState) => void;
  public onSyncChange?: (engine: 'A' | 'B', state: EngineSyncState) => void;
  public onIrLoaded?: (engine: 'A' | 'B', slot: number, ok: boolean, errorCode: number, taps: number) => void;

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

  private emitSync(engine: 'A' | 'B') {
    this.onSyncChange?.(engine, { ...this.syncState[engine], driftFields: [...this.syncState[engine].driftFields] });
  }

  public isWorkletReady(): boolean {
    return Boolean(this.worklet && this.readyInfo);
  }

  /**
   * M1.10: Load & cryptographically/structurally verify WASM compatibility.
   * Rejects incompatible external binaries instead of silently running them.
   */
  public async preloadWasm(catalog?: FrostCatalog | null): Promise<{
    bytes: ArrayBuffer;
    report: WasmCompatibilityReport;
  }> {
    if (this.wasmBytes && this.wasmReport?.compatible) {
      return { bytes: this.wasmBytes, report: this.wasmReport };
    }

    let externalErr = '';
    try {
      const res = await fetch('./wasm/frost_dsp.wasm', { cache: 'no-store' });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        const report = await verifyWasmBinaryCompatibility(buf, 'external-fetch', catalog);
        if (report.compatible) {
          this.wasmBytes = buf;
          this.wasmReport = report;
          return { bytes: buf, report };
        }
        externalErr = report.errors.join(' ');
      }
    } catch (err) {
      externalErr = err instanceof Error ? err.message : String(err);
    }

    const embedded = decodeFrostWasmBytes();
    const embeddedReport = await verifyWasmBinaryCompatibility(embedded, 'embedded-bundle', catalog);
    if (!embeddedReport.compatible) {
      throw new Error(
        `Frost WASM compatibility check failed (external: ${externalErr || 'unavailable'}; embedded: ${embeddedReport.errors.join(' ')})`
      );
    }
    if (externalErr) {
      embeddedReport.warnings.push(`External ./wasm/frost_dsp.wasm rejected (${externalErr}); using verified embedded binary.`);
    }
    this.wasmBytes = embedded;
    this.wasmReport = embeddedReport;
    return { bytes: embedded, report: embeddedReport };
  }

  public async start(options: {
    rigA: EngineRigState;
    rigB: EngineRigState;
    customIrs: Map<string, CustomIrAsset>;
    customFcms: CustomFcmAsset[];
    catalog: FrostCatalog;
    safety: AudioSafetyConfig;
    sourceMode: SourceMode;
    genConfig: GeneratorConfig;
    compareMode: CompareMode;
    levelMatchGain: number;
  }): Promise<EngineReadyInfo> {
    // M1.8: Prevent concurrent duplicate AudioContext / Worklet initialization
    if (this.startPromise) {
      return this.startPromise;
    }

    if (this.ctx && this.worklet && this.readyInfo) {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }
      this.onStatusChange?.('running');
      return this.readyInfo;
    }

    this.startPromise = this.startInternal(options).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(options: {
    rigA: EngineRigState;
    rigB: EngineRigState;
    customIrs: Map<string, CustomIrAsset>;
    customFcms: CustomFcmAsset[];
    catalog: FrostCatalog;
    safety: AudioSafetyConfig;
    sourceMode: SourceMode;
    genConfig: GeneratorConfig;
    compareMode: CompareMode;
    levelMatchGain: number;
  }): Promise<EngineReadyInfo> {
    this.onStatusChange?.('starting');
    try {
      const { bytes: wasmBytes } = await this.preloadWasm(options.catalog);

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
          } else {
            this.handleWorkletMessage(msg);
          }
        };
      });

      const wasmCopy = wasmBytes.slice(0);
      worklet.port.postMessage({ type: 'init', wasmBytes: wasmCopy }, [wasmCopy]);
      const info = await readyPromise;

      // Sync ALL pre-start controls & both rigs atomically (cold=true)
      this.setSafety(options.safety);
      this.setSourceMode(options.sourceMode);
      this.setGenerator(options.genConfig);
      this.setCompareMode(options.compareMode);
      this.setLevelMatch(options.levelMatchGain);
      this.syncFcmBank('A', options.customFcms);
      this.syncFcmBank('B', options.customFcms);

      await Promise.all([
        this.applyRigTransaction('A', options.rigA, options.customIrs, options.catalog, { cold: true }),
        this.applyRigTransaction('B', options.rigB, options.customIrs, options.catalog, { cold: true }),
      ]);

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

  private handleWorkletMessage(msg: Record<string, any>): void {
    switch (msg.type) {
      case 'telemetry':
        this.onTelemetry?.(msg as TelemetryData);
        break;
      case 'rigPending': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        const cur = this.syncState[eng];
        if (msg.revision >= cur.requestedRevision) {
          cur.status = 'pending';
          this.emitSync(eng);
        }
        break;
      }
      case 'rigApplied': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        const actual = msg.actualState as DspActualRigState;
        const pending = this.pendingTx[eng];
        const desired = pending?.desiredRig || this.desiredRig[eng];
        const drift = desired ? computeRigDrift(desired, actual) : [];

        this.syncState[eng] = {
          ...this.syncState[eng],
          status: drift.length === 0 ? 'confirmed' : 'rejected',
          confirmedRevision: msg.revision,
          lastErrorCode: actual.lastError,
          lastErrorMessage: drift.length > 0 ? `DSP drift detected: ${drift.slice(0, 3).join('; ')}` : null,
          actualState: actual,
          driftFields: drift,
        };
        this.emitSync(eng);

        if (pending && msg.revision >= pending.revision) {
          window.clearTimeout(pending.timer);
          this.pendingTx[eng] = null;
          pending.resolve({
            status: drift.length === 0 ? 'confirmed' : 'rejected',
            engine: eng,
            requestId: msg.requestId,
            revision: msg.revision,
            errorCode: actual.lastError,
            reason: drift.length > 0 ? `DSP state mismatch (${drift[0]})` : undefined,
            actualState: actual,
            driftFields: drift,
          });
        }
        break;
      }
      case 'rigRejected': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        const actual = msg.actualState as DspActualRigState;
        const errCode = Number(msg.errorCode || 0);
        const errLabel = FROST_ERROR_NAMES[errCode] || `ERR_${errCode}`;
        const reason = msg.reason || `DSP rejected transaction (${errLabel})`;
        const pending = this.pendingTx[eng];
        const desired = pending?.desiredRig || this.desiredRig[eng];
        const drift = desired ? computeRigDrift(desired, actual) : [];

        this.syncState[eng] = {
          ...this.syncState[eng],
          status: 'rejected',
          lastErrorCode: errCode,
          lastErrorMessage: reason,
          rejectedCount: this.syncState[eng].rejectedCount + 1,
          actualState: actual,
          driftFields: drift,
        };
        this.emitSync(eng);

        if (pending && msg.requestId === pending.requestId) {
          window.clearTimeout(pending.timer);
          this.pendingTx[eng] = null;
          pending.resolve({
            status: 'rejected',
            engine: eng,
            requestId: msg.requestId,
            revision: msg.revision,
            errorCode: errCode,
            reason,
            actualState: actual,
            driftFields: drift,
          });
        }
        break;
      }
      case 'stateSync': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        const actual = msg.actualState as DspActualRigState;
        const desired = this.desiredRig[eng];
        const drift = desired ? computeRigDrift(desired, actual) : [];
        this.syncState[eng] = {
          ...this.syncState[eng],
          actualState: actual,
          driftFields: drift,
          status: this.pendingTx[eng]
            ? 'pending'
            : drift.length === 0
              ? 'confirmed'
              : 'rejected',
        };
        this.emitSync(eng);
        break;
      }
      case 'engineError': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        const code = Number(msg.code || 0);
        this.syncState[eng] = {
          ...this.syncState[eng],
          status: 'rejected',
          lastErrorCode: code,
          lastErrorMessage: `${msg.op || 'op'} rejected (${FROST_ERROR_NAMES[code] || code})`,
          rejectedCount: this.syncState[eng].rejectedCount + 1,
          actualState: msg.actualState || this.syncState[eng].actualState,
        };
        this.emitSync(eng);
        this.onEngineError?.(eng, code, msg.op);
        break;
      }
      case 'irLoaded': {
        const eng: 'A' | 'B' = msg.engine === 'B' ? 'B' : 'A';
        this.onIrLoaded?.(eng, msg.slot, Boolean(msg.ok), Number(msg.errorCode || 0), Number(msg.taps || 0));
        break;
      }
      case 'recChunk': {
        if (msg.l && msg.l.length > 0) {
          this.recChunksL.push(msg.l);
          this.recChunksR.push(msg.r);
        }
        if (msg.final && this.recResolve) {
          const finish = this.recResolve;
          this.recResolve = null;
          finish(this.finalizeRecordingWav(24));
        }
        break;
      }
      default:
        break;
    }
  }

  public async suspend(): Promise<void> {
    if (this.ctx && this.ctx.state === 'running') {
      await this.ctx.suspend();
      this.onStatusChange?.('suspended');
    }
  }

  public post(msg: Record<string, unknown>, transfer?: Transferable[]): void {
    if (!this.worklet) return;
    if (transfer && transfer.length > 0) {
      this.worklet.port.postMessage(msg, transfer);
    } else {
      this.worklet.port.postMessage(msg);
    }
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

  /**
   * M1.5 + M1.6: Transactional, validated rig application with real DSP confirmation.
   * Never reports success before WASM confirms the committed state via introspection.
   */
  public applyRigTransaction(
    engine: 'A' | 'B',
    rig: EngineRigState,
    customIrs: Map<string, CustomIrAsset>,
    catalog: FrostCatalog,
    opts: { cold?: boolean; timeoutMs?: number } = {}
  ): Promise<ApplyRigResult> {
    this.desiredRig[engine] = rig;
    const requestId = this.nextRequestId++;
    const revision = ++this.revisionCounter[engine];

    const availableIrIds = new Set<string>(customIrs.keys());
    const validation = validateRig(rig, catalog, {
      availableIrIds,
      requireAvailableIrAssets: true,
    });

    if (!validation.valid || !validation.normalized) {
      const reason = validation.fatalErrors.map((e) => e.message).join(' ');
      this.syncState[engine] = {
        ...this.syncState[engine],
        status: 'rejected',
        requestedRevision: revision,
        lastRequestId: requestId,
        lastErrorCode: 16,
        lastErrorMessage: reason,
        rejectedCount: this.syncState[engine].rejectedCount + 1,
      };
      this.emitSync(engine);
      return Promise.resolve({
        status: 'rejected',
        engine,
        requestId,
        revision,
        errorCode: 16,
        reason,
        actualState: this.syncState[engine].actualState,
        driftFields: this.syncState[engine].driftFields,
      });
    }

    const norm = validation.normalized;

    // If audio engine hasn't started yet, keep desired state locally and confirm on Start Audio
    if (!this.worklet || !this.readyInfo) {
      this.syncState[engine] = {
        ...this.syncState[engine],
        status: 'offline-local',
        requestedRevision: revision,
        lastRequestId: requestId,
        lastErrorCode: 0,
        lastErrorMessage: null,
      };
      this.emitSync(engine);
      return Promise.resolve({
        status: 'offline-local',
        engine,
        requestId,
        revision,
        errorCode: 0,
        actualState: null,
        driftFields: [],
      });
    }

    // Build explicit IR payloads (never silently replace missing custom IR!)
    const irPayloads: Record<number, { mode: 'diagnostic' | 'identity' | 'custom'; taps?: Float32Array }> = {};
    for (let i = 0; i < FROST_SLOTS; i++) {
      const sl = norm.slots[i];
      if (sl.effectId === FROST_IR_ID) {
        if (!sl.irAssetId || sl.irAssetId === 'diagnostic') {
          irPayloads[i] = { mode: 'diagnostic' };
        } else if (sl.irAssetId === 'identity') {
          irPayloads[i] = { mode: 'identity' };
        } else {
          const asset = customIrs.get(sl.irAssetId);
          if (!asset) {
            const reason = `Missing custom IR asset "${sl.irAssetId}" for slot ${i + 1}.`;
            this.syncState[engine] = {
              ...this.syncState[engine],
              status: 'rejected',
              requestedRevision: revision,
              lastRequestId: requestId,
              lastErrorCode: 11,
              lastErrorMessage: reason,
              rejectedCount: this.syncState[engine].rejectedCount + 1,
            };
            this.emitSync(engine);
            return Promise.resolve({
              status: 'rejected',
              engine,
              requestId,
              revision,
              errorCode: 11,
              reason,
              actualState: this.syncState[engine].actualState,
              driftFields: this.syncState[engine].driftFields,
            });
          }
          irPayloads[i] = { mode: 'custom', taps: new Float32Array(asset.taps) };
        }
      }
    }

    // Supersede any older in-flight transaction on this engine
    const prev = this.pendingTx[engine];
    if (prev) {
      window.clearTimeout(prev.timer);
      this.pendingTx[engine] = null;
      prev.resolve({
        status: 'superseded',
        engine,
        requestId: prev.requestId,
        revision: prev.revision,
        errorCode: 0,
        driftFields: [],
      });
    }

    // Clear coalesced knob cache on full rig swap
    for (const key of Array.from(this.lastSentControl.keys())) {
      if (key.startsWith(`${engine}:`)) this.lastSentControl.delete(key);
    }

    this.syncState[engine] = {
      ...this.syncState[engine],
      status: 'pending',
      requestedRevision: revision,
      lastRequestId: requestId,
      lastErrorCode: 0,
      lastErrorMessage: null,
    };
    this.emitSync(engine);

    return new Promise<ApplyRigResult>((resolve) => {
      const timeoutMs = opts.timeoutMs ?? 4000;
      const timer = window.setTimeout(() => {
        if (this.pendingTx[engine]?.requestId === requestId) {
          this.pendingTx[engine] = null;
          this.syncState[engine] = {
            ...this.syncState[engine],
            status: 'rejected',
            lastErrorMessage: `DSP confirmation timed out (${timeoutMs} ms).`,
            rejectedCount: this.syncState[engine].rejectedCount + 1,
          };
          this.emitSync(engine);
          resolve({
            status: 'timeout',
            engine,
            requestId,
            revision,
            errorCode: 6,
            reason: `DSP confirmation timed out (${timeoutMs} ms).`,
            actualState: this.syncState[engine].actualState,
            driftFields: this.syncState[engine].driftFields,
          });
        }
      }, timeoutMs);

      this.pendingTx[engine] = {
        requestId,
        revision,
        desiredRig: norm,
        timer,
        resolve,
      };

      this.post({
        type: 'applyRig',
        engine,
        requestId,
        revision,
        cold: Boolean(opts.cold),
        snapshot: norm,
        irPayloads,
      });
    });
  }

  public updateDesiredRig(engine: 'A' | 'B', rig: EngineRigState): void {
    this.desiredRig[engine] = rig;
  }

  public setControl(engine: 'A' | 'B', slot: number, param: number, value: number): void {
    const key = `${engine}:${slot}:${param}`;
    if (this.lastSentControl.get(key) === value) return;
    this.lastSentControl.set(key, value);
    this.post({ type: 'setControl', engine, slot, param, value });
  }

  public setSlotEnabled(engine: 'A' | 'B', slot: number, enabled: boolean): void {
    this.post({ type: 'setSlotEnabled', engine, slot, enabled });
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

  public queryState(engine: 'A' | 'B'): void {
    this.post({ type: 'queryState', engine });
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

  /* ---- Live Input ---- */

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

  /* ---- Audio Player ---- */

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

  public loadSyntheticDiRiff(): PlayerState {
    const sr = 44100;
    const dur = 6.4;
    const total = Math.round(sr * dur);
    const ctx = this.ctx || new AudioContext({ sampleRate: sr });
    const buf = ctx.createBuffer(2, total, sr);
    const chL = buf.getChannelData(0);
    const chR = buf.getChannelData(1);

    const events: Array<[number, number, number]> = [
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
