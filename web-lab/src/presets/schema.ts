/**
 * Frost DSP Lab — Official Preset Schema Parsers & Deterministic Parameter Domain Conversions
 *
 * M1.1: Official frost-factory-presets v2 parser (`chain` property, exact order,
 *       integer effect IDs, defaults only for omitted parameters, zero silent fallback).
 * M1.2: Deterministic control <-> physical domain conversions (NO magnitude heuristics;
 *       never duplicates non-linear C DSP mappings in JavaScript).
 */
import type {
  ChainSlotState,
  EngineRigState,
  FrostCatalog,
  FrostParamMeta,
  PresetRecord,
} from '../types/frost';
import {
  FROST_EMPTY,
  FROST_IR_ID,
  FROST_SLOTS,
} from '../types/frost';
import { validateRig, type ValidationIssue } from './validator';

export const WEB_LAB_PRESET_SCHEMA = 'frost-dsp-lab-preset';
export const WEB_LAB_PRESET_FORMAT_VERSION = 2;
export const FACTORY_PRESETS_FORMAT = 'frost-factory-presets';
export const FACTORY_PRESETS_VERSION = 2;

/* ---- M1.2: Deterministic Parameter Domain Conversions (Zero Heuristics) ---- */

/**
 * Convert Frost integer control value (`engine/control_catalog.h` domain)
 * to physical display value (e.g., GE-7 -20 with scale=10 -> -2.0 dB;
 * TR-2 210 with scale=100 -> 2.10 Hz).
 */
export function controlToPhysical(meta: FrostParamMeta, knobValue: number): number {
  const scale = meta.scale > 0 ? meta.scale : 1;
  return scale > 1 ? knobValue / scale : knobValue;
}

/**
 * Convert user-entered physical display value to Frost integer control value.
 */
export function physicalToControl(meta: FrostParamMeta, physicalValue: number): number {
  const scale = meta.scale > 0 ? meta.scale : 1;
  return scale > 1 ? Math.round(physicalValue * scale) : Math.round(physicalValue);
}

/**
 * Clamp and snap an integer control value to Frost's exact [min, max] and step grid.
 */
export function snapControlValue(meta: FrostParamMeta, knobValue: number): number {
  const clamped = Math.max(meta.min, Math.min(meta.max, Math.round(knobValue)));
  const step = Math.max(1, meta.step);
  const snapped = meta.min + Math.round((clamped - meta.min) / step) * step;
  return Math.max(meta.min, Math.min(meta.max, snapped));
}

/**
 * Exact decimal precision required for a Frost control scale/step.
 */
export function controlDecimalPlaces(meta: FrostParamMeta): number {
  if (meta.scale >= 1000) return meta.step % 100 === 0 ? 1 : meta.step % 10 === 0 ? 2 : 3;
  if (meta.scale >= 100) return 2;
  if (meta.scale >= 10) return 1;
  return 0;
}

/**
 * Deterministic human-readable formatting from Frost integer control value.
 */
export function formatControlValue(meta: FrostParamMeta, knobValue: number): string {
  if (meta.labels && meta.labels.length > 0) {
    const idx = knobValue - meta.min;
    if (idx >= 0 && idx < meta.labels.length) return meta.labels[idx];
  }
  const phys = controlToPhysical(meta, knobValue);
  const decimals = controlDecimalPlaces(meta);
  const numStr = decimals > 0 ? phys.toFixed(decimals) : String(Math.round(phys));
  if (!meta.unit) return numStr;
  const u = meta.unit.toLowerCase();
  if (u === 'x') return `${numStr}x`;
  if (u === 'hz') return phys >= 1000 ? `${(phys / 1000).toFixed(2)} kHz` : `${numStr} Hz`;
  if (u === 'ms') return `${numStr} ms`;
  if (u === 'db') return `${phys > 0 ? '+' : ''}${numStr} dB`;
  if (u === 'st') return `${phys > 0 ? '+' : ''}${numStr} st`;
  if (u === '%') return `${numStr}%`;
  return `${numStr} ${meta.unit}`;
}

