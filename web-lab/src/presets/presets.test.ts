import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FrostCatalog, PresetRecord } from '../types/frost';
import { FROST_EMPTY, FROST_IR_ID, FROST_SLOTS } from '../types/frost';
import {
  controlDecimalPlaces,
  controlToPhysical,
  createEmptyRig,
  defaultParamsForEffect,
  exportPresetJson,
  formatControlValue,
  parseFactoryPresetsPayload,
  parseImportedPresetJson,
  physicalToControl,
  snapControlValue,
} from './schema';
import { validateRig } from './validator';
import { migrateSessionState, SESSION_SCHEMA_VERSION } from './db';
import { verifyWasmBinaryCompatibility } from '../engine/wasmCompatibility';

const ROOT = process.cwd();
const CATALOG_PATH = path.join(ROOT, 'web-lab/public/catalog.json');
const UPSTREAM_FACTORY_PATH = path.join(ROOT, 'presets/factory.json');
const PUBLIC_FACTORY_PATH = path.join(ROOT, 'web-lab/public/presets/factory.json');
const WASM_PATH = path.join(ROOT, 'web-lab/public/wasm/frost_dsp.wasm');

const catalog: FrostCatalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
const upstreamFactoryText = fs.readFileSync(UPSTREAM_FACTORY_PATH, 'utf8');
const publicFactoryText = fs.readFileSync(PUBLIC_FACTORY_PATH, 'utf8');
const factoryRaw = JSON.parse(upstreamFactoryText);
const wasmBytesBuf = fs.readFileSync(WASM_PATH);
const wasmArrayBuffer = wasmBytesBuf.buffer.slice(
  wasmBytesBuf.byteOffset,
  wasmBytesBuf.byteOffset + wasmBytesBuf.byteLength
);

test('Single source of truth: web-lab/public/presets/factory.json matches upstream presets/factory.json byte-for-byte', () => {
  assert.equal(publicFactoryText, upstreamFactoryText);
});

test('M1.1: Official frost-factory-presets v2 parser loads all 20 presets and all 80 effect blocks accurately', () => {
  const res = parseFactoryPresetsPayload(factoryRaw, catalog);
  assert.equal(res.errors.length, 0, `Unexpected parse errors: ${JSON.stringify(res.errors)}`);
  assert.equal(res.presets.length, 20);

  let totalBlocks = 0;
  res.presets.forEach((preset, idx) => {
    const rawRow = factoryRaw.presets[idx];
    assert.equal(preset.name, rawRow.name);
    assert.equal(preset.number, rawRow.number);
    assert.equal(preset.description, rawRow.description);
    assert.equal(preset.factory, true);
    assert.equal(preset.sourceFormat, 'frost-factory-v2');
    assert.deepEqual(preset.rig.order, [0, 1, 2, 3, 4, 5]);

    const chainLen = rawRow.chain.length;
    totalBlocks += chainLen;

    for (let s = 0; s < FROST_SLOTS; s++) {
      if (s < chainLen) {
        const expectedBlock = rawRow.chain[s];
        const actualSlot = preset.rig.slots[s];
        assert.equal(actualSlot.effectId, expectedBlock.type, `Preset ${preset.name} slot ${s} effect mismatch`);
        assert.equal(actualSlot.enabled, expectedBlock.enabled ?? true);

        const effMeta = catalog.effects[expectedBlock.type];
        assert.equal(actualSlot.params.length, effMeta.params.length);

        const specified = expectedBlock.params || {};
        for (const pm of effMeta.params) {
          if (Object.prototype.hasOwnProperty.call(specified, pm.name)) {
            assert.equal(
              actualSlot.params[pm.index],
              specified[pm.name],
              `Preset ${preset.name} ${effMeta.short}.${pm.name} mismatch`
            );
          } else {
            assert.equal(
              actualSlot.params[pm.index],
              pm.initial,
              `Preset ${preset.name} ${effMeta.short}.${pm.name} should keep catalog default`
            );
          }
        }
      } else {
        assert.equal(preset.rig.slots[s].effectId, FROST_EMPTY);
        assert.equal(preset.rig.slots[s].enabled, false);
      }
    }
  });

  assert.equal(totalBlocks, 80, 'Expected exactly 80 effect blocks across 20 factory presets');
});

