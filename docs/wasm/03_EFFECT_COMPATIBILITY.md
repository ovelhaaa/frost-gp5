# 03 — Frost Effect Compatibility Matrix (All 66 Effects)

All **66** effects registered in Frost firmware `0.1.1` (`engine/effect.c`, `engine/control_catalog.h`) are compiled directly from unmodified C99 source into `frost_dsp.wasm` and exposed dynamically in Frost DSP Lab.

- **Workspace Limits (Hardware Compatibility Mode)**: IR `2`, Delay `1`, Modulation `3`, Reverb `1`
- **GP-5 Hardware DSP Budget Reference**: `20,000` base + per-effect cycles <= `250,000` cycles / 64-sample block (deadline `278,494`).

| ID | Short | Full Name | Category | Params | Workspace | Stereo | GP-5 Cycles | Parity | Notes |
|---:|---|---|---|---:|---|---|---:|---|---|
| 0 | `GAIN` | INPUT GAIN | UTILITY / CAB | 1 | `none` | Mono | 3,700 | PASS | Full real-time C99 WASM DSP |
| 1 | `GATE` | NOISE GATE | UTILITY / CAB | 1 | `none` | Mono | 8,200 | PASS | Full real-time C99 WASM DSP |
| 2 | `EQ` | THREE BAND EQ | UTILITY / CAB | 3 | `none` | Mono | 6,200 | PASS | Full real-time C99 WASM DSP |
| 3 | `IR` | CABINET IR | UTILITY / CAB | 3 | `ir` | Mono | 23,900 | PASS | 512-tap zero-latency FFT IR; supports WAV upload + built-in diagnostic FIR |
| 4 | `DRIVE` | OVERDRIVE | OVERDRIVE | 3 | `none` | Mono | 10,800 | PASS | Full real-time C99 WASM DSP |
| 5 | `DELAY` | MONO DELAY | DELAY | 3 | `delay` | Mono | 23,100 | PASS | Full real-time C99 WASM DSP |
| 6 | `CHORUS` | MONO CHORUS | MODULATION | 3 | `mod` | Mono | 22,600 | PASS | Full real-time C99 WASM DSP |
| 7 | `FLANGE` | MONO FLANGER | MODULATION | 3 | `mod` | Mono | 22,500 | PASS | Full real-time C99 WASM DSP |
| 8 | `REVERB` | MONO REVERB | REVERB | 3 | `reverb` | Mono | 70,200 | PASS | Full real-time C99 WASM DSP |
| 9 | `SCREAM` | SCREAMING MID OD | OVERDRIVE | 4 | `none` | Mono | 33,300 | PASS | Full real-time C99 WASM DSP |
| 10 | `BLUESY` | BLUESY CRUNCH OD | OVERDRIVE | 3 | `none` | Mono | 40,600 | PASS | Full real-time C99 WASM DSP |
| 11 | `HORSE` | GOLDEN HORSE OD | OVERDRIVE | 3 | `none` | Mono | 37,900 | PASS | Full real-time C99 WASM DSP |
| 12 | `BREAK` | BRITISH BREAKUP OD | OVERDRIVE | 3 | `none` | Mono | 27,300 | PASS | Full real-time C99 WASM DSP |
| 13 | `OBSESS` | OBSESSIVE DRIVE | OVERDRIVE | 4 | `none` | Mono | 56,700 | PASS | Full real-time C99 WASM DSP |
| 14 | `ORANGE` | ORANGE BOX DIST | DISTORTION | 3 | `none` | Mono | 40,400 | PASS | Full real-time C99 WASM DSP |
| 15 | `MOUSE` | MOUSE DISTORTION | DISTORTION | 3 | `none` | Mono | 43,600 | PASS | Full real-time C99 WASM DSP |
| 16 | `PLUS` | PLUS DISTORTION | DISTORTION | 2 | `none` | Mono | 41,700 | PASS | Full real-time C99 WASM DSP |
| 17 | `DIGI` | DIGITAL DELAY | DELAY | 6 | `delay` | Mono | 32,000 | PASS | Full real-time C99 WASM DSP |
| 18 | `BBD` | BUCKET BRIGADE DELAY | DELAY | 4 | `delay` | Mono | 55,000 | PASS | Full real-time C99 WASM DSP |
| 19 | `SPACE` | SPACE REVERB 5 MODES | REVERB | 5 | `reverb` | Mono | 63,500 | PASS | Full real-time C99 WASM DSP |
| 20 | `SPRING` | TUBE SPRING REVERB | REVERB | 4 | `reverb` | Mono | 65,600 | PASS | Full real-time C99 WASM DSP |
| 21 | `PHASE` | SCRIPT PHASER | MODULATION | 2 | `none` | Mono | 18,300 | PASS | Full real-time C99 WASM DSP |
| 22 | `WARM` | WARM BBD CHORUS | MODULATION | 2 | `mod` | Mono | 24,000 | PASS | Full real-time C99 WASM DSP |
| 23 | `LADY` | ELECTRIC LADY FLANGE | MODULATION | 4 | `mod` | Mono | 28,800 | PASS | Full real-time C99 WASM DSP |
| 24 | `JET` | JET FLANGER | MODULATION | 4 | `mod` | Mono | 29,900 | PASS | 8 reverb modes; GP-5 cycle cost varies by mode (13k–90k) |
| 25 | `VIBE` | PHOTOCELL VIBE | MODULATION | 4 | `none` | Mono | 41,900 | PASS | Full real-time C99 WASM DSP |
| 26 | `WARBLE` | WARBLE VIBRATO | MODULATION | 4 | `mod` | Mono | 33,500 | PASS | Full real-time C99 WASM DSP |
| 27 | `TREM` | CLASSIC TREMOLO | MODULATION | 3 | `none` | Mono | 12,200 | PASS | Full real-time C99 WASM DSP |
| 28 | `OCTAVE` | POLYPHONIC OCTAVER | PITCH | 3 | `mod` | Mono | 145,500 | PASS | Full real-time C99 WASM DSP |
| 29 | `SQUASH` | SQUASH COMP | DYNAMICS / EQ | 2 | `none` | Mono | 12,200 | PASS | Full real-time C99 WASM DSP |
| 30 | `BLEND` | BLEND COMP | DYNAMICS / EQ | 5 | `none` | Mono | 22,200 | PASS | Full real-time C99 WASM DSP |
| 31 | `EQ-7` | 7-BAND GRAPHIC EQ | DYNAMICS / EQ | 8 | `none` | Mono | 38,600 | PASS | Full real-time C99 WASM DSP |
| 32 | `NOISE` | NOISE SUPPRESSOR | DYNAMICS / EQ | 3 | `none` | Mono | 35,800 | PASS | Full real-time C99 WASM DSP |
| 33 | `NAM` | NAM FCM CAPTURE | AMP / CAPTURE | 6 | `mod` | Mono | 88,700 | PASS | 400-byte FCM capture; built-in MIT default + local .fcm upload |
| 34 | `DROP` | DROP TUNE | PITCH | 2 | `mod` | Mono | 57,400 | PASS | Full real-time C99 WASM DSP |
| 35 | `NOISEX` | ADAPTIVE SUPPRESSOR | DYNAMICS / EQ | 4 | `none` | Mono | 32,400 | PASS | Full real-time C99 WASM DSP |
| 36 | `MB-CMP` | THREE BAND COMPRESSOR | DYNAMICS / EQ | 8 | `none` | Mono | 28,300 | PASS | Full real-time C99 WASM DSP |
| 37 | `HPF` | HIGH PASS FILTER | UTILITY / CAB | 3 | `none` | Mono | 12,800 | PASS | Full real-time C99 WASM DSP |
| 38 | `LPF` | LOW PASS FILTER | UTILITY / CAB | 3 | `none` | Mono | 12,100 | PASS | Full real-time C99 WASM DSP |
| 39 | `ENVWAH` | ENVELOPE AUTO WAH | MODULATION | 8 | `none` | Mono | 21,700 | PASS | Full real-time C99 WASM DSP |
| 40 | `RANGER` | TREBLE RANGER BOOST | OVERDRIVE | 3 | `none` | Mono | 15,200 | PASS | Full real-time C99 WASM DSP |
| 41 | `FOXY` | FOXY FOOT PHASER | MODULATION | 7 | `none` | Mono | 29,600 | PASS | Full real-time C99 WASM DSP |
| 42 | `TAPE` | TAPE ECHO | DELAY | 7 | `delay` | Mono | 52,700 | PASS | Full real-time C99 WASM DSP |
| 43 | `FACE` | ROUND FACE FUZZ | DISTORTION | 3 | `none` | Mono | 42,200 | PASS | Full real-time C99 WASM DSP |
| 44 | `ACOUST` | ACOUSTIC SIMULATOR | UTILITY / CAB | 5 | `none` | Mono | 45,800 | PASS | Full real-time C99 WASM DSP |
| 45 | `US-DLX` | US DELUXE CLEAN | AMP / CAPTURE | 7 | `none` | Mono | 53,800 | PASS | Full real-time C99 WASM DSP |
| 46 | `US-DBL` | US DOUBLE CLEAN | AMP / CAPTURE | 7 | `none` | Mono | 55,900 | PASS | Full real-time C99 WASM DSP |
| 47 | `CHIME` | BRIT CHIME 30 | AMP / CAPTURE | 7 | `none` | Mono | 53,100 | PASS | Full real-time C99 WASM DSP |
| 48 | `JAZZ` | JAZZ CLEAN 120 | AMP / CAPTURE | 7 | `none` | Mono | 54,500 | PASS | Full real-time C99 WASM DSP |
| 49 | `UK-800` | BRIT 800 CRUNCH | AMP / CAPTURE | 7 | `none` | Mono | 81,700 | PASS | Full real-time C99 WASM DSP |
| 50 | `CALI` | CALI HIGH GAIN | AMP / CAPTURE | 7 | `none` | Mono | 81,700 | PASS | Full real-time C99 WASM DSP |
| 51 | `BROWN` | BROWN SOUND HIGH GAIN | AMP / CAPTURE | 7 | `none` | Mono | 81,700 | PASS | Full real-time C99 WASM DSP |
| 52 | `ROTARY` | ROTARY SPEAKER | MODULATION | 4 | `none` | Mono | 32,900 | PASS | Full real-time C99 WASM DSP |
| 53 | `RING` | RING MODULATOR | MODULATION | 2 | `none` | Mono | 13,100 | PASS | Full real-time C99 WASM DSP |
| 54 | `CRUSH` | BIT CRUSHER | DISTORTION | 3 | `none` | Mono | 9,700 | PASS | Full real-time C99 WASM DSP |
| 55 | `H-TREM` | HARMONIC TREMOLO | MODULATION | 3 | `none` | Mono | 18,700 | PASS | Full real-time C99 WASM DSP |
| 56 | `BIG PI` | BIG PI FUZZ | DISTORTION | 3 | `none` | Mono | 36,100 | PASS | Full real-time C99 WASM DSP |
| 57 | `BOOST` | CLEAN BOOST | OVERDRIVE | 2 | `none` | Mono | 8,800 | PASS | Full real-time C99 WASM DSP |
| 58 | `SWELL` | VOLUME SWELL | DYNAMICS / EQ | 3 | `none` | Mono | 16,200 | PASS | Full real-time C99 WASM DSP |
| 59 | `CALIEQ` | CALI 5-BAND EQ | DYNAMICS / EQ | 6 | `none` | Mono | 29,700 | PASS | Full real-time C99 WASM DSP |
| 60 | `PING` | PING PONG DELAY | DELAY | 5 | `delay` | Yes | 40,100 | PASS | True stereo side-channel (folds to mono if non-Delay/Rev/Mod follows) |
| 61 | `SL-100` | SUPER LEAD 100 | AMP / CAPTURE | 8 | `none` | Mono | 81,000 | PASS | Full real-time C99 WASM DSP |
| 62 | `YELLOW` | SUPER YELLOW OD | OVERDRIVE | 3 | `none` | Mono | 31,500 | PASS | Full real-time C99 WASM DSP |
| 63 | `MEGA` | MEGA METAL DIST | DISTORTION | 6 | `none` | Mono | 45,900 | PASS | Full real-time C99 WASM DSP |
| 64 | `SAW` | SWEDISH SAW DIST | DISTORTION | 4 | `none` | Mono | 43,800 | PASS | Full real-time C99 WASM DSP |
| 65 | `BLAST` | BLAST FUZZ | DISTORTION | 5 | `none` | Mono | 50,600 | PASS | Full real-time C99 WASM DSP |
