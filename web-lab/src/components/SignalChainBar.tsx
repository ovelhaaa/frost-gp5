import React, { useState } from 'react';
import type { CompareMode, EngineRigState, EngineSyncState, FrostCatalog } from '../types/frost';
import { FROST_EMPTY } from '../types/frost';
import { analyzeRigResources, WORKSPACE_LABELS } from '../engine/chainUtils';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clipboard,
  Copy,
  GripVertical,
  Loader2,
  Power,
  RotateCcw,
  Trash2,
} from 'lucide-react';

interface SignalChainBarProps {
  rig: EngineRigState;
  catalog: FrostCatalog;
  selectedSlot: number;
  onSelectSlot: (slotIdx: number) => void;
  onToggleSlotEnabled: (slotIdx: number) => void;
  onReorderSlot: (fromPos: number, toPos: number) => void;
  onClearSlot: (slotIdx: number) => void;
  onResetSlot: (slotIdx: number) => void;
  onCopySlot: (slotIdx: number) => void;
  onPasteSlot: (slotIdx: number) => void;
  hasClipboard: boolean;
  onToggleGlobalBypass: () => void;
  activeEngineLabel: 'A' | 'B';
  compareMode: CompareMode;
  syncState: EngineSyncState;
  engineRunning: boolean;
}