test('M1.2: Mandatory scaled parameters are parsed deterministically without heuristics and match WASM DSP mapping', async () => {
  const { presets } = parseFactoryPresetsPayload(factoryRaw, catalog);
  const byName = new Map<string, PresetRecord>(presets.map((p) => [p.name, p]));

  const { instance } = await WebAssembly.instantiate(wasmArrayBuffer.slice(0), {});
  const ex = instance.exports as Record<string, any>;
  if (ex._initialize) ex._initialize();

  const findSlotParam = (presetName: string, effectShort: string, paramName: string) => {
    const p = byName.get(presetName);
    if (!p) throw new Error(`Missing preset ${presetName}`);
    const slot = p.rig.slots.find((s) => s.effectId !== FROST_EMPTY && catalog.effects[s.effectId].short === effectShort);
    if (!slot) throw new Error(`Missing effect ${effectShort} in ${presetName}`);
    const eff = catalog.effects[slot.effectId];
    const pm = eff.params.find((x) => x.name === paramName);
    if (!pm) throw new Error(`Missing param ${paramName} on ${effectShort}`);
    const val = slot.params[pm.index];
    const dspFloat = ex.frost_wasm_control_to_dsp(eff.id, pm.index, val);
    const roundTrip = ex.frost_wasm_control_from_dsp(eff.id, pm.index, dspFloat);
    return { val, pm, dspFloat, roundTrip };
  };

  // 1. Modern Rhythm (#14) — EQ-7 (ID 31) graphic EQ (scale=10 tenths of dB)
  for (const [band, expectedInt, expectedFmt] of [
    ['100', -20, '-2.0 dB'],
    ['200', -10, '-1.0 dB'],
    ['400', 0, '0.0 dB'],
    ['800', 5, '+0.5 dB'],
    ['1.6K', 0, '0.0 dB'],
    ['3.2K', -10, '-1.0 dB'],
    ['6.4K', -25, '-2.5 dB'],
    ['LEVEL', 0, '0.0 dB'],
  ] as const) {
    const r = findSlotParam('Modern Rhythm', 'EQ-7', band);
    assert.equal(r.val, expectedInt);
    assert.equal(formatControlValue(r.pm, r.val), expectedFmt);
    assert.equal(r.roundTrip, expectedInt);
  }

  // 2. Vintage Trem (#10) — TREM (ID 27) RATE (scale=100 -> 2.10 Hz)
  {
    const r = findSlotParam('Vintage Trem', 'TREM', 'RATE');
    assert.equal(r.val, 210);
    assert.equal(controlToPhysical(r.pm, r.val), 2.1);
    assert.equal(controlDecimalPlaces(r.pm), 2);
    assert.equal(formatControlValue(r.pm, r.val), '2.10 Hz');
    assert.equal(r.roundTrip, 210);
  }

  // 3. Brown Crunch (#13) — PHASE (ID 21) SPEED (scale=100 -> 0.42 Hz — must NOT round to 0.4!)
  {
    const r = findSlotParam('Brown Crunch', 'PHASE', 'SPEED');
    assert.equal(r.val, 42);
    assert.equal(controlToPhysical(r.pm, r.val), 0.42);
    assert.equal(formatControlValue(r.pm, r.val), '0.42 Hz');
    assert.equal(r.roundTrip, 42);
  }

  // 4. Singing Lead (#16) — BOOST (ID 57) GAIN (scale=10 -> +6.0 dB)
  {
    const r = findSlotParam('Singing Lead', 'BOOST', 'GAIN');
    assert.equal(r.val, 60);
    assert.equal(controlToPhysical(r.pm, r.val), 6.0);
    assert.equal(formatControlValue(r.pm, r.val), '+6.0 dB');
    assert.equal(r.roundTrip, 60);
  }

  // 5. Liquid Vibe (#18) — VIBE (ID 25) SPEED (scale=100 -> 1.10 Hz)
  {
    const r = findSlotParam('Liquid Vibe', 'VIBE', 'SPEED');
    assert.equal(r.val, 110);
    assert.equal(controlToPhysical(r.pm, r.val), 1.1);
    assert.equal(formatControlValue(r.pm, r.val), '1.10 Hz');
    assert.equal(r.roundTrip, 110);
  }

  // 6. Funk Filter (#19) — ENVWAH (ID 39) RATE (scale=100 -> 1.00 Hz)
  {
    const r = findSlotParam('Funk Filter', 'ENVWAH', 'RATE');
    assert.equal(r.val, 100);
    assert.equal(controlToPhysical(r.pm, r.val), 1.0);
    assert.equal(formatControlValue(r.pm, r.val), '1.00 Hz');
    assert.equal(r.roundTrip, 100);
  }

  // 7. Ambient Bloom (#20) — WARM (ID 22) RATE (scale=100 -> 0.42 Hz)
  {
    const r = findSlotParam('Ambient Bloom', 'WARM', 'RATE');
    assert.equal(r.val, 42);
    assert.equal(controlToPhysical(r.pm, r.val), 0.42);
    assert.equal(formatControlValue(r.pm, r.val), '0.42 Hz');
    assert.equal(r.roundTrip, 42);
  }

  // Direct physical <-> control conversion round-trip checks
  const tremRateMeta = catalog.effects[27].params.find((p) => p.name === 'RATE')!;
  assert.equal(snapControlValue(tremRateMeta, physicalToControl(tremRateMeta, 2.15)), 215);
});

