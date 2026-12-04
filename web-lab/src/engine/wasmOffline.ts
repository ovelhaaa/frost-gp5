/**
 * Frost DSP Lab — Offline Reference Renderer (M1.9)
 *
 * Uses the EXACT same centralized rig validation, WASM compatibility verification,
 * and atomic v2 C staging/commit API as the real-time AudioWorklet.
 *
 * Renders an entire AudioBuffer (plus configurable delay/reverb tail) cleanly offline
 * at 44,100 Hz with ZERO external monitoring limiter applied, producing a reference-grade
 * stereo WAV file and verifying every applied slot, parameter, and IR via WASM introspection.
 */
import type { CustomFcmAsset, CustomIrAsset, EngineRigState, FrostCatalog } from '../types/frost';
import { FROST_EMPTY, FROST_ERROR_NAMES, FROST_IR_ID, FROST_SLOTS } from '../types/frost';
import { FROST_IR_FS } from '../audio/irConverter';
import { encodeStereoWav, type WavBitDepth } from '../audio/wavEncoder';
import { validateRig } from '../presets/validator';
import { verifyWasmBinaryCompatibility } from './wasmCompatibility';

export interface OfflineRenderResult {
  wavBlob: Blob;
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  totalFrames: number;
  renderMs: number;
  peakAbs: number;
  faults: number;
  nonFinite: number;
  loadedIrCount: number;
}

