/**
 * Frost DSP Lab — Hardware Constraint Rules, Formatting, and Tuner Math
 */
import type { EngineRigState, FrostCatalog, FrostParamMeta, WorkspaceClass } from '../types/frost';
import { FROST_EMPTY, FROST_PINGPONG_ID, FROST_RV6_ID } from '../types/frost';

export interface WorkspaceUsage {
  ir: number;
  delay: number;
  mod: number;
  reverb: number;
  cycleEstimate: number;
  cycleBudget: number;
  overBudget: boolean;
  stereoFolded: boolean;
  hasStereoEffect: boolean;
}

export function analyzeRigResources(rig: EngineRigState, catalog: FrostCatalog): WorkspaceUsage {
  let ir = 0;
  let delay = 0;
  let mod = 0;
  let reverb = 0;
  let cycleEstimate = catalog.limits.cycleBase;

  for (const s of rig.slots) {
    if (s.effectId === FROST_EMPTY) continue;
    const meta = catalog.effects[s.effectId];
    if (!meta) continue;
    if (meta.workspace === 'ir') ir++;
    else if (meta.workspace === 'delay') delay++;
    else if (meta.workspace === 'mod') mod++;
    else if (meta.workspace === 'reverb') reverb++;

    if (meta.id === FROST_RV6_ID && s.params.length > 3) {
      const mode = Math.max(0, Math.min(4, Math.round(s.params[3])));
      cycleEstimate += catalog.rv6ModeCycles[mode] ?? meta.cycleCost;
    } else {
      cycleEstimate += meta.cycleCost;
    }
  }

  // Exact Frost stereo fold rule (engine/chain.c frost_side_route):
  // If PINGPONG (60) is active, any non-empty slot after it in signal order
  // must be DELAY, REVERB, or MODULATION; otherwise stereo folds to mono.
  let seenStereo = false;
  let stereoFolded = false;
  for (const slotIdx of rig.order) {
    const s = rig.slots[slotIdx];
    if (!s || s.effectId === FROST_EMPTY) continue;
    if (s.effectId === FROST_PINGPONG_ID && s.enabled) {
      seenStereo = true;
      continue;
    }
    if (seenStereo && s.enabled) {
      const meta = catalog.effects[s.effectId];
      if (meta && meta.workspace !== 'delay' && meta.workspace !== 'reverb' && meta.workspace !== 'mod') {
        stereoFolded = true;
      }
    }
  }

  return {
    ir,
    delay,
    mod,
    reverb,
    cycleEstimate,
    cycleBudget: catalog.limits.cycleBudget,
    overBudget: cycleEstimate > catalog.limits.cycleBudget,
    stereoFolded,
    hasStereoEffect: seenStereo,
  };
}

export function checkSlotAdmission(
  rig: EngineRigState,
  slotIndex: number,
  candidateEffectId: number,
  catalog: FrostCatalog
): { allowed: boolean; reason?: string } {
  if (candidateEffectId === FROST_EMPTY) return { allowed: true };
  const candidate = catalog.effects[candidateEffectId];
  if (!candidate) return { allowed: false, reason: 'Unknown effect ID' };

  const ws: WorkspaceClass = candidate.workspace;
  if (ws === 'none') return { allowed: true };

  let count = 0;
  for (let i = 0; i < rig.slots.length; i++) {
    if (i === slotIndex) continue;
    const id = rig.slots[i].effectId;
    if (id === FROST_EMPTY) continue;
    if (catalog.effects[id]?.workspace === ws) count++;
  }

  const limit = catalog.limits[ws];
  if (count + 1 > limit) {
    const label = ws === 'ir' ? 'Cabinet IR' : ws === 'delay' ? 'Delay' : ws === 'mod' ? 'Modulation/Pitch/FCM' : 'Reverb';
    return {
      allowed: false,
      reason: `Hardware limit: max ${limit} ${label} workspace${limit > 1 ? 's' : ''} active in 6-slot chain.`,
    };
  }
  return { allowed: true };
}

export function formatParamValue(meta: FrostParamMeta, intValue: number): string {
  if (meta.labels && meta.labels.length > 0) {
    const idx = intValue - meta.min;
    if (idx >= 0 && idx < meta.labels.length) return meta.labels[idx];
  }
  const scaled = meta.scale > 1 ? intValue / meta.scale : intValue;
  const decimals = meta.scale >= 1000 ? (meta.step % 100 === 0 ? 1 : 2) : meta.scale >= 10 ? 1 : 0;
  const numStr = decimals > 0 ? scaled.toFixed(decimals) : String(Math.round(scaled));
  if (!meta.unit) return numStr;
  const u = meta.unit.toLowerCase();
  if (u === 'x') return `${numStr}x`;
  if (u === 'hz') return scaled >= 1000 ? `${(scaled / 1000).toFixed(2)} kHz` : `${numStr} Hz`;
  if (u === 'ms') return `${numStr} ms`;
  if (u === 'db') return `${scaled > 0 ? '+' : ''}${numStr} dB`;
  if (u === 'st') return `${scaled > 0 ? '+' : ''}${numStr} st`;
  if (u === '%') return `${numStr}%`;
  return `${numStr} ${meta.unit}`;
}

export function linearToDb(v: number): number {
  if (v <= 1e-6) return -96;
  return Math.max(-96, 20 * Math.log10(v));
}

export function formatDb(v: number): string {
  const db = linearToDb(v);
  if (db <= -90) return '-∞ dB';
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function freqToNoteInfo(freq: number): { note: string; octave: number; cents: number } | null {
  if (!Number.isFinite(freq) || freq < 25 || freq > 2000) return null;
  const midiFloat = 69 + 12 * Math.log2(freq / 440);
  const midiNearest = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midiNearest) * 100);
  const note = NOTE_NAMES[((midiNearest % 12) + 12) % 12];
  const octave = Math.floor(midiNearest / 12) - 1;
  return { note, octave, cents };
}

export const WORKSPACE_LABELS: Record<WorkspaceClass, string> = {
  none: 'CORE',
  ir: 'IR',
  delay: 'DLY',
  mod: 'MOD',
  reverb: 'REV',
};