test('M1.1 + M1.3: Invalid presets and workspace violations are strictly rejected (never silently empty)', () => {
  // Wrong format header
  const wrongFmt = parseFactoryPresetsPayload({ format: 'wrong', version: 2, presets: [] }, catalog);
  assert.ok(wrongFmt.errors.length > 0);
  assert.equal(wrongFmt.presets.length, 0);

  // Unknown effect ID
  const unknownFx = parseFactoryPresetsPayload(
    {
      format: 'frost-factory-presets',
      version: 2,
      presets: [{ number: 1, name: 'Bad FX', chain: [{ type: 999, params: {} }] }],
    },
    catalog
  );
  assert.ok(unknownFx.errors.some((e) => e.code === 'FACTORY_UNKNOWN_EFFECT'));
  assert.equal(unknownFx.presets.length, 0);

  // Unknown parameter name
  const unknownParam = parseFactoryPresetsPayload(
    {
      format: 'frost-factory-presets',
      version: 2,
      presets: [{ number: 1, name: 'Bad Param', chain: [{ type: 45, params: { NONEXISTENT: 10 } }] }],
    },
    catalog
  );
  assert.ok(unknownParam.errors.some((e) => e.code === 'FACTORY_UNKNOWN_PARAM'));
  assert.equal(unknownParam.presets.length, 0);

  // Out-of-range parameter
  const outOfRange = parseFactoryPresetsPayload(
    {
      format: 'frost-factory-presets',
      version: 2,
      presets: [{ number: 1, name: 'OOR', chain: [{ type: 45, params: { GAIN: 999 } }] }],
    },
    catalog
  );
  assert.ok(outOfRange.errors.some((e) => e.code === 'FACTORY_PARAM_OUT_OF_RANGE'));
  assert.equal(outOfRange.presets.length, 0);

  // Hardware limit violation: 3 IRs (max 2)
  const rig3Ir = createEmptyRig();
  for (let i = 0; i < 3; i++) {
    rig3Ir.slots[i] = { effectId: FROST_IR_ID, enabled: true, params: defaultParamsForEffect(catalog, FROST_IR_ID), irAssetId: 'diagnostic' };
  }
  const v3Ir = validateRig(rig3Ir, catalog);
  assert.equal(v3Ir.valid, false);
  assert.ok(v3Ir.fatalErrors.some((e) => e.code === 'LIMIT_IR'));

  // Invalid order permutation (duplicate slot index)
  const badOrder = createEmptyRig();
  badOrder.order = [0, 0, 2, 3, 4, 5];
  const vOrder = validateRig(badOrder, catalog);
  assert.equal(vOrder.valid, false);
  assert.ok(vOrder.fatalErrors.some((e) => e.code === 'INVALID_ORDER'));

  // Missing custom IR with requireAvailableIrAssets=true
  const missingIrRig = createEmptyRig();
  missingIrRig.slots[0] = {
    effectId: FROST_IR_ID,
    enabled: true,
    params: defaultParamsForEffect(catalog, FROST_IR_ID),
    irAssetId: 'custom-ir-deleted-123',
  };
  const vMissingIr = validateRig(missingIrRig, catalog, {
    availableIrIds: new Set<string>(),
    requireAvailableIrAssets: true,
  });
  assert.equal(vMissingIr.valid, false);
  assert.ok(vMissingIr.fatalErrors.some((e) => e.code === 'MISSING_IR_ASSET'));
});

