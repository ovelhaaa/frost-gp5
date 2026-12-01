/**
 * Frost DSP Lab — Cabinet IR Converter & FCM 400-byte Record Validator
 *
 * Ports Frost's exact cabinet IR rules (web/ir.js & effects/cabinet_ir/ir.c):
 *   - 44,100 Hz mono target
 *   - Maximum 512 taps
 *   - Normalized so L1 norm <= 8.0 and individual taps within [-8.0, +8.0]
 *   - Windowed-sinc resampling when source WAV sample rate != 44,100 Hz
 *
 * Also validates 400-byte Frost Capture Model (.fcm) records using the exact
 * zlib/IEEE CRC-32 used in effects/fcm/fcm_transfer.c.
 */
import type { CustomFcmAsset, CustomIrAsset, IrDiagnostics } from '../types/frost';

export const FROST_IR_FS = 44100;
export const FROST_IR_MAX_TAPS = 512;
export const FROST_IR_MAX_L1 = 8.0;
export const FROST_FCM_BYTES = 400;

function windowedSincResample(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate) return new Float32Array(input);
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  const half = 16;
  const cutoff = Math.min(1.0, dstRate / srcRate);

  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const center = Math.floor(pos);
    let acc = 0;
    let wSum = 0;
    for (let k = -half; k <= half; k++) {
      const idx = center + k;
      if (idx < 0 || idx >= input.length) continue;
      const x = pos - idx;
      const px = Math.PI * x * cutoff;
      const sinc = Math.abs(px) < 1e-7 ? cutoff : (Math.sin(px) / (Math.PI * x));
      const win = 0.54 + 0.46 * Math.cos((Math.PI * x) / half);
      const w = sinc * win;
      acc += input[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 1e-7 ? acc / wSum : 0;
  }
  return out;
}

