cmake_minimum_required(VERSION 3.20)
project(FrostWasm VERSION 0.1.1 LANGUAGES C)

set(FROST_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/..")

# Reuse the exact original Frost DSP C99 sources without duplication.
set(FROST_DSP_SOURCES
  "${FROST_ROOT}/engine/chain.c"
  "${FROST_ROOT}/engine/preset.c"
  "${FROST_ROOT}/engine/effect.c"
  "${FROST_ROOT}/effects/gain/gain.c"
  "${FROST_ROOT}/effects/noise_gate/noise_gate.c"
  "${FROST_ROOT}/effects/eq/eq.c"
  "${FROST_ROOT}/effects/cabinet_ir/ir.c"
  "${FROST_ROOT}/effects/overdrive/overdrive.c"
  "${FROST_ROOT}/effects/delay/delay.c"
  "${FROST_ROOT}/effects/modulation/modulation.c"
  "${FROST_ROOT}/effects/chorus/chorus.c"
  "${FROST_ROOT}/effects/flanger/flanger.c"
  "${FROST_ROOT}/effects/reverb/reverb.c"
  "${FROST_ROOT}/effects/reverb/reverb16.c"
  "${FROST_ROOT}/effects/common/frost_dsp.c"
  "${FROST_ROOT}/effects/drives/drives.c"
  "${FROST_ROOT}/effects/dynamics/dynamics.c"
  "${FROST_ROOT}/effects/modulators/modulators.c"
  "${FROST_ROOT}/effects/octave/octave.c"
  "${FROST_ROOT}/effects/drop_tune/drop_tune.c"
  "${FROST_ROOT}/effects/delays/delays.c"
  "${FROST_ROOT}/effects/reverbs/reverbs.c"
  "${FROST_ROOT}/effects/reverbs/reverbs16.c"
  "${FROST_ROOT}/effects/ns1x/ns1x.c"
  "${FROST_ROOT}/effects/multiband/multiband.c"
  "${FROST_ROOT}/effects/highpass/highpass.c"
  "${FROST_ROOT}/effects/lowpass/lowpass.c"
  "${FROST_ROOT}/effects/autowah/autowah.c"
  "${FROST_ROOT}/effects/treble_boost/treble_boost.c"
  "${FROST_ROOT}/effects/extras/extras.c"
  "${FROST_ROOT}/effects/cali_eq/cali_eq.c"
  "${FROST_ROOT}/effects/pingpong/pingpong.c"
  "${FROST_ROOT}/effects/sl100/sl100.c"
  "${FROST_ROOT}/effects/drives2/drives2.c"
  "${FROST_ROOT}/effects/foxx/foxx.c"
  "${FROST_ROOT}/effects/tape/tape.c"
  "${FROST_ROOT}/effects/vintage_fuzz/vintage_fuzz.c"
  "${FROST_ROOT}/effects/acoustic/acoustic.c"
  "${FROST_ROOT}/effects/amp_heads/amp_heads.c"
  "${FROST_ROOT}/effects/fcm/fcm_effect.c"
  "${FROST_ROOT}/effects/fcm/fcm_transfer.c"
  "${FROST_ROOT}/effects/tuner/tuner.c"
  "${CMAKE_CURRENT_SOURCE_DIR}/bindings/frost_wasm_api.c"
)

add_executable(frost_dsp ${FROST_DSP_SOURCES})
target_compile_features(frost_dsp PRIVATE c_std_99)
target_include_directories(frost_dsp PRIVATE "${FROST_ROOT}" "${CMAKE_CURRENT_SOURCE_DIR}/bindings")

# Stage-5 GP-5 parity: 3 modulation workspaces + 8-partition 512-tap zero-latency FFT IR
target_compile_definitions(frost_dsp PRIVATE
  FROST_MOD_WORKSPACES=3u
  FROST_IR_FFT_PARTS=8u
)

# Strict IEEE-754 contraction off (matches native CMakeLists.txt; no -ffast-math)
target_compile_options(frost_dsp PRIVATE
  -Wall -Wextra -ffp-contract=off
)

if(EMSCRIPTEN)
  set_target_properties(frost_dsp PROPERTIES SUFFIX ".wasm")
  target_link_options(frost_dsp PRIVATE
    -sSTANDALONE_WASM=1
    --no-entry
    -sALLOW_MEMORY_GROWTH=0
    -sINITIAL_MEMORY=16777216
    -sTOTAL_STACK=262144
    -sERROR_ON_UNDEFINED_SYMBOLS=1
  )
else()
  target_link_libraries(frost_dsp PRIVATE m)
endif()
