import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AudioSafetyConfig,
  ChainSlotState,
  CompareMode,
  CustomFcmAsset,
  CustomIrAsset,
  EngineRigState,
  FrostCatalog,
  GeneratorConfig,
  LiveInputConfig,
  PresetRecord,
  SourceMode,
  TelemetryData,
} from './types/frost';
import { FROST_EMPTY, FROST_IR_ID } from './types/frost';
import { FrostAudioEngine, type EngineReadyInfo, type PlayerState } from './audio/audioEngine';
import {
  createEmptyRig,
  defaultParamsForEffect,
  frostDb,
  loadFactoryPresets,
} from './presets/db';
import { convertAudioFileToFrostIr, parseFcmFile } from './audio/irConverter';
import { renderOfflineThroughFrostWasm } from './engine/wasmOffline';
import { triggerDownload, type WavBitDepth } from './audio/wavEncoder';
import { checkSlotAdmission } from './engine/chainUtils';
import { SignalChainBar } from './components/SignalChainBar';
import { EffectLibraryPanel } from './components/EffectLibraryPanel';
import { EffectEditorPanel } from './components/EffectEditorPanel';
import { SpectrumMeterPanel } from './components/SpectrumMeterPanel';
import { SourceAndLabBar } from './components/SourceAndLabBar';
import { PresetModal } from './components/PresetModal';
import {
  FolderOpen,
  Power,
  Save,
  Shield,
  ShieldOff,
  Volume2,
  VolumeX,
} from 'lucide-react';

function cloneRig(r: EngineRigState): EngineRigState {
  return {
    ...r,
    order: [...r.order],
    globalEq: { ...r.globalEq },
    slots: r.slots.map((s) => ({ ...s, params: [...s.params] })),
  };
}