export function createEmptyRig(): EngineRigState {
  const slots: ChainSlotState[] = Array.from({ length: FROST_SLOTS }, () => ({
    effectId: FROST_EMPTY,
    enabled: false,
    params: [],
    bypassPolicy: 0,
  }));
  return {
    slots,
    order: [0, 1, 2, 3, 4, 5],
    preCount: FROST_SLOTS,
    inputGainDb: 0,
    outputGainDb: 0,
    bpm: 120,
    globalBypass: false,
    stereoOutput: true,
    irBypass: false,
    globalEq: { bass: 0, mid: 0, treble: 0 },
  };
}

export function defaultParamsForEffect(catalog: FrostCatalog, effectId: number): number[] {
  const meta = catalog.effects[effectId];
  if (!meta) return [];
  return meta.params.map((p) => p.initial);
}

function classifyRigCategory(rig: EngineRigState): string {
  const hasHighGain = rig.slots.some((s) => [49, 50, 51, 61, 14, 15, 63, 64].includes(s.effectId));
  const hasAmbient = rig.slots.some((s) => [19, 60, 5, 17, 18, 42].includes(s.effectId));
  return hasHighGain ? 'High-Gain' : hasAmbient ? 'Ambient / Mod' : 'Clean / Crunch';
}

/* ---- M1.1: Official Frost Factory Presets v2 Parser ---- */

