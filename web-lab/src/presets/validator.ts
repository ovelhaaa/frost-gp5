/**
 * Frost DSP Lab — Centralized Rig & Preset Validator (M1.3)
 *
 * Shared across:
 *   - Factory preset loading (presets/factory.json)
 *   - User JSON preset import/export
 *   - IndexedDB preset & session restoration
 *   - Real-time AudioWorklet transactional rig application
 *   - Offline reference WASM rendering
 *
 * Strictly separates fatal errors (reject) from recoverable warnings (inform),
 * and NEVER silently replaces missing IRs or alters musical parameters.
 */
import type {
  ChainSlotState,
  EngineRigState,
  FrostCatalog,
} from '../types/frost';
import {
  FROST_EMPTY,
  FROST_IR_ID,
  FROST_SLOTS,
} from '../types/frost';
import { analyzeRigResources } from '../engine/chainUtils';

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export interface RigValidationOptions {
  availableIrIds?: ReadonlySet<string>;
  requireAvailableIrAssets?: boolean;
  dspRevision?: string;
  allowOmittedGlobals?: boolean;
}

export interface RigValidationResult {
  valid: boolean;
  fatalErrors: ValidationIssue[];
  warnings: ValidationIssue[];
  normalized: EngineRigState | null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function validateRig(
  rawRig: unknown,
  catalog: FrostCatalog,
  options: RigValidationOptions = {}
): RigValidationResult {
  const fatalErrors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (!rawRig || typeof rawRig !== 'object') {
    fatalErrors.push({
      code: 'RIG_NOT_OBJECT',
      severity: 'error',
      path: 'rig',
      message: 'Rig payload must be an object.',
    });
    return { valid: false, fatalErrors, warnings, normalized: null };
  }

  const r = rawRig as Record<string, unknown>;

  if (options.dspRevision && options.dspRevision !== catalog.firmwareVersion) {
    warnings.push({
      code: 'DSP_REVISION_MISMATCH',
      severity: 'warning',
      path: 'dspRevision',
      message: `Preset targets Frost ${options.dspRevision}; active DSP core is ${catalog.firmwareVersion}.`,
    });
  }

  if (!Array.isArray(r.slots) || r.slots.length !== FROST_SLOTS) {
    fatalErrors.push({
      code: 'INVALID_SLOT_COUNT',
      severity: 'error',
      path: 'rig.slots',
      message: `Rig must define exactly ${FROST_SLOTS} slots.`,
    });
    return { valid: false, fatalErrors, warnings, normalized: null };
  }

  // Validate routing order permutation of [0..5]
  const rawOrder = r.order === undefined && options.allowOmittedGlobals ? [0, 1, 2, 3, 4, 5] : r.order;
  const order: number[] = [];
  if (!Array.isArray(rawOrder) || rawOrder.length !== FROST_SLOTS) {
    fatalErrors.push({
      code: 'INVALID_ORDER',
      severity: 'error',
      path: 'rig.order',
      message: `Rig order must be a permutation of 0..${FROST_SLOTS - 1}.`,
    });
  } else {
    const seen = new Set<number>();
    for (let i = 0; i < FROST_SLOTS; i++) {
      const idx = rawOrder[i];
      if (!Number.isInteger(idx) || idx < 0 || idx >= FROST_SLOTS || seen.has(idx)) {
        fatalErrors.push({
          code: 'INVALID_ORDER',
          severity: 'error',
          path: `rig.order[${i}]`,
          message: `Invalid or duplicate slot index "${String(idx)}" in routing order.`,
        });
      } else {
        seen.add(idx);
        order.push(idx);
      }
    }
  }

  const rawPreCount = r.preCount === undefined ? FROST_SLOTS : r.preCount;
  if (!Number.isInteger(rawPreCount) || (rawPreCount as number) < 0 || (rawPreCount as number) > FROST_SLOTS) {
    fatalErrors.push({
      code: 'INVALID_PRE_COUNT',
      severity: 'error',
      path: 'rig.preCount',
      message: `preCount must be an integer between 0 and ${FROST_SLOTS}.`,
    });
  }

  const normalizedSlots: ChainSlotState[] = [];
  let irCount = 0;
  let delayCount = 0;
  let modCount = 0;
  let reverbCount = 0;

  for (let i = 0; i < FROST_SLOTS; i++) {
    const rawSlot = r.slots[i];
    if (!rawSlot || typeof rawSlot !== 'object') {
      fatalErrors.push({
        code: 'SLOT_NOT_OBJECT',
        severity: 'error',
        path: `rig.slots[${i}]`,
        message: `Slot ${i} must be an object.`,
      });
      continue;
    }

    const s = rawSlot as Record<string, unknown>;
    const effId = s.effectId;
    if (!Number.isInteger(effId)) {
      fatalErrors.push({
        code: 'INVALID_EFFECT_ID',
        severity: 'error',
        path: `rig.slots[${i}].effectId`,
        message: `Slot ${i} effectId must be an integer (0..${catalog.effectCount - 1} or ${FROST_EMPTY}).`,
      });
      continue;
    }

    const bypassPolicy = s.bypassPolicy === undefined ? 0 : s.bypassPolicy;
    if (!Number.isInteger(bypassPolicy) || (bypassPolicy as number) < 0 || (bypassPolicy as number) > 2) {
      fatalErrors.push({
        code: 'INVALID_BYPASS_POLICY',
        severity: 'error',
        path: `rig.slots[${i}].bypassPolicy`,
        message: `Slot ${i} bypassPolicy must be 0, 1, or 2.`,
      });
    }

    if (effId === FROST_EMPTY) {
      if (s.enabled === true) {
        warnings.push({
          code: 'EMPTY_SLOT_ENABLED',
          severity: 'warning',
          path: `rig.slots[${i}].enabled`,
          message: `Empty slot ${i} had enabled=true; normalized to false.`,
        });
      }
      normalizedSlots.push({
        effectId: FROST_EMPTY,
        enabled: false,
        params: [],
        bypassPolicy: Number.isInteger(bypassPolicy) ? (bypassPolicy as number) : 0,
      });
      continue;
    }

    const meta = (effId as number) >= 0 && (effId as number) < catalog.effectCount
      ? catalog.effects[effId as number]
      : undefined;
    if (!meta) {
      fatalErrors.push({
        code: 'UNKNOWN_EFFECT_ID',
        severity: 'error',
        path: `rig.slots[${i}].effectId`,
        message: `Unknown effect ID ${String(effId)} in slot ${i}.`,
      });
      continue;
    }

    if (meta.workspace === 'ir') irCount++;
    else if (meta.workspace === 'delay') delayCount++;
    else if (meta.workspace === 'mod') modCount++;
    else if (meta.workspace === 'reverb') reverbCount++;

    if (typeof s.enabled !== 'boolean') {
      fatalErrors.push({
        code: 'INVALID_ENABLED',
        severity: 'error',
        path: `rig.slots[${i}].enabled`,
        message: `Slot ${i} enabled must be a boolean.`,
      });
    }

    if (!Array.isArray(s.params)) {
      fatalErrors.push({
        code: 'INVALID_PARAMS_ARRAY',
        severity: 'error',
        path: `rig.slots[${i}].params`,
        message: `Slot ${i} (${meta.short}) params must be an array of length ${meta.params.length}.`,
      });
      continue;
    }

    if (s.params.length !== meta.params.length) {
      fatalErrors.push({
        code: 'PARAM_COUNT_MISMATCH',
        severity: 'error',
        path: `rig.slots[${i}].params`,
        message: `Slot ${i} (${meta.short}) expected ${meta.params.length} parameters, got ${s.params.length}.`,
      });
      continue;
    }

    const normalizedParams: number[] = [];
    for (let pi = 0; pi < meta.params.length; pi++) {
      const pm = meta.params[pi];
      const rawVal = s.params[pi];
      if (!isFiniteNumber(rawVal)) {
        fatalErrors.push({
          code: 'NON_FINITE_PARAM',
          severity: 'error',
          path: `rig.slots[${i}].params[${pi}]`,
          message: `Slot ${i} (${meta.short}) param "${pm.name}" must be a finite number.`,
        });
        continue;
      }
      if (!Number.isInteger(rawVal)) {
        fatalErrors.push({
          code: 'NON_INTEGER_CONTROL_PARAM',
          severity: 'error',
          path: `rig.slots[${i}].params[${pi}]`,
          message: `Slot ${i} (${meta.short}) param "${pm.name}" control value ${rawVal} must be an integer.`,
        });
        continue;
      }
      if (rawVal < pm.min || rawVal > pm.max) {
        fatalErrors.push({
          code: 'PARAM_OUT_OF_RANGE',
          severity: 'error',
          path: `rig.slots[${i}].params[${pi}]`,
          message: `Slot ${i} (${meta.short}) param "${pm.name}" value ${rawVal} is outside [${pm.min}, ${pm.max}].`,
        });
        continue;
      }
      normalizedParams.push(rawVal);
    }

    let irAssetId: string | undefined;
    if (effId === FROST_IR_ID) {
      if (s.irAssetId === undefined || s.irAssetId === null || s.irAssetId === '') {
        irAssetId = 'diagnostic';
      } else if (typeof s.irAssetId !== 'string') {
        fatalErrors.push({
          code: 'INVALID_IR_REF',
          severity: 'error',
          path: `rig.slots[${i}].irAssetId`,
          message: `Slot ${i} IR asset ID must be a string.`,
        });
      } else {
        irAssetId = s.irAssetId;
        if (
          irAssetId !== 'diagnostic' &&
          irAssetId !== 'identity' &&
          options.availableIrIds &&
          !options.availableIrIds.has(irAssetId)
        ) {
          const issue: ValidationIssue = {
            code: 'MISSING_IR_ASSET',
            severity: options.requireAvailableIrAssets ? 'error' : 'warning',
            path: `rig.slots[${i}].irAssetId`,
            message: `Referenced custom IR "${irAssetId}" is not installed in local IR storage (will not be silently replaced).`,
          };
          if (options.requireAvailableIrAssets) fatalErrors.push(issue);
          else warnings.push(issue);
        }
      }
    }

    const fcmAssetId = typeof s.fcmAssetId === 'string' ? s.fcmAssetId : undefined;

    normalizedSlots.push({
      effectId: effId as number,
      enabled: Boolean(s.enabled),
      params: normalizedParams,
      bypassPolicy: Number.isInteger(bypassPolicy) ? (bypassPolicy as number) : 0,
      irAssetId,
      fcmAssetId,
    });
  }

  // Enforce exact Frost hardware workspace limits
  if (irCount > catalog.limits.ir) {
    fatalErrors.push({
      code: 'LIMIT_IR',
      severity: 'error',
      path: 'rig.slots',
      message: `Exceeds Frost IR workspace limit (${irCount}/${catalog.limits.ir}).`,
    });
  }
  if (delayCount > catalog.limits.delay) {
    fatalErrors.push({
      code: 'LIMIT_DELAY',
      severity: 'error',
      path: 'rig.slots',
      message: `Exceeds Frost Delay workspace limit (${delayCount}/${catalog.limits.delay}).`,
    });
  }
  if (modCount > catalog.limits.mod) {
    fatalErrors.push({
      code: 'LIMIT_MOD',
      severity: 'error',
      path: 'rig.slots',
      message: `Exceeds Frost Modulation/Pitch/FCM workspace limit (${modCount}/${catalog.limits.mod}).`,
    });
  }
  if (reverbCount > catalog.limits.reverb) {
    fatalErrors.push({
      code: 'LIMIT_REVERB',
      severity: 'error',
      path: 'rig.slots',
      message: `Exceeds Frost Reverb workspace limit (${reverbCount}/${catalog.limits.reverb}).`,
    });
  }

  // Global parameters
  const inputGainDb = r.inputGainDb === undefined && options.allowOmittedGlobals ? 0 : r.inputGainDb;
  const outputGainDb = r.outputGainDb === undefined && options.allowOmittedGlobals ? 0 : r.outputGainDb;
  const bpm = r.bpm === undefined && options.allowOmittedGlobals ? 120 : r.bpm;
  const globalBypass = r.globalBypass === undefined && options.allowOmittedGlobals ? false : r.globalBypass;
  const stereoOutput = r.stereoOutput === undefined && options.allowOmittedGlobals ? true : r.stereoOutput;
  const irBypass = r.irBypass === undefined && options.allowOmittedGlobals ? false : r.irBypass;
  const rawGeq = r.globalEq === undefined && options.allowOmittedGlobals ? { bass: 0, mid: 0, treble: 0 } : r.globalEq;

  if (!isFiniteNumber(inputGainDb) || inputGainDb < -24 || inputGainDb > 24) {
    fatalErrors.push({
      code: 'INVALID_INPUT_GAIN',
      severity: 'error',
      path: 'rig.inputGainDb',
      message: `inputGainDb (${String(inputGainDb)}) must be between -24 and +24 dB.`,
    });
  }
  if (!isFiniteNumber(outputGainDb) || outputGainDb < -60 || outputGainDb > 12) {
    fatalErrors.push({
      code: 'INVALID_OUTPUT_GAIN',
      severity: 'error',
      path: 'rig.outputGainDb',
      message: `outputGainDb (${String(outputGainDb)}) must be between -60 and +12 dB.`,
    });
  }
  if (!isFiniteNumber(bpm) || bpm < 30 || bpm > 300) {
    fatalErrors.push({
      code: 'INVALID_BPM',
      severity: 'error',
      path: 'rig.bpm',
      message: `bpm (${String(bpm)}) must be between 30 and 300.`,
    });
  }
  if (typeof globalBypass !== 'boolean') {
    fatalErrors.push({ code: 'INVALID_GLOBAL_BYPASS', severity: 'error', path: 'rig.globalBypass', message: 'globalBypass must be boolean.' });
  }
  if (typeof stereoOutput !== 'boolean') {
    fatalErrors.push({ code: 'INVALID_STEREO_OUTPUT', severity: 'error', path: 'rig.stereoOutput', message: 'stereoOutput must be boolean.' });
  }
  if (typeof irBypass !== 'boolean') {
    fatalErrors.push({ code: 'INVALID_IR_BYPASS', severity: 'error', path: 'rig.irBypass', message: 'irBypass must be boolean.' });
  }

  let bass = 0;
  let mid = 0;
  let treble = 0;
  if (!rawGeq || typeof rawGeq !== 'object') {
    fatalErrors.push({ code: 'INVALID_GLOBAL_EQ', severity: 'error', path: 'rig.globalEq', message: 'globalEq must be an object.' });
  } else {
    const geqObj = rawGeq as Record<string, unknown>;
    const bands = ['bass', 'mid', 'treble'] as const;
    for (const band of bands) {
      const val = geqObj[band];
      if (!Number.isInteger(val) || (val as number) < -12 || (val as number) > 12) {
        fatalErrors.push({
          code: 'INVALID_GLOBAL_EQ_BAND',
          severity: 'error',
          path: `rig.globalEq.${band}`,
          message: `globalEq.${band} must be an integer between -12 and +12 dB.`,
        });
      }
    }
    bass = Number(geqObj.bass) || 0;
    mid = Number(geqObj.mid) || 0;
    treble = Number(geqObj.treble) || 0;
  }

  if (fatalErrors.length > 0) {
    return { valid: false, fatalErrors, warnings, normalized: null };
  }

  const normalized: EngineRigState = {
    slots: normalizedSlots,
    order,
    preCount: rawPreCount as number,
    inputGainDb: inputGainDb as number,
    outputGainDb: outputGainDb as number,
    bpm: bpm as number,
    globalBypass: globalBypass as boolean,
    stereoOutput: stereoOutput as boolean,
    irBypass: irBypass as boolean,
    globalEq: { bass, mid, treble },
  };

  // Non-fatal engineering warnings (GP-5 hardware cycle budget, stereo fold rule)
  const usage = analyzeRigResources(normalized, catalog);
  if (usage.overBudget) {
    warnings.push({
      code: 'GP5_CYCLE_BUDGET',
      severity: 'warning',
      path: 'rig.slots',
      message: `Estimated GP-5 Cortex-M4F cycle load (${usage.cycleEstimate}) exceeds 250k hardware reference budget (runs in WebAssembly without truncation).`,
    });
  }
  if (usage.stereoFolded) {
    warnings.push({
      code: 'STEREO_FOLDED',
      severity: 'warning',
      path: 'rig.order',
      message: 'A mono block after PING-PONG folds stereo side channel back to mono per Frost firmware rules.',
    });
  }

  return {
    valid: true,
    fatalErrors,
    warnings,
    normalized,
  };
}
