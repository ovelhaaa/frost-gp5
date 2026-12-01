/**
 * Frost DSP Lab — Technically Grounded Effect Visualizer
 *
 * Strictly distinguishes:
 *  - [MEASURED FIR DFT] for Cabinet IR (computed from the real loaded tap array)
 *  - [PARAMETER MODEL] for EQ, Dynamics, Drive/Amp transfer, Delay taps, and Mod LFO
 */
import React, { useEffect, useRef } from 'react';
import type { ChainSlotState, CustomIrAsset, FrostEffectMeta } from '../types/frost';
import { computeIrMagnitudeDb } from '../audio/irConverter';

interface EffectVisualizerProps {
  meta: FrostEffectMeta;
  slot: ChainSlotState;
  irAsset?: CustomIrAsset;
}

export const EffectVisualizer: React.FC<EffectVisualizerProps> = ({ meta, slot, irAsset }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const mode = (() => {
    if (meta.id === 3) return 'ir';
    if ([2, 31, 37, 38, 40, 59].includes(meta.id)) return 'eq';
    if ([1, 29, 30, 32, 35, 36].includes(meta.id)) return 'dynamics';
    if (meta.workspace === 'delay') return 'delay';
    if (meta.workspace === 'mod' && meta.id !== 33 && meta.id !== 28 && meta.id !== 34) return 'mod';
    if (meta.categoryName === 'DRIVES' || meta.categoryName === 'AMPS' || meta.id === 33) return 'transfer';
    return 'none';
  })();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || mode === 'none') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Dark instrument grid background
    ctx.fillStyle = '#1E1E1E';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = '#333333';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (h * i) / 4;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    for (let i = 1; i < 6; i++) {
      const x = (w * i) / 6;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }

    const pNorm = (idx: number) => {
      const pm = meta.params[idx];
      if (!pm) return 0.5;
      const v = slot.params[idx] ?? pm.initial;
      return pm.max > pm.min ? (v - pm.min) / (pm.max - pm.min) : 0.5;
    };

    const pScaled = (idx: number) => {
      const pm = meta.params[idx];
      if (!pm) return 0;
      const v = slot.params[idx] ?? pm.initial;
      return pm.scale > 1 ? v / pm.scale : v;
    };

    if (mode === 'ir') {
      const lowCut = pScaled(1);
      const highCut = pScaled(2);
      // Use real custom IR taps if loaded, else 1-tap Dirac identity or representative diagnostic decay
      const taps = irAsset
        ? irAsset.taps
        : slot.irAssetId === 'identity'
          ? [1.0]
          : Array.from({ length: 128 }, (_, i) => (i === 0 ? 0.85 : Math.exp(-i * 0.045) * Math.cos(i * 0.31) * 0.35));

      const { magsDb } = computeIrMagnitudeDb(taps, 96, lowCut, highCut);

      // Draw impulse waveform subtly in lower third
      ctx.strokeStyle = '#55524B';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const midY = h * 0.78;
      const maxTap = Math.max(0.01, ...taps.map(Math.abs));
      for (let i = 0; i < Math.min(256, taps.length); i++) {
        const x = (i / Math.max(1, Math.min(256, taps.length) - 1)) * w;
        const y = midY - (taps[i] / maxTap) * (h * 0.18);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Draw magnitude curve (-24 dB .. +12 dB)
      ctx.strokeStyle = '#E88432';
      ctx.lineWidth = 2;
      ctx.beginPath();
      magsDb.forEach((db, i) => {
        const x = (i / (magsDb.length - 1)) * w;
        const clamped = Math.max(-24, Math.min(12, db));
        const y = h * (1 - (clamped + 24) / 36);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ctx.fillStyle = '#A39F96';
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillText('20Hz', 4, h - 4);
      ctx.fillText('1kHz', w * 0.52, h - 4);
      ctx.fillText('20kHz', w - 34, h - 4);
    } else if (mode === 'eq') {
      // Parameter-driven frequency curve across log 20 Hz .. 20 kHz
      const bins = 96;
      ctx.strokeStyle = '#E88432';
      ctx.lineWidth = 2;
      ctx.beginPath();

      for (let i = 0; i < bins; i++) {
        const f = 20 * Math.pow(1000, i / (bins - 1));
        let db = 0;
        if (meta.id === 2) {
          // 3-band EQ (LOW/MID/HIGH linear multipliers 0..2)
          const lo = 20 * Math.log10(Math.max(0.1, pScaled(0)));
          const mid = 20 * Math.log10(Math.max(0.1, pScaled(1)));
          const hi = 20 * Math.log10(Math.max(0.1, pScaled(2)));
          db = lo / (1 + Math.pow(f / 220, 2)) + mid * Math.exp(-Math.pow(Math.log2(f / 800), 2) * 1.4) + hi / (1 + Math.pow(2400 / f, 2));
        } else if (meta.id === 31) {
          // GE-7 7-band graphic EQ
          const centers = [100, 200, 400, 800, 1600, 3200, 6400];
          centers.forEach((fc, bIdx) => {
            const g = pScaled(bIdx);
            db += g * Math.exp(-Math.pow(Math.log2(f / fc), 2) * 2.4);
          });
        } else if (meta.id === 59) {
          // CALI EQ 5-band Mesa graphic EQ
          const centers = [80, 240, 750, 2200, 6600];
          centers.forEach((fc, bIdx) => {
            const g = pScaled(bIdx);
            db += g * Math.exp(-Math.pow(Math.log2(f / fc), 2) * 1.9);
          });
        } else if (meta.id === 37) {
          // Highpass
          const fc = Math.max(20, pScaled(0));
          const r = f / fc;
          db = 20 * Math.log10((r * r) / Math.sqrt(1 + Math.pow(r, 4)));
        } else if (meta.id === 38) {
          // Lowpass
          const fc = Math.max(500, pScaled(0));
          const r = f / fc;
          db = 20 * Math.log10(1 / Math.sqrt(1 + Math.pow(r, 4)));
        } else {
          // Treble Boost
          const boost = pNorm(0) * 12;
          db = boost / (1 + Math.pow(1200 / f, 2));
        }

        const x = (i / (bins - 1)) * w;
        const clamped = Math.max(-18, Math.min(18, db));
        const y = h * (0.5 - clamped / 36);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // 0 dB center line
      ctx.strokeStyle = '#55524B';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
      ctx.setLineDash([]);
    } else if (mode === 'transfer') {
      // Static saturation transfer curve (input -1..1 -> clipped output)
      const drive = 1 + pNorm(0) * 14;
      const asym = meta.id === 62 || meta.id === 9 || meta.categoryName === 'AMPS' ? 0.14 : 0.0;

      // Unity diagonal reference
      ctx.strokeStyle = '#4A4740';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(w * 0.15, h * 0.9); ctx.lineTo(w * 0.85, h * 0.1); ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = '#E88432';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= 100; i++) {
        const u = (i / 100) * 2 - 1;
        const yVal = Math.tanh((u + asym * u * u) * drive);
        const x = w * 0.15 + (i / 100) * (w * 0.7);
        const y = h * 0.5 - yVal * (h * 0.4);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else if (mode === 'delay') {
      const timeMs = Math.max(20, pScaled(0) || 250);
      const fb = Math.min(0.92, pNorm(1) * 0.92);
      const mix = Math.max(0.15, pNorm(2));
      const isPing = meta.id === 60;

      // Draw dry pulse + decaying echo taps across 1600ms window
      const maxMs = 1600;
      ctx.strokeStyle = '#F0EEE8';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(14, h - 10); ctx.lineTo(14, 14); ctx.stroke();

      let amp = mix;
      let t = timeMs;
      let tapIdx = 0;
      while (t < maxMs && amp > 0.03 && tapIdx < 16) {
        const x = 14 + (t / maxMs) * (w - 28);
        const barH = amp * (h - 28);
        ctx.strokeStyle = isPing ? (tapIdx % 2 === 0 ? '#E88432' : '#38A169') : '#E88432';
        ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.moveTo(x, h - 10); ctx.lineTo(x, h - 10 - barH); ctx.stroke();
        t += timeMs;
        amp *= fb;
        tapIdx++;
      }
    } else if (mode === 'mod') {
      const rate = 0.5 + pNorm(0) * 4.5;
      const depth = Math.max(0.08, pNorm(1));
      ctx.strokeStyle = '#E88432';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= 120; i++) {
        const t = i / 120;
        const v = Math.sin(2 * Math.PI * rate * t) * depth;
        const x = t * w;
        const y = h * 0.5 - v * (h * 0.38);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else if (mode === 'dynamics') {
      const isGate = [1, 32, 35].includes(meta.id);
      const threshNorm = pNorm(0);
      ctx.strokeStyle = '#4A4740';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(12, h - 10); ctx.lineTo(w - 12, 10); ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = '#E88432';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= 80; i++) {
        const inNorm = i / 80; // -60 dB .. 0 dB
        let outNorm = inNorm;
        if (isGate) {
          const th = 0.1 + threshNorm * 0.55;
          outNorm = inNorm < th ? inNorm * 0.18 : inNorm;
        } else {
          const th = 0.75 - threshNorm * 0.5;
          const ratio = 4;
          outNorm = inNorm > th ? th + (inNorm - th) / ratio : inNorm;
        }
        const x = 12 + inNorm * (w - 24);
        const y = h - 10 - outNorm * (h - 20);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }, [meta, slot, irAsset, mode]);

  if (mode === 'none') return null;

  const badge =
    mode === 'ir'
      ? irAsset
        ? 'MEASURED IR DFT'
        : slot.irAssetId === 'identity'
          ? 'UNITY DIRAC DFT'
          : 'DIAGNOSTIC FIR DFT'
      : 'PARAMETER MODEL';

  const subtitle =
    mode === 'ir'
      ? 'Magnitude (20 Hz–20 kHz) + impulse'
      : mode === 'eq'
        ? 'Theoretical filter response (20 Hz–20 kHz)'
        : mode === 'transfer'
          ? 'Static nonlinear transfer curve'
          : mode === 'delay'
            ? meta.id === 60
              ? 'Stereo ping-pong tap timing (L orange / R green)'
              : 'Delay tap decay over 1.6 s'
            : mode === 'mod'
              ? 'Modulation LFO depth & rate'
              : 'Dynamic input/output transfer curve';

  return (
    <div className="bg-[#252525] border border-[#3E3E3E] rounded-sm p-2.5">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-[10px] font-mono uppercase tracking-wider text-[#A39F96]">{subtitle}</span>
        <span className="text-[10px] font-mono uppercase tracking-wider text-[#E88432]">{badge}</span>
      </div>
      <canvas ref={canvasRef} className="w-full h-[96px] block rounded-[2px]" />
    </div>
  );
};
