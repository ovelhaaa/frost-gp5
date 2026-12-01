/**
 * Frost DSP Lab — IndexedDB Persistence & Factory Preset Loader
 *
 * Stores user presets, custom 512-tap IRs, custom 400-byte FCM captures,
 * and last workstation session state locally in the browser's IndexedDB.
 */
import type {
  AudioSafetyConfig,
  ChainSlotState,
  CustomFcmAsset,
  CustomIrAsset,
  EngineRigState,
  FrostCatalog,
  PresetRecord,
} from '../types/frost';
import { FROST_EMPTY, FROST_SLOTS } from '../types/frost';

const DB_NAME = 'frost-dsp-lab-db';
const DB_VERSION = 1;

export interface SessionState {
  id: 'last';
  rigA: EngineRigState;
  rigB: EngineRigState;
  selectedSlot: number;
  activePresetId: string | null;
  safety: AudioSafetyConfig;
  updatedAt: number;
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

export function createEmptyRig(): EngineRigState {
  const slots: ChainSlotState[] = Array.from({ length: FROST_SLOTS }, () => ({
    effectId: FROST_EMPTY,
    enabled: false,
    params: [],
  }));
  return {
    slots,
    order: [0, 1, 2, 3, 4, 5],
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

/**
 * Parse Frost's real upstream presets/factory.json into Frost DSP Lab PresetRecords.
 */
export async function loadFactoryPresets(catalog: FrostCatalog): Promise<PresetRecord[]> {
  try {
    const res = await fetch('./presets/factory.json');
    if (!res.ok) return [];
    const raw = await res.json();
    const list = Array.isArray(raw?.presets) ? raw.presets : [];

    // Build lookup by effect short name / dspName
    const byShort = new Map<string, number>();
    catalog.effects.forEach((e) => {
      byShort.set(e.short.toUpperCase(), e.id);
      byShort.set(e.dspName.toUpperCase(), e.id);
      byShort.set(e.name.toUpperCase(), e.id);
    });

    // Aliases used in presets/factory.json
    const aliases: Record<string, number> = {
      GATE: 1, EQ: 2, IR: 3, OVERDRIVE: 4, DELAY: 5, CHORUS: 6, FLANGER: 7, REVERB: 8,
      TS: 9, SCREAM: 9, BD2: 10, BLUES: 10, KLON: 11, GOLD: 11, BLUESBREAKER: 12, BREAK: 12,
      OCD: 13, OBSESS: 13, DS1: 14, ORANGE: 14, RAT: 15, MOUSE: 15, DISTPLUS: 16, PLUS: 16,
      DD3: 17, DIGI: 17, DM2: 18, ANALOG: 18, RV6: 19, SPACE: 19, SPRING: 20,
      PHASE90: 21, PHASE: 21, CE2: 22, MISTRESS: 23, M117: 24, UNIVIBE: 25, VB2: 26, TR2: 27, POG: 28,
      DYNACOMP: 29, COMP: 29, COMPPLUS: 30, GE7: 31, NS2: 32, FCM: 33, DROP: 34,
      NS1X: 35, MULTIBAND: 36, HIGHPASS: 37, LOWPASS: 38, AUTOWAH: 39, TREBLE_BOOST: 40,
      FOXX: 41, TAPE: 42, VINTAGE_FUZZ: 43, ACOUSTIC: 44,
      DELUXE: 45, 'US-DLX': 45, TWIN: 46, 'US-DBL': 46, AC30: 47, CHIME: 47, JC120: 48, JAZZ: 48,
      JCM800: 49, 'UK-800': 49, RECTIFIER: 50, CALI: 50, '5150': 51, BROWN: 51,
      ROTARY: 52, RINGMOD: 53, CRUSHER: 54, HARMTREM: 55, MUFF: 56, BOOST: 57, SWELL: 58,
      CALI_EQ: 59, PINGPONG: 60, PING: 60, SL100: 61, 'SL-100': 61,
      SD1: 62, MT2: 63, HM2: 64, FZ2: 65,
    };

    const records: PresetRecord[] = [];
    list.forEach((p: any, idx: number) => {
      const rig = createEmptyRig();
      const rawSlots = Array.isArray(p.slots) ? p.slots : [];
      for (let i = 0; i < Math.min(FROST_SLOTS, rawSlots.length); i++) {
        const rs = rawSlots[i];
        if (!rs || rs.type === undefined || rs.type === null || rs.type === 'EMPTY') continue;
        let effId = FROST_EMPTY;
        if (typeof rs.type === 'number') {
          effId = rs.type;
        } else if (typeof rs.type === 'string') {
          const key = rs.type.toUpperCase().trim();
          effId = aliases[key] ?? byShort.get(key) ?? FROST_EMPTY;
        }
        if (effId === FROST_EMPTY || effId >= catalog.effectCount) continue;

        const meta = catalog.effects[effId];
        const params = defaultParamsForEffect(catalog, effId);

        if (Array.isArray(rs.params)) {
          rs.params.forEach((v: number, pi: number) => {
            if (pi < params.length && typeof v === 'number') params[pi] = v;
          });
        } else if (rs.params && typeof rs.params === 'object') {
          meta.params.forEach((pm, pi) => {
            const val = rs.params[pm.name] ?? rs.params[pm.name.toLowerCase()];
            if (typeof val === 'number') {
              // factory.json stores human control values (or float when scaled)
              const scaled = pm.scale > 1 && Math.abs(val) <= pm.max / pm.scale + 0.001
                ? Math.round(val * pm.scale)
                : Math.round(val);
              params[pi] = Math.max(pm.min, Math.min(pm.max, scaled));
            }
          });
        } else if (rs.controls && typeof rs.controls === 'object') {
          meta.params.forEach((pm, pi) => {
            const val = rs.controls[pm.name];
            if (typeof val === 'number') params[pi] = Math.max(pm.min, Math.min(pm.max, Math.round(val)));
          });
        }

        rig.slots[i] = {
          effectId: effId,
          enabled: rs.enabled !== false,
          params,
          irAssetId: effId === 3 ? 'diagnostic' : undefined,
        };
      }

      if (typeof p.bpm === 'number') rig.bpm = p.bpm;

      const name = String(p.name || `Factory ${idx + 1}`);
      const hasHighGain = rig.slots.some((s) => [49, 50, 51, 61, 14, 15, 63, 64].includes(s.effectId));
      const hasAmbient = rig.slots.some((s) => [19, 60, 5, 17, 18, 42].includes(s.effectId));
      const category = hasHighGain ? 'High-Gain' : hasAmbient ? 'Ambient / Mod' : 'Clean / Crunch';

      records.push({
        id: `factory-${idx}`,
        formatVersion: 1,
        dspRevision: catalog.firmwareVersion,
        name,
        category,
        favorite: idx < 3,
        factory: true,
        updatedAt: 0,
        rig,
      });
    });

    return records;
  } catch {
    return [];
  }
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

export function exportPresetJson(preset: PresetRecord): string {
  return JSON.stringify(
    {
      schema: 'frost-dsp-lab-preset',
      formatVersion: 1,
      dspRevision: preset.dspRevision,
      name: preset.name,
      category: preset.category,
      exportedAt: new Date().toISOString(),
      rig: preset.rig,
    },
    null,
    2
  );
}

export function importPresetJson(rawJson: string, catalog: FrostCatalog): PresetRecord {
  const data = JSON.parse(rawJson);
  if (!data || !data.rig || !Array.isArray(data.rig.slots) || data.rig.slots.length !== FROST_SLOTS) {
    throw new Error('Invalid Frost DSP Lab preset JSON (expected 6 slots).');
  }
  const rig: EngineRigState = {
    ...createEmptyRig(),
    ...data.rig,
    slots: data.rig.slots.map((s: any) => {
      const id = typeof s.effectId === 'number' && s.effectId < catalog.effectCount ? s.effectId : FROST_EMPTY;
      return {
        effectId: id,
        enabled: Boolean(s.enabled),
        params: Array.isArray(s.params) ? s.params.map(Number) : defaultParamsForEffect(catalog, id),
        irAssetId: typeof s.irAssetId === 'string' ? s.irAssetId : undefined,
        fcmAssetId: typeof s.fcmAssetId === 'string' ? s.fcmAssetId : undefined,
      };
    }),
  };
  return {
    id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    formatVersion: 1,
    dspRevision: data.dspRevision || catalog.firmwareVersion,
    name: String(data.name || 'Imported Preset').slice(0, 48),
    category: String(data.category || 'User'),
    favorite: false,
    factory: false,
    updatedAt: Date.now(),
    rig,
  };
}