export interface FactoryParseResult {
  presets: PresetRecord[];
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/**
 * Parse a single block from Frost official `chain[]` schema (`presets/factory.json` v2).
 * All numeric parameter values in Frost factory.json v2 are EXACT Frost integer control
 * values matching `engine/control_catalog.h` and `tools/factory_presets.py`.
 */
function parseOfficialChainPreset(
  row: Record<string, unknown>,
  idx: number,
  catalog: FrostCatalog,
  reverbMixLimit: number | null
): { preset: PresetRecord | null; errors: ValidationIssue[]; warnings: ValidationIssue[] } {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const name = typeof row.name === 'string' && row.name.trim().length > 0
    ? row.name.trim()
    : '';
  if (!name) {
    errors.push({
      code: 'FACTORY_MISSING_NAME',
      severity: 'error',
      path: `presets[${idx}].name`,
      message: `Factory preset #${idx + 1} is missing a valid name.`,
    });
  }

  const number = typeof row.number === 'number' && Number.isInteger(row.number)
    ? row.number
    : idx + 1;
  const description = typeof row.description === 'string' ? row.description : undefined;

  if (!Array.isArray(row.chain)) {
    errors.push({
      code: 'FACTORY_MISSING_CHAIN',
      severity: 'error',
      path: `presets[${idx}].chain`,
      message: `Factory preset "${name || idx + 1}" is missing required "chain" array (frost-factory-presets v2).`,
    });
    return { preset: null, errors, warnings };
  }

  if (row.chain.length === 0 || row.chain.length > FROST_SLOTS) {
    errors.push({
      code: 'FACTORY_INVALID_CHAIN_LENGTH',
      severity: 'error',
      path: `presets[${idx}].chain`,
      message: `Factory preset "${name}" chain length ${row.chain.length} must be between 1 and ${FROST_SLOTS}.`,
    });
    return { preset: null, errors, warnings };
  }

  const rig = createEmptyRig();
  // Mirror tools/factory_presets.py pre_count rule (index of amp block 45..51, or 0)
  const ampIdx = row.chain.findIndex(
    (b: unknown) =>
      b && typeof b === 'object' &&
      typeof (b as Record<string, unknown>).type === 'number' &&
      (b as Record<string, unknown>).type as number >= 45 &&
      (b as Record<string, unknown>).type as number <= 51
  );
  rig.preCount = ampIdx >= 0 ? ampIdx : 0;

  for (let slotIdx = 0; slotIdx < row.chain.length; slotIdx++) {
    const block = row.chain[slotIdx];
    if (!block || typeof block !== 'object') {
      errors.push({
        code: 'FACTORY_INVALID_BLOCK',
        severity: 'error',
        path: `presets[${idx}].chain[${slotIdx}]`,
        message: `Preset "${name}" block ${slotIdx} must be an object.`,
      });
      continue;
    }

    const blk = block as Record<string, unknown>;
    const typeId = blk.type;
    if (!Number.isInteger(typeId) || (typeId as number) < 0 || (typeId as number) >= catalog.effectCount) {
      errors.push({
        code: 'FACTORY_UNKNOWN_EFFECT',
        severity: 'error',
        path: `presets[${idx}].chain[${slotIdx}].type`,
        message: `Preset "${name}" block ${slotIdx} has unknown effect ID ${String(typeId)}.`,
      });
      continue;
    }

    const effId = typeId as number;
    const meta = catalog.effects[effId];
    // Start from official catalog defaults; ONLY override parameters specified in preset
    const params = defaultParamsForEffect(catalog, effId);
    const paramByName = new Map<string, FrostParamMeta>();
    meta.params.forEach((pm) => paramByName.set(pm.name, pm));

    if (blk.params !== undefined) {
      if (!blk.params || typeof blk.params !== 'object' || Array.isArray(blk.params)) {
        errors.push({
          code: 'FACTORY_INVALID_PARAMS_OBJECT',
          severity: 'error',
          path: `presets[${idx}].chain[${slotIdx}].params`,
          message: `Preset "${name}" block ${slotIdx} (${meta.short}) params must be a key-value map.`,
        });
      } else {
        const paramMap = blk.params as Record<string, unknown>;
        for (const [paramName, rawVal] of Object.entries(paramMap)) {
          const pm = paramByName.get(paramName);
          if (!pm) {
            errors.push({
              code: 'FACTORY_UNKNOWN_PARAM',
              severity: 'error',
              path: `presets[${idx}].chain[${slotIdx}].params.${paramName}`,
              message: `Preset "${name}" block ${slotIdx} (${meta.short}) specifies unknown parameter "${paramName}".`,
            });
            continue;
          }
          if (typeof rawVal !== 'number' || !Number.isInteger(rawVal)) {
            errors.push({
              code: 'FACTORY_NON_INTEGER_PARAM',
              severity: 'error',
              path: `presets[${idx}].chain[${slotIdx}].params.${paramName}`,
              message: `Preset "${name}" block ${slotIdx} (${meta.short}) param "${paramName}" value ${String(rawVal)} must be an exact Frost integer control value.`,
            });
            continue;
          }
          if (rawVal < pm.min || rawVal > pm.max) {
            errors.push({
              code: 'FACTORY_PARAM_OUT_OF_RANGE',
              severity: 'error',
              path: `presets[${idx}].chain[${slotIdx}].params.${paramName}`,
              message: `Preset "${name}" block ${slotIdx} (${meta.short}) param "${paramName}" value ${rawVal} outside [${pm.min}, ${pm.max}].`,
            });
            continue;
          }
          // Deterministic direct assignment in Frost integer control domain — ZERO magnitude heuristics
          params[pm.index] = rawVal;
        }
      }
    }

    if (reverbMixLimit !== null && (effId === 19 || effId === 20)) {
      const mixParamIdx = effId === 19 ? 0 : 0; // RV-6 E.LEVEL (0) / SPRING MIX (0)
      if (params[mixParamIdx] > reverbMixLimit) {
        warnings.push({
          code: 'FACTORY_REVERB_MIX_LIMIT',
          severity: 'warning',
          path: `presets[${idx}].chain[${slotIdx}]`,
          message: `Preset "${name}" reverb mix (${params[mixParamIdx]}) exceeds factory limit (${reverbMixLimit}).`,
        });
      }
    }

    rig.slots[slotIdx] = {
      effectId: effId,
      enabled: blk.enabled === undefined ? true : Boolean(blk.enabled),
      params,
      bypassPolicy: 0,
      irAssetId: effId === FROST_IR_ID ? 'diagnostic' : undefined,
    };
  }

  // Remaining slots stay FROST_EMPTY (initialized by createEmptyRig)

  if (typeof row.bpm === 'number' && Number.isFinite(row.bpm)) {
    rig.bpm = row.bpm;
  }

  if (errors.length > 0) {
    return { preset: null, errors, warnings };
  }

  const validation = validateRig(rig, catalog, { dspRevision: catalog.firmwareVersion });
  errors.push(...validation.fatalErrors);
  warnings.push(...validation.warnings);

  if (!validation.valid || !validation.normalized) {
    return { preset: null, errors, warnings };
  }

  const preset: PresetRecord = {
    id: `factory-${idx}`,
    formatVersion: FACTORY_PRESETS_VERSION,
    sourceFormat: 'frost-factory-v2',
    dspRevision: catalog.firmwareVersion,
    number,
    description,
    name,
    category: classifyRigCategory(validation.normalized),
    favorite: idx < 3,
    factory: true,
    updatedAt: 0,
    rig: validation.normalized,
  };

  return { preset, errors, warnings };
}

/**
 * Parse official `presets/factory.json` (`format: "frost-factory-presets"`, `version: 2`).
 * Never silently converts invalid presets into empty chains.
 */
export function parseFactoryPresetsPayload(raw: unknown, catalog: FrostCatalog): FactoryParseResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const presets: PresetRecord[] = [];

