import React, { useRef, useState } from 'react';
import type {
  CustomFcmAsset,
  CustomIrAsset,
  EngineRigState,
  FrostCatalog,
  GlobalEqState,
} from '../types/frost';
import { FROST_EMPTY, FROST_FCM_ID, FROST_IR_ID } from '../types/frost';
import { RotaryKnob } from './RotaryKnob';
import { EffectVisualizer } from './EffectVisualizer';
import { WORKSPACE_LABELS } from '../engine/chainUtils';
import { AlertTriangle, Cpu, FileAudio, Power, RotateCcw, Sliders, Trash2, Upload } from 'lucide-react';

interface EffectEditorPanelProps {
  catalog: FrostCatalog;
  rig: EngineRigState;
  selectedSlot: number;
  onParamChange: (slotIdx: number, paramIdx: number, intValue: number) => void;
  onResetSlot: (slotIdx: number) => void;
  onToggleSlotEnabled: (slotIdx: number) => void;
  customIrs: CustomIrAsset[];
  onUploadIr: (file: File, slotIdx: number) => Promise<void>;
  onSelectIr: (slotIdx: number, irId: string) => void;
  onDeleteIr: (irId: string) => void;
  customFcms: CustomFcmAsset[];
  onUploadFcm: (file: File) => Promise<void>;
  onDeleteFcm: (fcmId: string) => void;
  onGlobalChange: (patch: {
    inputGainDb?: number;
    outputGainDb?: number;
    stereoOutput?: boolean;
    irBypass?: boolean;
    globalEq?: GlobalEqState;
  }) => void;
}

