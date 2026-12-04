import React, { useEffect, useRef, useState } from 'react';
import type { EngineReadyInfo } from '../audio/audioEngine';
import type {
  CompareMode,
  EngineSyncState,
  FrostCatalog,
  TelemetryData,
  WasmCompatibilityReport,
} from '../types/frost';
import { FROST_ERROR_NAMES } from '../types/frost';
import { formatDb, freqToNoteInfo, linearToDb } from '../engine/chainUtils';
import { Activity, ChevronDown, ChevronUp, Cpu, Radio, RefreshCw } from 'lucide-react';

interface SpectrumMeterPanelProps {
  telemetry: TelemetryData | null;
  readyInfo: EngineReadyInfo | null;
  catalog: FrostCatalog;
  wasmReport: WasmCompatibilityReport | null;
  activeEngineKey: 'A' | 'B';
  compareMode: CompareMode;
  syncState: EngineSyncState;
  onVerifySync: () => void;
  getSpectrumData: (dest: Float32Array) => boolean;
  onClearClips: () => void;
  tunerEnabled: boolean;
  onToggleTuner: () => void;
  activeSlotCount: number;
  engineRunning: boolean;
}

const MeterBar: React.FC<{
  label: string;
  peak: number;
  rms: number;
  clip: boolean;
  onClearClip: () => void;
}> = ({ label, peak, rms, clip, onClearClip }) => {
  const peakDb = linearToDb(peak);
  const rmsDb = linearToDb(rms);
  const peakPct = Math.max(0, Math.min(100, ((peakDb + 60) / 60) * 100));
  const rmsPct = Math.max(0, Math.min(100, ((rmsDb + 60) / 60) * 100));

  return (
    <div className="flex flex-col items-center gap-1 flex-1">
      <button
        type="button"
        onClick={onClearClip}
        title="Click to reset clip latch"
        className={`w-full h-3 rounded-[1px] border text-[8px] font-mono leading-none flex items-center justify-center ${
          clip
            ? 'bg-[#D93829] border-[#FF6B5B] text-white font-semibold'
            : 'bg-[#1A1A1A] border-[#3A3A3A] text-[#5E5B54]'
        }`}
      >
        {clip ? 'CLIP' : 'OK'}
      </button>
      <div className="relative w-full h-[126px] bg-[#161616] border border-[#3A3A3A] rounded-[2px] overflow-hidden">
        {/* RMS fill */}
        <div
          className="absolute bottom-0 left-0 right-0 transition-[height] duration-75"
          style={{
            height: `${rmsPct}%`,
            background:
              peakDb > -3
                ? 'linear-gradient(to top, #2F855A 0%, #38A169 65%, #E88432 88%, #D93829 100%)'
                : 'linear-gradient(to top, #2F855A 0%, #38A169 78%, #E88432 100%)',
          }}
        />
        {/* Peak hold tick */}
        {peakPct > 1 && (
          <div
            className="absolute left-0 right-0 h-[2px]"
            style={{
              bottom: `${peakPct}%`,
              backgroundColor: peakDb > -1 ? '#D93829' : peakDb > -6 ? '#E88432' : '#F0EEE8',
            }}
          />
        )}
        {/* Scale markings */}
        {[0.25, 0.5, 0.75].map((p) => (
          <div
            key={p}
            className="absolute left-0 right-0 border-t border-[#2A2A2A]"
            style={{ bottom: `${p * 100}%` }}
          />
        ))}
      </div>
      <span className="text-[10px] font-mono font-semibold text-[#F0EEE8]">{label}</span>
      <span className="text-[9px] font-mono text-[#A39F96] tabular-nums">{formatDb(peak)}</span>
    </div>
  );
};

