import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { FrostParamMeta } from '../types/frost';
import { formatParamValue } from '../engine/chainUtils';
import { RotateCcw } from 'lucide-react';

interface RotaryKnobProps {
  meta: FrostParamMeta;
  value: number;
  onChange: (newIntVal: number) => void;
  disabled?: boolean;
}

const START_ANGLE = -135;
const END_ANGLE = 135;

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number) {
  const start = polarToCartesian(cx, cy, r, endAngle);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const largeArc = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 0 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export const RotaryKnob: React.FC<RotaryKnobProps> = ({ meta, value, onChange, disabled }) => {
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState('');
  const dragStartRef = useRef<{ y: number; startVal: number } | null>(null);

  const clampAndSnap = useCallback(
    (v: number) => {
      const clamped = Math.max(meta.min, Math.min(meta.max, v));
      const step = Math.max(1, meta.step);
      const snapped = meta.min + Math.round((clamped - meta.min) / step) * step;
      return Math.max(meta.min, Math.min(meta.max, snapped));
    },
    [meta.min, meta.max, meta.step]
  );

  const norm = meta.max > meta.min ? (value - meta.min) / (meta.max - meta.min) : 0;
  const angle = START_ANGLE + norm * (END_ANGLE - START_ANGLE);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      if (!dragStartRef.current) return;
      const dy = dragStartRef.current.y - e.clientY;
      const range = meta.max - meta.min;
      const sensitivity = e.shiftKey ? 520 : 170;
      const delta = (dy / sensitivity) * range;
      const next = clampAndSnap(dragStartRef.current.startVal + delta);
      if (next !== value) onChange(next);
    };
    const onUp = () => {
      setDragging(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [dragging, meta.min, meta.max, clampAndSnap, onChange, value]);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    dragStartRef.current = { y: e.clientY, startVal: value };
    setDragging(true);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (disabled) return;
    e.preventDefault();
    const dir = e.deltaY < 0 ? 1 : -1;
    const mult = e.shiftKey ? 1 : Math.max(1, Math.round((meta.max - meta.min) / (meta.step * 40)));
    onChange(clampAndSnap(value + dir * meta.step * mult));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    const step = Math.max(1, meta.step);
    const bigStep = Math.max(step, Math.round((meta.max - meta.min) / 10));
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      onChange(clampAndSnap(value + (e.shiftKey ? step : Math.max(step, Math.round(bigStep / 4)))));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      onChange(clampAndSnap(value - (e.shiftKey ? step : Math.max(step, Math.round(bigStep / 4)))));
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      onChange(clampAndSnap(value + bigStep));
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      onChange(clampAndSnap(value - bigStep));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onChange(meta.min);
    } else if (e.key === 'End') {
      e.preventDefault();
      onChange(meta.max);
    }
  };

  const startDirectEdit = () => {
    if (disabled) return;
    const displayNum = meta.scale > 1 ? value / meta.scale : value;
    setEditText(String(Number(displayNum.toFixed(3))));
    setEditing(true);
  };

  const commitDirectEdit = () => {
    setEditing(false);
    const parsed = parseFloat(editText);
    if (!Number.isNaN(parsed)) {
      const asInt = meta.scale > 1 ? Math.round(parsed * meta.scale) : Math.round(parsed);
      onChange(clampAndSnap(asInt));
    }
  };

  const isDiscrete = Boolean(meta.labels && meta.labels.length > 0);
  const isModified = value !== meta.initial;

  // Discrete selector rendering for stepped mode/switch parameters
  if (isDiscrete && meta.labels) {
    return (
      <div
        className="flex flex-col justify-between bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-2.5 min-w-[138px]"
        title={meta.hint || `${meta.name} (${meta.labels.join(' / ')})`}
      >
        <div className="flex items-center justify-between gap-1 mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#202020] truncate">
            {meta.name}
          </span>
          {isModified && (
            <button
              type="button"
              onClick={() => onChange(meta.initial)}
              className="text-[#5C5952] hover:text-[#E88432] p-0.5"
              title="Reset parameter to firmware default"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-1">
          {meta.labels.map((lbl, idx) => {
            const targetVal = meta.min + idx;
            const active = value === targetVal;
            return (
              <button
                key={lbl}
                type="button"
                disabled={disabled}
                onClick={() => onChange(targetVal)}
                className={`px-2 py-1 text-[11px] font-mono uppercase rounded-[2px] border transition-colors ${
                  active
                    ? 'bg-[#252525] text-[#F0EEE8] border-[#E88432]'
                    : 'bg-[#F2F0E9] text-[#202020] border-[#C5C0B5] hover:border-[#252525]'
                }`}
              >
                {lbl}
              </button>
            );
          })}
        </div>
        {meta.hint && (
          <p className="mt-1.5 text-[10px] text-[#5C5952] leading-tight line-clamp-2">{meta.hint}</p>
        )}
      </div>
    );
  }

  const pointerTip = polarToCartesian(36, 36, 17, angle);
  const pointerBase = polarToCartesian(36, 36, 6, angle);

  return (
    <div
      className="flex flex-col items-center bg-[#E8E5DC] border border-[#CFCAC0] rounded-sm p-2.5 w-[114px] select-none"
      title={meta.hint || `${meta.name}: drag vertically, scroll, or double-click to reset`}
    >
      <div className="w-full flex items-center justify-between mb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[#202020] truncate">
          {meta.name}
        </span>
        {isModified ? (
          <button
            type="button"
            onClick={() => onChange(meta.initial)}
            className="text-[#5C5952] hover:text-[#E88432]"
            title="Reset to default"
          >
            <RotateCcw className="w-2.5 h-2.5" />
          </button>
        ) : (
          <span className="w-2.5 h-2.5" />
        )}
      </div>

      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={meta.name}
        aria-valuemin={meta.min}
        aria-valuemax={meta.max}
        aria-valuenow={value}
        aria-valuetext={formatParamValue(meta, value)}
        onMouseDown={handleMouseDown}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => !disabled && onChange(meta.initial)}
        className={`relative w-[72px] h-[72px] flex items-center justify-center rounded-full focus:outline-none focus:ring-2 focus:ring-[#E88432] ${
          disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-ns-resize'
        }`}
      >
        <svg width="72" height="72" viewBox="0 0 72 72">
          {/* Background track arc */}
          <path
            d={describeArc(36, 36, 30, START_ANGLE, END_ANGLE)}
            fill="none"
            stroke="#C7C2B6"
            strokeWidth="3.5"
            strokeLinecap="round"
          />
          {/* Active value arc */}
          {norm > 0.004 && (
            <path
              d={describeArc(36, 36, 30, START_ANGLE, angle)}
              fill="none"
              stroke="#E88432"
              strokeWidth="3.5"
              strokeLinecap="round"
            />
          )}
          {/* Machined dark hardware knob cap */}
          <circle cx="36" cy="36" r="22" fill="#252525" stroke="#161616" strokeWidth="1.5" />
          <circle cx="36" cy="36" r="18.5" fill="#2F2F2F" stroke="#3E3E3E" strokeWidth="0.75" />
          {/* Pointer line */}
          <line
            x1={pointerBase.x}
            y1={pointerBase.y}
            x2={pointerTip.x}
            y2={pointerTip.y}
            stroke="#E88432"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </svg>
      </div>

      {editing ? (
        <input
          type="text"
          autoFocus
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          onBlur={commitDirectEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitDirectEdit();
            if (e.key === 'Escape') setEditing(false);
          }}
          className="mt-1 w-full text-center font-mono text-[11px] bg-[#252525] text-[#F0EEE8] border border-[#E88432] rounded-[2px] px-1 py-0.5 tabular-nums"
        />
      ) : (
        <button
          type="button"
          onClick={startDirectEdit}
          className="mt-1 w-full text-center font-mono text-[11px] font-medium text-[#202020] bg-[#F2F0E9] border border-[#CFCAC0] hover:border-[#E88432] rounded-[2px] px-1 py-0.5 tabular-nums truncate"
          title="Click to enter exact value"
        >
          {formatParamValue(meta, value)}
        </button>
      )}
    </div>
  );
};