test('M1.1: Preset export/import differentiates Web Lab v2, legacy v1, and official single Frost preset', () => {
  const { presets } = parseFactoryPresetsPayload(factoryRaw, catalog);
  const modernRhythm = presets.find((p) => p.name === 'Modern Rhythm')!;

  // Round-trip Web Lab v2
  const exported = exportPresetJson(modernRhythm);
  const reimported = parseImportedPresetJson(exported, catalog);
  assert.equal(reimported.sourceFormat, 'frost-dsp-lab-v2');
  assert.equal(reimported.preset.name, modernRhythm.name);
  assert.deepEqual(reimported.preset.rig.slots, modernRhythm.rig.slots);

  // Legacy v1 import upgrades cleanly with warning
  const legacyV1 = JSON.stringify({
    schema: 'frost-dsp-lab-preset',
    formatVersion: 1,
    name: 'Legacy Test',
    category: 'User',
    rig: {
      slots: modernRhythm.rig.slots,
      order: [0, 1, 2, 3, 4, 5],
      inputGainDb: 0,
      outputGainDb: 0,
      bpm: 120,
      globalBypass: false,
      stereoOutput: true,
      irBypass: false,
      globalEq: { bass: 0, mid: 0, treble: 0 },
    },
  });
  const parsedV1 = parseImportedPresetJson(legacyV1, catalog);
  assert.equal(parsedV1.sourceFormat, 'frost-dsp-lab-v1');
  assert.ok(parsedV1.warnings.some((w) => w.code === 'LEGACY_V1_IMPORTED'));

  // Official single Frost preset (`chain`)
  const singleOfficial = JSON.stringify(factoryRaw.presets[1]);
  const parsedOfficial = parseImportedPresetJson(singleOfficial, catalog);
  assert.equal(parsedOfficial.sourceFormat, 'frost-factory-v2');
  assert.equal(parsedOfficial.preset.name, factoryRaw.presets[1].name);

  // Reject multi-preset factory bank as single preset
  assert.throws(() => parseImportedPresetJson(upstreamFactoryText, catalog), /multi-preset/i);
});