export const SpectrumMeterPanel: React.FC<SpectrumMeterPanelProps> = ({
  telemetry,
  readyInfo,
  catalog,
  wasmReport,
  activeEngineKey,
  compareMode,
  syncState,
  onVerifySync,
  getSpectrumData,
  onClearClips,
  tunerEnabled,
  onToggleTuner,
  activeSlotCount,
  engineRunning,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [telemetryOpen, setTelemetryOpen] = useState(true);
  const [diagOpen, setDiagOpen] = useState(false);

  useEffect(() => {
    const bins = new Float32Array(1024);
    let raf = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const dpr = window.devicePixelRatio || 1;
          const w = canvas.clientWidth;
          const h = canvas.clientHeight;
          if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

          ctx.fillStyle = '#181818';
          ctx.fillRect(0, 0, w, h);

          // Grid lines
          ctx.strokeStyle = '#2B2B2B';
          ctx.lineWidth = 1;
          for (let i = 1; i < 4; i++) {
            const y = (h * i) / 4;
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
          }

          if (engineRunning && getSpectrumData(bins)) {
            const sr = telemetry?.hostSampleRate || readyInfo?.hostSampleRate || 44100;
            const nyquist = sr / 2;
            ctx.strokeStyle = '#E88432';
            ctx.fillStyle = 'rgba(232, 132, 50, 0.16)';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            const cols = 96;
            for (let c = 0; c < cols; c++) {
              const f = 25 * Math.pow(Math.min(18000, nyquist) / 25, c / (cols - 1));
              const binIdx = Math.min(bins.length - 1, Math.max(1, Math.round((f / nyquist) * bins.length)));
              const db = Math.max(-96, Math.min(0, bins[binIdx]));
              const x = (c / (cols - 1)) * w;
              const y = h - ((db + 96) / 96) * (h - 8);
              if (c === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            }
            ctx.stroke();
            ctx.lineTo(w, h);
            ctx.lineTo(0, h);
            ctx.closePath();
            ctx.fill();
          }

          ctx.fillStyle = '#7C7870';
          ctx.font = '9px "IBM Plex Mono", monospace';
          ctx.fillText('25Hz', 3, h - 3);
          ctx.fillText('1k', w * 0.52, h - 3);
          ctx.fillText('18k', w - 20, h - 3);
        }
      }
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [engineRunning, getSpectrumData, telemetry?.hostSampleRate, readyInfo?.hostSampleRate]);

  const noteInfo = telemetry && telemetry.tunerClarity > 0.6 ? freqToNoteInfo(telemetry.tunerFreq) : null;
  const gp5Pct = telemetry ? Math.min(150, (telemetry.dspCycleEstimate / telemetry.dspCycleBudget) * 100) : 0;
  const hostBudgetPct =
    telemetry && telemetry.quantumBudgetMs > 0
      ? (telemetry.avgProcessMs / telemetry.quantumBudgetMs) * 100
      : 0;
  const latencyMs =
    telemetry && telemetry.hostSampleRate > 0
      ? (telemetry.latencySamples / telemetry.hostSampleRate) * 1000
      : 0;

  return (
    <aside className="w-[264px] shrink-0 bg-[#252525] text-[#F0EEE8] border-l border-[#3A3A3A] flex flex-col overflow-y-auto">
      {/* Level Meters */}
      <div className="p-3 border-b border-[#3A3A3A]">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#F0EEE8]">
            Level Meters
          </span>
          <span className="text-[10px] font-mono text-[#A39F96]">
            {telemetry?.sideUsed ? 'STEREO' : 'MONO'}
          </span>
        </div>
        <div className="flex items-end gap-2">
          <MeterBar
            label="IN"
            peak={telemetry?.inPeak ?? 0}
            rms={telemetry?.inRms ?? 0}
            clip={telemetry?.clipIn ?? false}
            onClearClip={onClearClips}
          />
          <div className="w-px h-[126px] bg-[#3A3A3A] mb-8" />
          <MeterBar
            label="OUT L"
            peak={telemetry?.outPeakL ?? 0}
            rms={telemetry?.outRmsL ?? 0}
            clip={telemetry?.clipOut ?? false}
            onClearClip={onClearClips}
          />
          <MeterBar
            label="OUT R"
            peak={telemetry?.outPeakR ?? 0}
            rms={telemetry?.outRmsR ?? 0}
            clip={telemetry?.clipOut ?? false}
            onClearClip={onClearClips}
          />
        </div>
      </div>

      {/* Real-time FFT Spectrum */}
      <div className="p-3 border-b border-[#3A3A3A]">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#F0EEE8]">
            Output Spectrum
          </span>
          <span className="text-[9px] font-mono uppercase text-[#38A169]">LIVE FFT</span>
        </div>
        <canvas ref={canvasRef} className="w-full h-[92px] block rounded-[2px] border border-[#3A3A3A]" />
      </div>

      {/* Frost Built-In Chromatic Tuner (effects/tuner/tuner.c in WASM) */}
      <div className="p-3 border-b border-[#3A3A3A]">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider flex items-center gap-1.5">
            <Radio className="w-3.5 h-3.5 text-[#E88432]" />
            Frost Tuner
          </span>
          <button
            type="button"
            onClick={onToggleTuner}
            className={`px-2 py-0.5 text-[10px] font-mono uppercase rounded-[2px] border ${
              tunerEnabled
                ? 'bg-[#E88432] text-[#1A1A1A] border-[#E88432] font-semibold'
                : 'bg-[#333333] text-[#F0EEE8] border-[#4A4A4A] hover:border-[#E88432]'
            }`}
          >
            {tunerEnabled ? 'ACTIVE (MUTES OUT)' : 'OFF'}
          </button>
        </div>
        {tunerEnabled && (
          <div className="bg-[#181818] border border-[#3A3A3A] rounded-[2px] p-2">
            <div className="flex items-baseline justify-between">
              <span className="font-mono text-2xl font-semibold text-[#F0EEE8] tabular-nums">
                {noteInfo ? `${noteInfo.note}${noteInfo.octave}` : '--'}
              </span>
              <span className="font-mono text-xs text-[#A39F96] tabular-nums">
                {noteInfo ? `${telemetry?.tunerFreq.toFixed(1)} Hz` : 'No pitch'}
              </span>
            </div>
            <div className="relative h-2 bg-[#2B2B2B] rounded-[1px] mt-1.5 overflow-hidden">
              <div className="absolute left-1/2 top-0 bottom-0 w-px bg-[#F0EEE8]" />
              {noteInfo && (
                <div
                  className="absolute top-0 bottom-0 w-1.5 -ml-[3px] rounded-[1px]"
                  style={{
                    left: `${50 + Math.max(-48, Math.min(48, noteInfo.cents))}%`,
                    backgroundColor: Math.abs(noteInfo.cents) <= 5 ? '#38A169' : '#E88432',
                  }}
                />
              )}
            </div>
            <div className="flex justify-between mt-1 text-[9px] font-mono text-[#A39F96] tabular-nums">
              <span>-50c</span>
              <span>{noteInfo ? `${noteInfo.cents > 0 ? '+' : ''}${noteInfo.cents}c` : '0c'}</span>
              <span>+50c</span>
            </div>
          </div>
        )}
      </div>

      {/* Expandable Technical Telemetry */}
      <div className="p-3">
        <button
          type="button"
          onClick={() => setTelemetryOpen((v) => !v)}
          className="w-full flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#F0EEE8]"
        >
          <span className="flex items-center gap-1.5">
            <Activity className="w-3.5 h-3.5 text-[#E88432]" />
            DSP Telemetry
          </span>
          {telemetryOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {telemetryOpen && (
          <div className="mt-2.5 space-y-1.5 text-[11px] font-mono tabular-nums">
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Native DSP</span>
              <span>44,100 Hz / 64 smp</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Host AudioCtx</span>
              <span>
                {telemetry ? `${telemetry.hostSampleRate} Hz / ${telemetry.quantumSize}` : '--'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Resampler</span>
              <span className={telemetry?.resampled ? 'text-[#E88432]' : 'text-[#38A169]'}>
                {telemetry ? (telemetry.resampled ? 'ACTIVE (8-tap sinc)' : 'BYPASSED (1:1)') : '--'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Adapter Lat.</span>
              <span>
                {telemetry ? `${telemetry.latencySamples} smp (${latencyMs.toFixed(2)} ms)` : '--'}
              </span>
            </div>

            <div className="border-t border-[#3A3A3A] my-1.5" />

            <div className="flex justify-between">
              <span className="text-[#A39F96]">Host Block Avg</span>
              <span>
                {telemetry ? `${telemetry.avgProcessMs.toFixed(3)} ms (${hostBudgetPct.toFixed(1)}%)` : '--'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Host Block Peak</span>
              <span>{telemetry ? `${telemetry.peakProcessMs.toFixed(3)} ms` : '--'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">GP-5 Est. Cycles</span>
              <span className={gp5Pct > 100 ? 'text-[#D93829]' : 'text-[#F0EEE8]'}>
                {telemetry ? `${(telemetry.dspCycleEstimate / 1000).toFixed(1)}k / 250k` : '--'}
              </span>
            </div>

            <div className="border-t border-[#3A3A3A] my-1.5" />

            <div className="flex justify-between">
              <span className="text-[#A39F96]">Active Slots</span>
              <span>{activeSlotCount} / 6</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">WASM Memory</span>
              <span>
                {readyInfo
                  ? `${(readyInfo.wasmMemoryBytes / (1024 * 1024)).toFixed(0)} MB (${Math.round(
                      readyInfo.engineStateBytes / 1024
                    )} KB/eng)`
                  : '--'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">DSP Blocks</span>
              <span>{telemetry ? telemetry.dspBlocksProcessed.toLocaleString() : '0'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Guard Faults</span>
              <span className={(telemetry?.faults ?? 0) > 0 ? 'text-[#D93829]' : 'text-[#38A169]'}>
                {telemetry?.faults ?? 0}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Non-Finite</span>
              <span className={(telemetry?.nonFinite ?? 0) > 0 ? 'text-[#D93829]' : 'text-[#38A169]'}>
                {telemetry?.nonFinite ?? 0}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible DSP Sync & Diagnostics (M1 Section 13) */}
      <div className="p-3 border-t border-[#3A3A3A]">
        <button
          type="button"
          onClick={() => setDiagOpen((v) => !v)}
          aria-expanded={diagOpen}
          className="w-full flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#F0EEE8]"
        >
          <span className="flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-[#E88432]" />
            DSP Sync &amp; Diagnostics
          </span>
          {diagOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {diagOpen && (
          <div data-testid="dsp-diagnostics-panel" className="mt-2.5 space-y-1.5 text-[10px] font-mono tabular-nums">
            <div className="flex justify-between">
              <span className="text-[#A39F96]">DSP / API Ver</span>
              <span>
                v{wasmReport?.dspVersion || catalog.firmwareVersion} · API v{wasmReport?.apiVersion || catalog.wasmApiVersion || 2}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Catalog Rev</span>
              <span>
                schema v{catalog.catalogSchemaVersion || 2} · {catalog.effectCount} fx
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">WASM Binary</span>
              <span className={wasmReport?.compatible ? 'text-[#38A169]' : 'text-[#E88432]'}>
                {wasmReport
                  ? `${wasmReport.compatible ? 'OK' : 'ERR'} · ${wasmReport.source === 'external-fetch' ? 'ext' : 'emb'}`
                  : 'loading...'}
              </span>
            </div>
            {wasmReport && (
              <div className="flex justify-between" title={wasmReport.sha256}>
                <span className="text-[#A39F96]">WASM SHA-256</span>
                <span>{wasmReport.sha256.slice(0, 12)}…</span>
              </div>
            )}

            <div className="border-t border-[#3A3A3A] my-1" />

            <div className="flex justify-between">
              <span className="text-[#A39F96]">Monitor / Edit</span>
              <span>
                {compareMode} / Engine {activeEngineKey}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Sync Status</span>
              <span
                className={
                  syncState.status === 'confirmed'
                    ? 'text-[#38A169]'
                    : syncState.status === 'rejected'
                      ? 'text-[#D93829]'
                      : 'text-[#E88432]'
                }
              >
                {syncState.status.toUpperCase()}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Tx Revision</span>
              <span>
                req #{syncState.requestedRevision} / ack #{syncState.confirmedRevision}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Transition</span>
              <span>
                {(() => {
                  const st = syncState.actualState?.transitionState ?? telemetry?.transitionState ?? 0;
                  return st === 0 ? 'IDLE' : st === 1 ? 'FADE_OUT' : st === 2 ? 'FADE_IN' : `STATE_${st}`;
                })()}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Loaded IRs</span>
              <span>{syncState.actualState?.loadedIrCount ?? telemetry?.loadedIrCount ?? 0}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Rejected Ops</span>
              <span className={syncState.rejectedCount > 0 ? 'text-[#D93829]' : 'text-[#38A169]'}>
                {syncState.rejectedCount}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">Last Error</span>
              <span className={syncState.lastErrorCode > 0 ? 'text-[#D93829]' : 'text-[#A39F96]'}>
                {syncState.lastErrorCode} ({FROST_ERROR_NAMES[syncState.lastErrorCode] || 'ERR'})
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#A39F96]">UI vs DSP Drift</span>
              <span className={syncState.driftFields.length > 0 ? 'text-[#D93829]' : 'text-[#38A169]'}>
                {syncState.driftFields.length === 0 ? '0 diffs' : `${syncState.driftFields.length} diffs`}
              </span>
            </div>
            {syncState.driftFields.length > 0 && (
              <div className="p-1.5 bg-[#3B1814] border border-[#D93829] rounded-[2px] text-[#FFB8B0] break-words">
                {syncState.driftFields.slice(0, 4).join(' · ')}
              </div>
            )}
            {syncState.lastErrorMessage && (
              <div className="p-1.5 bg-[#3B1814] border border-[#D93829] rounded-[2px] text-[#FFB8B0] break-words">
                {syncState.lastErrorMessage}
              </div>
            )}
            <button
              type="button"
              disabled={!engineRunning}
              onClick={onVerifySync}
              className="w-full mt-1 py-1 text-[10px] uppercase bg-[#333333] hover:bg-[#3F3F3F] disabled:opacity-40 border border-[#4A4A4A] rounded-[2px] flex items-center justify-center gap-1"
            >
              <RefreshCw className="w-3 h-3" /> Verify DSP State
            </button>
          </div>
        )}
      </div>
    </aside>
  );
};
