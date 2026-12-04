/**
 * Frost DSP Lab — IndexedDB Persistence, Safe Session Migration & Factory Preset Loader
 *
 * Stores user presets, custom 512-tap IRs, custom 400-byte FCM captures,
 * and versioned workstation session state locally in IndexedDB.
 */
import type {
  AudioSafetyConfig,
  CompareMode,
  CustomFcmAsset,
  CustomIrAsset,
  EngineRigState,
  FrostCatalog,
  GeneratorConfig,
  PresetRecord,
  SourceMode,
} from '../types/frost';
import { FROST_EMPTY } from '../types/frost';
import {
  createEmptyRig,
  defaultParamsForEffect,
  exportPresetJson,
  parseFactoryPresetsPayload,
  parseImportedPresetJson,
} from './schema';
import { validateRig, type ValidationIssue } from './validator';

export {
  createEmptyRig,
  defaultParamsForEffect,
  exportPresetJson,
  parseFactoryPresetsPayload,
  parseImportedPresetJson,
};

const DB_NAME = 'frost-dsp-lab-db';
const DB_VERSION = 1;
export const SESSION_SCHEMA_VERSION = 2;

export interface SessionState {
  id: 'last';
  schemaVersion: number;
  rigA: EngineRigState;
  rigB: EngineRigState;
  selectedSlot: number;
  activePresetIdA: string | null;
  activePresetIdB: string | null;
  /** Retained for backwards readability; mirrors activePresetIdA */
  activePresetId?: string | null;
  compareMode?: CompareMode;
  dryEditTarget?: 'A' | 'B';
  sourceMode?: SourceMode;
  genConfig?: GeneratorConfig;
  levelMatchGain?: number;
  safety: AudioSafetyConfig;
  updatedAt: number;
}

export interface SessionMigrationResult {
  session: SessionState | null;
  migrated: boolean;
  recoveredEmptyFactoryBug: boolean;
  warnings: ValidationIssue[];
  notice: string | null;
}

function cloneRigDeep(r: EngineRigState): EngineRigState {
  return {
    ...r,
    order: [...r.order],
    globalEq: { ...r.globalEq },
    slots: r.slots.map((s) => ({ ...s, params: [...s.params] })),
  };
}

function isAllEmptyRig(rig: EngineRigState): boolean {
  return rig.slots.every((s) => s.effectId === FROST_EMPTY);
}

/**
 * Pure, deterministic session migration & recovery (M1.8).
 *
 * Specifically detects pre-M1 IndexedDB sessions corrupted by the M1.1 empty-factory
 * parser bug (schemaVersion < 2, activePresetId = 'factory-*', all 6 slots FROST_EMPTY)
 * and restores the real factory preset without touching user presets, IRs, FCMs,
 * custom rigs, or legitimate empty rigs.
 */
