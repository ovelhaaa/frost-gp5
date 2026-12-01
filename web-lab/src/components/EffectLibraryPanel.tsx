import React, { useMemo, useState } from 'react';
import type { EngineRigState, FrostCatalog } from '../types/frost';
import { FROST_EMPTY } from '../types/frost';
import { checkSlotAdmission, WORKSPACE_LABELS } from '../engine/chainUtils';
import { ChevronDown, ChevronRight, Search, X } from 'lucide-react';

interface EffectLibraryPanelProps {
  catalog: FrostCatalog;
  rig: EngineRigState;
  selectedSlot: number;
  onAssignEffect: (slotIdx: number, effectId: number) => void;
}

export const EffectLibraryPanel: React.FC<EffectLibraryPanelProps> = ({
  catalog,
  rig,
  selectedSlot,
  onAssignEffect,
}) => {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});

  const activeEffectId = rig.slots[selectedSlot]?.effectId ?? FROST_EMPTY;
  const q = query.trim().toLowerCase();

  const filteredCategories = useMemo(() => {
    return catalog.categories
      .map((cat) => {
        const items = cat.effectIds
          .map((id) => catalog.effects[id])
          .filter((ef) => {
            if (!ef) return false;
            if (!q) return true;
            return (
              ef.short.toLowerCase().includes(q) ||
              ef.name.toLowerCase().includes(q) ||
              ef.categoryName.toLowerCase().includes(q) ||
              String(ef.id) === q
            );
          });
        return { cat, items };
      })
      .filter((g) => g.items.length > 0);
  }, [catalog, q]);

  const toggleCat = (id: number) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <aside className="w-[248px] shrink-0 bg-[#252525] text-[#F0EEE8] border-r border-[#3A3A3A] flex flex-col min-h-0">
      <div className="p-2.5 border-b border-[#3A3A3A]">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#F0EEE8]">
            Effect Library
          </span>
          <span className="text-[10px] font-mono text-[#A39F96] tabular-nums">
            {catalog.effectCount} DSP
          </span>
        </div>
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#8A867C] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter 66 Frost effects..."
            className="w-full bg-[#1B1B1B] text-[#F0EEE8] placeholder-[#7C7870] text-xs font-mono pl-7 pr-6 py-1.5 rounded-[2px] border border-[#3E3E3E] focus:outline-none focus:border-[#E88432]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#8A867C] hover:text-[#F0EEE8]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <div className="mt-1.5 text-[10px] font-mono text-[#A39F96]">
          Click to load into <span className="text-[#E88432]">Slot {rig.order.indexOf(selectedSlot) + 1}</span>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#333333]">
        {filteredCategories.map(({ cat, items }) => {
          const isCollapsed = !q && Boolean(collapsed[cat.id]);
          return (
            <div key={cat.id}>
              <button
                type="button"
                onClick={() => toggleCat(cat.id)}
                className="w-full px-2.5 py-1.5 bg-[#2B2B2B] hover:bg-[#323232] flex items-center justify-between text-left"
              >
                <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#D4D0C5]">
                  {isCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  {cat.name}
                </span>
                <span className="text-[10px] font-mono text-[#8A867C] tabular-nums">{items.length}</span>
              </button>

              {!isCollapsed && (
                <div className="py-1 px-1.5 space-y-0.5">
                  {items.map((ef) => {
                    const isCurrent = ef.id === activeEffectId;
                    const admit = checkSlotAdmission(rig, selectedSlot, ef.id, catalog);
                    return (
                      <button
                        key={ef.id}
                        type="button"
                        disabled={!admit.allowed}
                        onClick={() => onAssignEffect(selectedSlot, ef.id)}
                        title={
                          admit.allowed
                            ? `${ef.name} (ID ${ef.id}, ~${(ef.cycleCost / 1000).toFixed(1)}k GP-5 cycles)`
                            : admit.reason
                        }
                        className={`w-full text-left px-2 py-1.5 rounded-[2px] border transition-colors flex items-center justify-between gap-1.5 ${
                          isCurrent
                            ? 'bg-[#3A2B1D] border-[#E88432] text-[#F0EEE8]'
                            : admit.allowed
                              ? 'bg-transparent border-transparent hover:bg-[#333333] text-[#F0EEE8]'
                              : 'bg-transparent border-transparent text-[#6E6A63] opacity-55 cursor-not-allowed'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] font-mono font-semibold truncate">{ef.short}</span>
                            {ef.workspace !== 'none' && (
                              <span className="text-[9px] font-mono text-[#E88432]">
                                {WORKSPACE_LABELS[ef.workspace]}
                              </span>
                            )}
                            {ef.isStereo && <span className="text-[9px] font-mono text-[#38A169]">ST</span>}
                          </div>
                          <div className="text-[10px] text-[#A39F96] truncate">{ef.name}</div>
                        </div>
                        <span className="text-[9px] font-mono text-[#7C7870] tabular-nums shrink-0">
                          {(ef.cycleCost / 1000).toFixed(0)}k
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}

        {filteredCategories.length === 0 && (
          <div className="p-4 text-center text-xs font-mono text-[#8A867C]">
            No Frost effects match "{query}"
          </div>
        )}
      </div>
    </aside>
  );
};
