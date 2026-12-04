export const FROST_EMPTY = 255;
export const FROST_SLOTS = 6;
export const FROST_IR_ID = 3;
export const FROST_FCM_ID = 33;
export const FROST_PINGPONG_ID = 60;
export const FROST_RV6_ID = 19;

export const FROST_EXPECTED_WASM_API_VERSION = 2;

export type WorkspaceClass = 'none' | 'ir' | 'delay' | 'mod' | 'reverb';

export const FROST_ERROR_NAMES: Record<number, string> = {
  0: 'OK',
  1: 'INVALID_HANDLE',
  2: 'INVALID_SLOT',
  3: 'INVALID_TYPE',
  4: 'INVALID_PARAM',
  5: 'INVALID_VALUE',
  6: 'BUSY',
  7: 'LIMIT_IR',
  8: 'LIMIT_DELAY',
  9: 'LIMIT_MOD',
  10: 'LIMIT_REVERB',
  11: 'INVALID_IR',
  12: 'INVALID_FCM',
  13: 'POOL_FULL',
  14: 'DSP_BUDGET',
  15: 'INVALID_ORDER',
  16: 'INVALID_PRESET',
  17: 'NOT_IR_SLOT',
  18: 'STALE_REVISION',
  19: 'INVALID_POLICY',
};

export interface FrostParamMeta {
  index: number;
  name: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  initial: number;
  scale: number;
  dspMin: number;
  dspMax: number;
  dspInitial: number;
  stepped: boolean;
  hint?: string;
  labels?: string[];
}

export interface FrostEffectMeta {
  id: number;
  short: string;
  name: string;
  dspName: string;
  category: number;
  categoryName: string;
  workspace: WorkspaceClass;
  isStereo: boolean;
  cycleCost: number;
  params: FrostParamMeta[];
}

export interface FrostCategoryMeta {
  id: number;
  name: string;
  effectIds: number[];
}

export interface FrostCatalog {
  catalogSchemaVersion?: number;
  wasmApiVersion?: number;
  firmwareVersion: string;
  nativeSampleRate: number;
  nativeBlockSize: number;
  slotCount: number;
  effectCount: number;
  limits: {
    ir: number;
    delay: number;
    mod: number;
    reverb: number;
    cycleBase: number;
    cycleBudget: number;
    cycleDeadline: number;
  };
  categories: FrostCategoryMeta[];
  rv6ModeCycles: number[];
  effects: FrostEffectMeta[];
}

export interface ChainSlotState {
  effectId: number; // 0..65 or 255 (FROST_EMPTY)
  enabled: boolean;
  params: number[]; // integer control values matching engine/control_catalog.h
  bypassPolicy?: number; // 0=DRY_TAIL, 1=CUT_HISTORY, 2=CUT_AND_SUSPEND
  irAssetId?: string; // 'diagnostic' | 'identity' | custom IndexedDB ID
  fcmAssetId?: string; // 'default' | custom IndexedDB ID
}

export interface GlobalEqState {
  bass: number;   // -12..12 dB
  mid: number;    // -12..12 dB
  treble: number; // -12..12 dB
}

export interface EngineRigState {
  slots: ChainSlotState[]; // always length 6
  order: number[];         // permutation of [0..5]
  preCount?: number;       // 0..6 (default 6)
  inputGainDb: number;
  outputGainDb: number;
  bpm: number;
  globalBypass: boolean;
  stereoOutput: boolean;
  irBypass: boolean;
  globalEq: GlobalEqState;
}

export type SourceMode = 'live' | 'player' | 'generator';
export type CompareMode = 'A' | 'B' | 'DRY';
export type GeneratorWaveform = 'sine' | 'multitone' | 'impulse' | 'sweep' | 'white' | 'pink' | 'silence';

export interface GeneratorConfig {
  waveform: GeneratorWaveform;
  freq: number;
  amp: number;
}