export const SignalChainBar: React.FC<SignalChainBarProps> = ({
  rig,
  catalog,
  selectedSlot,
  onSelectSlot,
  onToggleSlotEnabled,
  onReorderSlot,
  onClearSlot,
  onResetSlot,
  onCopySlot,
  onPasteSlot,
  hasClipboard,
  onToggleGlobalBypass,
  activeEngineLabel,
  compareMode,
  syncState,
  engineRunning,
}) => {
  const [dragFromPos, setDragFromPos] = useState<number | null>(null);
  const [dragOverPos, setDragOverPos] = useState<number | null>(null);

  const usage = analyzeRigResources(rig, catalog);
  const gp5Pct = Math.round((usage.cycleEstimate / usage.cycleBudget) * 100);

  const syncBadge = !engineRunning || syncState.status === 'offline-local'
    ? {
        label: 'LOCAL (AUDIO OFF)',
        cls: 'bg-[#1D1D1D] text-[#A39F96] border-[#454545]',
        title: 'Changes are stored locally and will be committed atomically to WASM DSP when Start Audio is pressed.',
        icon: null,
      }
    : syncState.status === 'pending'
      ? {
          label: `APPLYING #${syncState.requestedRevision}...`,
          cls: 'bg-[#3D3126] text-[#E88432] border-[#E88432]',
          title: 'Transaction staged and awaiting WASM DSP 256-sample crossfade confirmation.',
          icon: <Loader2 className="w-3 h-3 animate-spin" />,
        }
      : syncState.status === 'rejected' || syncState.driftFields.length > 0
        ? {
            label: syncState.driftFields.length > 0 ? `DRIFT (${syncState.driftFields.length})` : 'DSP REJECTED',
            cls: 'bg-[#3B1814] text-[#FFB8B0] border-[#D93829]',
            title: syncState.lastErrorMessage || syncState.driftFields.join('; '),
            icon: <AlertTriangle className="w-3 h-3" />,
          }
        : {
            label: `DSP SYNCED #${syncState.confirmedRevision}`,
            cls: 'bg-[#1B3325] text-[#8CE6B0] border-[#38A169]/70',
            title: `WASM DSP confirmed revision #${syncState.confirmedRevision} with 0 state diffs.`,
            icon: <CheckCircle2 className="w-3 h-3" />,
          };

  return (
    <section className="bg-[#252525] text-[#F0EEE8] border-b border-[#3A3A3A] px-3 py-2.5 shrink-0">
      {/* Resource bar & Global Bypass */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-mono tabular-nums">
          <span className="font-semibold uppercase tracking-wider text-[#E88432]">
            SIGNAL CHAIN [{activeEngineLabel}]
          </span>
          {compareMode === 'DRY' && (
            <span
              className="px-1.5 py-0.5 text-[10px] uppercase bg-[#333333] text-[#F0EEE8] border border-[#E88432]/70 rounded-[2px]"
              title="Output monitoring is DRY bypass; edits are applied to Engine "
            >
              MONITOR DRY · EDITING {activeEngineLabel}
            </span>
          )}
          <span
            data-testid="dsp-sync-badge"
            title={syncBadge.title}
            className={`px-1.5 py-0.5 text-[10px] uppercase rounded-[2px] border flex items-center gap-1 ${syncBadge.cls}`}
          >
            {syncBadge.icon}
            {syncBadge.label}
          </span>
          <span className="text-[#A39F96]">|</span>
          <span className="text-[#A39F96]">
            IR <strong className="text-[#F0EEE8]">{usage.ir}/{catalog.limits.ir}</strong>
          </span>
          <span className="text-[#A39F96]">
            DLY <strong className="text-[#F0EEE8]">{usage.delay}/{catalog.limits.delay}</strong>
          </span>
          <span className="text-[#A39F96]">
            MOD <strong className="text-[#F0EEE8]">{usage.mod}/{catalog.limits.mod}</strong>
          </span>
          <span className="text-[#A39F96]">
            REV <strong className="text-[#F0EEE8]">{usage.reverb}/{catalog.limits.reverb}</strong>
          </span>
          <span className="text-[#A39F96]">|</span>
          <span
            className={usage.overBudget ? 'text-[#D93829] font-semibold' : 'text-[#A39F96]'}
            title="GP-5 Cortex-M4F hardware reference cycle budget (250k max)"
          >
            GP-5 REF {gp5Pct}% ({(usage.cycleEstimate / 1000).toFixed(0)}k)
          </span>
          {usage.stereoFolded && (
            <span
              className="flex items-center gap-1 text-[#E88432]"
              title="Frost hardware rule: a non-Delay/Reverb/Modulation block after PING-PONG folds stereo back to mono."
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              STEREO FOLDED TO MONO
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onCopySlot(selectedSlot)}
            className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#3F3F3F] border border-[#474747] rounded-[2px] flex items-center gap-1"
            title="Copy selected slot"
          >
            <Copy className="w-3 h-3" /> Copy
          </button>
          <button
            type="button"
            disabled={!hasClipboard}
            onClick={() => onPasteSlot(selectedSlot)}
            className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#3F3F3F] disabled:opacity-40 border border-[#474747] rounded-[2px] flex items-center gap-1"
            title="Paste into selected slot"
          >
            <Clipboard className="w-3 h-3" /> Paste
          </button>
          <button
            type="button"
            onClick={() => onResetSlot(selectedSlot)}
            className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#3F3F3F] border border-[#474747] rounded-[2px] flex items-center gap-1"
            title="Reset selected slot parameters to defaults"
          >
            <RotateCcw className="w-3 h-3" /> Reset
          </button>
          <button
            type="button"
            onClick={() => onClearSlot(selectedSlot)}
            className="px-2 py-1 text-[10px] font-mono uppercase bg-[#333333] hover:bg-[#4A2622] border border-[#474747] rounded-[2px] flex items-center gap-1"
            title="Clear selected slot"
          >
            <Trash2 className="w-3 h-3" /> Clear
          </button>
          <button
            type="button"
            onClick={onToggleGlobalBypass}
            className={`ml-1 px-2.5 py-1 text-[10px] font-mono font-semibold uppercase rounded-[2px] border flex items-center gap-1 ${
              rig.globalBypass
                ? 'bg-[#D93829] text-white border-[#FF6B5B]'
                : 'bg-[#333333] text-[#F0EEE8] border-[#474747] hover:border-[#E88432]'
            }`}
          >
            <Power className="w-3 h-3" />
            {rig.globalBypass ? 'BYPASSED' : 'CHAIN ACTIVE'}
          </button>
        </div>
      </div>

      {/* Horizontal 6-slot chain */}
      <div className="flex items-stretch gap-1.5 overflow-x-auto pb-0.5">
        <div className="shrink-0 px-2 flex flex-col items-center justify-center bg-[#1D1D1D] border border-[#3A3A3A] rounded-[2px] text-[10px] font-mono text-[#A39F96]">
          <span>IN</span>
          <span className="text-[9px] text-[#38A169]">44.1k</span>
        </div>

        {rig.order.map((slotIdx, orderPos) => {
          const slot = rig.slots[slotIdx];
          const meta = slot.effectId !== FROST_EMPTY ? catalog.effects[slot.effectId] : null;
          const isSelected = slotIdx === selectedSlot;
          const isDropTarget = dragOverPos === orderPos && dragFromPos !== null && dragFromPos !== orderPos;

          return (
            <React.Fragment key={slotIdx}>
              <div
                draggable
                onDragStart={() => setDragFromPos(orderPos)}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverPos(orderPos);
                }}
                onDragLeave={() => setDragOverPos(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFromPos !== null && dragFromPos !== orderPos) {
                    onReorderSlot(dragFromPos, orderPos);
                  }
                  setDragFromPos(null);
                  setDragOverPos(null);
                }}
                onDragEnd={() => {
                  setDragFromPos(null);
                  setDragOverPos(null);
                }}
                onClick={() => onSelectSlot(slotIdx)}
                className={`flex-1 min-w-[132px] rounded-[2px] border p-2 cursor-pointer transition-colors select-none flex flex-col justify-between ${
                  isDropTarget
                    ? 'border-[#E88432] bg-[#3D3126]'
                    : isSelected
                      ? 'border-[#E88432] bg-[#333333]'
                      : 'border-[#424242] bg-[#2D2D2D] hover:border-[#6A665E]'
                } ${rig.globalBypass ? 'opacity-65' : ''}`}
              >
                <div className="flex items-center justify-between gap-1 mb-1">
                  <div className="flex items-center gap-1 text-[10px] font-mono text-[#A39F96]">
                    <GripVertical className="w-3 h-3 cursor-grab text-[#747068]" />
                    <span>S{orderPos + 1}</span>
                    {meta && meta.workspace !== 'none' && (
                      <span className="text-[9px] text-[#E88432]">{WORKSPACE_LABELS[meta.workspace]}</span>
                    )}
                    {meta?.isStereo && <span className="text-[9px] text-[#38A169]">ST</span>}
                  </div>
                  {meta && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleSlotEnabled(slotIdx);
                      }}
                      title={slot.enabled ? 'Bypass slot' : 'Enable slot'}
                      className={`w-4 h-4 rounded-[2px] flex items-center justify-center border ${
                        slot.enabled
                          ? 'bg-[#38A169] border-[#52C485] text-[#111]'
                          : 'bg-[#1F1F1F] border-[#4A4A4A] text-[#6E6A63]'
                      }`}
                    >
                      <Power className="w-2.5 h-2.5" />
                    </button>
                  )}
                </div>

                {meta ? (
                  <div>
                    <div className="text-xs font-semibold tracking-wide text-[#F0EEE8] truncate">
                      {meta.short}
                    </div>
                    <div className="text-[10px] text-[#A39F96] truncate">{meta.name}</div>
                  </div>
                ) : (
                  <div className="py-1 text-[11px] font-mono text-[#76726A] italic">Empty Slot</div>
                )}
              </div>

              {orderPos < rig.order.length - 1 && (
                <div className="flex items-center text-[#5A5750] shrink-0">
                  <ArrowRight className="w-3.5 h-3.5" />
                </div>
              )}
            </React.Fragment>
          );
        })}

        <div className="shrink-0 px-2 flex flex-col items-center justify-center bg-[#1D1D1D] border border-[#3A3A3A] rounded-[2px] text-[10px] font-mono text-[#A39F96]">
          <span>OUT</span>
          <span className={usage.hasStereoEffect && !usage.stereoFolded ? 'text-[#38A169] text-[9px]' : 'text-[9px]'}>
            {usage.hasStereoEffect && !usage.stereoFolded ? 'L / R' : 'MONO'}
          </span>
        </div>
      </div>
    </section>
  );
};
