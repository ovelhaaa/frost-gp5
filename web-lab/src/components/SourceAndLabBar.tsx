import React, { useRef, useState } from 'react';
import type { PlayerState } from '../audio/audioEngine';
import type {
  CompareMode,
  GeneratorConfig,
  GeneratorWaveform,
  LiveInputConfig,
  SourceMode,
} from '../types/frost';
import type { WavBitDepth } from '../audio/wavEncoder';
import {
  Circle,
  Copy,
  Download,
  FileAudio,
  Guitar,
  Mic,
  MicOff,
  Pause,
  Play,
  Repeat,
  Scale,
  Square,
  Upload,
  Waves,
} from 'lucide-react';

interface SourceAndLabBarProps {
  engineRunning: boolean;
  sourceMode: SourceMode;
  onSourceModeChange: (mode: SourceMode) => void;

  // Live input
  liveDevices: MediaDeviceInfo[];
  liveConfig: LiveInputConfig;
  liveActive: boolean;
  liveError: string | null;
  onRefreshDevices: () => void;
  onToggleLive: () => void;
  onUpdateLiveConfig: (patch: Partial<LiveInputConfig>) => void;

  // Player
  playerState: PlayerState;
  onUploadAudioFile: (file: File) => void;
  onLoadSyntheticDi: () => void;
  onPlayPlayer: () => void;
  onPausePlayer: () => void;
  onStopPlayer: () => void;
  onSeekPlayer: (norm: number) => void;
  onLoopChange: (loop: boolean, start?: number, end?: number) => void;
  onPlayerLevelChange: (lvl: number) => void;

  // Signal generator
  genConfig: GeneratorConfig;
  onGenChange: (patch: Partial<GeneratorConfig> & { triggerImpulse?: boolean }) => void;

  // Evaluation Lab (A/B, Dry/Wet, Level Match, Record, Offline Render)
  compareMode: CompareMode;
  onCompareModeChange: (mode: CompareMode) => void;
  onCopyAtoB: () => void;
  onCopyBtoA: () => void;
  levelMatchDb: number;
  onAutoLevelMatch: () => void;
  onResetLevelMatch: () => void;
  recording: boolean;
  onToggleRecord: () => void;
  renderingOffline: boolean;
  offlineProgress: number;
  onOfflineRender: (tailSec: number, bitDepth: WavBitDepth) => void;
}

const WAVEFORMS: Array<{ id: GeneratorWaveform; label: string }> = [
  { id: 'sine', label: 'Sine' },
  { id: 'multitone', label: 'Chord' },
  { id: 'impulse', label: 'Impulse' },
  { id: 'sweep', label: 'Log Sweep' },
  { id: 'white', label: 'White' },
  { id: 'pink', label: 'Pink' },
  { id: 'silence', label: 'Silence' },
];

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