export function migrateSessionState(
  rawSession: unknown,
  factoryPresets: PresetRecord[],
  catalog: FrostCatalog,
  availableIrIds?: ReadonlySet<string>
): SessionMigrationResult {
  const warnings: ValidationIssue[] = [];
  if (!rawSession || typeof rawSession !== 'object') {
    return { session: null, migrated: false, recoveredEmptyFactoryBug: false, warnings, notice: null };
  }

  const raw = rawSession as Record<string, unknown>;
  const prevSchemaVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 1;
  const isLegacySession = prevSchemaVersion < SESSION_SCHEMA_VERSION;

  const activePresetIdA =
    typeof raw.activePresetIdA === 'string'
      ? raw.activePresetIdA
      : typeof raw.activePresetId === 'string'
        ? raw.activePresetId
        : null;
  let activePresetIdB = typeof raw.activePresetIdB === 'string' ? raw.activePresetIdB : null;

  const valA = validateRig(raw.rigA, catalog, {
    availableIrIds,
    requireAvailableIrAssets: false,
    allowOmittedGlobals: isLegacySession,
  });
  warnings.push(...valA.warnings);
  if (!valA.valid || !valA.normalized) {
    warnings.push(...valA.fatalErrors.map((e) => ({ ...e, severity: 'warning' as const })));
    return {
      session: null,
      migrated: isLegacySession,
      recoveredEmptyFactoryBug: false,
      warnings,
      notice: 'Previous saved session contained invalid rig data; initialized from factory bank.',
    };
  }

  let rigA = valA.normalized;
  let rigB: EngineRigState;
  if (raw.rigB) {
    const valB = validateRig(raw.rigB, catalog, {
      availableIrIds,
      requireAvailableIrAssets: false,
      allowOmittedGlobals: isLegacySession,
    });
    warnings.push(...valB.warnings);
    rigB = valB.valid && valB.normalized ? valB.normalized : cloneRigDeep(rigA);
  } else {
    rigB = cloneRigDeep(rigA);
  }

  let recoveredEmptyFactoryBug = false;
  let notice: string | null = null;

  // Detect pre-M1 sessions affected by the empty-factory-preset bug:
  // legacy schema (<2), activePresetIdA points to a factory preset, and all 6 slots are empty.
  if (isLegacySession && activePresetIdA && activePresetIdA.startsWith('factory-') && isAllEmptyRig(rigA)) {
    const factoryA = factoryPresets.find((p) => p.id === activePresetIdA);
    if (factoryA && !isAllEmptyRig(factoryA.rig)) {
      rigA = cloneRigDeep(factoryA.rig);
      recoveredEmptyFactoryBug = true;

      // Initial pre-M1 boot also populated Rig B with factory-2 (which was empty too)
      if (isAllEmptyRig(rigB)) {
        const factoryB =
          (activePresetIdB ? factoryPresets.find((p) => p.id === activePresetIdB) : null) ||
          factoryPresets[Math.min(2, factoryPresets.length - 1)] ||
          factoryA;
        if (factoryB && !isAllEmptyRig(factoryB.rig)) {
          rigB = cloneRigDeep(factoryB.rig);
          activePresetIdB = factoryB.id;
        }
      }

      notice = `Recovered session from pre-M1 empty factory preset bug: restored "${factoryA.name}" chain.`;
    }
  }

  const rawSafety = (raw.safety && typeof raw.safety === 'object'
    ? raw.safety
    : {}) as Record<string, unknown>;
  const safety: AudioSafetyConfig = {
    masterGain:
      typeof rawSafety.masterGain === 'number' && Number.isFinite(rawSafety.masterGain)
        ? Math.max(0, Math.min(1.5, rawSafety.masterGain))
        : 0.5,
    muted: typeof rawSafety.muted === 'boolean' ? rawSafety.muted : false,
    limiterEnabled: typeof rawSafety.limiterEnabled === 'boolean' ? rawSafety.limiterEnabled : true,
  };

  const selectedSlot =
    typeof raw.selectedSlot === 'number' && Number.isInteger(raw.selectedSlot) && raw.selectedSlot >= 0 && raw.selectedSlot < 6
      ? raw.selectedSlot
      : 0;

  const compareMode: CompareMode =
    raw.compareMode === 'A' || raw.compareMode === 'B' || raw.compareMode === 'DRY'
      ? raw.compareMode
      : 'A';

  const dryEditTarget: 'A' | 'B' = raw.dryEditTarget === 'B' ? 'B' : 'A';

  const sourceMode: SourceMode =
    raw.sourceMode === 'live' || raw.sourceMode === 'player' || raw.sourceMode === 'generator'
      ? raw.sourceMode
      : 'player';

  const levelMatchGain =
    typeof raw.levelMatchGain === 'number' && Number.isFinite(raw.levelMatchGain)
      ? Math.max(0.1, Math.min(4.0, raw.levelMatchGain))
      : 1.0;

  const session: SessionState = {
    id: 'last',
    schemaVersion: SESSION_SCHEMA_VERSION,
    rigA,
    rigB,
    selectedSlot,
    activePresetIdA,
    activePresetIdB,
    activePresetId: activePresetIdA,
    compareMode,
    dryEditTarget,
    sourceMode,
    genConfig: raw.genConfig && typeof raw.genConfig === 'object' ? (raw.genConfig as GeneratorConfig) : undefined,
    levelMatchGain,
    safety,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };

  return {
    session,
    migrated: isLegacySession,
    recoveredEmptyFactoryBug,
    warnings,
    notice,
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('presets')) db.createObjectStore('presets', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('irs')) db.createObjectStore('irs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('fcms')) db.createObjectStore('fcms', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('session')) db.createObjectStore('session', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getAll<T>(storeName: string): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

async function putOne<T>(storeName: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getOne<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function deleteOne(storeName: string, key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export interface FactoryLoadResult {
  presets: PresetRecord[];
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/**
 * Load & strictly validate Frost's official upstream presets/factory.json (format v2).
 * Does NOT silently swallow errors into empty chains.
 */
export async function loadFactoryPresets(catalog: FrostCatalog): Promise<FactoryLoadResult> {
  const res = await fetch('./presets/factory.json');
  if (!res.ok) {
    return {
      presets: [],
      errors: [
        {
          code: 'FACTORY_FETCH_FAILED',
          severity: 'error',
          path: './presets/factory.json',
          message: `Failed to fetch factory presets (HTTP ${res.status}).`,
        },
      ],
      warnings: [],
    };
  }
  const raw = await res.json();
  return parseFactoryPresetsPayload(raw, catalog);
}

export const frostDb = {
  getPresets: () => getAll<PresetRecord>('presets'),
  savePreset: (p: PresetRecord) => putOne('presets', p),
  deletePreset: (id: string) => deleteOne('presets', id),

  getIrs: () => getAll<CustomIrAsset>('irs'),
  saveIr: (ir: CustomIrAsset) => putOne('irs', ir),
  deleteIr: (id: string) => deleteOne('irs', id),

  getFcms: () => getAll<CustomFcmAsset>('fcms'),
  saveFcm: (fcm: CustomFcmAsset) => putOne('fcms', fcm),
  deleteFcm: (id: string) => deleteOne('fcms', id),

  getSession: () => getOne<SessionState>('session', 'last'),
  saveSession: (s: SessionState) => putOne('session', s),
};

export function importPresetJson(
  rawJson: string,
  catalog: FrostCatalog,
  availableIrIds?: ReadonlySet<string>
): PresetRecord {
  const res = parseImportedPresetJson(rawJson, catalog, availableIrIds);
  return res.preset;
}