  if (!raw || typeof raw !== 'object') {
    errors.push({
      code: 'FACTORY_INVALID_ROOT',
      severity: 'error',
      path: '$',
      message: 'Factory presets JSON root must be an object.',
    });
    return { presets, errors, warnings };
  }

  const obj = raw as Record<string, unknown>;
  if (obj.format !== FACTORY_PRESETS_FORMAT) {
    errors.push({
      code: 'FACTORY_INVALID_FORMAT',
      severity: 'error',
      path: '$.format',
      message: `Expected format "${FACTORY_PRESETS_FORMAT}", got "${String(obj.format)}".`,
    });
    return { presets, errors, warnings };
  }

  if (obj.version !== FACTORY_PRESETS_VERSION) {
    errors.push({
      code: 'FACTORY_UNSUPPORTED_VERSION',
      severity: 'error',
      path: '$.version',
      message: `Expected frost-factory-presets version ${FACTORY_PRESETS_VERSION}, got ${String(obj.version)}.`,
    });
    return { presets, errors, warnings };
  }

  if (!Array.isArray(obj.presets) || obj.presets.length === 0) {
    errors.push({
      code: 'FACTORY_EMPTY_LIST',
      severity: 'error',
      path: '$.presets',
      message: 'Factory presets payload contains no presets.',
    });
    return { presets, errors, warnings };
  }

  const reverbMixLimit = typeof obj.reverb_mix_limit === 'number' ? obj.reverb_mix_limit : null;

  obj.presets.forEach((row: unknown, idx: number) => {
    if (!row || typeof row !== 'object') {
      errors.push({
        code: 'FACTORY_INVALID_ENTRY',
        severity: 'error',
        path: `presets[${idx}]`,
        message: `Factory preset #${idx + 1} is not an object.`,
      });
      return;
    }
    const parsed = parseOfficialChainPreset(row as Record<string, unknown>, idx, catalog, reverbMixLimit);
    errors.push(...parsed.errors);
    warnings.push(...parsed.warnings);
    if (parsed.preset) presets.push(parsed.preset);
  });

  return { presets, errors, warnings };
}

/* ---- Web Lab Preset Export & Multi-Format Import ---- */

export function exportPresetJson(preset: PresetRecord): string {
  return JSON.stringify(
    {
      schema: WEB_LAB_PRESET_SCHEMA,
      formatVersion: WEB_LAB_PRESET_FORMAT_VERSION,
      dspRevision: preset.dspRevision,
      name: preset.name,
      category: preset.category,
      description: preset.description,
      exportedAt: new Date().toISOString(),
      rig: preset.rig,
    },
    null,
    2
  );
}

export interface ImportedPresetResult {
  preset: PresetRecord;
  sourceFormat: 'frost-factory-v2' | 'frost-dsp-lab-v2' | 'frost-dsp-lab-v1';
  warnings: ValidationIssue[];
}

