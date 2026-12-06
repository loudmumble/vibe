import React, { useState, useEffect, useCallback } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type { MemoryCategory, MemoryEntryInfo } from '../../types/electron';

// ── Constants ────────────────────────────────────────────────────────────────

const ALL_CATEGORIES: MemoryCategory[] = [
  'preference',
  'project',
  'personal',
  'instruction',
  'correction',
  'general',
];

interface CategoryStyle {
  badge: string;
  dot: string;
}

const CATEGORY_STYLE: Record<MemoryCategory, CategoryStyle> = {
  preference:  { badge: 'bg-mauve/10 text-mauve border border-mauve/30',   dot: 'bg-mauve'  },
  project:     { badge: 'bg-blue/10 text-blue border border-blue/30',       dot: 'bg-blue'   },
  personal:    { badge: 'bg-pink/10 text-pink border border-pink/30',       dot: 'bg-pink'   },
  instruction: { badge: 'bg-yellow/10 text-yellow border border-yellow/30', dot: 'bg-yellow' },
  correction:  { badge: 'bg-red/10 text-red border border-red/30',          dot: 'bg-red'    },
  general:     { badge: 'bg-teal/10 text-teal border border-teal/30',       dot: 'bg-teal'   },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatDate(dateStr: string): string {
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch (_err: unknown) {
    void _err;
    return dateStr;
  }
}

// ── MemoryCard ────────────────────────────────────────────────────────────────

interface MemoryCardProps {
  entry: MemoryEntryInfo;
  editingId: string | null;
  editContent: string;
  editCategory: MemoryCategory;
  deleteConfirmId: string | null;
  onPin: (id: string, pinned: boolean) => void;
  onEdit: (id: string) => void;
  onDeleteRequest: (id: string) => void;
  onEditContentChange: (value: string) => void;
  onEditCategoryChange: (value: MemoryCategory) => void;
  onEditSave: () => void;
  onEditCancel: () => void;
  onDeleteConfirm: (id: string) => void;
  onDeleteCancel: () => void;
}

const MemoryCard: React.FC<MemoryCardProps> = ({
  entry,
  editingId,
  editContent,
  editCategory,
  deleteConfirmId,
  onPin,
  onEdit,
  onDeleteRequest,
  onEditContentChange,
  onEditCategoryChange,
  onEditSave,
  onEditCancel,
  onDeleteConfirm,
  onDeleteCancel,
}) => {
  const [contentExpanded, setContentExpanded] = useState(false);

  const isEditing = editingId === entry.id;
  const isConfirmingDelete = deleteConfirmId === entry.id;
  const category = entry.type ?? entry.category ?? 'general';
  // The backend may return category values outside the typed union (e.g. user/feedback/
  // reference from the memory frontmatter); fall back so the panel never crashes on it.
  const style = CATEGORY_STYLE[category] ?? CATEGORY_STYLE.general;

  const lines = entry.content.split('\n');
  const needsTruncate =
    !isEditing && (lines.length > 3 || entry.content.length > 220);
  const displayContent =
    !contentExpanded && needsTruncate
      ? lines.slice(0, 3).join('\n').slice(0, 220) + '…'
      : entry.content;

  return (
    <div
      className={`rounded-lg border transition-colors group ${
        entry.pinned
          ? 'bg-surface0 border-mauve/30'
          : 'bg-surface0 border-surface1'
      }`}
    >
      {isEditing ? (
        /* ── Edit mode ───────────────────────────────────────────────────── */
        <div className="p-3 space-y-2">
          <textarea
            value={editContent}
            onChange={e => onEditContentChange(e.target.value)}
            rows={4}
            autoFocus
            className="w-full bg-base border border-surface1 rounded px-2 py-1.5 text-sm text-text resize-none focus:outline-none focus:border-mauve/60 transition-colors"
          />
          <div className="flex items-center gap-2">
            <select
              value={editCategory}
              onChange={e =>
                onEditCategoryChange(e.target.value as MemoryCategory)
              }
              className="bg-base border border-surface1 rounded px-2 py-1 text-xs text-text focus:outline-none focus:border-mauve/60 transition-colors"
            >
              {ALL_CATEGORIES.map(cat => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <div className="flex gap-1.5 ml-auto">
              <button
                onClick={onEditCancel}
                className="px-2.5 py-1 text-xs rounded border border-surface1 text-subtext0 hover:bg-surface1 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={onEditSave}
                disabled={!editContent.trim()}
                className="px-2.5 py-1 text-xs rounded bg-mauve text-base font-medium hover:opacity-90 transition-opacity disabled:opacity-40"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* ── View mode ───────────────────────────────────────────────────── */
        <div className="p-3">
          <div className="flex items-start gap-2">
            {/* Content */}
            <div className="flex-1 min-w-0">
              <p className="text-sm text-text leading-relaxed whitespace-pre-wrap break-words">
                {displayContent}
              </p>
              {needsTruncate && (
                <button
                  onClick={() => setContentExpanded(v => !v)}
                  className="mt-0.5 text-[10px] text-subtext0 hover:text-text transition-colors"
                >
                  {contentExpanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>

            {/* Action buttons — fade in on hover */}
            <div className="flex items-center gap-0.5 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
              <button
                onClick={() => onPin(entry.id, !entry.pinned)}
                title={entry.pinned ? 'Unpin' : 'Pin'}
                className={`w-6 h-6 flex items-center justify-center rounded text-sm transition-colors ${
                  entry.pinned
                    ? 'text-mauve hover:bg-mauve/20'
                    : 'text-subtext0 hover:bg-surface1 hover:text-text'
                }`}
              >
                📌
              </button>
              <button
                onClick={() => onEdit(entry.id)}
                title="Edit"
                className="w-6 h-6 flex items-center justify-center rounded text-sm text-subtext0 hover:bg-surface1 hover:text-text transition-colors"
              >
                ✏️
              </button>
              <button
                onClick={() => onDeleteRequest(entry.id)}
                title="Delete"
                className="w-6 h-6 flex items-center justify-center rounded text-sm text-subtext0 hover:bg-red/20 hover:text-red transition-colors"
              >
                🗑️
              </button>
            </div>
          </div>

          {/* Inline delete confirmation */}
          {isConfirmingDelete && (
            <div className="mt-2 flex items-center gap-2 px-2 py-1.5 bg-red/10 rounded border border-red/20">
              <span className="text-xs text-red flex-1">
                Delete this memory?
              </span>
              <button
                onClick={() => onDeleteConfirm(entry.id)}
                className="px-2 py-0.5 rounded bg-red text-base text-xs font-medium hover:opacity-90 transition-opacity"
              >
                Delete
              </button>
              <button
                onClick={onDeleteCancel}
                className="px-2 py-0.5 rounded border border-surface1 text-subtext0 text-xs hover:bg-surface1 transition-colors"
              >
                Cancel
              </button>
            </div>
          )}

          {/* Metadata row */}
          <div className="mt-2 flex items-center gap-1.5 flex-wrap">
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${style.badge}`}
            >
              {category}
            </span>
            {entry.pinned && (
              <span className="text-[10px] text-mauve font-medium">pinned</span>
            )}
            <span className="text-[10px] text-subtext0 ml-auto leading-none tabular-nums">
              {formatDate(entry.createdAt)}
              {entry.referenceCount > 0 && ` · ×${entry.referenceCount}`}
              {entry.lastReferencedAt &&
                entry.lastReferencedAt !== entry.createdAt &&
                ` · last ref ${formatDate(entry.lastReferencedAt)}`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};

// ── MemoryPanel ───────────────────────────────────────────────────────────────

const MemoryPanel: React.FC = () => {
  const {
    memoryEntries,
    loadMemories,
    addMemory,
    updateMemory,
    deleteMemory,
  } = useOrchestratorStore();

  // ── Filter state ──────────────────────────────────────────────────────────
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState<MemoryCategory | 'all'>('all');

  // ── Add form state ────────────────────────────────────────────────────────
  const [showAddForm, setShowAddForm] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addContent, setAddContent] = useState('');
  const [addCategory, setAddCategory] = useState<MemoryCategory>('general');
  const [addPinned, setAddPinned] = useState(false);

  // ── Edit state ────────────────────────────────────────────────────────────
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editCategory, setEditCategory] = useState<MemoryCategory>('general');

  // ── Delete confirmation ───────────────────────────────────────────────────
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  // ── Load on mount ─────────────────────────────────────────────────────────
  useEffect(() => {
    loadMemories().catch((err: unknown) => {
      console.error('Failed to load memories:', err);
    });
  }, [loadMemories]);

  // ── Derived: filtered + sorted entries ───────────────────────────────────
  const filteredEntries = memoryEntries.filter(entry => {
    const matchesSearch =
      search.trim() === '' ||
      entry.content.toLowerCase().includes(search.toLowerCase().trim());
    const matchesCategory =
      activeCategory === 'all' || (entry.type ?? entry.category) === activeCategory;
    return matchesSearch && matchesCategory;
  });

  const sortedEntries = [...filteredEntries].sort((a, b) => {
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  const showGrouped = activeCategory === 'all' && search.trim() === '';

  const groupedByCategory = ALL_CATEGORIES.reduce<
    Record<MemoryCategory, MemoryEntryInfo[]>
  >(
    (acc, cat) => {
      acc[cat] = sortedEntries.filter(e => e.category === cat);
      return acc;
    },
    {} as Record<MemoryCategory, MemoryEntryInfo[]>,
  );

  // ── Handlers ─────────────────────────────────────────────────────────────

  const handleAddSave = useCallback(async (): Promise<void> => {
    if (!addContent.trim()) return;
    setActionError(null);
    const result = await addMemory(addCategory, addContent.trim(), addPinned).catch(
      (err: unknown) => {
        console.error('Failed to add memory:', err);
        return null;
      },
    );
    if (!result) {
      // Surface the failure instead of silently clearing/closing the form.
      setActionError('Could not save memory — the memory store is unavailable (no workspace loaded?). Your text is preserved; check logs.');
      return;
    }
    setAddContent('');
    setAddCategory('general');
    setAddPinned(false);
    setShowAddForm(false);
  }, [addContent, addCategory, addPinned, addMemory]);

  const handleEditStart = useCallback(
    (id: string): void => {
      const entry = memoryEntries.find(e => e.id === id);
      if (!entry) return;
      setEditingId(id);
      setEditContent(entry.content);
      setEditCategory(entry.type ?? entry.category ?? 'general');
      setDeleteConfirmId(null);
    },
    [memoryEntries],
  );

  const handleEditSave = useCallback(async (): Promise<void> => {
    if (!editingId || !editContent.trim()) return;
    setActionError(null);
    const ok = await updateMemory(editingId, {
      content: editContent.trim(),
      category: editCategory,
    }).catch((err: unknown) => {
      console.error('Failed to update memory:', err);
      return false;
    });
    if (!ok) {
      setActionError('Could not update memory — the memory store is unavailable (no workspace loaded?). Check logs.');
      return;
    }
    setEditingId(null);
  }, [editingId, editContent, editCategory, updateMemory]);

  const handleEditCancel = useCallback((): void => {
    setEditingId(null);
    setEditContent('');
  }, []);

  const handlePin = useCallback(
    (id: string, pinned: boolean): void => {
      updateMemory(id, { pinned }).catch((err: unknown) => {
        console.error('Failed to toggle pin:', err);
      });
    },
    [updateMemory],
  );

  const handleDeleteRequest = useCallback((id: string): void => {
    setDeleteConfirmId(id);
    setEditingId(null);
  }, []);

  const handleDeleteConfirm = useCallback(
    (id: string): void => {
      deleteMemory(id).catch((err: unknown) => {
        console.error('Failed to delete memory:', err);
      });
      setDeleteConfirmId(null);
    },
    [deleteMemory],
  );

  const handleDeleteCancel = useCallback((): void => {
    setDeleteConfirmId(null);
  }, []);

  // ── Shared card props ─────────────────────────────────────────────────────

  const cardProps: Omit<MemoryCardProps, 'entry'> = {
    editingId,
    editContent,
    editCategory,
    deleteConfirmId,
    onPin: handlePin,
    onEdit: handleEditStart,
    onDeleteRequest: handleDeleteRequest,
    onEditContentChange: (v: string) => setEditContent(v),
    onEditCategoryChange: (v: MemoryCategory) => setEditCategory(v),
    onEditSave: handleEditSave,
    onEditCancel: handleEditCancel,
    onDeleteConfirm: handleDeleteConfirm,
    onDeleteCancel: handleDeleteCancel,
  };

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full bg-base text-text">

      {/* ── Header ────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">🧠 Memories</span>
          <span className="text-[10px] bg-surface1 text-subtext0 rounded-full px-1.5 py-0.5 font-medium tabular-nums">
            {memoryEntries.length}
          </span>
        </div>
        <button
          onClick={() => {
            setShowAddForm(v => !v);
            if (!showAddForm) {
              setEditingId(null);
              setDeleteConfirmId(null);
            }
          }}
          className="text-xs px-2.5 py-1 rounded bg-mauve text-base font-medium hover:opacity-90 transition-opacity"
        >
          + Add
        </button>
      </div>

      {/* ── Add form ──────────────────────────────────────────────────────── */}
      {showAddForm && (
        <div className="bg-mantle border-b border-surface0 px-3 py-2.5 space-y-2 flex-shrink-0">
          {actionError && (
            <div className="text-[11px] text-red bg-red/10 border border-red/30 rounded px-2 py-1.5">{actionError}</div>
          )}
          <textarea
            value={addContent}
            onChange={e => setAddContent(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleAddSave(); } }}
            placeholder="Type a memory, press Enter to add (Shift+Enter for a new line)…"
            rows={3}
            autoFocus
            className="w-full bg-base border border-surface1 rounded px-2 py-1.5 text-sm text-text resize-none focus:outline-none focus:border-mauve/60 placeholder:text-subtext0/50 transition-colors"
          />
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={addCategory}
              onChange={e => setAddCategory(e.target.value as MemoryCategory)}
              className="bg-base border border-surface1 rounded px-2 py-1 text-xs text-text focus:outline-none focus:border-mauve/60 transition-colors"
            >
              {ALL_CATEGORIES.map(cat => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-xs text-subtext0 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={addPinned}
                onChange={e => setAddPinned(e.target.checked)}
                className="accent-mauve w-3 h-3"
              />
              Pin
            </label>
            <div className="flex gap-1.5 ml-auto">
              <button
                onClick={() => {
                  setShowAddForm(false);
                  setAddContent('');
                  setAddCategory('general');
                  setAddPinned(false);
                }}
                className="px-2.5 py-1 text-xs rounded border border-surface1 text-subtext0 hover:bg-surface1 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleAddSave}
                disabled={!addContent.trim()}
                className="px-2.5 py-1 text-xs rounded bg-mauve text-base font-medium hover:opacity-90 transition-opacity disabled:opacity-40"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Search ────────────────────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-surface0 flex-shrink-0">
        <input
          type="text"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search memories…"
          className="w-full bg-surface0 border border-surface1 rounded px-2.5 py-1.5 text-sm text-text placeholder:text-subtext0/50 focus:outline-none focus:border-mauve/60 transition-colors"
        />
      </div>

      {/* ── Category filter bar ───────────────────────────────────────────── */}
      <div className="px-3 py-2 flex items-center gap-1.5 flex-wrap border-b border-surface0 flex-shrink-0">
        <button
          onClick={() => setActiveCategory('all')}
          className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors font-medium ${
            activeCategory === 'all'
              ? 'bg-overlay0 text-text border-overlay0'
              : 'border-surface1 text-subtext0 hover:bg-surface1 hover:text-text'
          }`}
        >
          all
        </button>
        {ALL_CATEGORIES.map(cat => {
          const style = CATEGORY_STYLE[cat];
          const isActive = activeCategory === cat;
          return (
            <button
              key={cat}
              onClick={() => setActiveCategory(cat)}
              className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors font-medium ${
                isActive
                  ? style.badge
                  : 'border-surface1 text-subtext0 hover:bg-surface1 hover:text-text'
              }`}
            >
              {cat}
            </button>
          );
        })}
      </div>

      {/* ── Memory list ───────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {sortedEntries.length === 0 ? (

          /* Empty state */
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="text-5xl mb-4 opacity-20">🧠</div>
            <p className="text-sm text-subtext0">
              {memoryEntries.length === 0
                ? 'No memories yet'
                : 'No memories match your filters'}
            </p>
            {memoryEntries.length === 0 && (
              <button
                onClick={() => setShowAddForm(true)}
                className="mt-3 text-xs text-mauve hover:underline"
              >
                Add your first memory
              </button>
            )}
          </div>

        ) : showGrouped ? (

          /* Grouped by category */
          <>
            {ALL_CATEGORIES.filter(
              cat => groupedByCategory[cat].length > 0,
            ).map(cat => {
              const catStyle = CATEGORY_STYLE[cat];
              const catEntries = groupedByCategory[cat];
              return (
                <div key={cat}>
                  <div className="flex items-center gap-1.5 mb-2">
                    <div
                      className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${catStyle.dot}`}
                    />
                    <span className="text-[10px] uppercase tracking-widest text-subtext0 font-medium">
                      {cat}
                    </span>
                    <span className="text-[10px] text-subtext0/50 tabular-nums">
                      {catEntries.length}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {catEntries.map(entry => (
                      <MemoryCard
                        key={entry.id}
                        entry={entry}
                        {...cardProps}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </>

        ) : (

          /* Flat filtered list */
          <div className="space-y-2">
            {sortedEntries.map(entry => (
              <MemoryCard key={entry.id} entry={entry} {...cardProps} />
            ))}
          </div>

        )}
      </div>
    </div>
  );
};

export default MemoryPanel;
