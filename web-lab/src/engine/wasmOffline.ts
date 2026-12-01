/**
 * Frost DSP Lab — Offline Reference Renderer
 *
 * Instantiates the EXACT same standalone WebAssembly binary (/wasm/frost_dsp.wasm)
 * used in the real-time AudioWorklet to render an entire AudioBuffer (plus
 * configurable delay/reverb tail) cleanly offline at 44,100 Hz with ZERO external
 * safety limiter applied, producing a reference-grade stereo WAV file.
 */
import type { CustomFcmAsset, CustomIrAsset, EngineRigState } from '../types/frost';
import { FROST_IR_FS } from '../audio/irConverter';
import { encodeStereoWav, type WavBitDepth } from '../audio/wavEncoder';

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

export async function renderOfflineThroughFrostWasm(options: {
  wasmBytes: ArrayBuffer;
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
  const { instance } = await WebAssembly.instantiate(options.wasmBytes.slice(0), {});
  const ex = instance.exports as Record<string, any>;
  if (ex._initialize) ex._initialize();

  const h = ex.frost_wasm_create_engine();
  ex.frost_wasm_prepare(h, FROST_IR_FS, 64);

  const mem = ex.memory.buffer;
  const inLView = new Float32Array(mem, ex.frost_wasm_get_input_l_ptr(h), 64);
  const inRView = new Float32Array(mem, ex.frost_wasm_get_input_r_ptr(h), 64);
  const outLView = new Float32Array(mem, ex.frost_wasm_get_output_l_ptr(h), 64);
  const outRView = new Float32Array(mem, ex.frost_wasm_get_output_r_ptr(h), 64);
  const irScratch = new Float32Array(mem, ex.frost_wasm_get_ir_scratch_ptr(h), 512);
  const fcmScratch = new Uint8Array(mem, ex.frost_wasm_get_fcm_scratch_ptr(h), 400);

  // Load any custom FCM bank entries
  options.customFcms.forEach((fcm, idx) => {
    if (idx < 64 && fcm.bytes.length === 400) {
      fcmScratch.set(fcm.bytes, 0);
      ex.frost_wasm_load_fcm(h, idx);
    }
  });

  // Configure chain cold (zero transition fade at t=0)
  const rig = options.rig;
  const types = rig.slots.map((s) => s.effectId);
  const ord = rig.order;
  ex.frost_wasm_configure_cold(h, types[0], types[1], types[2], types[3], types[4], types[5]);
  ex.frost_wasm_set_route(
    h,
    types[0], types[1], types[2], types[3], types[4], types[5],
    ord[0], ord[1], ord[2], ord[3], ord[4], ord[5],
    6
  );
  for (let i = 0; i < 6; i++) {
    const sl = rig.slots[i];
    ex.frost_wasm_set_slot_enabled(h, i, sl.enabled ? 1 : 0);
    for (let p = 0; p < sl.params.length; p++) {
      ex.frost_wasm_set_control_value(h, i, p, sl.params[p]);
    }
    if (sl.effectId === 3) {
      if (sl.irAssetId === 'identity') {
        ex.frost_wasm_load_diagnostic_ir(h, i, 1);
      } else if (sl.irAssetId && options.customIrs.has(sl.irAssetId)) {
        const asset = options.customIrs.get(sl.irAssetId)!;
        irScratch.set(asset.taps, 0);
        ex.frost_wasm_load_ir(h, i, asset.taps.length);
      } else {
        ex.frost_wasm_load_diagnostic_ir(h, i, 512);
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

  // Resample input to Frost native 44,100 Hz if needed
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
  ex.frost_wasm_destroy_engine(h);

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
  };
}
