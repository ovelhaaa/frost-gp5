#!/usr/bin/env bash
set -euo pipefail

# Build Frost DSP Core to standalone WebAssembly (.wasm) using Emscripten,
# sync single-source-of-truth presets/factory.json, and generate verified
# binary identity metadata for both external .wasm and embedded frostWasmBytes.ts.
#
# Usage:
#   bash wasm/scripts/build_wasm.sh           # Release (-O3, default)
#   bash wasm/scripts/build_wasm.sh debug     # Debug (-O0 -g)

MODE="${1:-release}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build/wasm-${MODE}"
OUT_DIR="${ROOT_DIR}/web-lab/public/wasm"
PRESETS_OUT_DIR="${ROOT_DIR}/web-lab/public/presets"

if ! command -v emcc >/dev/null 2>&1; then
  echo "ERROR: emcc not found in PATH. Install Emscripten (recommended: emsdk 3.1.x or Debian emscripten)." >&2
  exit 1
fi

mkdir -p "${BUILD_DIR}" "${OUT_DIR}" "${PRESETS_OUT_DIR}"

# Always sync factory.json from single source of truth (/presets/factory.json)
cp "${ROOT_DIR}/presets/factory.json" "${PRESETS_OUT_DIR}/factory.json"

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

if [ "${MODE}" != "debug" ] && command -v node >/dev/null 2>&1; then
  TS_OUT="${ROOT_DIR}/web-lab/src/engine/frostWasmBytes.ts"
  META_OUT="${OUT_DIR}/frost_dsp.meta.json"
  mkdir -p "$(dirname "${TS_OUT}")"
  node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const wasmPath = process.argv[1];
    const tsPath = process.argv[2];
    const metaPath = process.argv[3];
    const catalogPath = process.argv[4];
    const factoryPath = process.argv[5];

    const bytes = fs.readFileSync(wasmPath);
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const catalogSha = fs.existsSync(catalogPath)
      ? crypto.createHash("sha256").update(fs.readFileSync(catalogPath)).digest("hex")
      : "";
    const factorySha = fs.existsSync(factoryPath)
      ? crypto.createHash("sha256").update(fs.readFileSync(factoryPath)).digest("hex")
      : "";

    (async () => {
      const { instance } = await WebAssembly.instantiate(bytes, {});
      const ex = instance.exports;
      if (ex._initialize) ex._initialize();
      const apiVersion = ex.frost_wasm_api_version();
      const nativeSampleRate = ex.frost_wasm_get_native_sample_rate();
      const nativeBlockSize = ex.frost_wasm_get_native_block_size();
      const slotCount = ex.frost_wasm_get_slot_count();
      const effectCount = ex.frost_wasm_get_effect_count();
      const verPtr = ex.frost_wasm_get_dsp_version_ptr();
      const verLen = ex.frost_wasm_get_dsp_version_len();
      const dspVersion = Buffer.from(ex.memory.buffer, verPtr, verLen).toString("utf8");

      const meta = {
        apiVersion,
        dspVersion,
        nativeSampleRate,
        nativeBlockSize,
        slotCount,
        effectCount,
        byteLength: bytes.length,
        sha256: sha,
        catalogSha256: catalogSha,
        factoryPresetsSha256: factorySha,
      };
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");

      const b64 = bytes.toString("base64");
      const content = [
        "// Auto-generated by wasm/scripts/build_wasm.sh from real C99 Emscripten output (frost_dsp.wasm)",
        `// Size: ${bytes.length} bytes | SHA-256: ${sha} | API v${apiVersion} | DSP v${dspVersion}`,
        `export const FROST_WASM_API_VERSION = ${apiVersion};`,
        `export const FROST_WASM_DSP_VERSION = ${JSON.stringify(dspVersion)};`,
        `export const FROST_WASM_NATIVE_SAMPLE_RATE = ${nativeSampleRate};`,
        `export const FROST_WASM_NATIVE_BLOCK_SIZE = ${nativeBlockSize};`,
        `export const FROST_WASM_SLOT_COUNT = ${slotCount};`,
        `export const FROST_WASM_EFFECT_COUNT = ${effectCount};`,
        `export const FROST_WASM_BYTE_LENGTH = ${bytes.length};`,
        `export const FROST_WASM_SHA256 = ${JSON.stringify(sha)};`,
        `export const FROST_CATALOG_SHA256 = ${JSON.stringify(catalogSha)};`,
        `export const FROST_FACTORY_PRESETS_SHA256 = ${JSON.stringify(factorySha)};`,
        `const FROST_WASM_BASE64 = ${JSON.stringify(b64)};`,
        "",
        "export function decodeFrostWasmBytes(): ArrayBuffer {",
        "  const bin = atob(FROST_WASM_BASE64);",
        "  const out = new Uint8Array(bin.length);",
        "  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);",
        "  return out.buffer;",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(tsPath, content, "utf8");
      console.log(`[Frost WASM] Generated ${tsPath} & ${metaPath} (api=v${apiVersion}, dsp=${dspVersion}, sha256=${sha.slice(0, 12)}...)`);
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  ' "${OUT_FILE}" "${TS_OUT}" "${META_OUT}" "${ROOT_DIR}/web-lab/public/catalog.json" "${PRESETS_OUT_DIR}/factory.json"
fi
