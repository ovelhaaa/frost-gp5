/**
 * Frost DSP Lab — Real-Time AudioWorklet Processor (M1 Transactional Sync)
 *
 * Executes the unmodified C99 Frost DSP engine compiled to standalone WebAssembly
 * (frost_dsp.wasm, API v2) with:
 *   - Two independent WASM engine handles (A and B) for smooth A/B comparison
 *   - Transactional applyRig(requestId, engine, revision, snapshot, irPayloads)
 *     built on Frost's native atomic FrostPreset + frost_chain_request_preset()
 *   - Introspection-backed rigPending / rigApplied / rigRejected confirmations
 *   - Exact 64-sample internal framing ring buffer (matching Frost GP-5 blocks)
 *   - Windowed-sinc sample-rate adapter when browser AudioContext != 44100 Hz
 *   - Built-in laboratory signal generator, metering, tuner, telemetry, WAV capture
 *   - Optional monitoring safety limiter strictly external to the Frost DSP core
 *
 * Zero heap allocations inside the steady-state audio sample loop.
 */

const FROST_FS = 44100;
const FROST_BLOCK = 64;
const FROST_SLOTS = 6;
const FROST_EMPTY = 255;
const FROST_IR_ID = 3;
const EXPECTED_API_VERSION = 2;
const RING_SIZE = 2048;
const RING_MASK = RING_SIZE - 1;
const SINC_HALF = 4; // 8-tap Blackman-windowed sinc
const REC_CHUNK = 4096;

function blackmanSinc(x) {
  if (Math.abs(x) < 1e-6) return 1.0;
  const px = Math.PI * x;
  const sinc = Math.sin(px) / px;
  const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / SINC_HALF) + 0.08 * Math.cos((2 * Math.PI * x) / SINC_HALF);
  return sinc * w;
}

class RingResampler {
  constructor(channels) {
    this.channels = channels;
    this.bufL = new Float32Array(RING_SIZE);
    this.bufR = new Float32Array(RING_SIZE);
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;
  }

  reset() {
    this.bufL.fill(0);
    this.bufR.fill(0);
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;
  }

  push(l, r) {
    this.bufL[this.writePos & RING_MASK] = l;
    if (this.channels === 2) this.bufR[this.writePos & RING_MASK] = r;
    this.writePos++;
    this.available++;
  }

  canRead() {
    return this.available >= SINC_HALF * 2 + 2 && (this.writePos - this.readPos) > SINC_HALF + 1;
  }

  readSample(ratio, outPair) {
    const idx = Math.floor(this.readPos);
    const frac = this.readPos - idx;
    let sumL = 0;
    let sumR = 0;
    let norm = 0;
    for (let k = -SINC_HALF + 1; k <= SINC_HALF; k++) {
      const w = blackmanSinc(k - frac);
      const pos = (idx + k) & RING_MASK;
      sumL += this.bufL[pos] * w;
      if (this.channels === 2) sumR += this.bufR[pos] * w;
      norm += w;
    }
    const inv = norm > 1e-6 ? 1.0 / norm : 1.0;
    outPair[0] = sumL * inv;
    outPair[1] = this.channels === 2 ? sumR * inv : outPair[0];

    const prevInt = idx;
    this.readPos += ratio;
    const newInt = Math.floor(this.readPos);
    const consumed = newInt - prevInt;
    if (consumed > 0) this.available -= consumed;
  }
}