export const SourceAndLabBar: React.FC<SourceAndLabBarProps> = ({
  engineRunning,
  sourceMode,
  onSourceModeChange,
  liveDevices,
  liveConfig,
  liveActive,
  liveError,
  onRefreshDevices,
  onToggleLive,
  onUpdateLiveConfig,
  playerState,
  onUploadAudioFile,
  onLoadSyntheticDi,
  onPlayPlayer,
  onPausePlayer,
  onStopPlayer,
  onSeekPlayer,
  onLoopChange,
  onPlayerLevelChange,
  genConfig,
  onGenChange,
  compareMode,
  onCompareModeChange,
  onCopyAtoB,
  onCopyBtoA,
  levelMatchDb,
  onAutoLevelMatch,
  onResetLevelMatch,
  recording,
  onToggleRecord,
  renderingOffline,
  offlineProgress,
  onOfflineRender,
}) => {
  const audioFileRef = useRef<HTMLInputElement | null>(null);
  const [tailSec, setTailSec] = useState(2.0);
  const [bitDepth, setBitDepth] = useState<WavBitDepth>(24);

  const progressNorm = playerState.duration > 0 ? playerState.position / playerState.duration : 0;

  return (
    <footer className="bg-[#252525] text-[#F0EEE8] border-t border-[#3A3A3A] px-3 py-2.5 shrink-0">
      <div className="flex flex-wrap items-stretch gap-3">
        {/* Left: Audio Sources */}
        <div className="flex-1 min-w-[360px] flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'player', label: 'Audio Player', icon: FileAudio },
                  { id: 'live', label: 'Live Input', icon: Mic },
                  { id: 'generator', label: 'Signal Gen', icon: Waves },
                ] as const
              ).map((t) => {
                const Icon = t.icon;
                const active = sourceMode === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onSourceModeChange(t.id)}
                    className={`px-2.5 py-1 text-[11px] font-mono uppercase rounded-[2px] border flex items-center gap-1.5 ${
                      active
                        ? 'bg-[#E88432] text-[#191919] border-[#E88432] font-semibold'
                        : 'bg-[#333333] text-[#F0EEE8] border-[#454545] hover:border-[#E88432]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {t.label}
                  </button>
                );
              })}
            </div>

            {sourceMode === 'player' && (
              <div className="flex items-center gap-1.5">
                <input
                  ref={audioFileRef}
                  type="file"
                  accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUploadAudioFile(f);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => audioFileRef.current?.click()}
                  className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#3F3F3F] border border-[#4A4A4A] rounded-[2px] flex items-center gap-1"
                >
                  <Upload className="w-3 h-3 text-[#E88432]" /> Load Audio
                </button>
                <button
                  type="button"
                  onClick={onLoadSyntheticDi}
                  className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#3F3F3F] border border-[#4A4A4A] rounded-[2px] flex items-center gap-1"
                  title="Load a clean synthetic plucked guitar DI test riff to audition amps/effects immediately"
                >
                  <Guitar className="w-3 h-3 text-[#E88432]" /> Test DI Riff
                </button>
              </div>
            )}
          </div>

          {/* Source Mode Body */}
          {sourceMode === 'player' && (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) onUploadAudioFile(f);
              }}
              className="bg-[#1C1C1C] border border-[#3A3A3A] rounded-[2px] p-2 flex flex-col gap-1.5"
            >
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!playerState.loaded}
                  onClick={playerState.playing ? onPausePlayer : onPlayPlayer}
                  className="w-7 h-7 flex items-center justify-center rounded-[2px] bg-[#E88432] hover:bg-[#D47323] disabled:opacity-40 text-[#181818]"
                  title={playerState.playing ? 'Pause' : 'Play'}
                >
                  {playerState.playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  disabled={!playerState.loaded}
                  onClick={onStopPlayer}
                  className="w-7 h-7 flex items-center justify-center rounded-[2px] bg-[#333333] hover:bg-[#404040] disabled:opacity-40 border border-[#484848]"
                  title="Stop"
                >
                  <Square className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onLoopChange(!playerState.loop)}
                  className={`w-7 h-7 flex items-center justify-center rounded-[2px] border ${
                    playerState.loop
                      ? 'bg-[#333333] border-[#E88432] text-[#E88432]'
                      : 'bg-[#252525] border-[#424242] text-[#8A867C]'
                  }`}
                  title="Toggle Loop"
                >
                  <Repeat className="w-3.5 h-3.5" />
                </button>

                {/* Waveform / Progress Scrubber */}
                <div
                  onClick={(e) => {
                    if (!playerState.loaded) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    onSeekPlayer((e.clientX - rect.left) / rect.width);
                  }}
                  className="relative flex-1 h-8 bg-[#141414] border border-[#353535] rounded-[2px] cursor-pointer overflow-hidden"
                  title={playerState.loaded ? 'Click to seek' : 'Drop a WAV/audio file here or click Test DI Riff'}
                >
                  {/* Loop region highlight */}
                  {playerState.loaded && playerState.loop && (
                    <div
                      className="absolute top-0 bottom-0 bg-[#E88432]/15 border-x border-[#E88432]/50"
                      style={{
                        left: `${playerState.loopStart * 100}%`,
                        width: `${(playerState.loopEnd - playerState.loopStart) * 100}%`,
                      }}
                    />
                  )}
                  {/* Waveform bars */}
                  {playerState.loaded ? (
                    <div className="absolute inset-0 flex items-center gap-[1px] px-0.5">
                      {playerState.peaks.map((pk, idx) => (
                        <div
                          key={idx}
                          className="flex-1 bg-[#6A665E]"
                          style={{ height: `${Math.max(8, pk * 90)}%` }}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center text-[10px] font-mono text-[#7C7870]">
                      Drop local WAV/FLAC/MP3 or click &quot;Test DI Riff&quot;
                    </div>
                  )}
                  {/* Playhead */}
                  {playerState.loaded && (
                    <div
                      className="absolute top-0 bottom-0 w-[2px] bg-[#E88432]"
                      style={{ left: `${progressNorm * 100}%` }}
                    />
                  )}
                </div>

                <div className="text-[10px] font-mono text-[#A39F96] tabular-nums w-[76px] text-right shrink-0">
                  {fmtTime(playerState.position)} / {fmtTime(playerState.duration)}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-[#A39F96]">
                <span className="truncate max-w-[220px]">
                  {playerState.loaded
                    ? `${playerState.fileName} (${playerState.sampleRate}Hz ${playerState.channels}ch)`
                    : 'No audio file loaded'}
                </span>
                <div className="flex items-center gap-3 tabular-nums">
                  <label className="flex items-center gap-1">
                    <span>LOOP A</span>
                    <input
                      type="range"
                      min={0}
                      max={0.9}
                      step={0.02}
                      value={playerState.loopStart}
                      onChange={(e) => onLoopChange(playerState.loop, parseFloat(e.target.value), playerState.loopEnd)}
                      className="w-14 frost-slider"
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    <span>B</span>
                    <input
                      type="range"
                      min={0.1}
                      max={1}
                      step={0.02}
                      value={playerState.loopEnd}
                      onChange={(e) => onLoopChange(playerState.loop, playerState.loopStart, parseFloat(e.target.value))}
                      className="w-14 frost-slider"
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    <span>LVL</span>
                    <input
                      type="range"
                      min={0}
                      max={1.5}
                      step={0.05}
                      value={playerState.level}
                      onChange={(e) => onPlayerLevelChange(parseFloat(e.target.value))}
                      className="w-16 frost-slider"
                    />
                  </label>
                </div>
              </div>
            </div>
          )}

          {sourceMode === 'live' && (
            <div className="bg-[#1C1C1C] border border-[#3A3A3A] rounded-[2px] p-2 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onToggleLive}
                  className={`px-2.5 py-1 text-[11px] font-mono font-semibold uppercase rounded-[2px] border flex items-center gap-1.5 ${
                    liveActive
                      ? 'bg-[#D93829] text-white border-[#FF6B5B]'
                      : 'bg-[#333333] text-[#F0EEE8] border-[#E88432]'
                  }`}
                >
                  {liveActive ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5 text-[#E88432]" />}
                  {liveActive ? 'Stop Live Input' : 'Enable Live Input'}
                </button>

                <select
                  value={liveConfig.deviceId}
                  onFocus={onRefreshDevices}
                  onChange={(e) => onUpdateLiveConfig({ deviceId: e.target.value })}
                  className="bg-[#2B2B2B] text-[#F0EEE8] text-[11px] font-mono px-2 py-1 rounded-[2px] border border-[#454545] max-w-[190px]"
                >
                  <option value="">Default Audio Input</option>
                  {liveDevices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `Audio Input ${i + 1}`}
                    </option>
                  ))}
                </select>

                <select
                  value={liveConfig.channelMode}
                  onChange={(e) => onUpdateLiveConfig({ channelMode: e.target.value as LiveInputConfig['channelMode'] })}
                  className="bg-[#2B2B2B] text-[#F0EEE8] text-[11px] font-mono px-2 py-1 rounded-[2px] border border-[#454545]"
                >
                  <option value="mono-l">Mono L (Inst 1)</option>
                  <option value="mono-r">Mono R (Inst 2)</option>
                  <option value="stereo">Stereo L+R</option>
                </select>

                <label className="flex items-center gap-1.5 text-[10px] font-mono text-[#A39F96] tabular-nums">
                  <span>IN GAIN {(liveConfig.gain * 100).toFixed(0)}%</span>
                  <input
                    type="range"
                    min={0.1}
                    max={3.0}
                    step={0.05}
                    value={liveConfig.gain}
                    onChange={(e) => onUpdateLiveConfig({ gain: parseFloat(e.target.value) })}
                    className="w-20 frost-slider"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-[#A39F96]">
                {liveError ? (
                  <span className="text-[#D93829]">{liveError}</span>
                ) : liveActive && liveConfig.actualSettings ? (
                  <span>
                    Verified Track: AEC={String(liveConfig.actualSettings.echoCancellation ?? 'n/a')} · AGC=
                    {String(liveConfig.actualSettings.autoGainControl ?? 'n/a')} · NS=
                    {String(liveConfig.actualSettings.noiseSuppression ?? 'n/a')} ·{' '}
                    {liveConfig.actualSettings.sampleRate || '?'} Hz
                  </span>
                ) : (
                  <span>
                    Requests raw instrument capture (echoCancellation/autoGainControl/noiseSuppression disabled).
                  </span>
                )}
              </div>
            </div>
          )}

          {sourceMode === 'generator' && (
            <div className="bg-[#1C1C1C] border border-[#3A3A3A] rounded-[2px] p-2 space-y-2">
              <div className="flex flex-wrap items-center gap-1">
                {WAVEFORMS.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => onGenChange({ waveform: w.id })}
                    className={`px-2 py-1 text-[10px] font-mono uppercase rounded-[2px] border ${
                      genConfig.waveform === w.id
                        ? 'bg-[#E88432] text-[#181818] border-[#E88432] font-semibold'
                        : 'bg-[#2C2C2C] text-[#F0EEE8] border-[#444444] hover:border-[#E88432]'
                    }`}
                  >
                    {w.label}
                  </button>
                ))}
                {genConfig.waveform === 'impulse' && (
                  <button
                    type="button"
                    onClick={() => onGenChange({ triggerImpulse: true })}
                    className="ml-1 px-2 py-1 text-[10px] font-mono uppercase bg-[#38A169] text-[#111] font-semibold rounded-[2px]"
                  >
                    Fire Impulse
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums">
                <label className="flex items-center gap-2">
                  <span className="text-[#A39F96] w-20">FREQ {genConfig.freq} Hz</span>
                  <input
                    type="range"
                    min={40}
                    max={4000}
                    step={1}
                    value={genConfig.freq}
                    onChange={(e) => onGenChange({ freq: parseInt(e.target.value, 10) })}
                    className="w-32 frost-slider"
                  />
                </label>
                <label className="flex items-center gap-2">
                  <span className="text-[#A39F96] w-24">
                    AMP {(20 * Math.log10(Math.max(1e-4, genConfig.amp))).toFixed(1)} dBFS
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={0.85}
                    step={0.01}
                    value={genConfig.amp}
                    onChange={(e) => onGenChange({ amp: parseFloat(e.target.value) })}
                    className="w-28 frost-slider"
                  />
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Right: Musical Evaluation Lab (A/B, Dry/Wet, Level Match, Record, Offline Render) */}
        <div className="w-full xl:w-[440px] shrink-0 bg-[#1C1C1C] border border-[#3A3A3A] rounded-[2px] p-2 flex flex-col justify-between gap-2">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            {/* Dual Engine A/B/DRY */}
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-mono uppercase text-[#A39F96] mr-1">EVAL:</span>
              {(['A', 'B', 'DRY'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => onCompareModeChange(m)}
                  className={`px-2.5 py-1 text-[11px] font-mono font-semibold uppercase rounded-[2px] border ${
                    compareMode === m
                      ? 'bg-[#E88432] text-[#181818] border-[#E88432]'
                      : 'bg-[#2E2E2E] text-[#F0EEE8] border-[#454545] hover:border-[#E88432]'
                  }`}
                >
                  {m === 'DRY' ? 'DRY' : `ENG ${m}`}
                </button>
              ))}
              <button
                type="button"
                onClick={onCopyAtoB}
                className="px-1.5 py-1 text-[10px] font-mono bg-[#2E2E2E] hover:bg-[#3D3D3D] border border-[#454545] rounded-[2px]"
                title="Copy Engine A rig to Engine B"
              >
                <Copy className="w-3 h-3 inline mr-0.5" />A→B
              </button>
              <button
                type="button"
                onClick={onCopyBtoA}
                className="px-1.5 py-1 text-[10px] font-mono bg-[#2E2E2E] hover:bg-[#3D3D3D] border border-[#454545] rounded-[2px]"
                title="Copy Engine B rig to Engine A"
              >
                B→A
              </button>
            </div>

            {/* Level Match */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!engineRunning}
                onClick={onAutoLevelMatch}
                className="px-2 py-1 text-[10px] font-mono uppercase bg-[#2E2E2E] hover:bg-[#3D3D3D] disabled:opacity-40 border border-[#454545] rounded-[2px] flex items-center gap-1"
                title="Match wet output RMS to dry input RMS"
              >
                <Scale className="w-3 h-3 text-[#E88432]" />
                Match
              </button>
              <button
                type="button"
                onClick={onResetLevelMatch}
                className="px-1.5 py-1 text-[10px] font-mono tabular-nums text-[#A39F96] hover:text-[#F0EEE8]"
                title="Reset level match compensation to 0.0 dB"
              >
                {levelMatchDb >= 0 ? '+' : ''}
                {levelMatchDb.toFixed(1)}dB
              </button>
            </div>
          </div>

          {/* Real-time WAV Record + Offline Reference WASM Render */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[#2E2E2E]">
            <button
              type="button"
              disabled={!engineRunning}
              onClick={onToggleRecord}
              className={`px-2.5 py-1 text-[10px] font-mono font-semibold uppercase rounded-[2px] border flex items-center gap-1.5 ${
                recording
                  ? 'bg-[#D93829] text-white border-[#FF6B5B]'
                  : 'bg-[#2E2E2E] text-[#F0EEE8] border-[#454545] hover:border-[#D93829] disabled:opacity-40'
              }`}
            >
              <Circle className={`w-2.5 h-2.5 ${recording ? 'fill-white animate-pulse' : 'fill-[#D93829] text-[#D93829]'}`} />
              {recording ? 'Stop & Save WAV' : 'Rec Live WAV'}
            </button>

            <div className="flex items-center gap-1.5">
              <select
                value={tailSec}
                onChange={(e) => setTailSec(parseFloat(e.target.value))}
                className="bg-[#2B2B2B] text-[#F0EEE8] text-[10px] font-mono px-1.5 py-1 rounded-[2px] border border-[#454545]"
                title="Delay/reverb tail duration appended to offline render"
              >
                <option value={0.5}>Tail 0.5s</option>
                <option value={2.0}>Tail 2.0s</option>
                <option value={4.0}>Tail 4.0s</option>
                <option value={6.0}>Tail 6.0s</option>
              </select>
              <select
                value={bitDepth}
                onChange={(e) => setBitDepth(parseInt(e.target.value, 10) as WavBitDepth)}
                className="bg-[#2B2B2B] text-[#F0EEE8] text-[10px] font-mono px-1.5 py-1 rounded-[2px] border border-[#454545]"
              >
                <option value={16}>16-bit</option>
                <option value={24}>24-bit</option>
                <option value={32}>32f</option>
              </select>
              <button
                type="button"
                disabled={renderingOffline}
                onClick={() => onOfflineRender(tailSec, bitDepth)}
                className="px-2.5 py-1 text-[10px] font-mono font-semibold uppercase bg-[#333333] hover:bg-[#3F3F3F] text-[#F0EEE8] border border-[#E88432] rounded-[2px] flex items-center gap-1"
                title="Render loaded audio (or 4s test multitone) offline through frost_dsp.wasm with zero safety limiter"
              >
                <Download className="w-3 h-3 text-[#E88432]" />
                {renderingOffline ? `Rendering ${offlineProgress}%` : 'Offline Render'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
};
