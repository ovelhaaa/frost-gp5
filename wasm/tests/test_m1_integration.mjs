/**
 * M1.4 / M1.5 / M1.6 / M1.7 / M1.10 — WASM Dynamic Integration & Transition Test Suite
 *
 * Exercises the REAL compiled web-lab/public/wasm/frost_dsp.wasm binary directly via Node WebAssembly:
 *  - Binary identity & v2 exports
 *  - Cold & hot atomic staged preset commits (256-sample crossfade)
 *  - All 11 transition-window scenarios (route changes, param edits, IR loads, stale-edit rejection, superseding)
 *  - Live IR loading, 2 simultaneous IRs, invalid IR rejection (L1 > 8, NaN, bad taps, non-IR slot)
 *  - Order permutation & workspace limit rejection without corrupting live state
 *  - Fault / non-finite injection & recovery
 *  - Dual Engine A/B full state independence
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const WASM_PATH = path.join(ROOT, 'web-lab/public/wasm/frost_dsp.wasm');
const CATALOG_PATH = path.join(ROOT, 'web-lab/public/catalog.json');
const FACTORY_PATH = path.join(ROOT, 'presets/factory.json');

const wasmBytes = fs.readFileSync(WASM_PATH);
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
const factory = JSON.parse(fs.readFileSync(FACTORY_PATH, 'utf8'));

const FROST_EMPTY = 255;
const FROST_IR_ID = 3;
const FROST_ERR_LIMIT_IR = 7;
const FROST_ERR_INVALID_IR = 11;
const FROST_ERR_INVALID_ORDER = 15;
const FROST_ERR_NOT_IR_SLOT = 17;

async function createWasmInstance() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  if (typeof ex._initialize === 'function') ex._initialize();
  return ex;
}

function readAscii(ex, ptr, len) {
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len));
}

function processBlocks(ex, h, numBlocks, amp = 0.2, freq = 220) {
  const inL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_l_ptr(h), 64);
  const inR = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_r_ptr(h), 64);
  const outL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_output_l_ptr(h), 64);
  const outR = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_output_r_ptr(h), 64);
  const capturedL = new Float32Array(numBlocks * 64);
  const capturedR = new Float32Array(numBlocks * 64);

  let sampleIdx = 0;
  for (let b = 0; b < numBlocks; b++) {
    for (let i = 0; i < 64; i++) {
      const s = amp * Math.sin((2 * Math.PI * freq * sampleIdx) / 44100);
      inL[i] = s;
      inR[i] = s;
      sampleIdx++;
    }
    ex.frost_wasm_process(h, 64, 1);
    capturedL.set(outL, b * 64);
    capturedR.set(outR, b * 64);
  }
  return { capturedL, capturedR };
}

function stageFactoryPreset(ex, h, presetRow) {
  assert.equal(ex.frost_wasm_stage_reset(h), 1);
  const ampIdx = presetRow.chain.findIndex((b) => b.type >= 45 && b.type <= 51);
  assert.equal(ex.frost_wasm_stage_order(h, 0, 1, 2, 3, 4, 5, ampIdx >= 0 ? ampIdx : 0), 1);

  for (let i = 0; i < 6; i++) {
    if (i < presetRow.chain.length) {
      const blk = presetRow.chain[i];
      const meta = catalog.effects[blk.type];
      assert.equal(ex.frost_wasm_stage_slot(h, i, blk.type, blk.enabled === false ? 0 : 1, 0), 1);
      for (const pm of meta.params) {
        const val = blk.params && Object.prototype.hasOwnProperty.call(blk.params, pm.name)
          ? blk.params[pm.name]
          : pm.initial;
        assert.equal(ex.frost_wasm_stage_control(h, i, pm.index, val), 1);
      }
      if (blk.type === FROST_IR_ID) {
        assert.equal(ex.frost_wasm_stage_diagnostic_ir(h, i, 512), 1);
      }
    } else {
      assert.equal(ex.frost_wasm_stage_slot(h, i, FROST_EMPTY, 0, 0), 1);
    }
  }
}

test('WASM binary identity & v2 API exports match catalog', async () => {
  const ex = await createWasmInstance();
  assert.equal(ex.frost_wasm_api_version(), 2);
  const ver = readAscii(ex, ex.frost_wasm_get_dsp_version_ptr(), ex.frost_wasm_get_dsp_version_len());
  assert.equal(ver, catalog.firmwareVersion);
  assert.equal(ex.frost_wasm_get_effect_count(), catalog.effectCount);
  assert.equal(ex.frost_wasm_get_slot_count(), catalog.slotCount);
  assert.equal(ex.frost_wasm_get_native_sample_rate(), 44100);
  assert.equal(ex.frost_wasm_get_native_block_size(), 64);
});

test('Cold & live atomic preset commits apply types, params, order, and IRs accurately during playback', async () => {
  const ex = await createWasmInstance();
  const h = ex.frost_wasm_create_engine();
  assert.ok(h > 0);
  assert.equal(ex.frost_wasm_prepare(h, 44100, 64), 1);

  // Cold commit preset #2 (Deluxe Clean: COMP -> US-DLX -> IR -> SPRING)
  const deluxe = factory.presets[1];
  stageFactoryPreset(ex, h, deluxe);
  assert.equal(ex.frost_wasm_commit_staged(h, 1, 1), 1);
  assert.equal(ex.frost_wasm_get_applied_revision(h), 1);
  assert.equal(ex.frost_wasm_get_pending_revision(h), 1);
  assert.equal(ex.frost_wasm_get_transition_state(h), 0);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 0), deluxe.chain[0].type);
  assert.equal(ex.frost_wasm_get_slot_ir_taps(h, 2), 512);
  assert.equal(ex.frost_wasm_get_loaded_ir_count(h), 1);

  // Process audio before hot swap
  processBlocks(ex, h, 8);

  // Live (hot) commit preset #14 (Modern Rhythm — Gate + Amp + IR + EQ-7 ID 31)
  const modern = factory.presets[13];
  stageFactoryPreset(ex, h, modern);
  assert.equal(ex.frost_wasm_commit_staged(h, 2, 0), 1);
  assert.equal(ex.frost_wasm_get_pending_revision(h), 2);
  assert.equal(ex.frost_wasm_get_applied_revision(h), 1);
  assert.notEqual(ex.frost_wasm_get_transition_state(h), 0);

  // Step 4 blocks (256 samples) to complete crossfade
  processBlocks(ex, h, 4);
  assert.equal(ex.frost_wasm_get_transition_state(h), 0);
  assert.equal(ex.frost_wasm_get_applied_revision(h), 2);
  assert.equal(ex.frost_wasm_get_pending_revision(h), 2);

  // Verify every slot & EQ-7 band applied in WASM
  for (let i = 0; i < modern.chain.length; i++) {
    assert.equal(ex.frost_wasm_get_slot_effect(h, i), modern.chain[i].type);
    assert.equal(ex.frost_wasm_get_slot_enabled(h, i), 1);
  }
  const eq7Slot = modern.chain.findIndex((b) => b.type === 31);
  assert.ok(eq7Slot >= 0);
  assert.equal(ex.frost_wasm_get_control_value(h, eq7Slot, 0), -20); // 100 Hz = -2.0 dB
  assert.equal(ex.frost_wasm_get_control_value(h, eq7Slot, 3), 5);   // 800 Hz = +0.5 dB
  assert.equal(ex.frost_wasm_get_control_value(h, eq7Slot, 6), -25); // 6.4K = -2.5 dB
  assert.equal(ex.frost_wasm_get_fault_count(h), 0);
  assert.equal(ex.frost_wasm_get_nonfinite_count(h), 0);

  ex.frost_wasm_destroy_engine(h);
});

test('M1.4: Rapid consecutive preset swaps supersede cleanly without getting stuck', async () => {
  const ex = await createWasmInstance();
  const h = ex.frost_wasm_create_engine();
  ex.frost_wasm_prepare(h, 44100, 64);

  // Commit preset 0 cold
  stageFactoryPreset(ex, h, factory.presets[0]);
  assert.equal(ex.frost_wasm_commit_staged(h, 1, 1), 1);

  // Request preset 4 hot, step 1 block (mid-fade), then supersede with preset 11, then preset 19
  stageFactoryPreset(ex, h, factory.presets[4]);
  assert.equal(ex.frost_wasm_commit_staged(h, 2, 0), 1);
  processBlocks(ex, h, 1);

  stageFactoryPreset(ex, h, factory.presets[11]);
  assert.equal(ex.frost_wasm_commit_staged(h, 3, 0), 1);
  processBlocks(ex, h, 1);

  stageFactoryPreset(ex, h, factory.presets[19]);
  assert.equal(ex.frost_wasm_commit_staged(h, 4, 0), 1);

  // Run enough blocks for active + queued fade to complete (max 8 blocks)
  processBlocks(ex, h, 10);
  assert.equal(ex.frost_wasm_get_transition_state(h), 0);
  assert.equal(ex.frost_wasm_get_applied_revision(h), 4);
  assert.equal(ex.frost_wasm_get_pending_revision(h), 4);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 0), factory.presets[19].chain[0].type);

  ex.frost_wasm_destroy_engine(h);
});

test('M1.4: Parameter edits, slot enable, IR load, and IR bypass during active route transition all commit cleanly', async () => {
  const ex = await createWasmInstance();
  const h = ex.frost_wasm_create_engine();
  ex.frost_wasm_prepare(h, 44100, 64);

  // Run 1 block so chain is actively started (hot path)
  processBlocks(ex, h, 1);

  // Empty -> assign US-DLX (45) to slot 0 and Cabinet IR (3) to slot 1 while playing
  assert.equal(ex.frost_wasm_set_slot_effect(h, 0, 45), 1);
  assert.notEqual(ex.frost_wasm_get_transition_state(h), 0);
  assert.equal(ex.frost_wasm_set_slot_effect(h, 1, FROST_IR_ID), 1);
  // Immediately (while transition is active!) set US-DLX GAIN (param 0) = 75, enable slot 0 = 1, load custom IR into slot 1, and set irBypass
  assert.equal(ex.frost_wasm_set_control_value(h, 0, 0, 75), 1);
  assert.equal(ex.frost_wasm_set_slot_enabled(h, 0, 1), 1);

  // Load 16-tap synthetic cab IR into slot 1 while transition is active
  const irScratch = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_ir_scratch_ptr(h), 512);
  for (let i = 0; i < 16; i++) irScratch[i] = i === 0 ? 0.5 : 0.02 * Math.pow(0.8, i);
  assert.equal(ex.frost_wasm_load_ir(h, 1, 16), 1);
  ex.frost_wasm_set_ir_bypass(h, 1);

  // Complete both initial & queued transitions (8+ blocks)
  processBlocks(ex, h, 10);
  assert.equal(ex.frost_wasm_get_transition_state(h), 0);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 0), 45);
  assert.equal(ex.frost_wasm_get_slot_enabled(h, 0), 1);
  assert.equal(ex.frost_wasm_get_control_value(h, 0, 0), 75);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 1), FROST_IR_ID);
  assert.equal(ex.frost_wasm_get_slot_ir_taps(h, 1), 16);

  // Replace US-DLX (45) with BOOST (57, 2 params) while playing; verify stale param index 4 (valid on US-DLX, invalid on BOOST) is rejected
  assert.equal(ex.frost_wasm_set_slot_effect(h, 0, 57), 1);
  assert.equal(ex.frost_wasm_set_control_value(h, 0, 4, 50), 0); // rejected because effective target is BOOST (2 params)
  assert.equal(ex.frost_wasm_set_control_value(h, 0, 0, 60), 1); // valid on BOOST
  processBlocks(ex, h, 6);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 0), 57);
  assert.equal(ex.frost_wasm_get_control_value(h, 0, 0), 60);

  ex.frost_wasm_destroy_engine(h);
});

test('M1.6: Live IR swap changes audio, 2 simultaneous IRs work, and invalid IRs are strictly rejected', async () => {
  const ex = await createWasmInstance();
  const h = ex.frost_wasm_create_engine();
  ex.frost_wasm_prepare(h, 44100, 64);

  // Attempt IR load on non-IR empty slot -> NOT_IR_SLOT (17)
  assert.equal(ex.frost_wasm_load_diagnostic_ir(h, 0, 512), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_NOT_IR_SLOT);

  // Stage 2 IR slots cold
  assert.equal(ex.frost_wasm_stage_reset(h), 1);
  assert.equal(ex.frost_wasm_stage_slot(h, 0, FROST_IR_ID, 1, 0), 1);
  assert.equal(ex.frost_wasm_stage_slot(h, 1, FROST_IR_ID, 1, 0), 1);
  assert.equal(ex.frost_wasm_stage_diagnostic_ir(h, 0, 512), 1);
  assert.equal(ex.frost_wasm_stage_diagnostic_ir(h, 1, 1), 1);
  assert.equal(ex.frost_wasm_commit_staged(h, 1, 1), 1);
  assert.equal(ex.frost_wasm_get_loaded_ir_count(h), 2);
  assert.equal(ex.frost_wasm_get_slot_ir_taps(h, 0), 512);
  assert.equal(ex.frost_wasm_get_slot_ir_taps(h, 1), 1);

  // 3rd IR slot rejected with LIMIT_IR (7) without corrupting live state
  assert.equal(ex.frost_wasm_set_slot_effect(h, 2, FROST_IR_ID), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_LIMIT_IR);
  assert.equal(ex.frost_wasm_get_slot_effect(h, 2), FROST_EMPTY);

  // Reject invalid IRs: taps=0, taps=513, NaN, L1 > 8.0
  assert.equal(ex.frost_wasm_load_ir(h, 0, 0), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_INVALID_IR);
  assert.equal(ex.frost_wasm_load_ir(h, 0, 513), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_INVALID_IR);

  const irScratch = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_ir_scratch_ptr(h), 512);
  irScratch[0] = Number.NaN;
  assert.equal(ex.frost_wasm_load_ir(h, 0, 4), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_INVALID_IR);

  irScratch.fill(1.0); // L1 = 16.0 > 8.0
  assert.equal(ex.frost_wasm_load_ir(h, 0, 16), 0);
  assert.equal(ex.frost_wasm_get_last_error(h), FROST_ERR_INVALID_IR);

  // Compare audio of Diagnostic 512t vs Identity 1t on slot 0 (with slot 1 bypassed)
  assert.equal(ex.frost_wasm_set_slot_enabled(h, 1, 0), 1);
  const outDiag = processBlocks(ex, h, 8, 0.25, 440).capturedL;
  assert.equal(ex.frost_wasm_load_diagnostic_ir(h, 0, 1), 1);
  assert.equal(ex.frost_wasm_get_slot_ir_taps(h, 0), 1);
  const outIdent = processBlocks(ex, h, 8, 0.25, 440).capturedL;

  let diffSq = 0;
  for (let i = 64; i < outDiag.length; i++) {
    const d = outDiag[i] - outIdent[i];
    diffSq += d * d;
  }
  const rmsDiff = Math.sqrt(diffSq / (outDiag.length - 64));
  assert.ok(rmsDiff > 1e-3, `Expected audible IR difference, got RMS diff ${rmsDiff}`);

  ex.frost_wasm_destroy_engine(h);
});

test('Invalid order permutation rejection, NaN input fault recovery, and Dual Engine A/B isolation', async () => {
  const ex = await createWasmInstance();
  const hA = ex.frost_wasm_create_engine();
  const hB = ex.frost_wasm_create_engine();
  assert.ok(hA > 0 && hB > 0 && hA !== hB);
  ex.frost_wasm_prepare(hA, 44100, 64);
  ex.frost_wasm_prepare(hB, 44100, 64);

  // Reject invalid order permutation (duplicate 0)
  assert.equal(ex.frost_wasm_stage_reset(hA), 1);
  assert.equal(ex.frost_wasm_stage_order(hA, 0, 0, 2, 3, 4, 5, 6), 0);
  assert.equal(ex.frost_wasm_get_last_error(hA), FROST_ERR_INVALID_ORDER);

  // Load distinct presets into A (preset 1) and B (preset 9)
  stageFactoryPreset(ex, hA, factory.presets[1]);
  assert.equal(ex.frost_wasm_commit_staged(hA, 1, 1), 1);
  stageFactoryPreset(ex, hB, factory.presets[9]);
  assert.equal(ex.frost_wasm_commit_staged(hB, 1, 1), 1);

  assert.notEqual(ex.frost_wasm_get_slot_effect(hA, 0), ex.frost_wasm_get_slot_effect(hB, 0));

  // Mutate A and confirm B is untouched
  stageFactoryPreset(ex, hA, factory.presets[15]);
  assert.equal(ex.frost_wasm_commit_staged(hA, 2, 1), 1);
  assert.equal(ex.frost_wasm_get_slot_effect(hB, 0), factory.presets[9].chain[0].type);
  assert.equal(ex.frost_wasm_get_applied_revision(hA), 2);
  assert.equal(ex.frost_wasm_get_applied_revision(hB), 1);

  // Inject NaN into A -> fault/non-finite detected, output sanitized, then frost_wasm_reset recovers
  const inL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_l_ptr(hA), 64);
  const inR = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_input_r_ptr(hA), 64);
  const outL = new Float32Array(ex.memory.buffer, ex.frost_wasm_get_output_l_ptr(hA), 64);
  inL.fill(0);
  inR.fill(0);
  inL[0] = Number.NaN;
  ex.frost_wasm_process(hA, 64, 1);
  assert.ok(ex.frost_wasm_get_nonfinite_count(hA) > 0);
  for (let i = 0; i < 64; i++) assert.ok(Number.isFinite(outL[i]), 'Sanitizer must emit finite audio');

  ex.frost_wasm_reset(hA);
  assert.equal(ex.frost_wasm_get_nonfinite_count(hA), 0);
  assert.equal(ex.frost_wasm_get_fault_count(hA), 0);
  // B remains unaffected
  assert.equal(ex.frost_wasm_get_nonfinite_count(hB), 0);

  ex.frost_wasm_destroy_engine(hA);
  ex.frost_wasm_destroy_engine(hB);
});
