import React, { useState, useMemo, useEffect } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { SKILL_TREE, SKILL_CATEGORIES, SkillNode } from '../../data/skillTreeData';

const TIER_LABEL = ['', 'Beginner', 'Intermediate', 'Advanced', 'Expert'];
const TIER_COLOR = ['', '#a6e3a1', '#89b4fa', '#fab387', '#f38ba8'];

const SkillTree: React.FC = () => {
  const [selected, setSelected]   = useState<SkillNode | null>(null);
  const [filter,   setFilter]     = useState<SkillNode['category'] | 'all'>('all');
  const { stats, syncSkillUnlocks } = useGameStore();
  const unlockedSkills: string[]   = stats.unlockedSkills ?? [];
  const xp                         = stats.xp;

  // Reconcile unlocks with earned XP on mount (covers XP earned before auto-unlock existed).
  useEffect(() => { syncSkillUnlocks(); }, [syncSkillUnlocks]);

  const isUnlocked = (node: SkillNode) =>
    node.xpRequired === 0 || unlockedSkills.includes(node.id);

  const isAvailable = (node: SkillNode) => {
    if (isUnlocked(node)) return false;
    if (xp < node.xpRequired) return false;
    return node.prerequisites.every(id => unlockedSkills.includes(id));
  };

  const nodeStatus = (node: SkillNode): 'unlocked' | 'available' | 'locked' => {
    if (isUnlocked(node))    return 'unlocked';
    if (isAvailable(node))   return 'available';
    return 'locked';
  };

  const statusColor = (s: ReturnType<typeof nodeStatus>, cat: SkillNode['category']) => {
    const catColor = SKILL_CATEGORIES.find(c => c.id === cat)?.color ?? '#cba6f7';
    if (s === 'unlocked')  return { border: catColor,       bg: `${catColor}22`, text: catColor };
    if (s === 'available') return { border: '#f9e2af',      bg: '#f9e2af15',     text: '#f9e2af' };
    return                        { border: '#313244',      bg: '#1e1e2e',       text: '#585b70' };
  };

  const filtered = useMemo(() =>
    SKILL_TREE.filter(n => filter === 'all' || n.category === filter),
    [filter]
  );

  // Group by category then tier
  const grouped = useMemo(() => {
    const map = new Map<SkillNode['category'], Map<number, SkillNode[]>>();
    for (const cat of SKILL_CATEGORIES) {
      map.set(cat.id, new Map([[1,[]],[2,[]],[3,[]],[4,[]]]));
    }
    for (const node of filtered) {
      map.get(node.category)?.get(node.tier)?.push(node);
    }
    return map;
  }, [filtered]);

  const unlockedN = SKILL_TREE.filter(n => isUnlocked(n)).length;

  // Per-category progress, derived from the skills actually unlocked (XP-driven).
  // Replaces the old `stats.masteries` bars, which read a map that nothing ever
  // populated (incrementMastery has no callers) and whose IDs didn't match the
  // real skill categories — so every bar was permanently 0%.
  const categoryProgress = useMemo(() =>
    SKILL_CATEGORIES.map(cat => {
      const nodes    = SKILL_TREE.filter(n => n.category === cat.id);
      const unlocked = nodes.filter(n => isUnlocked(n)).length;
      const pct      = nodes.length ? Math.round((unlocked / nodes.length) * 100) : 0;
      return { ...cat, unlocked, total: nodes.length, pct };
    }),
    [unlockedSkills]
  );

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {/* Header */}
      <div className="flex-shrink-0 px-4 py-3 bg-mantle border-b border-surface0">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span className="text-lg">🌳</span>
            <span className="font-bold text-sm">Skill Tree</span>
          </div>
          <div className="text-xs text-subtext0">
            {unlockedN} / {SKILL_TREE.length} skills · {xp.toLocaleString()} XP
          </div>
        </div>

        {/* Category filter */}
        <div className="flex gap-1 flex-wrap mb-4">
          <button
            onClick={() => setFilter('all')}
            className={`text-xs px-2 py-0.5 rounded border transition-all ${filter === 'all' ? 'border-mauve bg-mauve/20 text-mauve shadow-[0_0_10px_rgba(203,166,247,0.2)]' : 'border-surface1 text-subtext0 hover:border-surface2'}`}
          >
            All
          </button>
          {SKILL_CATEGORIES.map(cat => (
            <button
              key={cat.id}
              onClick={() => setFilter(cat.id)}
              className={`text-xs px-2 py-0.5 rounded border transition-all ${filter === cat.id ? 'border-current bg-current/10' : 'border-surface1 text-subtext0 hover:border-surface2'}`}
              style={filter === cat.id ? { color: cat.color, borderColor: cat.color, boxShadow: `0 0 8px ${cat.color}33` } : undefined}
            >
              {cat.label}
            </button>
          ))}
        </div>

        {/* Category Mastery — % of each category's skills unlocked (XP-driven) */}
        <div className="grid grid-cols-3 gap-3 pb-2 border-t border-surface0/50 pt-4">
          {categoryProgress.map(c => (
            <div key={c.id} className="bg-surface0/30 rounded-lg p-2 border border-surface1/30 relative overflow-hidden group hover:border-surface2 transition-all">
              <div className="flex justify-between items-center mb-1.5">
                <span className="text-[10px] font-black text-subtext0 uppercase tracking-widest truncate">{c.label}</span>
                <span className="text-[9px] text-subtext0 font-mono">{c.unlocked}/{c.total}</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex-1 h-1 bg-crust rounded-full overflow-hidden">
                  <div className="h-full transition-all duration-1000 ease-out shadow-[0_0_5px_rgba(0,0,0,0.5)]"
                    style={{ width: `${c.pct}%`, backgroundColor: c.color }} />
                </div>
                <span className="text-[10px] font-mono font-bold w-6 text-right" style={{ color: c.color }}>{c.pct}%</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-hidden flex">
        {/* Tree Grid */}
        <div className="flex-1 overflow-auto p-4">
          {/* Tier headers */}
          <div className="grid grid-cols-4 gap-2 mb-3">
            {[1,2,3,4].map(t => (
              <div key={t} className="text-center text-xs font-medium" style={{ color: TIER_COLOR[t] }}>
                {TIER_LABEL[t]}
              </div>
            ))}
          </div>

          {/* Skills by category */}
          {SKILL_CATEGORIES.filter(cat => filter === 'all' || filter === cat.id).map(cat => {
            const tiers = grouped.get(cat.id)!;
            const anyNodes = Array.from(tiers.values()).some(arr => arr.length > 0);
            if (!anyNodes) return null;

            return (
              <div key={cat.id} className="mb-4">
                <div className="text-xs font-bold mb-2 flex items-center gap-1" style={{ color: cat.color }}>
                  <div className="flex-1 h-px" style={{ background: cat.color, opacity: 0.3 }} />
                  <span>{cat.label}</span>
                  <div className="flex-1 h-px" style={{ background: cat.color, opacity: 0.3 }} />
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {[1,2,3,4].map(tier => (
                    <div key={tier} className="space-y-2">
                      {(tiers.get(tier) ?? []).map(node => {
                        const status = nodeStatus(node);
                        const colors = statusColor(status, node.category);
                        const isSel  = selected?.id === node.id;
                        return (
                          <button
                            key={node.id}
                            onClick={() => setSelected(isSel ? null : node)}
                            className="w-full text-left rounded-lg px-2 py-2 border text-xs transition-all"
                            style={{
                              borderColor: isSel ? colors.border : colors.border + '88',
                              background:  isSel ? colors.bg : colors.bg + '88',
                              color:       colors.text,
                              opacity:     status === 'locked' ? 0.5 : 1,
                            }}
                          >
                            <div className="flex items-center gap-1">
                              <span className="text-base leading-none">{node.icon}</span>
                              <span className="font-medium leading-tight">{node.name}</span>
                            </div>
                            {status === 'locked' && node.xpRequired > 0 && (
                              <div className="mt-1 text-subtext0" style={{ fontSize: '0.65rem' }}>
                                🔒 {node.xpRequired.toLocaleString()} XP
                              </div>
                            )}
                            {status === 'available' && (
                              <div className="mt-1 text-yellow" style={{ fontSize: '0.65rem' }}>
                                ✨ Available
                              </div>
                            )}
                            {status === 'unlocked' && (
                              <div className="mt-1 text-green" style={{ fontSize: '0.65rem' }}>
                                ✓ Unlocked
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          {/* XP progress toward next available skill */}
          {(() => {
            const next = SKILL_TREE
              .filter(n => !isUnlocked(n) && n.prerequisites.every(id => unlockedSkills.includes(id)))
              .sort((a, b) => a.xpRequired - b.xpRequired)[0];
            if (!next) return null;
            const progress = Math.min(100, (xp / next.xpRequired) * 100);
            return (
              <div className="mt-4 bg-surface0 rounded-lg p-3">
                <div className="text-xs text-subtext0 mb-1">
                  Next unlock: <span className="text-text font-medium">{next.icon} {next.name}</span>
                </div>
                <div className="w-full bg-surface1 rounded-full h-1.5">
                  <div
                    className="h-1.5 rounded-full transition-all"
                    style={{ width: `${progress}%`, background: SKILL_CATEGORIES.find(c => c.id === next.category)?.color ?? '#cba6f7' }}
                  />
                </div>
                <div className="text-xs text-subtext0 mt-1">
                  {xp.toLocaleString()} / {next.xpRequired.toLocaleString()} XP
                </div>
              </div>
            );
          })()}
        </div>

        {/* Detail Panel */}
        {selected && (
          <div className="w-64 flex-shrink-0 border-l border-surface0 bg-mantle p-4 overflow-y-auto">
            <button onClick={() => setSelected(null)} className="text-subtext0 hover:text-text text-xs mb-3">
              ✕ Close
            </button>
            <div className="text-2xl mb-1">{selected.icon}</div>
            <div className="font-bold text-sm mb-1">{selected.name}</div>
            <div
              className="text-xs px-1.5 py-0.5 rounded border inline-block mb-2"
              style={{ color: TIER_COLOR[selected.tier], borderColor: TIER_COLOR[selected.tier] + '44' }}
            >
              {TIER_LABEL[selected.tier]}
            </div>

            <p className="text-xs text-subtext1 mb-3">{selected.detail}</p>

            {/* Status */}
            {(() => {
              const status = nodeStatus(selected);
              return (
                <div className={`text-xs rounded p-2 mb-3 ${
                  status === 'unlocked'  ? 'bg-green/10 text-green' :
                  status === 'available' ? 'bg-yellow/10 text-yellow' :
                                           'bg-surface0 text-subtext0'
                }`}>
                  {status === 'unlocked'  ? '✓ Skill unlocked' :
                   status === 'available' ? `✨ Ready to unlock (${selected.xpRequired.toLocaleString()} XP required)` :
                   `🔒 ${selected.xpRequired.toLocaleString()} XP needed. Prerequisites: ${selected.prerequisites.join(', ') || 'none'}`}
                </div>
              );
            })()}

            {/* Tools */}
            <div className="mb-3">
              <div className="text-xs font-bold text-subtext0 mb-1">USE THESE TOOLS</div>
              <div className="flex flex-wrap gap-1">
                {selected.tools.map(t => (
                  <span key={t} className="text-xs bg-surface0 text-subtext1 rounded px-1.5 py-0.5">{t}</span>
                ))}
              </div>
            </div>

            {/* Concepts */}
            <div className="mb-3">
              <div className="text-xs font-bold text-subtext0 mb-1">KEY CONCEPTS</div>
              <ul className="text-xs text-subtext1 space-y-0.5">
                {selected.concepts.map(c => (
                  <li key={c} className="flex items-start gap-1">
                    <span className="text-mauve">·</span>{c}
                  </li>
                ))}
              </ul>
            </div>

            {/* Prerequisites */}
            {selected.prerequisites.length > 0 && (
              <div>
                <div className="text-xs font-bold text-subtext0 mb-1">PREREQUISITES</div>
                {selected.prerequisites.map(id => {
                  const prereq = SKILL_TREE.find(n => n.id === id);
                  if (!prereq) return null;
                  const unlocked = isUnlocked(prereq);
                  return (
                    <button
                      key={id}
                      onClick={() => setSelected(prereq)}
                      className="w-full text-left text-xs flex items-center gap-2 mb-1 hover:text-text"
                    >
                      <span>{unlocked ? '✓' : '○'}</span>
                      <span className={unlocked ? 'text-green' : 'text-subtext0'}>{prereq.icon} {prereq.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default SkillTree;