export const EffectEditorPanel: React.FC<EffectEditorPanelProps> = ({
  catalog,
  rig,
  selectedSlot,
  onParamChange,
  onResetSlot,
  onToggleSlotEnabled,
  customIrs,
  onUploadIr,
  onSelectIr,
  onDeleteIr,
  customFcms,
  onUploadFcm,
  onDeleteFcm,
  onGlobalChange,
}) => {
  const [tab, setTab] = useState<'slot' | 'global'>('slot');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const irInputRef = useRef<HTMLInputElement | null>(null);
  const fcmInputRef = useRef<HTMLInputElement | null>(null);

  const slot = rig.slots[selectedSlot];
  const meta = slot && slot.effectId !== FROST_EMPTY ? catalog.effects[slot.effectId] : null;
  const orderIndex = rig.order.indexOf(selectedSlot);
  const activeCustomIr = slot?.irAssetId ? customIrs.find((ir) => ir.id === slot.irAssetId) : undefined;
  const isMissingCustomIr = Boolean(
    meta?.id === FROST_IR_ID &&
    slot?.irAssetId &&
    slot.irAssetId !== 'diagnostic' &&
    slot.irAssetId !== 'identity' &&
    !activeCustomIr
  );

  const handleIrFile = async (file: File | undefined) => {
    if (!file) return;
    setUploadError(null);
    setUploading(true);
    try {
      await onUploadIr(file, selectedSlot);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleFcmFile = async (file: File | undefined) => {
    if (!file) return;
    setUploadError(null);
    setUploading(true);
    try {
      await onUploadFcm(file);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <main className="flex-1 bg-[#F2F0E9] text-[#202020] flex flex-col min-w-0 overflow-y-auto">
      {/* Sub-navigation bar */}
      <div className="px-4 py-2 bg-[#E8E5DC] border-b border-[#D4D0C5] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('slot')}
            className={`px-3 py-1 text-xs font-semibold uppercase tracking-wider rounded-[2px] border ${
              tab === 'slot'
                ? 'bg-[#252525] text-[#F0EEE8] border-[#252525]'
                : 'bg-[#F2F0E9] text-[#5C5952] border-[#CFCAC0] hover:text-[#202020]'
            }`}
          >
            Slot {orderIndex + 1} Editor
          </button>
          <button
            type="button"
            onClick={() => setTab('global')}
            className={`px-3 py-1 text-xs font-semibold uppercase tracking-wider rounded-[2px] border flex items-center gap-1.5 ${
              tab === 'global'
                ? 'bg-[#252525] text-[#F0EEE8] border-[#252525]'
                : 'bg-[#F2F0E9] text-[#5C5952] border-[#CFCAC0] hover:text-[#202020]'
            }`}
          >
            <Sliders className="w-3.5 h-3.5" />
            Global EQ & I/O
          </button>
        </div>

        <div className="text-[11px] font-mono text-[#5C5952]">
          Frost Firmware v{catalog.firmwareVersion} C99 DSP Core
        </div>
      </div>

      {tab === 'global' ? (
        <div className="p-5 space-y-5 max-w-3xl">
          <div className="border-b border-[#D4D0C5] pb-3">
            <h2 className="text-base font-bold uppercase tracking-wide text-[#202020]">
              Global DSP Trim, 3-Band Global EQ & Routing
            </h2>
            <p className="text-xs text-[#5C5952] mt-0.5">
              Executed inside the Frost WASM engine per instance (mirrors firmware/dsp/global_eq.h and input/output trims).
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-3.5 space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wider text-[#202020]">
                Chain Gain Staging
              </div>
              <div>
                <div className="flex justify-between text-xs font-mono mb-1 tabular-nums">
                  <span>INPUT TRIM</span>
                  <span>{rig.inputGainDb > 0 ? `+${rig.inputGainDb}` : rig.inputGainDb} dB</span>
                </div>
                <input
                  type="range"
                  min={-24}
                  max={24}
                  step={0.5}
                  value={rig.inputGainDb}
                  onChange={(e) => onGlobalChange({ inputGainDb: parseFloat(e.target.value) })}
                  className="w-full frost-slider light-track"
                />
              </div>
              <div>
                <div className="flex justify-between text-xs font-mono mb-1 tabular-nums">
                  <span>OUTPUT TRIM</span>
                  <span>{rig.outputGainDb > 0 ? `+${rig.outputGainDb}` : rig.outputGainDb} dB</span>
                </div>
                <input
                  type="range"
                  min={-24}
                  max={12}
                  step={0.5}
                  value={rig.outputGainDb}
                  onChange={(e) => onGlobalChange({ outputGainDb: parseFloat(e.target.value) })}
                  className="w-full frost-slider light-track"
                />
              </div>
              <div className="flex items-center justify-between pt-2 border-t border-[#CFCAC0]">
                <label className="text-xs font-medium text-[#202020] flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rig.stereoOutput}
                    onChange={(e) => onGlobalChange({ stereoOutput: e.target.checked })}
                    className="accent-[#E88432]"
                  />
                  Stereo Output Mode (Ping-Pong L/R)
                </label>
              </div>
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-[#202020] flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rig.irBypass}
                    onChange={(e) => onGlobalChange({ irBypass: e.target.checked })}
                    className="accent-[#E88432]"
                  />
                  Global Cabinet IR Bypass (for external cab)
                </label>
              </div>
            </div>

            <div className="bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-[#202020]">
                  Global 3-Band EQ (Post-Chain)
                </span>
                <button
                  type="button"
                  onClick={() => onGlobalChange({ globalEq: { bass: 0, mid: 0, treble: 0 } })}
                  className="text-[11px] font-mono text-[#5C5952] hover:text-[#E88432] flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" /> Flat
                </button>
              </div>
              {(['bass', 'mid', 'treble'] as const).map((band) => (
                <div key={band}>
                  <div className="flex justify-between text-xs font-mono mb-1 tabular-nums uppercase">
                    <span>{band}</span>
                    <span>
                      {rig.globalEq[band] > 0 ? `+${rig.globalEq[band]}` : rig.globalEq[band]} dB
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-12}
                    max={12}
                    step={1}
                    value={rig.globalEq[band]}
                    onChange={(e) =>
                      onGlobalChange({
                        globalEq: { ...rig.globalEq, [band]: parseInt(e.target.value, 10) },
                      })
                    }
                    className="w-full frost-slider light-track"
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : !meta ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-12 h-12 rounded-sm bg-[#E8E5DC] border border-[#CFCAC0] flex items-center justify-center mb-3">
            <Cpu className="w-6 h-6 text-[#5C5952]" />
          </div>
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[#202020]">
            Slot {orderIndex + 1} Is Empty
          </h2>
          <p className="text-xs text-[#5C5952] mt-1 max-w-md">
            Select any of the 66 native Frost DSP effects from the Effect Library on the left to load it into this slot.
          </p>
        </div>
      ) : (
        <div className="p-4 space-y-4">
          {/* Effect Header */}
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#D4D0C5] pb-3">
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-semibold px-1.5 py-0.5 bg-[#252525] text-[#E88432] rounded-[2px]">
                  {meta.short}
                </span>
                <h1 className="text-lg font-bold tracking-tight text-[#202020]">{meta.name}</h1>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] font-mono text-[#5C5952] tabular-nums">
                <span>ID #{meta.id}</span>
                <span>CAT: {meta.categoryName}</span>
                <span>WS: {WORKSPACE_LABELS[meta.workspace]}</span>
                <span>GP-5 COST: {(meta.cycleCost / 1000).toFixed(1)}k cyc</span>
                <span>{meta.isStereo ? 'STEREO SIDE-CH' : 'MONO CORE'}</span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onResetSlot(selectedSlot)}
                className="px-2.5 py-1.5 text-xs font-mono uppercase bg-[#E8E5DC] hover:bg-[#DDD9CE] border border-[#C5C0B5] rounded-[2px] flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Reset Defaults
              </button>
              <button
                type="button"
                onClick={() => onToggleSlotEnabled(selectedSlot)}
                className={`px-3 py-1.5 text-xs font-mono font-semibold uppercase rounded-[2px] border flex items-center gap-1.5 ${
                  slot.enabled
                    ? 'bg-[#252525] text-[#F0EEE8] border-[#38A169]'
                    : 'bg-[#E8E5DC] text-[#5C5952] border-[#C5C0B5]'
                }`}
              >
                <Power className={`w-3.5 h-3.5 ${slot.enabled ? 'text-[#38A169]' : 'text-[#8A867C]'}`} />
                {slot.enabled ? 'Active' : 'Bypassed'}
              </button>
            </div>
          </div>

          {/* Dynamic Parameters Grid (100% from Frost C control catalog) */}
          <div className="flex flex-wrap gap-2.5">
            {meta.params.map((pm) => (
              <RotaryKnob
                key={pm.index}
                meta={pm}
                value={slot.params[pm.index] ?? pm.initial}
                onChange={(val) => onParamChange(selectedSlot, pm.index, val)}
              />
            ))}
          </div>

          {/* Context-sensitive Visualizer */}
          <EffectVisualizer meta={meta} slot={slot} irAsset={activeCustomIr} />

          {/* Cabinet IR Asset Panel (ID 3) */}
          {meta.id === FROST_IR_ID && (
            <div className="bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#202020] flex items-center gap-1.5">
                    <FileAudio className="w-3.5 h-3.5 text-[#E88432]" />
                    Cabinet IR Loader (512-Tap Zero-Latency FFT @ 44.1 kHz)
                  </h3>
                  <p className="text-[11px] text-[#5C5952]">
                    Imports local WAV/audio IRs using Frost&apos;s exact 44.1 kHz resampling, 512-tap limit, and L1 &le; 8.0 normalization.
                  </p>
                </div>
                <div>
                  <input
                    ref={irInputRef}
                    type="file"
                    accept=".wav,.aif,.aiff,.flac,.ogg,.mp3,audio/*"
                    className="hidden"
                    onChange={(e) => {
                      handleIrFile(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => irInputRef.current?.click()}
                    className="px-3 py-1.5 text-xs font-mono uppercase bg-[#252525] hover:bg-[#333333] text-[#F0EEE8] border border-[#E88432] rounded-[2px] flex items-center gap-1.5"
                  >
                    <Upload className="w-3.5 h-3.5 text-[#E88432]" />
                    {uploading ? 'Converting...' : 'Import WAV IR'}
                  </button>
                </div>
              </div>

              {isMissingCustomIr && (
                <div className="p-2.5 text-xs font-mono bg-[#3B1814] border border-[#D93829] text-[#FFB8B0] rounded-[2px] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-[#FF6B5B] shrink-0 mt-0.5" />
                    <div>
                      <div className="font-semibold uppercase">Missing Custom IR Asset</div>
                      <div className="text-[11px] mt-0.5">
                        Referenced IR <code>{slot.irAssetId}</code> is not in local IndexedDB storage. Frost DSP Lab will not silently substitute another cabinet IR. Select a built-in FIR or import the WAV file.
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectIr(selectedSlot, 'diagnostic')}
                    className="px-2 py-1 text-[10px] uppercase bg-[#252525] hover:bg-[#333333] text-[#F0EEE8] border border-[#E88432] rounded-[2px]"
                  >
                    Use Diagnostic FIR
                  </button>
                </div>
              )}

              {uploadError && (
                <div className="p-2 text-xs font-mono bg-[#D93829]/10 border border-[#D93829] text-[#9B2318] rounded-[2px]">
                  {uploadError}
                </div>
              )}

              {/* Built-in & Custom IR selector */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                {[
                  { id: 'diagnostic', name: 'Frost Diagnostic FIR (512t synthetic, not a cab capture)', builtin: true },
                  { id: 'identity', name: 'Unity Dirac Impulse (1 tap, flat pass-through)', builtin: true },
                  ...customIrs.map((ir) => ({ id: ir.id, name: ir.name, builtin: false })),
                ].map((item) => {
                  const selected = (slot.irAssetId || 'diagnostic') === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`flex items-center justify-between gap-1 px-2.5 py-1.5 rounded-[2px] border text-xs font-mono ${
                        selected
                          ? 'bg-[#252525] text-[#F0EEE8] border-[#E88432]'
                          : 'bg-[#F2F0E9] text-[#202020] border-[#CFCAC0]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectIr(selectedSlot, item.id)}
                        className="truncate text-left flex-1"
                      >
                        {item.name}
                      </button>
                      {!item.builtin && (
                        <button
                          type="button"
                          onClick={() => onDeleteIr(item.id)}
                          className="text-[#8A867C] hover:text-[#D93829] p-0.5"
                          title="Delete stored IR"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Technical Diagnostics for Custom IR */}
              {activeCustomIr && (
                <div className="bg-[#252525] text-[#F0EEE8] rounded-[2px] p-2.5 text-[11px] font-mono tabular-nums grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div>
                    <span className="text-[#A39F96] block text-[9px]">SOURCE RATE</span>
                    {activeCustomIr.diagnostics.sourceSampleRate} Hz{' '}
                    {activeCustomIr.diagnostics.resampled ? '→ 44.1k' : '(1:1)'}
                  </div>
                  <div>
                    <span className="text-[#A39F96] block text-[9px]">CHANNELS / FRAMES</span>
                    {activeCustomIr.diagnostics.sourceChannels}ch / {activeCustomIr.diagnostics.sourceFrames}
                  </div>
                  <div>
                    <span className="text-[#A39F96] block text-[9px]">KEPT TAPS</span>
                    {activeCustomIr.diagnostics.keptTaps} / 512{' '}
                    {activeCustomIr.diagnostics.truncated ? '(TRUNC)' : '(FULL)'}
                  </div>
                  <div>
                    <span className="text-[#A39F96] block text-[9px]">L1 NORM / PEAK</span>
                    {activeCustomIr.diagnostics.l1Norm.toFixed(3)} / {activeCustomIr.diagnostics.peakAbs.toFixed(3)}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* FCM Capture Bank Panel (ID 33) */}
          {meta.id === FROST_FCM_ID && (
            <div className="bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#202020]">
                    Frost Capture Model (FCM — 400-Byte SnapTone-Class Approximation)
                  </h3>
                  <p className="text-[11px] text-[#5C5952] mt-0.5">
                    Slot 0 defaults to Frost&apos;s MIT-licensed built-in capture. Upload local 400-byte <code>.fcm</code> captures (converted from <code>.nam</code> via Frost Studio / <code>web/converter</code>); raw neural <code>.nam</code> graphs are not run natively inside Frost DSP.
                  </p>
                </div>
                <div>
                  <input
                    ref={fcmInputRef}
                    type="file"
                    accept=".fcm"
                    className="hidden"
                    onChange={(e) => {
                      handleFcmFile(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => fcmInputRef.current?.click()}
                    className="px-3 py-1.5 text-xs font-mono uppercase bg-[#252525] hover:bg-[#333333] text-[#F0EEE8] border border-[#E88432] rounded-[2px] flex items-center gap-1.5"
                  >
                    <Upload className="w-3.5 h-3.5 text-[#E88432]" />
                    Import .FCM (400 B)
                  </button>
                </div>
              </div>

              {uploadError && (
                <div className="p-2 text-xs font-mono bg-[#D93829]/10 border border-[#D93829] text-[#9B2318] rounded-[2px]">
                  {uploadError}
                </div>
              )}

              <div className="space-y-1">
                {customFcms.length === 0 ? (
                  <div className="text-xs font-mono text-[#5C5952] bg-[#F2F0E9] border border-[#CFCAC0] px-2.5 py-2 rounded-[2px]">
                    Using built-in MIT default capture (<code>frost_fcm_default_model</code>). Import <code>.fcm</code> files to populate bank slots 0–63.
                  </div>
                ) : (
                  customFcms.map((fcm, idx) => (
                    <div
                      key={fcm.id}
                      className="flex items-center justify-between bg-[#F2F0E9] border border-[#CFCAC0] px-2.5 py-1.5 rounded-[2px] text-xs font-mono"
                    >
                      <button
                        type="button"
                        onClick={() => onParamChange(selectedSlot, 0, idx)}
                        className="text-left flex-1 truncate"
                      >
                        <span className="text-[#E88432] mr-2">#{idx}</span>
                        <span className="font-semibold">{fcm.modelName}</span>
                        <span className="text-[#5C5952] ml-2 text-[10px]">
                          SOS {fcm.nPre}/{fcm.nMid}/{fcm.nPost} · CRC 0x{fcm.crc32.toString(16)}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteFcm(fcm.id)}
                        className="text-[#8A867C] hover:text-[#D93829] p-0.5"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </main>
  );
};