function decodeAscii(buffer, ptr, len) {
  const bytes = new Uint8Array(buffer, ptr, len);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

class FrostWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.ready = false;
    this.ex = null;
    this.mem = null;
    this.handleA = 0;
    this.handleB = 0;

    // Pre-allocated views into WASM linear memory
    this.views = { A: null, B: null };

    // Transactional state per engine
    this.pendingTx = { A: null, B: null };
    this.pendingIndividualSync = { A: false, B: false };
    this.rejectedCount = 0;
    this.lastErrorCode = 0;

    // Sample-rate & block adapters (zero-alloc)
    this.hostRate = sampleRate;
    this.needsResample = Math.abs(this.hostRate - FROST_FS) > 0.5;
    this.inRatio = this.hostRate / FROST_FS;
    this.outRatio = FROST_FS / this.hostRate;

    this.inResampler = new RingResampler(2);
    this.outResampler = new RingResampler(2);
    this.tmpPair = new Float32Array(2);

    // 44.1 kHz 64-sample block staging buffers
    this.stageInL = new Float32Array(FROST_BLOCK);
    this.stageInR = new Float32Array(FROST_BLOCK);
    this.stageDryL = new Float32Array(FROST_BLOCK);
    this.stageDryR = new Float32Array(FROST_BLOCK);
    this.stageCount = 0;

    // Direct 44.1 kHz output ring when no resampling needed
    this.directOutL = new Float32Array(RING_SIZE);
    this.directOutR = new Float32Array(RING_SIZE);
    this.directWrite = 0;
    this.directRead = 0;

    this.primeBuffers();

    // Audio routing & controls
    this.sourceMode = 'player';
    this.liveChannelMode = 'mono-l';
    this.liveInputGain = 1.0;

    // Signal generator state
    this.genWaveform = 'sine';
    this.genFreq = 440;
    this.genFreqCur = 440;
    this.genAmp = 0.25;
    this.genAmpCur = 0.25;
    this.genPhase = 0;
    this.genSweepPos = 0;
    this.genImpulsePos = 0;
    this.genRng = 0x13579bdf >>> 0;
    this.pinkB = new Float32Array(7);

    // A/B & comparison state
    this.compareMode = 'A';
    this.mixA = 1.0;
    this.mixB = 0.0;
    this.mixDry = 0.0;
    this.levelMatchGain = 1.0;
    this.levelMatchGainCur = 1.0;

    // Safety & master output (external to Frost DSP)
    this.masterGain = 0.5;
    this.masterGainCur = 0.5;
    this.masterMuted = false;
    this.safetyLimiterEnabled = true;
    this.extNonFiniteCount = 0;
    this.clipLatchedIn = false;
    this.clipLatchedOut = false;

    // Metering accumulators
    this.inPeak = 0;
    this.inSqSum = 0;
    this.outPeakL = 0;
    this.outPeakR = 0;
    this.outSqSumL = 0;
    this.outSqSumR = 0;
    this.drySqSum = 0;
    this.wetSqSum = 0;
    this.meterSamples = 0;

    // Telemetry timing
    this.blocksProcessed = 0;
    this.dspBlocksProcessed = 0;
    this.timeSumMs = 0;
    this.timePeakMs = 0;
    this.timeCount = 0;
    this.telemetryCounter = 0;
    this.telemetryInterval = Math.max(1, Math.round(this.hostRate / 128 / 25));

    // Real-time WAV recording buffers
    this.recording = false;
    this.recL = new Float32Array(REC_CHUNK);
    this.recR = new Float32Array(REC_CHUNK);
    this.recPos = 0;

    this.port.onmessage = (ev) => this.handleMessage(ev.data);
  }

  primeBuffers() {
    this.inResampler.reset();
    this.outResampler.reset();
    this.stageCount = 0;
    this.directOutL.fill(0);
    this.directOutR.fill(0);
    this.directWrite = 0;
    this.directRead = 0;

    if (this.needsResample) {
      for (let i = 0; i < SINC_HALF + 2; i++) this.inResampler.push(0, 0);
      for (let i = 0; i < 64 + SINC_HALF + 2; i++) this.outResampler.push(0, 0);
    } else {
      this.directWrite = FROST_BLOCK;
    }
  }

  initWasm(wasmBytes) {
    WebAssembly.instantiate(wasmBytes, {})
      .then(({ instance }) => {
        const ex = instance.exports;
        if (ex._initialize) ex._initialize();

        const required = [
          'frost_wasm_api_version',
          'frost_wasm_stage_reset',
          'frost_wasm_stage_slot',
          'frost_wasm_stage_order',
          'frost_wasm_stage_control',
          'frost_wasm_stage_ir',
          'frost_wasm_stage_diagnostic_ir',
          'frost_wasm_commit_staged',
          'frost_wasm_get_applied_revision',
          'frost_wasm_get_pending_revision',
          'frost_wasm_get_slot_ir_taps',
          'frost_wasm_get_loaded_ir_count',
          'frost_wasm_get_dsp_version_ptr',
          'frost_wasm_get_dsp_version_len',
        ];
        for (let i = 0; i < required.length; i++) {
          if (typeof ex[required[i]] !== 'function') {
            throw new Error(`Incompatible WASM binary: missing export "${required[i]}".`);
          }
        }

        const apiVersion = ex.frost_wasm_api_version();
        if (apiVersion !== EXPECTED_API_VERSION) {
          throw new Error(`Incompatible WASM API version v${apiVersion} (expected v${EXPECTED_API_VERSION}).`);
        }

        const nativeSr = ex.frost_wasm_get_native_sample_rate();
        const nativeBlock = ex.frost_wasm_get_native_block_size();
        const slotCount = ex.frost_wasm_get_slot_count();
        const effectCount = ex.frost_wasm_get_effect_count();
        if (nativeSr !== FROST_FS || nativeBlock !== FROST_BLOCK || slotCount !== FROST_SLOTS) {
          throw new Error(
            `Incompatible WASM DSP geometry (sr=${nativeSr}, block=${nativeBlock}, slots=${slotCount}).`
          );
        }

        const dspVersion = decodeAscii(
          ex.memory.buffer,
          ex.frost_wasm_get_dsp_version_ptr(),
          ex.frost_wasm_get_dsp_version_len()
        );

        this.ex = ex;
        this.mem = ex.memory.buffer;
        this.handleA = ex.frost_wasm_create_engine();
        this.handleB = ex.frost_wasm_create_engine();
        if (!this.handleA || !this.handleB) {
          throw new Error('Failed to allocate WASM engine handles A/B.');
        }
        if (!ex.frost_wasm_prepare(this.handleA, FROST_FS, FROST_BLOCK) ||
            !ex.frost_wasm_prepare(this.handleB, FROST_FS, FROST_BLOCK)) {
          throw new Error('Failed to prepare WASM engines at 44,100 Hz / 64 samples.');
        }

        this.bindViews('A', this.handleA);
        this.bindViews('B', this.handleB);
        this.ready = true;

        this.port.postMessage({
          type: 'ready',
          apiVersion,
          dspVersion,
          effectCount,
          slotCount,
          nativeSampleRate: nativeSr,
          nativeBlockSize: nativeBlock,
          hostSampleRate: this.hostRate,
          resampled: this.needsResample,
          engineStateBytes: ex.frost_wasm_get_engine_state_bytes(),
          wasmMemoryBytes: this.mem.byteLength,
          cycleBudget: ex.frost_wasm_get_chain_cycle_budget(),
          latencySamples: this.getAdapterLatencySamples(),
        });
      })
      .catch((err) => {
        this.port.postMessage({
          type: 'error',
          message: err && err.message ? err.message : String(err),
        });
      });
  }

  bindViews(key, h) {
    const ex = this.ex;
    const buf = ex.memory.buffer;
    this.views[key] = {
      handle: h,
      inL: new Float32Array(buf, ex.frost_wasm_get_input_l_ptr(h), FROST_BLOCK),
      inR: new Float32Array(buf, ex.frost_wasm_get_input_r_ptr(h), FROST_BLOCK),
      outL: new Float32Array(buf, ex.frost_wasm_get_output_l_ptr(h), FROST_BLOCK),
      outR: new Float32Array(buf, ex.frost_wasm_get_output_r_ptr(h), FROST_BLOCK),
      irScratch: new Float32Array(buf, ex.frost_wasm_get_ir_scratch_ptr(h), 512),
      fcmScratch: new Uint8Array(buf, ex.frost_wasm_get_fcm_scratch_ptr(h), 400),
    };
  }

  getHandle(target) {
    return target === 'B' ? this.handleB : this.handleA;
  }

  getAdapterLatencySamples() {
    if (!this.needsResample) return FROST_BLOCK;
    return Math.round((FROST_BLOCK + SINC_HALF * 2) * (this.hostRate / FROST_FS));
  }

  /**
   * Read the true, verified DSP state directly from WASM introspection exports.
   * Called only on control/transaction boundaries, never inside the sample loop.
   */
  readActualRigState(target) {
    const ex = this.ex;
    const key = target === 'B' ? 'B' : 'A';
    const h = this.getHandle(key);
    const order = [];
    for (let pos = 0; pos < FROST_SLOTS; pos++) {
      order.push(ex.frost_wasm_get_slot_order(h, pos));
    }
    const slots = [];
    for (let i = 0; i < FROST_SLOTS; i++) {
      const effectId = ex.frost_wasm_get_slot_effect(h, i);
      const enabled = ex.frost_wasm_get_slot_enabled(h, i) === 1;
      const bypassPolicy = ex.frost_wasm_get_slot_bypass_policy(h, i);
      const paramCount = effectId !== FROST_EMPTY ? ex.frost_wasm_get_effect_param_count(effectId) : 0;
      const params = [];
      for (let p = 0; p < paramCount; p++) {
        params.push(ex.frost_wasm_get_control_value(h, i, p));
      }
      const irTaps = effectId === FROST_IR_ID ? ex.frost_wasm_get_slot_ir_taps(h, i) : 0;
      slots.push({ effectId, enabled, bypassPolicy, params, irTaps });
    }
    return {
      engine: key,
      appliedRevision: ex.frost_wasm_get_applied_revision(h) >>> 0,
      pendingRevision: ex.frost_wasm_get_pending_revision(h) >>> 0,
      transitionState: ex.frost_wasm_get_transition_state(h),
      order,
      preCount: ex.frost_wasm_get_pre_count(h),
      slots,
      loadedIrCount: ex.frost_wasm_get_loaded_ir_count(h),
      faults: ex.frost_wasm_get_fault_count(h),
      nonFinite: ex.frost_wasm_get_nonfinite_count(h),
      lastError: ex.frost_wasm_get_last_error(h),
    };
  }

  emitRejection(target, requestId, revision, code, reason) {
    this.rejectedCount++;
    this.lastErrorCode = code;
    this.port.postMessage({
      type: 'rigRejected',
      engine: target,
      requestId,
      revision,
      errorCode: code,
      reason,
      actualState: this.readActualRigState(target),
    });
  }

  handleApplyRig(msg) {
    const ex = this.ex;
    const target = msg.engine === 'B' ? 'B' : 'A';
    const h = this.getHandle(target);
    const v = this.views[target];
    const requestId = msg.requestId || 0;
    const revision = (msg.revision || 0) >>> 0;
    const s = msg.snapshot;
    const irPayloads = msg.irPayloads || {};

    if (!s || !Array.isArray(s.slots) || s.slots.length !== FROST_SLOTS) {
      this.emitRejection(target, requestId, revision, 16, 'Invalid rig snapshot payload.');
      return;
    }

    if (!ex.frost_wasm_stage_reset(h)) {
      this.emitRejection(target, requestId, revision, ex.frost_wasm_get_last_error(h), 'Failed to reset staging buffer.');
      return;
    }

    const order = s.order || [0, 1, 2, 3, 4, 5];
    const preCount = typeof s.preCount === 'number' ? s.preCount : FROST_SLOTS;
    if (!ex.frost_wasm_stage_order(h, order[0], order[1], order[2], order[3], order[4], order[5], preCount)) {
      this.emitRejection(
        target,
        requestId,
        revision,
        ex.frost_wasm_get_last_error(h),
        'Invalid routing order permutation or preCount.'
      );
      return;
    }

    for (let i = 0; i < FROST_SLOTS; i++) {
      const sl = s.slots[i];
      const effId = sl.effectId;
      const enabled = effId === FROST_EMPTY ? 0 : sl.enabled ? 1 : 0;
      const policy = typeof sl.bypassPolicy === 'number' ? sl.bypassPolicy : 0;
      if (!ex.frost_wasm_stage_slot(h, i, effId, enabled, policy)) {
        this.emitRejection(
          target,
          requestId,
          revision,
          ex.frost_wasm_get_last_error(h),
          `Slot ${i} rejected effectId=${effId}.`
        );
        return;
      }

      if (effId !== FROST_EMPTY && Array.isArray(sl.params)) {
        for (let p = 0; p < sl.params.length; p++) {
          if (!ex.frost_wasm_stage_control(h, i, p, sl.params[p])) {
            this.emitRejection(
              target,
              requestId,
              revision,
              ex.frost_wasm_get_last_error(h),
              `Slot ${i} param ${p} value ${sl.params[p]} rejected by Frost DSP.`
            );
            return;
          }
        }
      }

      if (effId === FROST_IR_ID) {
        const irp = irPayloads[i];
        if (!irp) {
          this.emitRejection(
            target,
            requestId,
            revision,
            11,
            `Slot ${i} requires an IR payload (missing custom IR is never silently replaced).`
          );
          return;
        }
        let irOk = 0;
        if (irp.mode === 'identity') {
          irOk = ex.frost_wasm_stage_diagnostic_ir(h, i, 1);
        } else if (irp.mode === 'diagnostic') {
          irOk = ex.frost_wasm_stage_diagnostic_ir(h, i, 512);
        } else if (irp.mode === 'custom' && irp.taps && irp.taps.length > 0 && irp.taps.length <= 512) {
          v.irScratch.set(irp.taps, 0);
          irOk = ex.frost_wasm_stage_ir(h, i, irp.taps.length);
        }
        if (!irOk) {
          this.emitRejection(
            target,
            requestId,
            revision,
            ex.frost_wasm_get_last_error(h),
            `Slot ${i} IR payload rejected (L1 norm, tap count, or non-finite values).`
          );
          return;
        }
      }
    }

    const commitOk = ex.frost_wasm_commit_staged(h, revision, msg.cold ? 1 : 0);
    if (!commitOk) {
      this.emitRejection(
        target,
        requestId,
        revision,
        ex.frost_wasm_get_last_error(h),
        'Frost DSP rejected atomic FrostPreset commit (workspace limit or validation failure).'
      );
      return;
    }

    // Apply global controls alongside the committed preset
    if (typeof s.inputGainDb === 'number') ex.frost_wasm_set_input_gain_db(h, s.inputGainDb);
    if (typeof s.outputGainDb === 'number') ex.frost_wasm_set_output_gain_db(h, s.outputGainDb);
    if (typeof s.bpm === 'number') ex.frost_wasm_set_bpm(h, s.bpm);
    if (typeof s.globalBypass === 'boolean') ex.frost_wasm_set_bypass(h, s.globalBypass ? 1 : 0);
    if (typeof s.stereoOutput === 'boolean') ex.frost_wasm_set_stereo_output(h, s.stereoOutput ? 1 : 0);
    if (typeof s.irBypass === 'boolean') ex.frost_wasm_set_ir_bypass(h, s.irBypass ? 1 : 0);
    if (s.globalEq) ex.frost_wasm_set_global_eq(h, s.globalEq.bass, s.globalEq.mid, s.globalEq.treble);

    const appliedRev = ex.frost_wasm_get_applied_revision(h) >>> 0;
    const transState = ex.frost_wasm_get_transition_state(h);

    if (appliedRev === revision && transState === 0) {
      this.pendingTx[target] = null;
      this.port.postMessage({
        type: 'rigApplied',
        engine: target,
        requestId,
        revision,
        actualState: this.readActualRigState(target),
      });
    } else {
      this.pendingTx[target] = { requestId, revision };
      this.port.postMessage({
        type: 'rigPending',
        engine: target,
        requestId,
        revision,
        transitionState: transState,
      });
    }
  }

  checkPendingConfirmations(key) {
    const ex = this.ex;
    const h = this.getHandle(key);
    const tx = this.pendingTx[key];
    if (tx) {
      const appliedRev = ex.frost_wasm_get_applied_revision(h) >>> 0;
      const transState = ex.frost_wasm_get_transition_state(h);
      if (appliedRev >= tx.revision && transState === 0) {
        this.pendingTx[key] = null;
        this.port.postMessage({
          type: 'rigApplied',
          engine: key,
          requestId: tx.requestId,
          revision: tx.revision,
          actualState: this.readActualRigState(key),
        });
      }
    } else if (this.pendingIndividualSync[key] && ex.frost_wasm_get_transition_state(h) === 0) {
      this.pendingIndividualSync[key] = false;
      this.port.postMessage({
        type: 'stateSync',
        engine: key,
        actualState: this.readActualRigState(key),
      });
    }
  }

  handleMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'init') {
      this.initWasm(msg.wasmBytes);
      return;
    }

    switch (msg.type) {
      case 'setSourceMode':
        this.sourceMode = msg.mode;
        return;
      case 'setLiveConfig':
        if (msg.channelMode) this.liveChannelMode = msg.channelMode;
        if (typeof msg.gain === 'number') this.liveInputGain = msg.gain;
        return;
      case 'setGenerator':
        if (msg.waveform) this.genWaveform = msg.waveform;
        if (typeof msg.freq === 'number') this.genFreq = Math.max(20, Math.min(20000, msg.freq));
        if (typeof msg.amp === 'number') this.genAmp = Math.max(0, Math.min(0.95, msg.amp));
        if (msg.triggerImpulse) this.genImpulsePos = 0;
        return;
      case 'setCompareMode':
        this.compareMode = msg.mode;
        return;
      case 'setLevelMatch':
        this.levelMatchGain = Math.max(0.1, Math.min(4.0, msg.gain || 1.0));
        return;
      case 'setSafety':
        if (typeof msg.masterGain === 'number') this.masterGain = Math.max(0, Math.min(1.5, msg.masterGain));
        if (typeof msg.muted === 'boolean') this.masterMuted = msg.muted;
        if (typeof msg.limiter === 'boolean') this.safetyLimiterEnabled = msg.limiter;
        return;
      case 'clearClips':
        this.clipLatchedIn = false;
        this.clipLatchedOut = false;
        this.timePeakMs = 0;
        return;
      case 'setRecording':
        if (msg.active) {
          this.recPos = 0;
          this.recording = true;
        } else {
          if (this.recording && this.recPos > 0) {
            const l = this.recL.slice(0, this.recPos);
            const r = this.recR.slice(0, this.recPos);
            this.port.postMessage({ type: 'recChunk', l, r, final: true }, [l.buffer, r.buffer]);
          } else {
            this.port.postMessage({ type: 'recChunk', l: new Float32Array(0), r: new Float32Array(0), final: true });
          }
          this.recording = false;
          this.recPos = 0;
        }
        return;
      default:
        break;
    }

    if (!this.ready || !this.ex) return;
    const ex = this.ex;
    const target = msg.engine === 'B' ? 'B' : 'A';
    const h = this.getHandle(target);
    const v = this.views[target];

    const reportOpFailure = (op) => {
      const code = ex.frost_wasm_get_last_error(h);
      this.rejectedCount++;
      this.lastErrorCode = code;
      this.port.postMessage({
        type: 'engineError',
        engine: target,
        op,
        code,
        requestId: msg.requestId || 0,
        actualState: this.readActualRigState(target),
      });
    };

    switch (msg.type) {
      case 'applyRig':
        this.handleApplyRig(msg);
        break;
      case 'queryState':
        this.port.postMessage({
          type: 'stateSync',
          engine: target,
          actualState: this.readActualRigState(target),
        });
        break;
      case 'setSlotEffect': {
        const ok = ex.frost_wasm_set_slot_effect(h, msg.slot, msg.effectId);
        if (!ok) {
          reportOpFailure('setSlotEffect');
          break;
        }
        if (msg.effectId === FROST_IR_ID) {
          const irOk = ex.frost_wasm_load_diagnostic_ir(h, msg.slot, 512);
          if (!irOk) reportOpFailure('loadDiagnosticIr');
        }
        if (ex.frost_wasm_get_transition_state(h) === 0) {
          this.port.postMessage({ type: 'stateSync', engine: target, actualState: this.readActualRigState(target) });
        } else {
          this.pendingIndividualSync[target] = true;
        }
        break;
      }
      case 'setSlotEnabled': {
        const ok = ex.frost_wasm_set_slot_enabled(h, msg.slot, msg.enabled ? 1 : 0);
        if (!ok) reportOpFailure('setSlotEnabled');
        else if (ex.frost_wasm_get_transition_state(h) === 0) {
          this.port.postMessage({ type: 'stateSync', engine: target, actualState: this.readActualRigState(target) });
        } else {
          this.pendingIndividualSync[target] = true;
        }
        break;
      }
      case 'moveSlot': {
        const ok = ex.frost_wasm_move_slot(h, msg.fromPos, msg.toPos);
        if (!ok) reportOpFailure('moveSlot');
        else if (ex.frost_wasm_get_transition_state(h) === 0) {
          this.port.postMessage({ type: 'stateSync', engine: target, actualState: this.readActualRigState(target) });
        } else {
          this.pendingIndividualSync[target] = true;
        }
        break;
      }
      case 'setControl': {
        const ok = ex.frost_wasm_set_control_value(h, msg.slot, msg.param, msg.value);
        if (!ok) reportOpFailure('setControl');
        break;
      }
      case 'setGlobal':
        if (typeof msg.inputGainDb === 'number') ex.frost_wasm_set_input_gain_db(h, msg.inputGainDb);
        if (typeof msg.outputGainDb === 'number') ex.frost_wasm_set_output_gain_db(h, msg.outputGainDb);
        if (typeof msg.bpm === 'number') ex.frost_wasm_set_bpm(h, msg.bpm);
        if (typeof msg.bypass === 'boolean') ex.frost_wasm_set_bypass(h, msg.bypass ? 1 : 0);
        if (typeof msg.stereoOutput === 'boolean') ex.frost_wasm_set_stereo_output(h, msg.stereoOutput ? 1 : 0);
        if (typeof msg.irBypass === 'boolean') ex.frost_wasm_set_ir_bypass(h, msg.irBypass ? 1 : 0);
        if (msg.globalEq) ex.frost_wasm_set_global_eq(h, msg.globalEq.bass, msg.globalEq.mid, msg.globalEq.treble);
        if (typeof msg.tunerEnabled === 'boolean') ex.frost_wasm_set_tuner_enabled(h, msg.tunerEnabled ? 1 : 0);
        break;
      case 'loadIr': {
        const taps = msg.taps;
        if (!taps || taps.length === 0 || taps.length > 512) {
          this.rejectedCount++;
          this.lastErrorCode = 11;
          this.port.postMessage({
            type: 'irLoaded',
            engine: target,
            slot: msg.slot,
            ok: false,
            errorCode: 11,
            taps: 0,
          });
          break;
        }
        v.irScratch.set(taps, 0);
        const ok = ex.frost_wasm_load_ir(h, msg.slot, taps.length);
        const code = ex.frost_wasm_get_last_error(h);
        if (!ok) {
          this.rejectedCount++;
          this.lastErrorCode = code;
        }
        this.port.postMessage({
          type: 'irLoaded',
          engine: target,
          slot: msg.slot,
          ok: !!ok,
          errorCode: code,
          taps: taps.length,
        });
        if (ok) {
          if (ex.frost_wasm_get_transition_state(h) === 0) {
            this.port.postMessage({ type: 'stateSync', engine: target, actualState: this.readActualRigState(target) });
          } else {
            this.pendingIndividualSync[target] = true;
          }
        }
        break;
      }
      case 'loadDiagnosticIr': {
        const taps = msg.taps || 512;
        const ok = ex.frost_wasm_load_diagnostic_ir(h, msg.slot, taps);
        const code = ex.frost_wasm_get_last_error(h);
        if (!ok) {
          this.rejectedCount++;
          this.lastErrorCode = code;
        }
        this.port.postMessage({
          type: 'irLoaded',
          engine: target,
          slot: msg.slot,
          ok: !!ok,
          errorCode: code,
          taps,
        });
        if (ok) {
          if (ex.frost_wasm_get_transition_state(h) === 0) {
            this.port.postMessage({ type: 'stateSync', engine: target, actualState: this.readActualRigState(target) });
          } else {
            this.pendingIndividualSync[target] = true;
          }
        }
        break;
      }
      case 'loadFcm': {
        const bytes = msg.bytes;
        if (bytes && bytes.length === 400) {
          v.fcmScratch.set(bytes, 0);
          const ok = ex.frost_wasm_load_fcm(h, msg.modelIndex || 0);
          const code = ex.frost_wasm_get_last_error(h);
          if (!ok) {
            this.rejectedCount++;
            this.lastErrorCode = code;
          }
          this.port.postMessage({
            type: 'fcmLoaded',
            engine: target,
            modelIndex: msg.modelIndex || 0,
            ok: !!ok,
            errorCode: code,
          });
        }
        break;
      }
      case 'clearFcm':
        ex.frost_wasm_clear_fcm(h, msg.modelIndex || 0);
        break;
      case 'reset':
        ex.frost_wasm_reset(h);
        break;
      default:
        break;
    }
  }

  nextGeneratorSample() {
    this.genFreqCur += (this.genFreq - this.genFreqCur) * 0.004;
    this.genAmpCur += (this.genAmp - this.genAmpCur) * 0.004;
    const amp = this.genAmpCur;
    const sr = this.hostRate;

    switch (this.genWaveform) {
      case 'silence':
        return 0;
      case 'sine': {
        this.genPhase += (2 * Math.PI * this.genFreqCur) / sr;
        if (this.genPhase > 2 * Math.PI) this.genPhase -= 2 * Math.PI;
        return Math.sin(this.genPhase) * amp;
      }
      case 'multitone': {
        const base = this.genFreqCur * 0.25;
        this.genPhase += (2 * Math.PI * base) / sr;
        if (this.genPhase > 2048 * Math.PI) this.genPhase -= 2048 * Math.PI;
        const p = this.genPhase;
        const s =
          0.34 * Math.sin(p) +
          0.26 * Math.sin(p * 2.0) +
          0.20 * Math.sin(p * 2.9966) +
          0.12 * Math.sin(p * 4.0) +
          0.08 * Math.sin(p * 5.993);
        return s * amp;
      }
      case 'impulse': {
        const period = Math.round(sr);
        const val = this.genImpulsePos === 0 ? amp * 2.0 : 0;
        this.genImpulsePos = (this.genImpulsePos + 1) % period;
        return val;
      }
      case 'sweep': {
        const durSamples = sr * 4;
        const tNorm = this.genSweepPos / durSamples;
        const f = 40 * Math.pow(400, tNorm);
        this.genPhase += (2 * Math.PI * f) / sr;
        if (this.genPhase > 2 * Math.PI) this.genPhase -= 2 * Math.PI;
        this.genSweepPos = (this.genSweepPos + 1) % durSamples;
        return Math.sin(this.genPhase) * amp;
      }
      case 'white': {
        let x = this.genRng;
        x = (x ^ (x << 13)) >>> 0;
        x = (x ^ (x >>> 17)) >>> 0;
        x = (x ^ (x << 5)) >>> 0;
        this.genRng = x;
        return ((x & 0xffff) / 32768.0 - 1.0) * amp;
      }
      case 'pink': {
        let x = this.genRng;
        x = (x ^ (x << 13)) >>> 0;
        x = (x ^ (x >>> 17)) >>> 0;
        x = (x ^ (x << 5)) >>> 0;
        this.genRng = x;
        const white = (x & 0xffff) / 32768.0 - 1.0;
        const b = this.pinkB;
        b[0] = 0.99886 * b[0] + white * 0.0555179;
        b[1] = 0.99332 * b[1] + white * 0.0750759;
        b[2] = 0.96900 * b[2] + white * 0.1538520;
        b[3] = 0.86650 * b[3] + white * 0.3104856;
        b[4] = 0.55000 * b[4] + white * 0.5329522;
        b[5] = -0.7616 * b[5] - white * 0.0168980;
        const pink = (b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + white * 0.5362) * 0.14;
        b[6] = white * 0.115926;
        return pink * amp;
      }
      default:
        return 0;
    }
  }

  processFrost64Block() {
    const ex = this.ex;
    const vA = this.views.A;
    const vB = this.views.B;

    const targetA = this.compareMode === 'A' ? 1.0 : 0.0;
    const targetB = this.compareMode === 'B' ? 1.0 : 0.0;
    const targetDry = this.compareMode === 'DRY' ? 1.0 : 0.0;

    // Step inactive engine briefly if it has a pending route/preset transition so it commits deterministically
    const transA = ex.frost_wasm_get_transition_state(this.handleA) !== 0 || this.pendingTx.A !== null || this.pendingIndividualSync.A;
    const transB = ex.frost_wasm_get_transition_state(this.handleB) !== 0 || this.pendingTx.B !== null || this.pendingIndividualSync.B;
    const needA = targetA > 0 || this.mixA > 1e-4 || transA;
    const needB = targetB > 0 || this.mixB > 1e-4 || transB;

    const isStereoIn = this.sourceMode === 'player' || (this.sourceMode === 'live' && this.liveChannelMode === 'stereo') ? 1 : 0;

    if (needA) {
      vA.inL.set(this.stageInL);
      vA.inR.set(this.stageInR);
      ex.frost_wasm_process(this.handleA, FROST_BLOCK, isStereoIn);
      this.checkPendingConfirmations('A');
    }
    if (needB) {
      vB.inL.set(this.stageInL);
      vB.inR.set(this.stageInR);
      ex.frost_wasm_process(this.handleB, FROST_BLOCK, isStereoIn);
      this.checkPendingConfirmations('B');
    }
    this.dspBlocksProcessed++;

    const stepA = (targetA - this.mixA) / FROST_BLOCK;
    const stepB = (targetB - this.mixB) / FROST_BLOCK;
    const stepD = (targetDry - this.mixDry) / FROST_BLOCK;

    for (let i = 0; i < FROST_BLOCK; i++) {
      this.mixA += stepA;
      this.mixB += stepB;
      this.mixDry += stepD;
      this.levelMatchGainCur += (this.levelMatchGain - this.levelMatchGainCur) * 0.02;

      const aL = needA ? vA.outL[i] : 0;
      const aR = needA ? vA.outR[i] : 0;
      const bL = needB ? vB.outL[i] : 0;
      const bR = needB ? vB.outR[i] : 0;
      const dL = this.stageDryL[i];
      const dR = this.stageDryR[i];

      const wetSampleL = this.compareMode === 'B' ? bL : aL;
      this.drySqSum += dL * dL;
      this.wetSqSum += wetSampleL * wetSampleL;

      const outL = (aL * this.mixA + bL * this.mixB) * this.levelMatchGainCur + dL * this.mixDry;
      const outR = (aR * this.mixA + bR * this.mixB) * this.levelMatchGainCur + dR * this.mixDry;

      if (this.needsResample) {
        this.outResampler.push(outL, outR);
      } else {
        this.directOutL[this.directWrite & RING_MASK] = outL;
        this.directOutR[this.directWrite & RING_MASK] = outR;
        this.directWrite++;
      }
    }

    this.mixA = targetA;
    this.mixB = targetB;
    this.mixDry = targetDry;
    this.stageCount = 0;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const n = outL.length;

    if (!this.ready) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

    const inp = inputs[0];
    const hasInL = inp && inp.length > 0 && inp[0];
    const hasInR = inp && inp.length > 1 && inp[1];
    const inCh0 = hasInL ? inp[0] : null;
    const inCh1 = hasInR ? inp[1] : null;

    for (let i = 0; i < n; i++) {
      let sL = 0;
      let sR = 0;
      if (this.sourceMode === 'generator') {
        sL = this.nextGeneratorSample();
        sR = sL;
      } else if (this.sourceMode === 'live') {
        const rawL = inCh0 ? inCh0[i] : 0;
        const rawR = inCh1 ? inCh1[i] : rawL;
        if (this.liveChannelMode === 'mono-r') {
          sL = rawR * this.liveInputGain;
          sR = sL;
        } else if (this.liveChannelMode === 'stereo') {
          sL = rawL * this.liveInputGain;
          sR = rawR * this.liveInputGain;
        } else {
          sL = rawL * this.liveInputGain;
          sR = sL;
        }
      } else {
        sL = inCh0 ? inCh0[i] : 0;
        sR = inCh1 ? inCh1[i] : sL;
      }

      if (!Number.isFinite(sL)) { sL = 0; this.extNonFiniteCount++; }
      if (!Number.isFinite(sR)) { sR = 0; this.extNonFiniteCount++; }

      const absIn = Math.max(Math.abs(sL), Math.abs(sR));
      if (absIn > this.inPeak) this.inPeak = absIn;
      if (absIn >= 0.999) this.clipLatchedIn = true;
      this.inSqSum += 0.5 * (sL * sL + sR * sR);

      if (this.needsResample) {
        this.inResampler.push(sL, sR);
        while (this.inResampler.canRead()) {
          this.inResampler.readSample(this.inRatio, this.tmpPair);
          this.stageInL[this.stageCount] = this.tmpPair[0];
          this.stageInR[this.stageCount] = this.tmpPair[1];
          this.stageDryL[this.stageCount] = this.tmpPair[0];
          this.stageDryR[this.stageCount] = this.tmpPair[1];
          this.stageCount++;
          if (this.stageCount === FROST_BLOCK) {
            this.processFrost64Block();
          }
        }
      } else {
        this.stageInL[this.stageCount] = sL;
        this.stageInR[this.stageCount] = sR;
        this.stageDryL[this.stageCount] = sL;
        this.stageDryR[this.stageCount] = sR;
        this.stageCount++;
        if (this.stageCount === FROST_BLOCK) {
          this.processFrost64Block();
        }
      }
    }

    const targetMaster = this.masterMuted ? 0.0 : this.masterGain;

    for (let i = 0; i < n; i++) {
      let yL = 0;
      let yR = 0;
      if (this.needsResample) {
        if (this.outResampler.canRead()) {
          this.outResampler.readSample(this.outRatio, this.tmpPair);
          yL = this.tmpPair[0];
          yR = this.tmpPair[1];
        }
      } else if (this.directRead < this.directWrite) {
        yL = this.directOutL[this.directRead & RING_MASK];
        yR = this.directOutR[this.directRead & RING_MASK];
        this.directRead++;
      }

      if (!Number.isFinite(yL)) { yL = 0; this.extNonFiniteCount++; }
      if (!Number.isFinite(yR)) { yR = 0; this.extNonFiniteCount++; }

      this.masterGainCur += (targetMaster - this.masterGainCur) * 0.01;
      yL *= this.masterGainCur;
      yR *= this.masterGainCur;

      if (this.safetyLimiterEnabled) {
        const aL = Math.abs(yL);
        if (aL > 0.92) {
          yL = Math.sign(yL) * (0.92 + 0.06 * Math.tanh((aL - 0.92) / 0.06));
        }
        const aR = Math.abs(yR);
        if (aR > 0.92) {
          yR = Math.sign(yR) * (0.92 + 0.06 * Math.tanh((aR - 0.92) / 0.06));
        }
      }

      const absL = Math.abs(yL);
      const absR = Math.abs(yR);
      if (absL > this.outPeakL) this.outPeakL = absL;
      if (absR > this.outPeakR) this.outPeakR = absR;
      if (absL >= 0.99 || absR >= 0.99) this.clipLatchedOut = true;
      this.outSqSumL += yL * yL;
      this.outSqSumR += yR * yR;

      outL[i] = yL;
      if (outR) outR[i] = yR;

      if (this.recording) {
        this.recL[this.recPos] = yL;
        this.recR[this.recPos] = yR;
        this.recPos++;
        if (this.recPos === REC_CHUNK) {
          const lCopy = this.recL.slice();
          const rCopy = this.recR.slice();
          this.port.postMessage({ type: 'recChunk', l: lCopy, r: rCopy, final: false }, [lCopy.buffer, rCopy.buffer]);
          this.recPos = 0;
        }
      }
    }

    this.meterSamples += n;
    this.blocksProcessed++;

    const dt = (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) - t0;
    if (dt >= 0) {
      this.timeSumMs += dt;
      if (dt > this.timePeakMs) this.timePeakMs = dt;
      this.timeCount++;
    }

    this.telemetryCounter++;
    if (this.telemetryCounter >= this.telemetryInterval) {
      const hActive = this.compareMode === 'B' ? this.handleB : this.handleA;
      const ex = this.ex;
      const ms = Math.max(1, this.meterSamples);
      const quantumBudgetMs = (n / this.hostRate) * 1000.0;
      const avgMs = this.timeCount > 0 ? this.timeSumMs / this.timeCount : 0;

      this.port.postMessage({
        type: 'telemetry',
        inPeak: this.inPeak,
        inRms: Math.sqrt(this.inSqSum / ms),
        outPeakL: this.outPeakL,
        outPeakR: this.outPeakR,
        outRmsL: Math.sqrt(this.outSqSumL / ms),
        outRmsR: Math.sqrt(this.outSqSumR / ms),
        dryRms: Math.sqrt(this.drySqSum / Math.max(1, ms)),
        wetRms: Math.sqrt(this.wetSqSum / Math.max(1, ms)),
        clipIn: this.clipLatchedIn,
        clipOut: this.clipLatchedOut,
        avgProcessMs: avgMs,
        peakProcessMs: this.timePeakMs,
        quantumBudgetMs,
        dspCycleEstimate: ex.frost_wasm_get_chain_cycle_estimate(hActive),
        dspCycleBudget: ex.frost_wasm_get_chain_cycle_budget(),
        faults: ex.frost_wasm_get_fault_count(this.handleA) + ex.frost_wasm_get_fault_count(this.handleB),
        nonFinite: ex.frost_wasm_get_nonfinite_count(this.handleA) + ex.frost_wasm_get_nonfinite_count(this.handleB) + this.extNonFiniteCount,
        sideRouteOk: !!ex.frost_wasm_get_side_route_ok(hActive),
        sideUsed: !!ex.frost_wasm_get_side_used(hActive),
        tunerFreq: ex.frost_wasm_get_tuner_freq(hActive),
        tunerClarity: ex.frost_wasm_get_tuner_clarity(hActive),
        tunerSeq: ex.frost_wasm_get_tuner_seq(hActive),
        blocksProcessed: this.blocksProcessed,
        dspBlocksProcessed: this.dspBlocksProcessed,
        hostSampleRate: this.hostRate,
        nativeSampleRate: FROST_FS,
        quantumSize: n,
        nativeBlockSize: FROST_BLOCK,
        resampled: this.needsResample,
        latencySamples: this.getAdapterLatencySamples(),
        transitionState: ex.frost_wasm_get_transition_state(hActive),
        appliedRevisionA: ex.frost_wasm_get_applied_revision(this.handleA) >>> 0,
        pendingRevisionA: ex.frost_wasm_get_pending_revision(this.handleA) >>> 0,
        appliedRevisionB: ex.frost_wasm_get_applied_revision(this.handleB) >>> 0,
        pendingRevisionB: ex.frost_wasm_get_pending_revision(this.handleB) >>> 0,
        rejectedCount: this.rejectedCount,
        lastErrorCode: this.lastErrorCode,
        loadedIrCount: ex.frost_wasm_get_loaded_ir_count(hActive),
      });

      this.inPeak = 0;
      this.inSqSum = 0;
      this.outPeakL = 0;
      this.outPeakR = 0;
      this.outSqSumL = 0;
      this.outSqSumR = 0;
      this.drySqSum = 0;
      this.wetSqSum = 0;
      this.meterSamples = 0;
      this.timeSumMs = 0;
      this.timeCount = 0;
      this.telemetryCounter = 0;
    }

    return true;
  }
}

registerProcessor('frost-dsp-processor', FrostWorkletProcessor);
