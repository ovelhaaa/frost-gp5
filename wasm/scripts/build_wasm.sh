#!/usr/bin/env bash
set -euo pipefail

# Build Frost DSP Core to standalone WebAssembly (.wasm) using Emscripten.
# Usage:
#   bash wasm/scripts/build_wasm.sh           # Release (-O3, default)
#   bash wasm/scripts/build_wasm.sh debug     # Debug (-O0 -g)

MODE="${1:-release}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build/wasm-${MODE}"
OUT_DIR="${ROOT_DIR}/web-lab/public/wasm"

if ! command -v emcc >/dev/null 2>&1; then
  echo "ERROR: emcc not found in PATH. Install Emscripten (recommended: emsdk 3.1.x or Debian emscripten)." >&2
  exit 1
fi

mkdir -p "${BUILD_DIR}" "${OUT_DIR}"

if [ "${MODE}" = "debug" ]; then
  OPT_FLAGS="-O0 -g"
  OUT_FILE="${OUT_DIR}/frost_dsp.debug.wasm"
else
  OPT_FLAGS="-O3"
  OUT_FILE="${OUT_DIR}/frost_dsp.wasm"
fi

SOURCES=(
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
  "${ROOT_DIR}/wasm/bindings/frost_wasm_api.c"
)

echo "[Frost WASM] Compiling ${#SOURCES[@]} original C99 DSP sources (${MODE}: ${OPT_FLAGS})..."
echo "[Frost WASM] Compiler: $(emcc --version | head -n 1)"

emcc \
  -std=c99 \
  ${OPT_FLAGS} \
  -ffp-contract=off \
  -Wall -Wextra -Wno-unused-function \
  -DFROST_MOD_WORKSPACES=3u \
  -DFROST_IR_FFT_PARTS=8u \
  -I"${ROOT_DIR}" \
  -I"${ROOT_DIR}/wasm/bindings" \
  "${SOURCES[@]}" \
  -s STANDALONE_WASM=1 \
  --no-entry \
  -s ALLOW_MEMORY_GROWTH=0 \
  -s INITIAL_MEMORY=16777216 \
  -s TOTAL_STACK=262144 \
  -s ERROR_ON_UNDEFINED_SYMBOLS=1 \
  -o "${OUT_FILE}"

SIZE_BYTES=$(wc -c < "${OUT_FILE}")
echo "[Frost WASM] Built ${OUT_FILE} (${SIZE_BYTES} bytes)"