/**
 * Strictly parses an imported JSON preset, differentiating:
 *   1. Official Frost single preset (`chain` schema)
 *   2. Frost DSP Lab v2 (`schema: "frost-dsp-lab-preset"`, `formatVersion: 2`)
 *   3. Frost DSP Lab legacy v1 (`schema: "frost-dsp-lab-preset"`, `formatVersion: 1` or unversioned `{ rig }`)
 * Throws a clear error on any fatal validation failure — NEVER silently substitutes empty slots.
 */
export function parseImportedPresetJson(
  rawJson: string,
  catalog: FrostCatalog,
  availableIrIds?: ReadonlySet<string>
): ImportedPresetResult {
  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Preset JSON root must be an object.');
  }

  const obj = data as Record<string, unknown>;

  // Case 1: Official Frost factory bank (multi-preset file) cannot be imported as a single user preset
  if (obj.format === FACTORY_PRESETS_FORMAT && Array.isArray(obj.presets)) {
    throw new Error(
      'This file is a multi-preset Frost Factory Bank (frost-factory-presets). Import a single preset JSON instead.'
    );
  }

  // Case 2: Official Frost single-preset format (`chain` array)
  if (Array.isArray(obj.chain) && !obj.rig) {
    const parsed = parseOfficialChainPreset(obj, 0, catalog, null);
    if (!parsed.preset || parsed.errors.length > 0) {
      const msg = parsed.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
      throw new Error(`Invalid official Frost preset: ${msg}`);
    }
    return {
      preset: {
        ...parsed.preset,
        id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        factory: false,
        favorite: false,
        updatedAt: Date.now(),
      },
      sourceFormat: 'frost-factory-v2',
      warnings: parsed.warnings,
    };
  }

  // Case 3: Frost DSP Lab v2 or Legacy v1 (`rig.slots`)
  if (!obj.rig || typeof obj.rig !== 'object') {
    throw new Error(
      'Unrecognized preset format: expected Frost DSP Lab preset (`schema: "frost-dsp-lab-preset"`) or official Frost preset (`chain`).'
    );
  }

  const isExplicitWebLab = obj.schema === WEB_LAB_PRESET_SCHEMA;
  const formatVersion = typeof obj.formatVersion === 'number' ? obj.formatVersion : 1;
  if (isExplicitWebLab && formatVersion !== 1 && formatVersion !== 2) {
    throw new Error(`Unsupported Frost DSP Lab preset formatVersion ${formatVersion}.`);
  }

  const sourceFormat: 'frost-dsp-lab-v2' | 'frost-dsp-lab-v1' =
    isExplicitWebLab && formatVersion === 2 ? 'frost-dsp-lab-v2' : 'frost-dsp-lab-v1';

  const dspRevision = typeof obj.dspRevision === 'string' && obj.dspRevision.length > 0
    ? obj.dspRevision
    : catalog.firmwareVersion;

  const validation = validateRig(obj.rig, catalog, {
    availableIrIds,
    requireAvailableIrAssets: false,
    dspRevision,
    allowOmittedGlobals: sourceFormat === 'frost-dsp-lab-v1',
  });

  if (!validation.valid || !validation.normalized) {
    const msg = validation.fatalErrors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`Invalid Frost DSP Lab preset: ${msg}`);
  }

  const warnings = [...validation.warnings];
  if (sourceFormat === 'frost-dsp-lab-v1') {
    warnings.push({
      code: 'LEGACY_V1_IMPORTED',
      severity: 'warning',
      path: '$.formatVersion',
      message: 'Imported legacy Web Lab v1 preset and upgraded schema to v2.',
    });
  }

  const preset: PresetRecord = {
    id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    formatVersion: WEB_LAB_PRESET_FORMAT_VERSION,
    sourceFormat,
    dspRevision,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    name: String(obj.name || 'Imported Preset').trim().slice(0, 48) || 'Imported Preset',
    category: String(obj.category || 'User').trim().slice(0, 32) || 'User',
    favorite: false,
    factory: false,
    updatedAt: Date.now(),
    rig: validation.normalized,
  };

  return { preset, sourceFormat, warnings };
}