test('M1.8: Session migration recovers pre-M1 empty-factory sessions while preserving custom and legitimate empty rigs', () => {
  const { presets: factoryList } = parseFactoryPresetsPayload(factoryRaw, catalog);

  // Case A: Pre-M1 corrupted session (schemaVersion omitted, activePresetId = 'factory-0', all slots empty)
  const corruptedPreM1 = {
    id: 'last',
    rigA: createEmptyRig(),
    rigB: createEmptyRig(),
    selectedSlot: 0,
    activePresetId: 'factory-0',
    safety: { masterGain: 0.5, muted: false, limiterEnabled: true },
    updatedAt: 1700000000000,
  };
  const migratedA = migrateSessionState(corruptedPreM1, factoryList, catalog);
  assert.equal(migratedA.migrated, true);
  assert.equal(migratedA.recoveredEmptyFactoryBug, true);
  assert.ok(migratedA.session);
  assert.equal(migratedA.session!.schemaVersion, SESSION_SCHEMA_VERSION);
  assert.deepEqual(migratedA.session!.rigA.slots, factoryList[0].rig.slots);
  assert.deepEqual(migratedA.session!.rigB.slots, factoryList[2].rig.slots);

  // Case B: Legitimate user-cleared empty rig (activePresetId is null, NOT a factory preset)
  const legitimateEmpty = {
    id: 'last',
    rigA: createEmptyRig(),
    rigB: createEmptyRig(),
    selectedSlot: 0,
    activePresetId: null,
    safety: { masterGain: 0.5, muted: false, limiterEnabled: true },
    updatedAt: 1700000000000,
  };
  const migratedB = migrateSessionState(legitimateEmpty, factoryList, catalog);
  assert.equal(migratedB.recoveredEmptyFactoryBug, false);
  assert.ok(migratedB.session!.rigA.slots.every((s) => s.effectId === FROST_EMPTY));

  // Case C: Custom non-empty user rig is preserved untouched
  const customRig = createEmptyRig();
  customRig.slots[0] = { effectId: 45, enabled: true, params: defaultParamsForEffect(catalog, 45), bypassPolicy: 0 };
  const customSession = {
    id: 'last',
    rigA: customRig,
    rigB: factoryList[5].rig,
    selectedSlot: 2,
    activePresetId: 'user-123',
    safety: { masterGain: 0.7, muted: false, limiterEnabled: false },
    updatedAt: 1700000000000,
  };
  const migratedC = migrateSessionState(customSession, factoryList, catalog);
  assert.equal(migratedC.recoveredEmptyFactoryBug, false);
  assert.equal(migratedC.session!.rigA.slots[0].effectId, 45);
  assert.equal(migratedC.session!.safety.masterGain, 0.7);
});

test('M1.10: WASM binary compatibility verification succeeds on valid binary and rejects invalid/corrupt binaries', async () => {
  const okReport = await verifyWasmBinaryCompatibility(wasmArrayBuffer, 'external-fetch', catalog);
  assert.equal(okReport.compatible, true, `Unexpected compat errors: ${okReport.errors.join('; ')}`);
  assert.equal(okReport.apiVersion, 2);
  assert.equal(okReport.dspVersion, catalog.firmwareVersion);
  assert.equal(okReport.effectCount, catalog.effectCount);
  assert.equal(okReport.slotCount, catalog.slotCount);
  assert.equal(okReport.matchesExpectedSha256, true);

  // Corrupt magic header (e.g. HTML 404 page)
  const htmlBytes = new TextEncoder().encode('<!doctype html><html></html>').buffer;
  const badMagic = await verifyWasmBinaryCompatibility(htmlBytes, 'external-fetch', catalog);
  assert.equal(badMagic.compatible, false);
  assert.ok(badMagic.errors.some((e) => /magic/i.test(e)));

  // Mismatched catalog effectCount
  const wrongCatalog = { ...catalog, effectCount: 99 };
  const mismatchReport = await verifyWasmBinaryCompatibility(wasmArrayBuffer, 'external-fetch', wrongCatalog);
  assert.equal(mismatchReport.compatible, false);
  assert.ok(mismatchReport.errors.some((e) => /effect count/i.test(e)));
});