export async function convertAudioFileToFrostIr(
  file: File,
  audioCtx?: AudioContext
): Promise<CustomIrAsset> {
  const arrayBuf = await file.arrayBuffer();
  const ctx = audioCtx || new AudioContext();
  const shouldClose = !audioCtx;
  try {
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    const srcRate = decoded.sampleRate;
    const srcChannels = decoded.numberOfChannels;
    const srcFrames = decoded.length;

    // Take left channel (standard mono cabinet IR practice; average if stereo L is silent)
    const ch0 = decoded.getChannelData(0);
    const mono = new Float32Array(srcFrames);
    if (srcChannels > 1) {
      const ch1 = decoded.getChannelData(1);
      for (let i = 0; i < srcFrames; i++) mono[i] = 0.5 * (ch0[i] + ch1[i]);
    } else {
      mono.set(ch0);
    }

    const resampled = srcRate !== FROST_IR_FS;
    const at441 = resampled ? windowedSincResample(mono, srcRate, FROST_IR_FS) : mono;

    // Trim leading silence below -60 dB of peak so 512 taps capture the main cab body
    let peak = 0;
    for (let i = 0; i < at441.length; i++) {
      const a = Math.abs(at441[i]);
      if (a > peak) peak = a;
    }
    let start = 0;
    if (peak > 1e-6) {
      const thresh = peak * 0.001;
      while (start < at441.length - 1 && Math.abs(at441[start]) < thresh) start++;
      if (start > 2) start -= 2; // preserve pre-ringing onset
    }

    const remaining = at441.length - start;
    const truncated = remaining > FROST_IR_MAX_TAPS;
    const keptTaps = Math.min(FROST_IR_MAX_TAPS, Math.max(1, remaining));
    const taps = new Float32Array(keptTaps);
    taps.set(at441.subarray(start, start + keptTaps));

    // Apply short 16-sample cosine fade-out if truncated to prevent truncation ringing
    if (truncated && keptTaps > 24) {
      const fade = 16;
      for (let i = 0; i < fade; i++) {
        const w = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fade));
        taps[keptTaps - fade + i] *= w;
      }
    }

    // Normalize energy/RMS gently and enforce Frost's strict L1 <= 8.0 & |tap| <= 8.0 constraint
    let l1 = 0;
    let maxTap = 0;
    let sumSq = 0;
    for (let i = 0; i < keptTaps; i++) {
      const a = Math.abs(taps[i]);
      l1 += a;
      if (a > maxTap) maxTap = a;
      sumSq += taps[i] * taps[i];
    }

    let normalized = false;
    const rms = Math.sqrt(sumSq);
    if (rms > 1e-6) {
      const gain = 1.0 / rms;
      if (Math.abs(gain - 1.0) > 0.01) {
        for (let i = 0; i < keptTaps; i++) taps[i] *= gain;
        normalized = true;
      }
    }

    // Recompute L1 & peak after RMS normalization and enforce Frost's C kernel guard
    l1 = 0;
    maxTap = 0;
    for (let i = 0; i < keptTaps; i++) {
      const a = Math.abs(taps[i]);
      l1 += a;
      if (a > maxTap) maxTap = a;
    }
    if (l1 > FROST_IR_MAX_L1 * 0.98) {
      const scale = (FROST_IR_MAX_L1 * 0.98) / l1;
      for (let i = 0; i < keptTaps; i++) taps[i] *= scale;
      l1 *= scale;
      maxTap *= scale;
      normalized = true;
    }

    const diagnostics: IrDiagnostics = {
      fileName: file.name,
      sourceSampleRate: srcRate,
      sourceChannels: srcChannels,
      sourceFrames: srcFrames,
      keptTaps,
      resampled,
      truncated,
      l1Norm: l1,
      peakAbs: maxTap,
      normalized,
    };

    const cleanName = file.name.replace(/\.[^.]+$/, '').slice(0, 32);
    return {
      id: `ir-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: cleanName,
      createdAt: Date.now(),
      taps: Array.from(taps),
      diagnostics,
    };
  } finally {
    if (shouldClose) await ctx.close();
  }
}

/**
 * Exact magnitude spectrum (dB) of an IR tap array at log-spaced frequencies (20 Hz .. 20 kHz).
 * Computed directly from the actual loaded FIR taps (true impulse response DFT).
 */
export function computeIrMagnitudeDb(
  taps: ArrayLike<number>,
  numBins = 96,
  lowCutHz = 0,
  highCutHz = 20000
): { freqs: number[]; magsDb: number[] } {
  const freqs: number[] = [];
  const magsDb: number[] = [];
  const fMin = 20;
  const fMax = 20000;
  const n = taps.length;

  for (let b = 0; b < numBins; b++) {
    const f = fMin * Math.pow(fMax / fMin, b / (numBins - 1));
    const w = (2 * Math.PI * f) / FROST_IR_FS;
    let re = 0;
    let im = 0;
    for (let k = 0; k < n; k++) {
      const ang = w * k;
      re += taps[k] * Math.cos(ang);
      im -= taps[k] * Math.sin(ang);
    }
    let mag = Math.sqrt(re * re + im * im);

    // Include Frost's 2nd-order 12 dB/oct low-cut / high-cut if active
    if (lowCutHz >= 20) {
      const r = f / lowCutHz;
      mag *= (r * r) / Math.sqrt(1 + Math.pow(r, 4));
    }
    if (highCutHz >= 1000 && highCutHz < 20000) {
      const r = f / highCutHz;
      mag *= 1 / Math.sqrt(1 + Math.pow(r, 4));
    }

    freqs.push(f);
    magsDb.push(20 * Math.log10(Math.max(1e-4, mag)));
  }

  return { freqs, magsDb };
}

/** Exact IEEE/zlib CRC-32 matching effects/fcm/fcm_transfer.c (frost_fcm_crc32) */
export function frostCrc32(bytes: Uint8Array, length: number): number {
  let c = 0xffffffff >>> 0;
  for (let i = 0; i < length; i++) {
    c ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      c = (c >>> 1) ^ (0xedb88320 & (-(c & 1)));
    }
  }
  return (~c) >>> 0;
}

export async function parseFcmFile(file: File): Promise<CustomFcmAsset> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length !== FROST_FCM_BYTES) {
    throw new Error(
      `Invalid .fcm file size (${bytes.length} bytes). Frost FCM records must be exactly 400 bytes.`
    );
  }
  const view = new DataView(buf);
  const storedCrc = view.getUint32(396, true);
  const calcCrc = frostCrc32(bytes, 396);
  if (storedCrc !== calcCrc) {
    throw new Error(
      `FCM CRC-32 mismatch (file: 0x${storedCrc.toString(16)}, computed: 0x${calcCrc.toString(16)}).`
    );
  }

  // Extract 16-byte ASCII name
  let modelName = '';
  for (let i = 0; i < 16; i++) {
    const ch = bytes[i];
    if (ch === 0) break;
    modelName += String.fromCharCode(ch);
  }

  // Layout of FrostFcmRecord: name[16], FcmiModel { uint32 n_pre, n_mid, n_post ... }
  const nPre = view.getUint32(16, true);
  const nMid = view.getUint32(20, true);
  const nPost = view.getUint32(24, true);
  if (nPre > 4 || nMid > 4 || nPost > 4) {
    throw new Error(`Invalid FCM biquad cascade counts (pre=${nPre}, mid=${nMid}, post=${nPost}; max 4).`);
  }

  return {
    id: `fcm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name.replace(/\.[^.]+$/, '').slice(0, 32),
    modelName: modelName.trim() || file.name.replace(/\.[^.]+$/, '').slice(0, 16),
    createdAt: Date.now(),
    bytes: Array.from(bytes),
    nPre,
    nMid,
    nPost,
    crc32: storedCrc,
  };
}
