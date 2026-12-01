#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
mkdir -p "${ROOT_DIR}/build" "${ROOT_DIR}/web-lab/public/presets" "${ROOT_DIR}/docs/wasm"

DSP_SOURCES=(
  "${ROOT_DIR}/engine/chain.c"
  "${ROOT_DIR}/engine/preset.c"
  "${ROOT_DIR}/engine/effect.c"
  "${ROOT_DIR}/effects/gain/gain.c"
  "${ROOT_DIR}/effects/noise_gate/noise_gate.c"
  "${ROOT_DIR}/effects/eq/eq.c"
  "${ROOT_DIR}/effects/cabinet_ir/ir.c"
  "${ROOT_DIR}/effects/overdrive/overdrive.c"
  "${ROOT_DIR}/effects/delay/delay.c"
  "${ROOT_DIR}/effects/modulation/modulation.c"
  "${ROOT_DIR}/effects/chorus/chorus.c"
  "${ROOT_DIR}/effects/flanger/flanger.c"
  "${ROOT_DIR}/effects/reverb/reverb.c"
  "${ROOT_DIR}/effects/reverb/reverb16.c"
  "${ROOT_DIR}/effects/common/frost_dsp.c"
  "${ROOT_DIR}/effects/drives/drives.c"
  "${ROOT_DIR}/effects/dynamics/dynamics.c"
  "${ROOT_DIR}/effects/modulators/modulators.c"
  "${ROOT_DIR}/effects/octave/octave.c"
  "${ROOT_DIR}/effects/drop_tune/drop_tune.c"
  "${ROOT_DIR}/effects/delays/delays.c"
  "${ROOT_DIR}/effects/reverbs/reverbs.c"
  "${ROOT_DIR}/effects/reverbs/reverbs16.c"
  "${ROOT_DIR}/effects/ns1x/ns1x.c"
  "${ROOT_DIR}/effects/multiband/multiband.c"
  "${ROOT_DIR}/effects/highpass/highpass.c"
  "${ROOT_DIR}/effects/lowpass/lowpass.c"
  "${ROOT_DIR}/effects/autowah/autowah.c"
  "${ROOT_DIR}/effects/treble_boost/treble_boost.c"
  "${ROOT_DIR}/effects/extras/extras.c"
  "${ROOT_DIR}/effects/cali_eq/cali_eq.c"
  "${ROOT_DIR}/effects/pingpong/pingpong.c"
  "${ROOT_DIR}/effects/sl100/sl100.c"
  "${ROOT_DIR}/effects/drives2/drives2.c"
  "${ROOT_DIR}/effects/foxx/foxx.c"
  "${ROOT_DIR}/effects/tape/tape.c"
  "${ROOT_DIR}/effects/vintage_fuzz/vintage_fuzz.c"
  "${ROOT_DIR}/effects/acoustic/acoustic.c"
  "${ROOT_DIR}/effects/amp_heads/amp_heads.c"
  "${ROOT_DIR}/effects/fcm/fcm_effect.c"
  "${ROOT_DIR}/effects/fcm/fcm_transfer.c"
  "${ROOT_DIR}/effects/tuner/tuner.c"
)

echo "[1/4] Building & running single-source-of-truth catalog exporter..."
gcc -std=c99 -O2 -ffp-contract=off -DFROST_MOD_WORKSPACES=3u -DFROST_IR_FFT_PARTS=8u \
  -I"${ROOT_DIR}" \
  "${ROOT_DIR}/wasm/scripts/export_lab_catalog.c" \
  "${DSP_SOURCES[@]}" \
  -lm -o "${ROOT_DIR}/build/export_lab_catalog"
"${ROOT_DIR}/build/export_lab_catalog" "${ROOT_DIR}/web-lab/public/catalog.json"
cp "${ROOT_DIR}/presets/factory.json" "${ROOT_DIR}/web-lab/public/presets/factory.json"

echo "[2/4] Ensuring WASM binary is built..."
if [ ! -f "${ROOT_DIR}/web-lab/public/wasm/frost_dsp.wasm" ]; then
  bash "${ROOT_DIR}/wasm/scripts/build_wasm.sh"
fi

echo "[3/4] Compiling & running Native C99 parity reference..."
gcc -std=c99 -O2 -ffp-contract=off -Wall -Wextra -Wno-unused-function \
  -DFROST_MOD_WORKSPACES=3u -DFROST_IR_FFT_PARTS=8u \
  -I"${ROOT_DIR}" -I"${ROOT_DIR}/wasm/bindings" \
  "${ROOT_DIR}/wasm/tests/parity_native.c" \
  "${ROOT_DIR}/wasm/bindings/frost_wasm_api.c" \
  "${DSP_SOURCES[@]}" \
  -lm -o "${ROOT_DIR}/build/parity_native"
"${ROOT_DIR}/build/parity_native" "${ROOT_DIR}/build/parity_native.bin"

echo "[4/4] Running Native-vs-WASM equivalence comparison..."
node "${ROOT_DIR}/wasm/tests/run_parity.mjs"
