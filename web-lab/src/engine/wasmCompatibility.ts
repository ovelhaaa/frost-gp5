/**
 * Frost DSP Lab — WASM Binary Identity & Compatibility Verification (M1.10)
 *
 * Verifies every candidate WASM binary (both external fetch and embedded bundle)
 * against expected API version, DSP revision, effect count, slot count, native
 * sample rate, native block size, required v2 exports, and SHA-256 identity.
 *
 * Never silently accepts an incompatible or mismatched binary just because its
 * 4-byte WASM magic header is valid.
 */
import type { FrostCatalog, WasmCompatibilityReport } from '../types/frost';
import { FROST_EXPECTED_WASM_API_VERSION } from '../types/frost';
import {
  FROST_WASM_API_VERSION,
  FROST_WASM_DSP_VERSION,
  FROST_WASM_EFFECT_COUNT,
  FROST_WASM_NATIVE_BLOCK_SIZE,
  FROST_WASM_NATIVE_SAMPLE_RATE,
  FROST_WASM_SHA256,
  FROST_WASM_SLOT_COUNT,
} from './frostWasmBytes';

const REQUIRED_V2_EXPORTS = [
  'memory',
  'frost_wasm_api_version',
  'frost_wasm_get_native_sample_rate',
  'frost_wasm_get_native_block_size',
  'frost_wasm_get_slot_count',
  'frost_wasm_get_effect_count',
  'frost_wasm_get_dsp_version_ptr',
  'frost_wasm_get_dsp_version_len',
  'frost_wasm_create_engine',
  'frost_wasm_destroy_engine',
  'frost_wasm_prepare',
  'frost_wasm_process',
  'frost_wasm_stage_reset',
  'frost_wasm_stage_slot',
  'frost_wasm_stage_order',
  'frost_wasm_stage_control',
  'frost_wasm_stage_ir',
  'frost_wasm_stage_diagnostic_ir',
  'frost_wasm_commit_staged',
  'frost_wasm_get_applied_revision',
  'frost_wasm_get_pending_revision',
  'frost_wasm_get_slot_effect',
  'frost_wasm_get_slot_enabled',
  'frost_wasm_get_slot_order',
  'frost_wasm_get_slot_bypass_policy',
  'frost_wasm_get_pre_count',
  'frost_wasm_get_control_value',
  'frost_wasm_get_slot_ir_taps',
  'frost_wasm_get_loaded_ir_count',
  'frost_wasm_get_transition_state',
  'frost_wasm_get_last_error',
] as const;

export function hasWasmMagic(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 8) return false;
  const b = new Uint8Array(buf, 0, 4);
  return b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;
}

export async function computeSha256Hex(buf: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return '';
}