export const App: React.FC = () => {
  const engineRef = useRef<FrostAudioEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new FrostAudioEngine();
  }
  const engine = engineRef.current;

  const [catalog, setCatalog] = useState<FrostCatalog | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  // Dual independent rigs (A and B)
  const [rigA, setRigA] = useState<EngineRigState>(() => createEmptyRig());
  const [rigB, setRigB] = useState<EngineRigState>(() => createEmptyRig());
  const [compareMode, setCompareMode] = useState<CompareMode>('A');
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [clipboardSlot, setClipboardSlot] = useState<ChainSlotState | null>(null);

  // Presets & Custom Assets (IndexedDB)
  const [presets, setPresets] = useState<PresetRecord[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [customIrs, setCustomIrs] = useState<CustomIrAsset[]>([]);
  const [customFcms, setCustomFcms] = useState<CustomFcmAsset[]>([]);

  // Engine runtime state
  const [audioStatus, setAudioStatus] = useState<'idle' | 'starting' | 'running' | 'suspended' | 'error'>('idle');
  const [readyInfo, setReadyInfo] = useState<EngineReadyInfo | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [tunerEnabled, setTunerEnabled] = useState(false);

  // Safety & monitoring controls (conservative initial master gain = 0.5 / -6 dB)
  const [safety, setSafety] = useState<AudioSafetyConfig>({
    masterGain: 0.5,
    muted: false,
    limiterEnabled: true,
  });

  // Sources & Lab tools
  const [sourceMode, setSourceMode] = useState<SourceMode>('player');
  const [playerState, setPlayerState] = useState<PlayerState>(engine.playerState);
  const [liveDevices, setLiveDevices] = useState<MediaDeviceInfo[]>([]);
  const [liveActive, setLiveActive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveConfig, setLiveConfig] = useState<LiveInputConfig>({
    deviceId: '',
    channelMode: 'mono-l',
    gain: 1.0,
  });
  const [genConfig, setGenConfig] = useState<GeneratorConfig>({
    waveform: 'multitone',
    freq: 440,
    amp: 0.25,
  });

  const [levelMatchGain, setLevelMatchGain] = useState(1.0);
  const [recording, setRecording] = useState(false);
  const [renderingOffline, setRenderingOffline] = useState(false);
  const [offlineProgress, setOfflineProgress] = useState(0);
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const tapTimesRef = useRef<number[]>([]);

  const activeEngineKey: 'A' | 'B' = compareMode === 'B' ? 'B' : 'A';
  const activeRig = activeEngineKey === 'B' ? rigB : rigA;
  const setActiveRig = activeEngineKey === 'B' ? setRigB : setRigA;

  const customIrMap = useMemo(() => {
    const m = new Map<string, CustomIrAsset>();
    customIrs.forEach((ir) => m.set(ir.id, ir));
    return m;
  }, [customIrs]);

  const showToast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    setToast({ text, kind });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  // Boot: load catalog.json, factory presets, IndexedDB state, and preload frost_dsp.wasm
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const catRes = await fetch('./catalog.json');
        if (!catRes.ok) throw new Error(`Failed to load catalog.json (${catRes.status})`);
        const cat: FrostCatalog = await catRes.json();
        if (cancelled) return;
        setCatalog(cat);

        // Preload WASM binary in background so Start Audio is instant
        engine.preloadWasm().catch(() => {});

        const [factoryList, userList, irList, fcmList, lastSession] = await Promise.all([
          loadFactoryPresets(cat),
          frostDb.getPresets().catch(() => []),
          frostDb.getIrs().catch(() => []),
          frostDb.getFcms().catch(() => []),
          frostDb.getSession().catch(() => null),
        ]);
        if (cancelled) return;

        const mergedPresets = [...factoryList, ...userList];
        setPresets(mergedPresets);
        setCustomIrs(irList);
        setCustomFcms(fcmList);

        if (lastSession?.rigA) {
          setRigA(lastSession.rigA);
          setRigB(lastSession.rigB || cloneRig(lastSession.rigA));
          setSelectedSlot(lastSession.selectedSlot ?? 0);
          setActivePresetId(lastSession.activePresetId ?? null);
          if (lastSession.safety) setSafety(lastSession.safety);
        } else if (factoryList.length > 0) {
          // Load first factory preset into A and a contrasting preset into B
          const first = factoryList[0];
          const second = factoryList[Math.min(2, factoryList.length - 1)] || first;
          setRigA(cloneRig(first.rig));
          setRigB(cloneRig(second.rig));
          setActivePresetId(first.id);
        } else {
          // Fallback: US-DLX + Cabinet IR + Spring Reverb
          const r = createEmptyRig();
          r.slots[0] = { effectId: 45, enabled: true, params: defaultParamsForEffect(cat, 45) };
          r.slots[1] = { effectId: 3, enabled: true, params: defaultParamsForEffect(cat, 3), irAssetId: 'diagnostic' };
          r.slots[2] = { effectId: 20, enabled: true, params: defaultParamsForEffect(cat, 20) };
          setRigA(r);
          setRigB(cloneRig(r));
        }

        // Preload clean synthetic DI guitar riff in Audio Player so user can press Play immediately
        engine.loadSyntheticDiRiff();
      } catch (err) {
        if (!cancelled) setBootError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [engine]);

  // Wire engine callbacks
  useEffect(() => {
    engine.onTelemetry = (t) => setTelemetry(t);
    engine.onStatusChange = (st, msg) => {
      setAudioStatus(st);
      if (st === 'error' && msg) showToast(`Audio Engine Error: ${msg}`, 'error');
    };
    engine.onPlayerUpdate = (ps) => setPlayerState(ps);
    engine.onEngineError = (eng, code) => {
      showToast(`Frost Engine ${eng} rejected operation (code ${code})`, 'error');
    };
  }, [engine, showToast]);

  // Auto-save last session state to IndexedDB (debounced)
  useEffect(() => {
    if (!catalog) return;
    const t = window.setTimeout(() => {
      frostDb
        .saveSession({
          id: 'last',
          rigA,
          rigB,
          selectedSlot,
          activePresetId,
          safety,
          updatedAt: Date.now(),
        })
        .catch(() => {});
    }, 800);
    return () => window.clearTimeout(t);
  }, [catalog, rigA, rigB, selectedSlot, activePresetId, safety]);

  // Start / Resume Audio Engine (user gesture required)
  const ensureAudioRunning = useCallback(async () => {
    if (audioStatus === 'running') return true;
    try {
      const info = await engine.start(rigA, rigB, customIrMap, customFcms, safety, sourceMode, genConfig);
      setReadyInfo(info);
      showToast(
        info.resampled
          ? `Frost WASM active (${info.hostSampleRate} Hz → 44.1 kHz resampled)`
          : `Frost WASM active at native 44,100 Hz (1:1)`
      );
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
      return false;
    }
  }, [audioStatus, engine, rigA, rigB, customIrMap, customFcms, safety, sourceMode, genConfig, showToast]);

  const toggleAudioEngine = async () => {
    if (audioStatus === 'running') {
      engine.pausePlayer();
      engine.disableLiveInput();
      setLiveActive(false);
      await engine.suspend();
    } else {
      await ensureAudioRunning();
    }
  };

  /* ---- Chain & Slot Mutations ---- */

  const handleAssignEffect = useCallback(
    (slotIdx: number, effectId: number) => {
      if (!catalog) return;
      const admit = checkSlotAdmission(activeRig, slotIdx, effectId, catalog);
      if (!admit.allowed) {
        showToast(admit.reason || 'Hardware workspace limit reached', 'error');
        return;
      }
      const newParams = effectId === FROST_EMPTY ? [] : defaultParamsForEffect(catalog, effectId);
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        next.slots[slotIdx] = {
          effectId,
          enabled: effectId !== FROST_EMPTY,
          params: newParams,
          irAssetId: effectId === FROST_IR_ID ? 'diagnostic' : undefined,
        };
        return next;
      });
      engine.setSlotEffect(activeEngineKey, slotIdx, effectId);
      if (effectId !== FROST_EMPTY) {
        engine.setSlotEnabled(activeEngineKey, slotIdx, true);
        newParams.forEach((v, pi) => engine.setControl(activeEngineKey, slotIdx, pi, v));
      }
    },
    [catalog, activeRig, setActiveRig, activeEngineKey, engine, showToast]
  );

  const handleToggleSlotEnabled = useCallback(
    (slotIdx: number) => {
      const nextEn = !activeRig.slots[slotIdx].enabled;
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        next.slots[slotIdx].enabled = nextEn;
        return next;
      });
      engine.setSlotEnabled(activeEngineKey, slotIdx, nextEn);
    },
    [activeRig, setActiveRig, activeEngineKey, engine]
  );

  const handleReorderSlot = useCallback(
    (fromPos: number, toPos: number) => {
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        const [moved] = next.order.splice(fromPos, 1);
        next.order.splice(toPos, 0, moved);
        return next;
      });
      engine.moveSlot(activeEngineKey, fromPos, toPos);
    },
    [setActiveRig, activeEngineKey, engine]
  );

  const handleParamChange = useCallback(
    (slotIdx: number, paramIdx: number, intValue: number) => {
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        next.slots[slotIdx].params[paramIdx] = intValue;
        return next;
      });
      engine.setControl(activeEngineKey, slotIdx, paramIdx, intValue);
    },
    [setActiveRig, activeEngineKey, engine]
  );

  const handleResetSlot = useCallback(
    (slotIdx: number) => {
      if (!catalog) return;
      const effId = activeRig.slots[slotIdx].effectId;
      if (effId === FROST_EMPTY) return;
      const defaults = defaultParamsForEffect(catalog, effId);
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        next.slots[slotIdx].params = defaults;
        return next;
      });
      defaults.forEach((v, pi) => engine.setControl(activeEngineKey, slotIdx, pi, v));
    },
    [catalog, activeRig, setActiveRig, activeEngineKey, engine]
  );

  const handleCopySlot = useCallback(
    (slotIdx: number) => {
      const s = activeRig.slots[slotIdx];
      setClipboardSlot({ ...s, params: [...s.params] });
      showToast(`Copied Slot ${activeRig.order.indexOf(slotIdx) + 1}`);
    },
    [activeRig, showToast]
  );

  const handlePasteSlot = useCallback(
    (slotIdx: number) => {
      if (!catalog || !clipboardSlot) return;
      const admit = checkSlotAdmission(activeRig, slotIdx, clipboardSlot.effectId, catalog);
      if (!admit.allowed) {
        showToast(admit.reason || 'Cannot paste: workspace limit reached', 'error');
        return;
      }
      setActiveRig((prev) => {
        const next = cloneRig(prev);
        next.slots[slotIdx] = { ...clipboardSlot, params: [...clipboardSlot.params] };
        return next;
      });
      engine.setSlotEffect(activeEngineKey, slotIdx, clipboardSlot.effectId);
      engine.setSlotEnabled(activeEngineKey, slotIdx, clipboardSlot.enabled);
      clipboardSlot.params.forEach((v, pi) => engine.setControl(activeEngineKey, slotIdx, pi, v));
    },
    [catalog, clipboardSlot, activeRig, setActiveRig, activeEngineKey, engine, showToast]
  );

  const handleGlobalChange = useCallback(
    (patch: Partial<EngineRigState>) => {
      setActiveRig((prev) => ({ ...prev, ...patch }));
      engine.setGlobal(activeEngineKey, {
        inputGainDb: patch.inputGainDb,
        outputGainDb: patch.outputGainDb,
        bpm: patch.bpm,
        bypass: patch.globalBypass,
        stereoOutput: patch.stereoOutput,
        irBypass: patch.irBypass,
        globalEq: patch.globalEq,
      });
    },
    [setActiveRig, activeEngineKey, engine]
  );

  /* ---- IR & FCM Asset Handlers ---- */

  const handleUploadIr = async (file: File, slotIdx: number) => {
    const asset = await convertAudioFileToFrostIr(file, engine.ctx || undefined);
    await frostDb.saveIr(asset);
    setCustomIrs((prev) => [asset, ...prev]);
    setActiveRig((prev) => {
      const next = cloneRig(prev);
      next.slots[slotIdx].irAssetId = asset.id;
      return next;
    });
    engine.loadIrTaps(activeEngineKey, slotIdx, new Float32Array(asset.taps));
    showToast(
      `Loaded IR "${asset.name}" (${asset.diagnostics.keptTaps} taps${asset.diagnostics.resampled ? ', resampled → 44.1k' : ''})`
    );
  };

  const handleSelectIr = (slotIdx: number, irId: string) => {
    setActiveRig((prev) => {
      const next = cloneRig(prev);
      next.slots[slotIdx].irAssetId = irId;
      return next;
    });
    if (irId === 'identity') {
      engine.loadDiagnosticIr(activeEngineKey, slotIdx, 1);
    } else if (irId === 'diagnostic') {
      engine.loadDiagnosticIr(activeEngineKey, slotIdx, 512);
    } else {
      const asset = customIrMap.get(irId);
      if (asset) engine.loadIrTaps(activeEngineKey, slotIdx, new Float32Array(asset.taps));
    }
  };

  const handleDeleteIr = async (irId: string) => {
    await frostDb.deleteIr(irId);
    setCustomIrs((prev) => prev.filter((x) => x.id !== irId));
  };

  const handleUploadFcm = async (file: File) => {
    const asset = await parseFcmFile(file);
    await frostDb.saveFcm(asset);
    const nextList = [...customFcms, asset];
    setCustomFcms(nextList);
    engine.syncFcmBank('A', nextList);
    engine.syncFcmBank('B', nextList);
    showToast(`Loaded FCM capture "${asset.modelName}" into bank slot #${nextList.length - 1}`);
  };

  const handleDeleteFcm = async (fcmId: string) => {
    await frostDb.deleteFcm(fcmId);
    const nextList = customFcms.filter((x) => x.id !== fcmId);
    setCustomFcms(nextList);
    engine.syncFcmBank('A', nextList);
    engine.syncFcmBank('B', nextList);
  };

  /* ---- Presets ---- */

  const handleLoadPreset = (p: PresetRecord) => {
    const cloned = cloneRig(p.rig);
    setActiveRig(cloned);
    setActivePresetId(p.id);
    engine.applyRigSnapshot(activeEngineKey, cloned, customIrMap, false);
    showToast(`Loaded preset "${p.name}" into Engine ${activeEngineKey}`);
  };

  const handleSaveAsPreset = async (name: string, category: string) => {
    if (!catalog) return;
    const rec: PresetRecord = {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      formatVersion: 1,
      dspRevision: catalog.firmwareVersion,
      name,
      category,
      favorite: false,
      factory: false,
      updatedAt: Date.now(),
      rig: cloneRig(activeRig),
    };
    await frostDb.savePreset(rec);
    setPresets((prev) => [...prev, rec]);
    setActivePresetId(rec.id);
    showToast(`Saved preset "${name}"`);
  };

  const handleQuickSave = async () => {
    const existing = presets.find((p) => p.id === activePresetId && !p.factory);
    if (!existing) {
      setPresetModalOpen(true);
      return;
    }
    const updated: PresetRecord = { ...existing, rig: cloneRig(activeRig), updatedAt: Date.now() };
    await frostDb.savePreset(updated);
    setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    showToast(`Updated "${updated.name}"`);
  };

  const handleDuplicatePreset = async (p: PresetRecord) => {
    const copy: PresetRecord = {
      ...p,
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${p.name} (Copy)`,
      factory: false,
      updatedAt: Date.now(),
      rig: cloneRig(p.rig),
    };
    await frostDb.savePreset(copy);
    setPresets((prev) => [...prev, copy]);
  };

  const handleDeletePreset = async (id: string) => {
    await frostDb.deletePreset(id);
    setPresets((prev) => prev.filter((p) => p.id !== id));
    if (activePresetId === id) setActivePresetId(null);
  };

  const handleToggleFavorite = async (p: PresetRecord) => {
    const updated = { ...p, favorite: !p.favorite };
    setPresets((prev) => prev.map((x) => (x.id === p.id ? updated : x)));
    if (!p.factory) await frostDb.savePreset(updated);
  };

  const handleImportPreset = async (p: PresetRecord) => {
    await frostDb.savePreset(p);
    setPresets((prev) => [...prev, p]);
    handleLoadPreset(p);
  };

  /* ---- Tap Tempo, Sources, Evaluation Lab, Offline Render ---- */

  const handleTapTempo = () => {
    const now = performance.now();
    const taps = tapTimesRef.current.filter((t) => now - t < 2500);
    taps.push(now);
    tapTimesRef.current = taps.slice(-5);
    if (taps.length >= 2) {
      let sum = 0;
      for (let i = 1; i < taps.length; i++) sum += taps[i] - taps[i - 1];
      const avgMs = sum / (taps.length - 1);
      const bpm = Math.max(30, Math.min(300, Math.round(60000 / avgMs)));
      handleGlobalChange({ bpm });
    }
  };

  const handleSourceModeChange = (mode: SourceMode) => {
    setSourceMode(mode);
    engine.setSourceMode(mode);
    if (mode !== 'live' && liveActive) {
      engine.disableLiveInput();
      setLiveActive(false);
    }
    if (mode !== 'player' && playerState.playing) {
      engine.pausePlayer();
    }
  };

  const handleToggleLive = async () => {
    setLiveError(null);
    if (liveActive) {
      engine.disableLiveInput();
      setLiveActive(false);
      return;
    }
    const ok = await ensureAudioRunning();
    if (!ok) return;
    try {
      const actual = await engine.enableLiveInput(liveConfig);
      setLiveConfig((prev) => ({ ...prev, actualSettings: actual }));
      setLiveActive(true);
      setSourceMode('live');
      const devs = await engine.listInputDevices();
      setLiveDevices(devs);
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePlayPlayer = async () => {
    const ok = await ensureAudioRunning();
    if (ok) engine.playPlayer();
  };

  const handleAutoLevelMatch = () => {
    if (!telemetry || telemetry.wetRms < 1e-4 || telemetry.dryRms < 1e-4) {
      showToast('Play audio first so RMS level match can measure dry vs wet level.', 'error');
      return;
    }
    const ratio = Math.max(0.25, Math.min(4.0, telemetry.dryRms / telemetry.wetRms));
    setLevelMatchGain(ratio);
    engine.setLevelMatch(ratio);
    const db = 20 * Math.log10(ratio);
    showToast(`RMS Level Match applied: ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`);
  };

  const handleToggleRecord = async () => {
    if (!recording) {
      const ok = await ensureAudioRunning();
      if (!ok) return;
      engine.startRecording();
      setRecording(true);
    } else {
      setRecording(false);
      const blob = await engine.stopRecording();
      if (blob) {
        triggerDownload(blob, `frost-lab-live-${Date.now()}.wav`);
        showToast('Exported 24-bit stereo live recording WAV');
      }
    }
  };

  const handleOfflineRender = async (tailSec: number, bitDepth: WavBitDepth) => {
    setRenderingOffline(true);
    setOfflineProgress(0);
    try {
      const wasmBytes = await engine.preloadWasm();
      const buf = engine.getPlayerBuffer();
      let inL: Float32Array;
      let inR: Float32Array;
      let sr: number;
      if (buf) {
        inL = buf.getChannelData(0);
        inR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : inL;
        sr = buf.sampleRate;
      } else {
        // Fallback: 3-second 44.1 kHz multitone reference signal
        sr = 44100;
        const n = sr * 3;
        inL = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const t = i / sr;
          inL[i] =
            0.12 * Math.sin(2 * Math.PI * 110 * t) +
            0.09 * Math.sin(2 * Math.PI * 220 * t) +
            0.08 * Math.sin(2 * Math.PI * 329.63 * t);
        }
        inR = inL;
      }

      const res = await renderOfflineThroughFrostWasm({
        wasmBytes,
        rig: activeRig,
        inputL: inL,
        inputR: inR,
        inputSampleRate: sr,
        tailSeconds: tailSec,
        bitDepth,
        customIrs: customIrMap,
        customFcms,
        onProgress: setOfflineProgress,
      });

      const presetName = presets.find((p) => p.id === activePresetId)?.name || `engine-${activeEngineKey}`;
      const safeName = presetName.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
      triggerDownload(res.wavBlob, `frost-offline-${safeName}-${bitDepth}bit.wav`);
      showToast(
        `Offline render done in ${res.renderMs.toFixed(0)} ms (${(res.totalFrames / 44100).toFixed(1)}s @ 44.1k, peak ${(
          20 * Math.log10(Math.max(1e-5, res.peakAbs))
        ).toFixed(1)} dBFS, 0 limiter)`
      );
    } catch (err) {
      showToast(`Offline render failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRenderingOffline(false);
    }
  };

  if (bootError) {
    return (
      <div className="h-screen bg-[#F2F0E9] text-[#202020] flex items-center justify-center p-6">
        <div className="max-w-lg bg-[#252525] text-[#F0EEE8] border border-[#D93829] p-5 rounded-sm font-mono text-xs">
          <div className="text-[#D93829] font-bold uppercase mb-2">Frost DSP Lab Initialization Error</div>
          <p>{bootError}</p>
        </div>
      </div>
    );
  }

  if (!catalog) {
    return (
      <div className="h-screen bg-[#252525] text-[#F0EEE8] flex items-center justify-center font-mono text-xs uppercase tracking-widest">
        Loading Frost DSP Core Catalog &amp; WebAssembly Module...
      </div>
    );
  }

  const activeSlotCount = activeRig.slots.filter((s) => s.effectId !== FROST_EMPTY && s.enabled).length;
  const hostLoadPct =
    telemetry && telemetry.quantumBudgetMs > 0
      ? Math.min(999, (telemetry.avgProcessMs / telemetry.quantumBudgetMs) * 100)
      : 0;
  const levelMatchDb = 20 * Math.log10(Math.max(0.01, levelMatchGain));

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#F2F0E9] text-[#202020]">
      {/* TOP WORKSTATION BAR */}
      <header className="h-12 shrink-0 bg-[#1D1D1D] text-[#F0EEE8] border-b border-[#3A3A3A] px-3 flex items-center justify-between gap-3">
        {/* Brand & Engine Status */}
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-2.5 h-6 bg-[#E88432] rounded-[1px]" />
            <div className="leading-none">
              <div className="text-xs font-bold tracking-[0.12em] uppercase text-[#F0EEE8]">
                FROST DSP LAB
              </div>
              <div className="text-[9px] font-mono text-[#A39F96] tracking-wider">
                C99 WASM · v{catalog.firmwareVersion}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={toggleAudioEngine}
            className={`px-3 py-1.5 text-[11px] font-mono font-semibold uppercase rounded-[2px] border flex items-center gap-1.5 shrink-0 transition-colors ${
              audioStatus === 'running'
                ? 'bg-[#213B2B] text-[#8CE6B0] border-[#38A169]'
                : audioStatus === 'starting'
                  ? 'bg-[#333333] text-[#E88432] border-[#E88432]'
                  : 'bg-[#E88432] hover:bg-[#D47323] text-[#191919] border-[#E88432]'
            }`}
          >
            <Power className="w-3.5 h-3.5" />
            {audioStatus === 'running'
              ? 'DSP Running'
              : audioStatus === 'starting'
                ? 'Starting...'
                : 'Start Audio'}
          </button>

          {/* Preset Selector */}
          <div className="hidden md:flex items-center gap-1">
            <select
              value={activePresetId || ''}
              onChange={(e) => {
                const found = presets.find((p) => p.id === e.target.value);
                if (found) handleLoadPreset(found);
              }}
              className="bg-[#2B2B2B] text-[#F0EEE8] text-xs font-mono px-2 py-1 rounded-[2px] border border-[#444444] max-w-[200px]"
            >
              <option value="" disabled>
                Select Preset...
              </option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.factory ? '[F] ' : '[U] '}
                  {p.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleQuickSave}
              className="p-1.5 bg-[#2B2B2B] hover:bg-[#3A3A3A] border border-[#444444] rounded-[2px]"
              title="Save preset"
            >
              <Save className="w-3.5 h-3.5 text-[#E88432]" />
            </button>
            <button
              type="button"
              onClick={() => setPresetModalOpen(true)}
              className="px-2 py-1 text-[10px] font-mono uppercase bg-[#2B2B2B] hover:bg-[#3A3A3A] border border-[#444444] rounded-[2px] flex items-center gap-1"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#E88432]" /> Bank
            </button>
          </div>
        </div>

        {/* Center/Right: BPM, Sample Rate, Load, Safety & Master Volume */}
        <div className="flex items-center gap-3 shrink-0">
          {/* BPM + Tap */}
          <div className="hidden lg:flex items-center gap-1 text-[11px] font-mono">
            <span className="text-[#A39F96]">BPM</span>
            <input
              type="number"
              min={30}
              max={300}
              value={activeRig.bpm}
              onChange={(e) =>
                handleGlobalChange({ bpm: Math.max(30, Math.min(300, parseInt(e.target.value, 10) || 120)) })
              }
              className="w-12 bg-[#2B2B2B] text-[#F0EEE8] text-center px-1 py-0.5 rounded-[2px] border border-[#444444] tabular-nums"
            />
            <button
              type="button"
              onClick={handleTapTempo}
              className="px-1.5 py-0.5 text-[10px] uppercase bg-[#2B2B2B] hover:bg-[#3A3A3A] border border-[#444444] rounded-[2px]"
            >
              Tap
            </button>
          </div>

          {/* Sample Rate & Measured Host Load */}
          <div className="hidden sm:flex items-center gap-2 text-[10px] font-mono tabular-nums text-[#A39F96] border-l border-[#3A3A3A] pl-3">
            <span>
              {readyInfo
                ? readyInfo.resampled
                  ? `${(readyInfo.hostSampleRate / 1000).toFixed(1)}k→44.1k`
                  : '44.1 kHz'
                : '44.1 kHz'}
            </span>
            <span>·</span>
            <span className={hostLoadPct > 70 ? 'text-[#D93829]' : 'text-[#F0EEE8]'}>
              DSP {audioStatus === 'running' ? `${hostLoadPct.toFixed(1)}%` : '--'}
            </span>
          </div>

          {/* Monitoring Safety Limiter (strictly external to Frost DSP) */}
          <button
            type="button"
            onClick={() => {
              const next = { ...safety, limiterEnabled: !safety.limiterEnabled };
              setSafety(next);
              engine.setSafety(next);
            }}
            title="Monitoring safety soft-limiter (external to Frost DSP; never applied to offline reference renders)"
            className={`px-2 py-1 text-[10px] font-mono uppercase rounded-[2px] border flex items-center gap-1 ${
              safety.limiterEnabled
                ? 'bg-[#2B2B2B] text-[#38A169] border-[#38A169]/60'
                : 'bg-[#2B2B2B] text-[#A39F96] border-[#444444]'
            }`}
          >
            {safety.limiterEnabled ? <Shield className="w-3 h-3" /> : <ShieldOff className="w-3 h-3" />}
            <span className="hidden md:inline">Lim</span>
          </button>

          {/* Master Mute & Volume */}
          <div className="flex items-center gap-1.5 border-l border-[#3A3A3A] pl-3">
            <button
              type="button"
              onClick={() => {
                const next = { ...safety, muted: !safety.muted };
                setSafety(next);
                engine.setSafety(next);
              }}
              className={`p-1.5 rounded-[2px] border ${
                safety.muted
                  ? 'bg-[#D93829] text-white border-[#FF6B5B]'
                  : 'bg-[#2B2B2B] text-[#F0EEE8] border-[#444444]'
              }`}
              title={safety.muted ? 'Unmute Master' : 'Mute Master'}
            >
              {safety.muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
            </button>
            <input
              type="range"
              min={0}
              max={1.25}
              step={0.01}
              value={safety.masterGain}
              onChange={(e) => {
                const next = { ...safety, masterGain: parseFloat(e.target.value) };
                setSafety(next);
                engine.setSafety(next);
              }}
              className="w-20 frost-slider"
              title={`Master Monitoring Gain: ${(20 * Math.log10(Math.max(1e-4, safety.masterGain))).toFixed(1)} dB`}
            />
            <span className="text-[10px] font-mono text-[#A39F96] tabular-nums w-9 text-right">
              {Math.round(safety.masterGain * 100)}%
            </span>
          </div>
        </div>
      </header>

      {/* SIGNAL CHAIN BAR (Always Visible) */}
      <SignalChainBar
        rig={activeRig}
        catalog={catalog}
        selectedSlot={selectedSlot}
        onSelectSlot={setSelectedSlot}
        onToggleSlotEnabled={handleToggleSlotEnabled}
        onReorderSlot={handleReorderSlot}
        onClearSlot={(idx) => handleAssignEffect(idx, FROST_EMPTY)}
        onResetSlot={handleResetSlot}
        onCopySlot={handleCopySlot}
        onPasteSlot={handlePasteSlot}
        hasClipboard={clipboardSlot !== null}
        onToggleGlobalBypass={() => handleGlobalChange({ globalBypass: !activeRig.globalBypass })}
        activeEngineLabel={activeEngineKey}
      />

      {/* MAIN 3-COLUMN WORKBENCH */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <EffectLibraryPanel
          catalog={catalog}
          rig={activeRig}
          selectedSlot={selectedSlot}
          onAssignEffect={handleAssignEffect}
        />

        <EffectEditorPanel
          catalog={catalog}
          rig={activeRig}
          selectedSlot={selectedSlot}
          onParamChange={handleParamChange}
          onResetSlot={handleResetSlot}
          onToggleSlotEnabled={handleToggleSlotEnabled}
          customIrs={customIrs}
          onUploadIr={handleUploadIr}
          onSelectIr={handleSelectIr}
          onDeleteIr={handleDeleteIr}
          customFcms={customFcms}
          onUploadFcm={handleUploadFcm}
          onDeleteFcm={handleDeleteFcm}
          onGlobalChange={handleGlobalChange}
        />

        <SpectrumMeterPanel
          telemetry={telemetry}
          readyInfo={readyInfo}
          getSpectrumData={(dest) => engine.getSpectrumData(dest)}
          onClearClips={() => engine.clearClips()}
          tunerEnabled={tunerEnabled}
          onToggleTuner={() => {
            const next = !tunerEnabled;
            setTunerEnabled(next);
            engine.setGlobal(activeEngineKey, { tunerEnabled: next });
          }}
          activeSlotCount={activeSlotCount}
          engineRunning={audioStatus === 'running'}
        />
      </div>

      {/* BOTTOM AUDIO SOURCES & MUSICAL EVALUATION LAB */}
      <SourceAndLabBar
        engineRunning={audioStatus === 'running'}
        sourceMode={sourceMode}
        onSourceModeChange={handleSourceModeChange}
        liveDevices={liveDevices}
        liveConfig={liveConfig}
        liveActive={liveActive}
        liveError={liveError}
        onRefreshDevices={async () => setLiveDevices(await engine.listInputDevices())}
        onToggleLive={handleToggleLive}
        onUpdateLiveConfig={(patch) => {
          const next = { ...liveConfig, ...patch };
          setLiveConfig(next);
          if (liveActive) engine.updateLiveConfig(next.channelMode, next.gain);
        }}
        playerState={playerState}
        onUploadAudioFile={async (file) => {
          try {
            await engine.loadAudioFile(file);
            showToast(`Loaded audio file "${file.name}"`);
          } catch (err) {
            showToast(`Audio decode failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
          }
        }}
        onLoadSyntheticDi={() => {
          engine.loadSyntheticDiRiff();
          showToast('Loaded synthetic dry guitar DI test loop (44.1 kHz)');
        }}
        onPlayPlayer={handlePlayPlayer}
        onPausePlayer={() => engine.pausePlayer()}
        onStopPlayer={() => engine.stopPlayer()}
        onSeekPlayer={(norm) => engine.seekPlayer(norm)}
        onLoopChange={(loop, s, e) => engine.setPlayerLoop(loop, s, e)}
        onPlayerLevelChange={(lvl) => engine.setPlayerLevel(lvl)}
        genConfig={genConfig}
        onGenChange={async (patch) => {
          const next = { ...genConfig, ...patch };
          setGenConfig(next);
          engine.setGenerator({ ...next, triggerImpulse: patch.triggerImpulse });
          if (sourceMode !== 'generator') {
            setSourceMode('generator');
            engine.setSourceMode('generator');
          }
        }}
        compareMode={compareMode}
        onCompareModeChange={(mode) => {
          setCompareMode(mode);
          engine.setCompareMode(mode);
        }}
        onCopyAtoB={() => {
          const copy = cloneRig(rigA);
          setRigB(copy);
          engine.applyRigSnapshot('B', copy, customIrMap, false);
          showToast('Copied Engine A chain to Engine B');
        }}
        onCopyBtoA={() => {
          const copy = cloneRig(rigB);
          setRigA(copy);
          engine.applyRigSnapshot('A', copy, customIrMap, false);
          showToast('Copied Engine B chain to Engine A');
        }}
        levelMatchDb={levelMatchDb}
        onAutoLevelMatch={handleAutoLevelMatch}
        onResetLevelMatch={() => {
          setLevelMatchGain(1.0);
          engine.setLevelMatch(1.0);
        }}
        recording={recording}
        onToggleRecord={handleToggleRecord}
        renderingOffline={renderingOffline}
        offlineProgress={offlineProgress}
        onOfflineRender={handleOfflineRender}
      />

      {/* PRESET MODAL */}
      <PresetModal
        open={presetModalOpen}
        onClose={() => setPresetModalOpen(false)}
        presets={presets}
        activePresetId={activePresetId}
        catalog={catalog}
        onLoadPreset={handleLoadPreset}
        onSaveAsPreset={handleSaveAsPreset}
        onDuplicatePreset={handleDuplicatePreset}
        onDeletePreset={handleDeletePreset}
        onToggleFavorite={handleToggleFavorite}
        onImportPreset={handleImportPreset}
      />

      {/* DISCRETE BENCHTOP STATUS TOAST */}
      {toast && (
        <div
          className={`fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-3.5 py-2 rounded-[2px] border font-mono text-xs shadow-lg ${
            toast.kind === 'error'
              ? 'bg-[#3B1814] text-[#FFB8B0] border-[#D93829]'
              : 'bg-[#1D1D1D] text-[#F0EEE8] border-[#E88432]'
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};

export default App;
