# 04 — Build, Parity Testing & Deployment Guide

## 1. Prerequisites

- **C99 Compiler**: `gcc` or `clang` + `cmake >= 3.20` (for native verification and catalog export)
- **Emscripten**: `emcc` (`3.1.x` via `emsdk` or Debian/Ubuntu `emscripten` package)
- **Node.js**: `>= 20` (tested on Node `22.x`) and `npm`

## 2. Building the Real Frost DSP WebAssembly Module

All 42 original C99 DSP sources under `engine/` and `effects/` plus `wasm/bindings/frost_wasm_api.c` compile into a single zero-import standalone WebAssembly binary:

```bash
# Release build (-O3 -ffp-contract=off -> web-lab/public/wasm/frost_dsp.wasm)
npm run build:wasm

# Debug build (-O0 -g -> web-lab/public/wasm/frost_dsp.debug.wasm)
npm run build:wasm:debug
```

Key compiler flags (strictly matching Frost native numerical guarantees):
- `-std=c99 -ffp-contract=off` (no `-ffast-math`)
- `-DFROST_MOD_WORKSPACES=3u -DFROST_IR_FFT_PARTS=8u` (GP-5 Stage-5 workspace parity + 512-tap zero-latency FFT IR)
- `-s STANDALONE_WASM=1 --no-entry -s ALLOW_MEMORY_GROWTH=0 -s INITIAL_MEMORY=16777216 -s TOTAL_STACK=262144`

The resulting binary (`~173 KB`, API v2) has **zero** JS glue imports, writes SHA-256 and version metadata to `web-lab/public/wasm/frost_dsp.meta.json`, embeds a fallback copy in `web-lab/src/engine/frostWasmBytes.ts`, and synchronizes `presets/factory.json` → `web-lab/public/presets/factory.json` automatically during `npm run build:wasm`. It instantiates identically inside `AudioWorkletGlobalScope`, the main browser thread (offline WAV rendering), and Node.js (parity and M1 integration tests).

## 3. Exporting the Single-Source-of-Truth Catalog & Running Tests

```bash
# Run Native vs WASM 76-case bit-exact parity suite
npm run test:parity

# Run M1 preset schema, scaling, validator, session migration & binary compatibility unit tests
npm run test:presets

# Run M1 WASM dynamic transition/IR integration tests + 20-preset real audio render audit
npm run test:m1

# Run full verification suite (lint + presets + m1 + parity)
npm run test:all
```

`npm run test:parity` executes `wasm/scripts/run_parity.sh`:
1. Compiles and runs `wasm/scripts/export_lab_catalog.c` against `engine/control_catalog.h`, `engine/metadata.h`, and `engine/load_budget.h` to generate `web-lab/public/catalog.json` (`catalogSchemaVersion: 2`, `wasmApiVersion: 2`) and syncs `presets/factory.json`.
2. Compiles `wasm/tests/parity_native.c` natively with `gcc -O2 -ffp-contract=off` and writes IEEE-754 float32 stereo reference vectors for all 66 effects + 10 system scenarios.
3. Runs `wasm/tests/run_parity.mjs` against `web-lab/public/wasm/frost_dsp.wasm`, verifies numerical equivalence, and regenerates `docs/wasm/02_NATIVE_WASM_PARITY.md` and `docs/wasm/03_EFFECT_COMPATIBILITY.md`.

## 4. Verifying Original Native Frost Firmware Tests (Zero Regression)

Original firmware/DSP directories (`engine/`, `effects/`, `firmware/`, `CMakeLists.txt`, `presets/factory.json`, `web/`) remain unmodified:

```bash
CC=clang cmake -S . -B build/native
cmake --build build/native -j
```

*(Note: GCC 12+ enables `-Wmisleading-indentation` under `-Werror` on compact one-line C macros in upstream `engine/effect.c`; use `CC=clang` or `-DCMAKE_C_FLAGS="-Wno-misleading-indentation"` when building upstream native targets.)*

## 5. Running & Deploying the Web Workstation

```bash
# Install frontend dependencies
npm install

# Start development server on http://localhost:3000
npm run dev

# Type-check & build production static bundle into dist/
npm run lint
npm run build
```

Because `dist/` is a pure static site with relative asset paths (`base: './'`) and zero external runtime services, it can be served from any HTTPS static host (GitHub Pages, Cloudflare Pages, Netlify, Nginx). **HTTPS** (or `localhost`) is required by browsers for `AudioWorklet` and `getUserMedia()` Live Input.