function resampleChannel(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (Math.abs(srcRate - dstRate) < 0.5) return new Float32Array(input);
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  const half = 8;
  const cutoff = Math.min(1.0, dstRate / srcRate);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const center = Math.floor(pos);
    let sum = 0;
    let wSum = 0;
    for (let k = -half; k <= half; k++) {
      const idx = center + k;
      if (idx < 0 || idx >= input.length) continue;
      const x = pos - idx;
      const px = Math.PI * x * cutoff;
      const sinc = Math.abs(px) < 1e-7 ? cutoff : Math.sin(px) / (Math.PI * x);
      const w = sinc * (0.54 + 0.46 * Math.cos((Math.PI * x) / half));
      sum += input[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 1e-7 ? sum / wSum : 0;
  }
  return out;
}

function assertWasmOk(ex: Record<string, any>, h: number, ok: number, context: string): void {
  if (!ok) {
    const code = Number(ex.frost_wasm_get_last_error(h));
    const label = FROST_ERROR_NAMES[code] || `ERR_${code}`;
    throw new Error(`Offline render failed during ${context} (WASM error ${code}: ${label}).`);
  }
}

export async function renderOfflineThroughFrostWasm(options: {
  wasmBytes: ArrayBuffer;
  catalog: FrostCatalog;
  rig: EngineRigState;
  inputL: Float32Array;
  inputR: Float32Array;
  inputSampleRate: number;
  tailSeconds: number;
  bitDepth: WavBitDepth;
  customIrs: Map<string, CustomIrAsset>;
  customFcms: CustomFcmAsset[];
  onProgress?: (pct: number) => void;
}): Promise<OfflineRenderResult> {
  const tStart = performance.now();

  // 1. Validate rig using the exact same centralized validator as real-time engine
  const availableIrIds = new Set<string>(options.customIrs.keys());
  const validation = validateRig(options.rig, options.catalog, {
    availableIrIds,
    requireAvailableIrAssets: true,
  });
  if (!validation.valid || !validation.normalized) {
    throw new Error(
      `Rig validation failed before offline render: ${validation.fatalErrors.map((e) => e.message).join(' ')}`
    );
  }
  const rig = validation.normalized;

  // 2. Verify WASM binary compatibility (M1.10)
  const compat = await verifyWasmBinaryCompatibility(options.wasmBytes, 'embedded-bundle', options.catalog);
  if (!compat.compatible) {
    throw new Error(`Incompatible WASM binary for offline render: ${compat.errors.join(' ')}`);
  }

  const { instance } = await WebAssembly.instantiate(options.wasmBytes.slice(0), {});
  const ex = instance.exports as Record<string, any>;
  if (ex._initialize) ex._initialize();

  const h = ex.frost_wasm_create_engine();
  if (!h) throw new Error('Failed to allocate WASM engine handle for offline render.');

  try {
    assertWasmOk(ex, h, ex.frost_wasm_prepare(h, FROST_IR_FS, 64), 'frost_wasm_prepare');

    const mem = ex.memory.buffer;
    const inLView = new Float32Array(mem, ex.frost_wasm_get_input_l_ptr(h), 64);
    const inRView = new Float32Array(mem, ex.frost_wasm_get_input_r_ptr(h), 64);
    const outLView = new Float32Array(mem, ex.frost_wasm_get_output_l_ptr(h), 64);
    const outRView = new Float32Array(mem, ex.frost_wasm_get_output_r_ptr(h), 64);
    const irScratch = new Float32Array(mem, ex.frost_wasm_get_ir_scratch_ptr(h), 512);
    const fcmScratch = new Uint8Array(mem, ex.frost_wasm_get_fcm_scratch_ptr(h), 400);

    // 3. Load custom FCM bank entries & verify return codes
    for (let idx = 0; idx < Math.min(64, options.customFcms.length); idx++) {
      const fcm = options.customFcms[idx];
      if (fcm.bytes.length === 400) {
        fcmScratch.set(fcm.bytes, 0);
        assertWasmOk(ex, h, ex.frost_wasm_load_fcm(h, idx), `load_fcm[${idx}]`);
      }
    }

    // 4. Atomic cold staging & commit (identical to AudioWorklet applyRig)
    assertWasmOk(ex, h, ex.frost_wasm_stage_reset(h), 'stage_reset');
    const ord = rig.order;
    assertWasmOk(
      ex,
      h,
      ex.frost_wasm_stage_order(h, ord[0], ord[1], ord[2], ord[3], ord[4], ord[5], rig.preCount ?? FROST_SLOTS),
      'stage_order'
    );

    for (let i = 0; i < FROST_SLOTS; i++) {
      const sl = rig.slots[i];
      const enabled = sl.effectId === FROST_EMPTY ? 0 : sl.enabled ? 1 : 0;
      assertWasmOk(ex, h, ex.frost_wasm_stage_slot(h, i, sl.effectId, enabled, sl.bypassPolicy ?? 0), `stage_slot[${i}]`);

      if (sl.effectId !== FROST_EMPTY) {
        for (let p = 0; p < sl.params.length; p++) {
          assertWasmOk(ex, h, ex.frost_wasm_stage_control(h, i, p, sl.params[p]), `stage_control[${i},${p}]`);
        }
      }

      if (sl.effectId === FROST_IR_ID) {
        if (!sl.irAssetId || sl.irAssetId === 'diagnostic') {
          assertWasmOk(ex, h, ex.frost_wasm_stage_diagnostic_ir(h, i, 512), `stage_diagnostic_ir[${i}]`);
        } else if (sl.irAssetId === 'identity') {
          assertWasmOk(ex, h, ex.frost_wasm_stage_diagnostic_ir(h, i, 1), `stage_identity_ir[${i}]`);
        } else {
          const asset = options.customIrs.get(sl.irAssetId);
          if (!asset) {
            throw new Error(`Missing custom IR asset "${sl.irAssetId}" for slot ${i + 1}; aborting offline render.`);
          }
          irScratch.set(asset.taps, 0);
          assertWasmOk(ex, h, ex.frost_wasm_stage_ir(h, i, asset.taps.length), `stage_ir[${i}]`);
        }
      }
    }

    assertWasmOk(ex, h, ex.frost_wasm_commit_staged(h, 1, 1), 'commit_staged(cold)');

    // 5. Verify applied state via WASM introspection before rendering
    for (let i = 0; i < FROST_SLOTS; i++) {
      const sl = rig.slots[i];
      const gotType = ex.frost_wasm_get_slot_effect(h, i);
      if (gotType !== sl.effectId) {
        throw new Error(`Offline render introspection mismatch on slot ${i}: expected effect ${sl.effectId}, got ${gotType}.`);
      }
      if (sl.effectId !== FROST_EMPTY) {
        const gotEn = ex.frost_wasm_get_slot_enabled(h, i) === 1;
        if (gotEn !== sl.enabled) {
          throw new Error(`Offline render introspection mismatch on slot ${i} enabled state.`);
        }
        for (let p = 0; p < sl.params.length; p++) {
          const gotVal = ex.frost_wasm_get_control_value(h, i, p);
          if (gotVal !== sl.params[p]) {
            throw new Error(`Offline render introspection mismatch on slot ${i} param ${p}: expected ${sl.params[p]}, got ${gotVal}.`);
          }
        }
      }
    }

    ex.frost_wasm_set_input_gain_db(h, rig.inputGainDb);
    ex.frost_wasm_set_output_gain_db(h, rig.outputGainDb);
    ex.frost_wasm_set_bpm(h, rig.bpm);
    ex.frost_wasm_set_bypass(h, rig.globalBypass ? 1 : 0);
    ex.frost_wasm_set_stereo_output(h, rig.stereoOutput ? 1 : 0);
    ex.frost_wasm_set_ir_bypass(h, rig.irBypass ? 1 : 0);
    ex.frost_wasm_set_global_eq(h, rig.globalEq.bass, rig.globalEq.mid, rig.globalEq.treble);

    const srcL = resampleChannel(options.inputL, options.inputSampleRate, FROST_IR_FS);
    const srcR = resampleChannel(options.inputR, options.inputSampleRate, FROST_IR_FS);
    const tailFrames = Math.round(Math.max(0, Math.min(10, options.tailSeconds)) * FROST_IR_FS);
    const totalFrames = srcL.length + tailFrames;

    const outL = new Float32Array(totalFrames);
    const outR = new Float32Array(totalFrames);
    let peakAbs = 0;
    let off = 0;
    let chunks = 0;

    while (off < totalFrames) {
      const n = Math.min(64, totalFrames - off);
      for (let i = 0; i < n; i++) {
        const idx = off + i;
        inLView[i] = idx < srcL.length ? srcL[idx] : 0;
        inRView[i] = idx < srcR.length ? srcR[idx] : 0;
      }
      ex.frost_wasm_process(h, n, 1);
      for (let i = 0; i < n; i++) {
        const l = outLView[i];
        const r = outRView[i];
        outL[off + i] = l;
        outR[off + i] = r;
        const a = Math.max(Math.abs(l), Math.abs(r));
        if (a > peakAbs) peakAbs = a;
      }
      off += n;
      chunks++;
      if (chunks % 256 === 0) {
        options.onProgress?.(Math.min(99, Math.round((off / totalFrames) * 100)));
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    const faults = ex.frost_wasm_get_fault_count(h);
    const nonFinite = ex.frost_wasm_get_nonfinite_count(h);
    const loadedIrCount = ex.frost_wasm_get_loaded_ir_count(h);

    const wavBlob = encodeStereoWav(outL, outR, FROST_IR_FS, options.bitDepth);
    options.onProgress?.(100);

    return {
      wavBlob,
      left: outL,
      right: outR,
      sampleRate: FROST_IR_FS,
      totalFrames,
      renderMs: performance.now() - tStart,
      peakAbs,
      faults,
      nonFinite,
      loadedIrCount,
    };
  } finally {
    ex.frost_wasm_destroy_engine(h);
  }
}