export interface LiveInputConfig {
  deviceId: string;
  channelMode: 'mono-l' | 'mono-r' | 'stereo';
  gain: number;
  actualSettings?: {
    sampleRate?: number;
    channelCount?: number;
    echoCancellation?: boolean | string;
    autoGainControl?: boolean;
    noiseSuppression?: boolean;
    latency?: number;
  };
}

export interface AudioSafetyConfig {
  masterGain: number; // 0..1.5 (initial conservative 0.5)
  muted: boolean;
  limiterEnabled: boolean;
}

export interface DspActualSlotState {
  effectId: number;
  enabled: boolean;
  bypassPolicy: number;
  params: number[];
  irTaps: number;
}

export interface DspActualRigState {
  engine: 'A' | 'B';
  appliedRevision: number;
  pendingRevision: number;
  transitionState: number;
  order: number[];
  preCount: number;
  slots: DspActualSlotState[];
  loadedIrCount: number;
  faults: number;
  nonFinite: number;
  lastError: number;
}

export type SyncStatus = 'offline-local' | 'pending' | 'confirmed' | 'rejected';

export interface EngineSyncState {
  status: SyncStatus;
  requestedRevision: number;
  confirmedRevision: number;
  lastRequestId: number;
  lastErrorCode: number;
  lastErrorMessage: string | null;
  rejectedCount: number;
  actualState: DspActualRigState | null;
  driftFields: string[];
}

export interface WasmCompatibilityReport {
  compatible: boolean;
  source: 'external-fetch' | 'embedded-bundle';
  apiVersion: number;
  dspVersion: string;
  effectCount: number;
  slotCount: number;
  nativeSampleRate: number;
  nativeBlockSize: number;
  byteLength: number;
  sha256: string;
  matchesExpectedSha256: boolean;
  errors: string[];
  warnings: string[];
}

export interface TelemetryData {
  inPeak: number;
  inRms: number;
  outPeakL: number;
  outPeakR: number;
  outRmsL: number;
  outRmsR: number;
  dryRms: number;
  wetRms: number;
  clipIn: boolean;
  clipOut: boolean;
  avgProcessMs: number;
  peakProcessMs: number;
  quantumBudgetMs: number;
  dspCycleEstimate: number;
  dspCycleBudget: number;
  faults: number;
  nonFinite: number;
  sideRouteOk: boolean;
  sideUsed: boolean;
  tunerFreq: number;
  tunerClarity: number;
  tunerSeq: number;
  blocksProcessed: number;
  dspBlocksProcessed: number;
  hostSampleRate: number;
  nativeSampleRate: number;
  quantumSize: number;
  nativeBlockSize: number;
  resampled: boolean;
  latencySamples: number;
  transitionState?: number;
  appliedRevisionA?: number;
  pendingRevisionA?: number;
  appliedRevisionB?: number;
  pendingRevisionB?: number;
  rejectedCount?: number;
  lastErrorCode?: number;
  loadedIrCount?: number;
}

export interface IrDiagnostics {
  fileName: string;
  sourceSampleRate: number;
  sourceChannels: number;
  sourceFrames: number;
  keptTaps: number;
  resampled: boolean;
  truncated: boolean;
  l1Norm: number;
  peakAbs: number;
  normalized: boolean;
}

export interface CustomIrAsset {
  id: string;
  name: string;
  createdAt: number;
  taps: number[]; // length <= 512
  diagnostics: IrDiagnostics;
}

export interface CustomFcmAsset {
  id: string;
  name: string;
  modelName: string;
  createdAt: number;
  bytes: number[]; // 400 bytes
  nPre: number;
  nMid: number;
  nPost: number;
  crc32: number;
}

export interface PresetRecord {
  id: string;
  formatVersion: number;
  dspRevision: string;
  sourceFormat?: 'frost-factory-v2' | 'frost-dsp-lab-v2' | 'frost-dsp-lab-v1';
  number?: number;
  description?: string;
  name: string;
  category: string;
  favorite: boolean;
  factory: boolean;
  updatedAt: number;
  rig: EngineRigState;
}
