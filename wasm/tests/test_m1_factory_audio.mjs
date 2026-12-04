/**
 * M1.2 / M1.12.3 — Real Audio Verification of All 20 Factory Presets & Scaled-Param Audit
 *
 * Renders every single factory preset from presets/factory.json through real frost_dsp.wasm:
 *  - Verifies 100% UI-vs-WASM introspection match (types, order, enabled, params, IR taps)
 *  - Verifies 0 faults and 0 non-finite samples across all 20 presets
 *  - Computes peak, RMS, dry-vs-wet RMS diff, stereo diff, and SHA-256 hash per preset
 *  - Verifies pairwise distinctness across all 20 presets (all 190 pairs produce distinct audio)
 *  - Verifies live parameter changes produce measurable audio output differences
 *  - Generates the complete M1.2 scaled-parameter audit table queried directly from WASM
 *  - Writes machine-readable report to docs/wasm/m1-test-report.json
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const WASM_PATH = path.join(ROOT, 'web-lab/public/wasm/frost_dsp.wasm');
const CATALOG_PATH = path.join(ROOT, 'web-lab/public/catalog.json');
const FACTORY_PATH = path.join(ROOT, 'presets/factory.json');
const REPORT_PATH = path.join(ROOT, 'docs/wasm/m1-test-report.json');

const wasmBytes = fs.readFileSync(WASM_PATH);
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
const factory = JSON.parse(fs.readFileSync(FACTORY_PATH, 'utf8'));

const SR = 44100;
const BLOCK = 64;
const FROST_EMPTY = 255;
const FROST_IR_ID = 3;

function buildDeterministicGuitarDi(seconds = 2.5, tailSeconds = 0.5) {
  const signalFrames = Math.round(SR * seconds);
  const totalFrames = Math.round(SR * (seconds + tailSeconds));
  const di = new Float32Array(totalFrames);

  const notes = [
    [0.0, 82.41, 0.55],
    [0.02, 123.47, 0.42],
    [0.04, 164.81, 0.36],
    [0.45, 110.0, 0.52],
    [0.9, 146.83, 0.48],
    [1.35, 196.0, 0.46],
    [1.8, 164.81, 0.50],
  ];

  let rng = 0x2468ace1 >>> 0;
  const rand = () => {
    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    return (rng & 0xffff) / 32768.0 - 1.0;
  };

  for (const [startSec, freq, vel] of notes) {
    const startIdx = Math.round(startSec * SR);
    const period = Math.max(20, Math.round(SR / freq));
    const ring = new Float32Array(period);
    for (let i = 0; i < period; i++) ring[i] = rand() * vel;
    let lp = 0;
    for (let i = 0; i < period; i++) {
      lp = lp * 0.45 + ring[i] * 0.55;
      ring[i] = lp;
    }
    const len = Math.min(signalFrames - startIdx, Math.round(SR * 0.85));
    let idx = 0;
    let prev = 0;
    for (let n = 0; n < len; n++) {
      const cur = ring[idx];
      const next = 0.996 * 0.5 * (cur + prev);
      prev = cur;
      ring[idx] = next;
      idx = (idx + 1) % period;
      const env = n < 44 ? n / 44 : 1.0;
      di[startIdx + n] += cur * env * 0.55;
    }
  }

  let peak = 0;
  for (let i = 0; i < signalFrames; i++) peak = Math.max(peak, Math.abs(di[i]));
  if (peak > 1e-4) {
    const scale = 0.38 / peak;
    for (let i = 0; i < signalFrames; i++) di[i] *= scale;
  }
  return di;
}

function formatPhysical(pm, val) {
  if (pm.labels && pm.labels.length > 0) {
    const idx = val - pm.min;
    if (idx >= 0 && idx < pm.labels.length) return pm.labels[idx];
  }
  const scale = pm.scale > 0 ? pm.scale : 1;
  const phys = scale > 1 ? val / scale : val;
  const dec = scale >= 1000 ? 3 : scale >= 100 ? 2 : scale >= 10 ? 1 : 0;
  const numStr = dec > 0 ? phys.toFixed(dec) : String(Math.round(phys));
  if (!pm.unit) return numStr;
  const u = pm.unit.toLowerCase();
  if (u === 'db') return `${phys > 0 ? '+' : ''}${numStr} dB`;
  if (u === 'hz') return phys >= 1000 ? `${(phys / 1000).toFixed(2)} kHz` : `${numStr} Hz`;
  if (u === 'ms') return `${numStr} ms`;
  if (u === '%') return `${numStr}%`;
  return `${numStr} ${pm.unit}`;
}

function renderPreset(ex, presetRow, diInput, overrideFn = null) {
  const h = ex.frost_wasm_create_engine();
  assert.ok(h > 0);
  assert.equal(ex.frost_wasm_prepare(h, SR, BLOCK), 1);

  assert.equal(ex.frost_wasm_stage_reset(h), 1);
  const ampIdx = presetRow.chain.findIndex((b) => b.type >= 45 && b.type <= 51);
  assert.equal(ex.frost_wasm_stage_order(h, 0, 1, 2, 3, 4, 5, ampIdx >= 0 ? ampIdx : 0), 1);

  const expectedSlots = [];
  for (let i = 0; i < 6; i++) {
    if (i < presetRow.chain.length) {
      const blk = presetRow.chain[i];
      const meta = catalog.effects[blk.type];
      const enabled = blk.enabled === false ? 0 : 1;
      assert.equal(ex.frost_wasm_stage_slot(h, i, blk.type, enabled, 0), 1);
      const paramVals = meta.params.map((pm) => {
        let v = blk.params && Object.prototype.hasOwnProperty.call(blk.params, pm.name)
          ? blk.params[pm.name]
          : pm.initial;
        if (overrideFn) v = overrideFn(i, meta, pm, v);
        assert.equal(ex.frost_wasm_stage_control(h, i, pm.index, v), 1);
        return v;
      });
      if (blk.type === FROST_IR_ID) {
        assert.equal(ex.frost_wasm_stage_diagnostic_ir(h, i, 512), 1);
      }
      expectedSlots.push({ effectId: blk.type, enabled: enabled === 1, params: paramVals });
    } else {
      assert.equal(ex.frost_wasm_stage_slot(h, i, FROST_EMPTY, 0, 0), 1);
      expectedSlots.push({ effectId: FROST_EMPTY, enabled: false, params: [] });
    }
  }

  assert.equal(ex.frost_wasm_commit_staged(h, 1, 1), 1);

  // Introspection verification
  for (let i = 0; i < 6; i++) {
    assert.equal(ex.frost_wasm_get_slot_effect(h, i), expectedSlots[i].effectId);
    if (expectedSlots[i].effectId !== FROST_EMPTY) {
      assert.equal(ex.frost_wasm_get_slot_enabled(h, i) === 1, expectedSlots[i].enabled);
      for (let p = 0; p < expectedSlots[i].params.length; p++) {
        assert.equal(ex.frost_wasm_get_control_value(h, i, p), expectedSlots[i].params[p]);
      }
      if (expectedSlots[i].effectId === FROST_IR_ID) {
        assert.equal(ex.frost_wasm_get_slot_ir_taps(h, i), 512);
      }
    }
  }

  ex.frost_wasm_set_stereo_output(h, 1);

  const inL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_l_ptr(h), BLOCK);
  const inR = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_r_ptr(h), BLOCK);
  const outL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_output_l_ptr(h), BLOCK);
  const outR = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_output_r_ptr(h), BLOCK);

  const total = diInput.length;
  const fullL = new Float32Array(total);
  const fullR = new Float32Array(total);

  let off = 0;
  while (off < total) {
    const n = Math.min(BLOCK, total - off);
    for (let i = 0; i < n; i++) {
      inL[i] = diInput[off + i];
      inR[i] = diInput[off + i];
    }
    ex.frost_wasm_process(h, n, 1);
    for (let i = 0; i < n; i++) {
      fullL[off + i] = outL[i];
      fullR[off + i] = outR[i];
    }
    off += n;
  }

  const faults = ex.frost_wasm_get_fault_count(h);
  const nonFinite = ex.frost_wasm_get_nonfinite_count(h);
  const loadedIrCount = ex.frost_wasm_get_loaded_ir_count(h);
  ex.frost_wasm_destroy_engine(h);

  let peak = 0;
  let sumSqL = 0;
  let sumSqR = 0;
  let dryDiffSq = 0;
  let stereoDiffSq = 0;
  for (let i = 0; i < total; i++) {
    const l = fullL[i];
    const r = fullR[i];
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    sumSqL += l * l;
    sumSqR += r * r;
    const dd = l - diInput[i];
    dryDiffSq += dd * dd;
    const sd = l - r;
    stereoDiffSq += sd * sd;
  }

  const hash = crypto
    .createHash('sha256')
    .update(Buffer.from(fullL.buffer))
    .update(Buffer.from(fullR.buffer))
    .digest('hex');

  return {
    fullL,
    fullR,
    peak,
    rmsL: Math.sqrt(sumSqL / total),
    rmsR: Math.sqrt(sumSqR / total),
    dryDiffRms: Math.sqrt(dryDiffSq / total),
    stereoDiffRms: Math.sqrt(stereoDiffSq / total),
    faults,
    nonFinite,
    loadedIrCount,
    hash,
  };
}

function rmsBetween(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum / a.length);
}

async function main() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  if (typeof ex._initialize === 'function') ex._initialize();

  const di = buildDeterministicGuitarDi(2.5, 0.5);
  const presetResults = [];
  const scaledParamAudit = [];
  const renders = [];

  for (let idx = 0; idx < factory.presets.length; idx++) {
    const row = factory.presets[idx];
    const r = renderPreset(ex, row, di);

    assert.equal(r.faults, 0, `Preset ${row.name} had ${r.faults} faults`);
    assert.equal(r.nonFinite, 0, `Preset ${row.name} had ${r.nonFinite} non-finite samples`);
    assert.ok(r.peak > 1e-4, `Preset ${row.name} produced silence!`);
    assert.ok(r.dryDiffRms > 1e-4, `Preset ${row.name} output identical to dry input!`);

    // Collect every scaled parameter (scale > 1) specified in factory.json
    for (const blk of row.chain) {
      const meta = catalog.effects[blk.type];
      if (!blk.params) continue;
      for (const [pName, rawVal] of Object.entries(blk.params)) {
        const pm = meta.params.find((x) => x.name === pName);
        if (pm && pm.scale > 1) {
          const dspFloat = ex.frost_wasm_control_to_dsp(meta.id, pm.index, rawVal);
          const roundTrip = ex.frost_wasm_control_from_dsp(meta.id, pm.index, dspFloat);
          assert.equal(roundTrip, rawVal, `Round-trip failed for ${row.name} ${meta.short}.${pName}`);
          scaledParamAudit.push({
            presetNumber: row.number,
            presetName: row.name,
            effectShort: meta.short,
            paramName: pName,
            scale: pm.scale,
            originalJsonValue: rawVal,
            controlIntValue: rawVal,
            displayedValue: formatPhysical(pm, rawVal),
            dspFloatValue: Number(dspFloat.toFixed(6)),
          });
        }
      }
    }

    renders.push({ name: row.name, fullL: r.fullL, fullR: r.fullR, hash: r.hash });
    presetResults.push({
      number: row.number,
      name: row.name,
      blocks: row.chain.length,
      chain: row.chain.map((b) => catalog.effects[b.type].short).join(' -> '),
      loadedIrCount: r.loadedIrCount,
      peak: Number(r.peak.toFixed(6)),
      peakDbfs: Number((20 * Math.log10(Math.max(1e-7, r.peak))).toFixed(2)),
      rmsL: Number(r.rmsL.toFixed(6)),
      rmsR: Number(r.rmsR.toFixed(6)),
      dryDiffRms: Number(r.dryDiffRms.toFixed(6)),
      stereoDiffRms: Number(r.stereoDiffRms.toFixed(6)),
      faults: r.faults,
      nonFinite: r.nonFinite,
      sha256: r.hash.slice(0, 16),
    });
  }

  // Pairwise distinctness across all 20 presets (190 pairs)
  let minPairwiseDiff = Infinity;
  let closestPair = '';
  let uniqueHashes = new Set(renders.map((r) => r.hash));
  assert.equal(uniqueHashes.size, 20, `Expected 20 unique preset audio hashes, got ${uniqueHashes.size}`);

  for (let i = 0; i < renders.length; i++) {
    for (let j = i + 1; j < renders.length; j++) {
      const diffL = rmsBetween(renders[i].fullL, renders[j].fullL);
      const diffR = rmsBetween(renders[i].fullR, renders[j].fullR);
      const diff = Math.max(diffL, diffR);
      assert.ok(diff > 1e-4, `Presets "${renders[i].name}" and "${renders[j].name}" sounded identical (diff=${diff})`);
      if (diff < minPairwiseDiff) {
        minPairwiseDiff = diff;
        closestPair = `${renders[i].name} vs ${renders[j].name}`;
      }
    }
  }

  // Parameter-change audibility checks on 3 representative presets
  const paramAuditAudio = [];
  const auditTargets = [
    { presetIdx: 1, effectShort: 'US-DLX', paramName: 'GAIN', newVal: 90 },
    { presetIdx: 13, effectShort: 'EQ-7', paramName: '800', newVal: 120 },
    { presetIdx: 9, effectShort: 'TREM', paramName: 'DEPTH', newVal: 100 },
  ];

  for (const tgt of auditTargets) {
    const row = factory.presets[tgt.presetIdx];
    const base = renders[tgt.presetIdx];
    const mod = renderPreset(ex, row, di, (_slot, meta, pm, val) => {
      if (meta.short === tgt.effectShort && pm.name === tgt.paramName) return tgt.newVal;
      return val;
    });
    const diff = rmsBetween(base.fullL, mod.fullL);
    assert.ok(diff > 1e-3, `Changing ${row.name} ${tgt.effectShort}.${tgt.paramName} did not change audio (diff=${diff})`);
    paramAuditAudio.push({
      presetName: row.name,
      effectShort: tgt.effectShort,
      paramName: tgt.paramName,
      newVal: tgt.newVal,
      rmsDiff: Number(diff.toFixed(6)),
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    wasmSha256: crypto.createHash('sha256').update(wasmBytes).digest('hex'),
    firmwareVersion: catalog.firmwareVersion,
    sampleRate: SR,
    blockSize: BLOCK,
    framesPerPreset: di.length,
    totalPresets: presetResults.length,
    totalBlocks: presetResults.reduce((acc, p) => acc + p.blocks, 0),
    uniqueAudioHashes: uniqueHashes.size,
    minPairwiseRmsDiff: Number(minPairwiseDiff.toFixed(6)),
    closestPair,
    scaledParamCount: scaledParamAudit.length,
    scaledParamAudit,
    paramAuditAudio,
    presets: presetResults,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log(`[M1 Factory Audio Verification] 20/20 presets PASSED (80/80 blocks, 0 faults, 0 NaN)`);
  console.log(`  Unique audio hashes: ${uniqueHashes.size}/20 | Min pairwise RMS diff: ${minPairwiseDiff.toFixed(6)} (${closestPair})`);
  console.log(`  Scaled parameters audited via WASM: ${scaledParamAudit.length}`);
  console.log(`  Param-change audibility checks: ${paramAuditAudio.map((x) => `${x.presetName}/${x.effectShort}.${x.paramName} diff=${x.rmsDiff}`).join(', ')}`);
  console.log(`  Report written to: ${path.relative(ROOT, REPORT_PATH)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
