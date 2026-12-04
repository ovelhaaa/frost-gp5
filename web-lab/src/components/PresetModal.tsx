import React, { useRef, useState } from 'react';
import type { FrostCatalog, PresetRecord } from '../types/frost';
import { FROST_EMPTY } from '../types/frost';
import { exportPresetJson, parseImportedPresetJson } from '../presets/db';
import { triggerDownload } from '../audio/wavEncoder';
import { Copy, Download, FolderOpen, Plus, Star, Trash2, Upload, X } from 'lucide-react';

interface PresetModalProps {
  open: boolean;
  onClose: () => void;
  presets: PresetRecord[];
  activePresetId: string | null;
  catalog: FrostCatalog;
  availableIrIds: ReadonlySet<string>;
  onLoadPreset: (p: PresetRecord) => void;
  onSaveAsPreset: (name: string, category: string) => void;
  onDuplicatePreset: (p: PresetRecord) => void;
  onDeletePreset: (id: string) => void;
  onToggleFavorite: (p: PresetRecord) => void;
  onImportPreset: (p: PresetRecord, warnings?: string[]) => void;
}

export const PresetModal: React.FC<PresetModalProps> = ({
  open,
  onClose,
  presets,
  activePresetId,
  catalog,
  availableIrIds,
  onLoadPreset,
  onSaveAsPreset,
  onDuplicatePreset,
  onDeletePreset,
  onToggleFavorite,
  onImportPreset,
}) => {
  const [search, setSearch] = useState('');
  const [filterCat, setFilterCat] = useState<string>('ALL');
  const [newName, setNewName] = useState('');
  const [newCat, setNewCat] = useState('User');
  const [importErr, setImportErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const categories = ['ALL', 'FAVORITES', ...Array.from(new Set(presets.map((p) => p.category)))];

  const filtered = presets.filter((p) => {
    if (filterCat === 'FAVORITES' && !p.favorite) return false;
    if (filterCat !== 'ALL' && filterCat !== 'FAVORITES' && p.category !== filterCat) return false;
    if (search.trim() && !p.name.toLowerCase().includes(search.trim().toLowerCase())) return false;
    return true;
  });

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    setImportErr(null);
    try {
      const text = await file.text();
      const parsed = parseImportedPresetJson(text, catalog, availableIrIds);
      onImportPreset(
        parsed.preset,
        parsed.warnings.map((w) => w.message)
      );
    } catch (err) {
      setImportErr(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
      <div className="w-full max-w-3xl max-h-[84vh] bg-[#252525] text-[#F0EEE8] border border-[#4A4A4A] rounded-sm flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 bg-[#1E1E1E] border-b border-[#3A3A3A] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderOpen className="w-4 h-4 text-[#E88432]" />
            <h2 className="text-sm font-bold uppercase tracking-wider">Frost Preset Bank</h2>
            <span className="text-[11px] font-mono text-[#A39F96]">({presets.length} stored)</span>
          </div>
          <button type="button" onClick={onClose} className="text-[#A39F96] hover:text-[#F0EEE8]">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Save current rig & Import */}
        <div className="p-3 bg-[#2C2C2C] border-b border-[#3A3A3A] flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Save current rig as..."
            className="flex-1 min-w-[180px] bg-[#1B1B1B] text-[#F0EEE8] text-xs font-mono px-2.5 py-1.5 rounded-[2px] border border-[#454545] focus:outline-none focus:border-[#E88432]"
          />
          <select
            value={newCat}
            onChange={(e) => setNewCat(e.target.value)}
            className="bg-[#1B1B1B] text-[#F0EEE8] text-xs font-mono px-2 py-1.5 rounded-[2px] border border-[#454545]"
          >
            <option value="User">User</option>
            <option value="Clean / Crunch">Clean / Crunch</option>
            <option value="High-Gain">High-Gain</option>
            <option value="Ambient / Mod">Ambient / Mod</option>
            <option value="Test Rig">Test Rig</option>
          </select>
          <button
            type="button"
            disabled={!newName.trim()}
            onClick={() => {
              onSaveAsPreset(newName.trim(), newCat);
              setNewName('');
            }}
            className="px-3 py-1.5 text-xs font-mono font-semibold uppercase bg-[#E88432] hover:bg-[#D47323] disabled:opacity-40 text-[#191919] rounded-[2px] flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Save New
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              handleImportFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="px-2.5 py-1.5 text-xs font-mono uppercase bg-[#333333] hover:bg-[#404040] border border-[#4C4C4C] rounded-[2px] flex items-center gap-1"
          >
            <Upload className="w-3.5 h-3.5 text-[#E88432]" /> Import JSON
          </button>
        </div>

        {importErr && (
          <div className="px-4 py-2 text-xs font-mono bg-[#D93829]/20 text-[#FF9B91] border-b border-[#D93829]">
            {importErr}
          </div>
        )}

        {/* Filter bar */}
        <div className="px-3 py-2 border-b border-[#3A3A3A] flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search presets..."
            className="w-48 bg-[#1B1B1B] text-[#F0EEE8] text-xs font-mono px-2 py-1 rounded-[2px] border border-[#454545]"
          />
          <div className="flex flex-wrap gap-1">
            {categories.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setFilterCat(c)}
                className={`px-2 py-0.5 text-[10px] font-mono uppercase rounded-[2px] border ${
                  filterCat === c
                    ? 'bg-[#E88432] text-[#181818] border-[#E88432] font-semibold'
                    : 'bg-[#333333] text-[#D4D0C5] border-[#454545]'
                }`}
              >
                {c}
              </button>
            ))}
          </div>
        </div>

        {/* Preset List */}
        <div className="flex-1 overflow-y-auto divide-y divide-[#333333]">
          {filtered.map((p) => {
            const chainSummary = p.rig.order
              .map((idx) => p.rig.slots[idx])
              .filter((s) => s && s.effectId !== FROST_EMPTY)
              .map((s) => catalog.effects[s.effectId]?.short || '?')
              .join(' → ');
            const isActive = p.id === activePresetId;

            return (
              <div
                key={p.id}
                className={`px-4 py-2.5 flex items-center justify-between gap-3 ${
                  isActive ? 'bg-[#36291D]' : 'hover:bg-[#2E2E2E]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    onLoadPreset(p);
                    onClose();
                  }}
                  className="text-left flex-1 min-w-0"
                >
                  <div className="flex items-center gap-2">
                    {typeof p.number === 'number' && (
                      <span className="text-[10px] font-mono text-[#E88432] tabular-nums">
                        #{String(p.number).padStart(2, '0')}
                      </span>
                    )}
                    <span className="text-xs font-semibold text-[#F0EEE8] truncate">{p.name}</span>
                    <span className="text-[10px] font-mono text-[#A39F96]">
                      {p.factory ? 'FACTORY' : p.category}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[#A39F96] truncate mt-0.5">
                    {chainSummary || 'Empty Chain'}
                  </div>
                  {p.description && (
                    <div className="text-[10px] text-[#8E8A81] truncate mt-0.5">{p.description}</div>
                  )}
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => onToggleFavorite(p)}
                    className={`p-1.5 rounded-[2px] ${p.favorite ? 'text-[#E88432]' : 'text-[#76726A] hover:text-[#F0EEE8]'}`}
                    title="Toggle favorite"
                  >
                    <Star className={`w-3.5 h-3.5 ${p.favorite ? 'fill-[#E88432]' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDuplicatePreset(p)}
                    className="p-1.5 text-[#A39F96] hover:text-[#F0EEE8]"
                    title="Duplicate preset"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const json = exportPresetJson(p);
                      triggerDownload(
                        new Blob([json], { type: 'application/json' }),
                        `${p.name.replace(/[^a-z0-9_-]/gi, '_')}.frost.json`
                      );
                    }}
                    className="p-1.5 text-[#A39F96] hover:text-[#E88432]"
                    title="Export JSON"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  {!p.factory && (
                    <button
                      type="button"
                      onClick={() => onDeletePreset(p.id)}
                      className="p-1.5 text-[#A39F96] hover:text-[#D93829]"
                      title="Delete user preset"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