export async function verifyWasmBinaryCompatibility(
  wasmBytes: ArrayBuffer,
  source: 'external-fetch' | 'embedded-bundle',
  catalog?: FrostCatalog | null
): Promise<WasmCompatibilityReport> {
  const errors: string[] = [];
  const warnings: string[] = [];

  const baseFail = (msg: string): WasmCompatibilityReport => ({
    compatible: false,
    source,
    apiVersion: 0,
    dspVersion: '',
    effectCount: 0,
    slotCount: 0,
    nativeSampleRate: 0,
    nativeBlockSize: 0,
    byteLength: wasmBytes.byteLength,
    sha256: '',
    matchesExpectedSha256: false,
    errors: [msg],
    warnings,
  });

  if (!hasWasmMagic(wasmBytes)) {
    return baseFail('Invalid WebAssembly binary (missing 00 61 73 6d magic header).');
  }

  const sha256 = await computeSha256Hex(wasmBytes);
  const matchesExpectedSha256 = Boolean(sha256 && FROST_WASM_SHA256 && sha256 === FROST_WASM_SHA256);

  let ex: Record<string, any>;
  try {
    const { instance } = await WebAssembly.instantiate(wasmBytes.slice(0), {});
    ex = instance.exports as Record<string, any>;
    if (typeof ex._initialize === 'function') ex._initialize();
  } catch (err) {
    return baseFail(`WASM instantiation probe failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const name of REQUIRED_V2_EXPORTS) {
    if (ex[name] === undefined) {
      errors.push(`Missing required WASM export "${name}".`);
    }
  }
  if (errors.length > 0) {
    return {
      compatible: false,
      source,
      apiVersion: typeof ex.frost_wasm_api_version === 'function' ? ex.frost_wasm_api_version() : 0,
      dspVersion: '',
      effectCount: typeof ex.frost_wasm_get_effect_count === 'function' ? ex.frost_wasm_get_effect_count() : 0,
      slotCount: typeof ex.frost_wasm_get_slot_count === 'function' ? ex.frost_wasm_get_slot_count() : 0,
      nativeSampleRate: typeof ex.frost_wasm_get_native_sample_rate === 'function' ? ex.frost_wasm_get_native_sample_rate() : 0,
      nativeBlockSize: typeof ex.frost_wasm_get_native_block_size === 'function' ? ex.frost_wasm_get_native_block_size() : 0,
      byteLength: wasmBytes.byteLength,
      sha256,
      matchesExpectedSha256,
      errors,
      warnings,
    };
  }

  const apiVersion = Number(ex.frost_wasm_api_version());
  const nativeSampleRate = Number(ex.frost_wasm_get_native_sample_rate());
  const nativeBlockSize = Number(ex.frost_wasm_get_native_block_size());
  const slotCount = Number(ex.frost_wasm_get_slot_count());
  const effectCount = Number(ex.frost_wasm_get_effect_count());
  const verPtr = Number(ex.frost_wasm_get_dsp_version_ptr());
  const verLen = Number(ex.frost_wasm_get_dsp_version_len());
  const dspVersion = new TextDecoder('utf-8').decode(new Uint8Array(ex.memory.buffer, verPtr, verLen));

  const expectedApi = catalog?.wasmApiVersion ?? FROST_EXPECTED_WASM_API_VERSION;
  if (apiVersion !== expectedApi || apiVersion !== FROST_WASM_API_VERSION) {
    errors.push(`WASM API version mismatch: binary has v${apiVersion}, expected v${expectedApi}.`);
  }

  const expectedDspVersion = catalog?.firmwareVersion ?? FROST_WASM_DSP_VERSION;
  if (dspVersion !== expectedDspVersion) {
    errors.push(`DSP version mismatch: WASM reports "${dspVersion}", catalog expects "${expectedDspVersion}".`);
  }

  const expectedEffects = catalog?.effectCount ?? FROST_WASM_EFFECT_COUNT;
  if (effectCount !== expectedEffects) {
    errors.push(`Effect count mismatch: WASM has ${effectCount}, catalog expects ${expectedEffects}.`);
  }

  const expectedSlots = catalog?.slotCount ?? FROST_WASM_SLOT_COUNT;
  if (slotCount !== expectedSlots) {
    errors.push(`Slot count mismatch: WASM has ${slotCount}, expected ${expectedSlots}.`);
  }

  const expectedSr = catalog?.nativeSampleRate ?? FROST_WASM_NATIVE_SAMPLE_RATE;
  if (nativeSampleRate !== expectedSr) {
    errors.push(`Native sample rate mismatch: WASM reports ${nativeSampleRate} Hz, expected ${expectedSr} Hz.`);
  }

  const expectedBlock = catalog?.nativeBlockSize ?? FROST_WASM_NATIVE_BLOCK_SIZE;
  if (nativeBlockSize !== expectedBlock) {
    errors.push(`Native block size mismatch: WASM reports ${nativeBlockSize}, expected ${expectedBlock}.`);
  }

  if (sha256 && FROST_WASM_SHA256 && !matchesExpectedSha256) {
    if (source === 'external-fetch') {
      errors.push(
        `External frost_dsp.wasm SHA-256 (${sha256.slice(0, 12)}) does not match build identity (${FROST_WASM_SHA256.slice(0, 12)}).`
      );
    } else {
      warnings.push(`Embedded WASM SHA-256 mismatch (${sha256.slice(0, 12)} vs ${FROST_WASM_SHA256.slice(0, 12)}).`);
    }
  }

  return {
    compatible: errors.length === 0,
    source,
    apiVersion,
    dspVersion,
    effectCount,
    slotCount,
    nativeSampleRate,
    nativeBlockSize,
    byteLength: wasmBytes.byteLength,
    sha256,
    matchesExpectedSha256,
    errors,
    warnings,
  };
}
