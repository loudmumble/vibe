import React, { useCallback, useEffect, useRef, useState } from 'react';
import IcmGraphModal from './IcmGraphModal';
import IcmStageRunnerCard from './IcmStageRunnerCard';
import type { IcmGraphData, IcmWorkspaceStatus } from '../../../main/orchestrator/icm-types';

type WorkflowTab = 'speckit' | 'icm' | 'engineering';

interface WorkflowCard {
  id: string;
  name: string;
  icon: string;
  command: string;
  aliases?: string[];
  description: string;
  placeholder?: string;
  badge?: string;
}

const SPECKIT_STEPS: WorkflowCard[] = [
  {
    id: 'constitution',
    name: 'Constitution',
    icon: '📜',
    command: '/speckit.constitution',
    description: 'Define project principles, constraints, and governance rules that gate all future work.',
    placeholder: 'Create a project constitution with my core principles:',
  },
  {
    id: 'specify',
    name: 'Specify',
    icon: '📝',
    command: '/speckit.specify',
    description: 'Generate a structured spec with user stories (P1/P2/P3), requirements (FR-NNN), and acceptance criteria.',
    placeholder: 'Create a spec for this feature:',
  },
  {
    id: 'clarify',
    name: 'Clarify',
    icon: '❓',
    command: '/speckit.clarify',
    description: 'Resolve ambiguities in the spec through targeted Q&A (max 5 questions).',
  },
  {
    id: 'plan',
    name: 'Plan',
    icon: '🗺️',
    command: '/speckit.plan',
    description: 'Generate implementation plan: research, data model, API contracts, quickstart validation.',
    placeholder: 'Plan the implementation with this tech stack:',
  },
  {
    id: 'tasks',
    name: 'Tasks',
    icon: '✅',
    command: '/speckit.tasks',
    description: 'Break the plan into ordered, parallelizable tasks with checkboxes.',
  },
  {
    id: 'implement',
    name: 'Implement',
    icon: '🚀',
    command: '/speckit.implement',
    description: 'Execute tasks phase by phase, marking checkboxes as complete. Checklist gate enforced.',
  },
];

const ICM_STEPS: WorkflowCard[] = [
  {
    id: 'icm-build',
    name: 'Build ICM Workspace',
    icon: '🏗️',
    command: '/icm.build',
    description: 'Design a 5-layer ICM workspace (Pipeline, Record library, Knowledge bundle, Context map, or System map).',
    placeholder: 'Describe the process, repo, or knowledge system to design:',
  },
  {
    id: 'icm-restructure',
    name: 'Restructure Existing Folder',
    icon: '🧭',
    command: '/icm.restructure',
    description: '7-step safe migration: inventory, classify, find referrers, approve plan, copy-verify-remove, Walk Test.',
    placeholder: 'Target directory (leave blank for workspace root):',
  },
  {
    id: 'icm-walk-test',
    name: 'Run Walk Test',
    icon: '🧪',
    command: '/icm.walk-test',
    description: 'Verify L0 AGENTS.md → L1 CONTEXT.md → L2 stage contracts, token scoping, and link integrity.',
  },
  {
    id: 'icm-check-links',
    name: 'Check Links & Contracts',
    icon: '🔗',
    command: '/icm.check-links',
    description: 'Run links.py to validate markdown links, @imports, consumes/produces, and Inputs paths.',
  },
  {
    id: 'icm-index',
    name: 'Rebuild _index.md Catalogs',
    icon: '📚',
    command: '/icm.index',
    description: 'Run index.py to regenerate _index.md files from note frontmatter and headings.',
  },
  {
    id: 'icm-check-quotes',
    name: 'Verify Quotes & Keep-Out',
    icon: '💬',
    command: '/icm.check-quotes',
    description: 'Run quotes.py to verify verbatim quotes against sources/raw/ and enforce _meta/keep-out.txt.',
  },
];

const ENGINEERING_GROUPS: Array<{ title: string; items: WorkflowCard[] }> = [
  {
    title: 'Plan & Align',
    items: [
      {
        id: 'grilling',
        name: 'Grill Me',
        icon: '🔥',
        command: '/grilling',
        description: 'Multi-round design-tree frontier Q&A with recommendations; looks up repo facts instead of asking.',
        placeholder: 'Topic or design decision to grill:',
      },
      {
        id: 'grill-with-docs',
        name: 'Grill + Domain Docs',
        icon: '📐',
        command: '/grill-with-docs',
        description: 'Run /grilling paired with /domain-modeling to emit CONTEXT.md and docs/adr/ as decisions settle.',
        placeholder: 'Feature or system to design and document:',
      },
      {
        id: 'domain-modeling',
        name: 'Domain Model & ADRs',
        icon: '🗺️',
        command: '/domain-modeling',
        description: 'Maintain ubiquitous language glossary (CONTEXT.md) and numbered architecture decision records.',
        placeholder: 'Domain area or decision to model:',
      },
      {
        id: 'vplan',
        name: 'Vibe Plan',
        icon: '📑',
        command: '/vplan',
        aliases: ['/vibeplan', '/vibe-plan'],
        description: 'Numbered proposals with collapsed rationale/alternatives (A/B/C) and terse reply grammar (accept, 3b, implement).',
        placeholder: 'Task or feature to plan:',
      },
    ],
  },
  {
    title: 'Design & Understand',
    items: [
      {
        id: 'codebase-design',
        name: 'Codebase Design',
        icon: '🧱',
        command: '/codebase-design',
        description: 'Evaluate modules using deep-module principles, seams, adapters, deletion test, and design-it-twice.',
        placeholder: 'Module or subsystem to evaluate:',
      },
      {
        id: 'improve-arch',
        name: 'Improve Architecture Report',
        icon: '🏛️',
        command: '/improve-codebase-architecture',
        description: 'Scan git hotspots and deepen shallow modules into an interactive HTML report.',
        placeholder: 'Optional directory or focus area:',
      },
      {
        id: 'show-me',
        name: 'Show Me',
        icon: '👁️',
        command: '/show-me',
        description: 'Concise visual walkthrough: pseudocode, call tree, component tree, or shallow file tree.',
        placeholder: 'What flow or subsystem should I visualize?',
      },
      {
        id: 'wait-what',
        name: 'Wait What (Plain English)',
        icon: '💡',
        command: '/wait-what',
        badge: 'user-only',
        description: 'Re-pitch the last message in Simplified Technical English grounded in CONTEXT.md terminology.',
      },
      {
        id: 'handoff',
        name: 'Session Handoff',
        icon: '🤝',
        command: '/handoff',
        badge: 'redacted',
        description: 'Compact this conversation into a secret-redacted handoff doc in the OS temp dir (0600).',
        placeholder: 'Optional focus for the next session:',
      },
    ],
  },
  {
    title: 'Review & Ship',
    items: [
      {
        id: 'review',
        name: 'Fresh-Agent Review',
        icon: '🔍',
        command: '/review',
        badge: 'zero-history',
        description: 'Run an isolated fresh reviewer (using Auto-Auditor model when configured) with structured findings & commit-per-fix.',
        placeholder: 'Optional git range (blank = branch vs upstream + uncommitted):',
      },
      {
        id: 'simplify',
        name: 'Simplify Changes',
        icon: '✨',
        command: '/simplify',
        badge: 'Alt+S',
        description: 'Post-implementation cleanup: remove dead code, reuse shared helpers, undo shortcuts & leftovers.',
      },
      {
        id: 'feedback-triage',
        name: 'Feedback Triage',
        icon: '📬',
        command: '/feedback-triage',
        description: 'Verify GitHub issue/PR claims against code, prototype on triage/* branch, and render HTML decision pack.',
        placeholder: 'Issue/PR URL or user feedback summary:',
      },
      {
        id: 'rebase',
        name: 'Rebase onto main',
        icon: '🌿',
        command: '/rebase',
        description: 'Cleanly rebase the current branch onto origin/main and verify tests.',
      },
      {
        id: 'releasenotes',
        name: 'Draft Release Notes',
        icon: '📰',
        command: '/releasenotes',
        description: 'Draft user-facing Features and Bug Fixes release notes from a git range.',
        placeholder: 'Optional commit range (blank = since latest release tag):',
      },
      {
        id: 'upstream-pr',
        name: 'Upstream PR',
        icon: '📤',
        command: '/upstream-pr',
        description: 'Prepare a fork-first upstream PR with minimal repro, upstream style match, and editable human intro.',
        placeholder: 'Upstream repo or issue to fix:',
      },
      {
        id: 'land',
        name: 'Land Side-Branch PR',
        icon: '🛬',
        command: '/land',
        badge: 'side-branch only',
        description: 'Commit cleanly, verify tests, and open a PR on a non-protected side branch (blocks main/master).',
        placeholder: 'Optional PR title or notes:',
      },
    ],
  },
];

function injectIntoChat(text: string): void {
  window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
  window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt: text } }));
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt: text } }));
  }, 120);
}

interface WorkflowsPanelProps {
  currentPath?: string | null;
  onOpenIcmFile?: (graphCwd: string, relPath: string) => void | Promise<void>;
}

const WorkflowsPanel: React.FC<WorkflowsPanelProps> = ({ currentPath, onOpenIcmFile }) => {
  const normalizedWorkspace = currentPath ?? '';
  const [activeTab, setActiveTab] = useState<WorkflowTab>('speckit');
  const [activeCard, setActiveCard] = useState<string | null>(null);
  const [draftsByCard, setDraftsByCard] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // ICM workspace status & offline graph modal state
  const [icmStatus, setIcmStatus] = useState<IcmWorkspaceStatus | null>(null);
  const [icmLoading, setIcmLoading] = useState(false);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [graphData, setGraphData] = useState<IcmGraphData | null>(null);

  const activeWorkspaceRef = useRef(normalizedWorkspace);
  const graphRequestSeqRef = useRef(0);
  const statusRequestSeqRef = useRef(0);

  const refreshIcmStatus = useCallback(async () => {
    const reqId = ++statusRequestSeqRef.current;
    const reqWorkspace = activeWorkspaceRef.current;
    setIcmLoading(true);
    try {
      const res = await window.electronAPI.orchestratorIcmStatus();
      if (statusRequestSeqRef.current !== reqId || activeWorkspaceRef.current !== reqWorkspace) {
        return;
      }
      if (res.success && res.status) {
        setIcmStatus(res.status);
      }
    } catch {
      // Ignore if orchestrator not initialized yet
    } finally {
      if (statusRequestSeqRef.current === reqId) {
        setIcmLoading(false);
      }
    }
  }, []);

  // Clear stale graph & status state whenever the active workspace changes
  useEffect(() => {
    activeWorkspaceRef.current = normalizedWorkspace;
    graphRequestSeqRef.current += 1;
    statusRequestSeqRef.current += 1;
    setGraphData(null);
    setGraphError(null);
    setGraphLoading(false);
    setIcmStatus(null);
  }, [normalizedWorkspace]);

  useEffect(() => {
    if (activeTab === 'icm') {
      void refreshIcmStatus();
    }
  }, [activeTab, normalizedWorkspace, refreshIcmStatus]);

  const handleOpenIcmGraph = async () => {
    const reqId = ++graphRequestSeqRef.current;
    const reqWorkspace = activeWorkspaceRef.current;
    setGraphLoading(true);
    setGraphError(null);
    try {
      const res = await window.electronAPI.orchestratorIcmGraph();
      if (graphRequestSeqRef.current !== reqId || activeWorkspaceRef.current !== reqWorkspace) {
        return;
      }
      if (res.success && res.graph) {
        setGraphData(res.graph);
      } else {
        setGraphError(res.error ?? 'Failed to build ICM link graph.');
      }
    } catch (err) {
      if (graphRequestSeqRef.current !== reqId || activeWorkspaceRef.current !== reqWorkspace) {
        return;
      }
      setGraphError(err instanceof Error ? err.message : 'Failed to build ICM link graph.');
    } finally {
      if (graphRequestSeqRef.current === reqId) {
        setGraphLoading(false);
      }
    }
  };

  const handleImportAsTickets = async () => {
    setImporting(true);
    setImportStatus(null);
    try {
      const specTasks = [
        { title: 'Define project constitution', description: 'Establish project principles and constraints', priority: 1 },
        { title: 'Create feature specification', description: 'Write user stories and acceptance criteria', priority: 2 },
        { title: 'Clarify spec ambiguities', description: 'Resolve questions and edge cases', priority: 3 },
        { title: 'Generate implementation plan', description: 'Create technical plan with data models and APIs', priority: 2 },
        { title: 'Break down into tasks', description: 'Create ordered, parallelizable task list', priority: 2 },
        { title: 'Execute implementation', description: 'Implement tasks phase by phase', priority: 1 },
      ];

      const result = await window.electronAPI.ticketImportSpec(specTasks);
      if (result.success) {
        setImportStatus({ kind: 'success', message: `Imported ${result.count ?? specTasks.length} workflow tasks as tickets.` });
      } else {
        setImportStatus({ kind: 'error', message: 'Failed to import workflow tasks as tickets.' });
      }
    } catch (err) {
      console.error('Failed to import spec as tickets:', err);
      setImportStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Failed to import tickets.' });
    } finally {
      setImporting(false);
    }
  };

  const handleUseCard = (card: WorkflowCard, requireNonEmptyInput = false) => {
    const draft = draftsByCard[card.id] ?? '';
    const trimmed = draft.trim();
    if (requireNonEmptyInput && !trimmed) {
      setActiveCard(card.id);
      return;
    }
    const text = trimmed ? `${card.command} ${trimmed}` : card.command;
    injectIntoChat(text);
    setDraftsByCard((prev) => {
      if (!(card.id in prev)) return prev;
      const next = { ...prev };
      delete next[card.id];
      return next;
    });
    setActiveCard(null);
  };

  const renderCard = (card: WorkflowCard, indexLabel?: string) => {
    const isActive = activeCard === card.id;
    const hasInput = Boolean(card.placeholder);
    const cardDraft = draftsByCard[card.id] ?? '';
    const requiresInput = hasInput && card.placeholder!.endsWith(':') && !card.placeholder!.toLowerCase().includes('optional') && !card.placeholder!.toLowerCase().includes('leave blank');

    return (
      <div
        key={card.id}
        className={`border rounded-lg transition-all ${
          isActive ? 'border-mauve/50 bg-mauve/5' : 'border-surface1 bg-surface0'
        }`}
      >
        <button
          type="button"
          onClick={() => {
            setActiveCard(isActive ? null : card.id);
          }}
          className="w-full flex items-center gap-2.5 px-3 py-2 text-left"
        >
          <span className="text-base flex-shrink-0">{card.icon}</span>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-semibold text-text">
                {indexLabel ? `${indexLabel} ` : ''}{card.name}
              </span>
              <span className="text-[9px] text-mauve font-mono">{card.command}</span>
              {card.aliases && card.aliases.length > 0 && (
                <span className="text-[9px] text-overlay1 font-mono">({card.aliases.join(', ')})</span>
              )}
              {card.badge && (
                <span className="px-1.5 py-0.2 rounded text-[9px] bg-surface1 text-subtext0 border border-surface2">
                  {card.badge}
                </span>
              )}
            </div>
            <p className="text-[10px] text-subtext0 mt-0.5 leading-snug">{card.description}</p>
          </div>
          <span className="text-subtext0 text-xs flex-shrink-0">{isActive ? '▾' : '▸'}</span>
        </button>

        {isActive && (
          <div className="px-3 pb-2.5 pt-1 border-t border-surface1/50">
            {hasInput ? (
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={cardDraft}
                  onChange={(e) => {
                    const value = e.target.value;
                    setDraftsByCard((prev) => ({ ...prev, [card.id]: value }));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleUseCard(card, requiresInput);
                  }}
                  placeholder={card.placeholder}
                  className="flex-1 text-xs bg-base border border-surface1 rounded px-2 py-1.5 text-text placeholder-subtext0 focus:border-mauve focus:outline-none"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => handleUseCard(card, requiresInput)}
                  disabled={requiresInput && !cardDraft.trim()}
                  className="text-xs px-3 py-1.5 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors disabled:opacity-40"
                >
                  Run →
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => handleUseCard(card, false)}
                className="text-xs px-3 py-1.5 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors"
              >
                Run {card.command} →
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-mauve">🧭 Workflows</span>
          <span className="text-[10px] text-subtext0">Spec-Kit · ICM Architect · Engineering</span>
        </div>
        <span className="text-[9px] font-mono text-overlay1">Type / in chat</span>
      </div>

      {/* Tab strip */}
      <div className="flex border-b border-surface0 bg-mantle/60 px-2 pt-1.5 gap-1 flex-shrink-0">
        {([
          { id: 'speckit', label: '📋 Spec-Kit' },
          { id: 'icm', label: '🏗️ ICM Architect' },
          { id: 'engineering', label: '⚡ Engineering' },
        ] as const).map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setActiveCard(null);
              }}
              className={`px-2.5 py-1.5 text-[11px] font-medium rounded-t border-b-2 transition-colors ${
                selected
                  ? 'border-mauve text-mauve bg-base'
                  : 'border-transparent text-subtext0 hover:text-text hover:bg-surface0/40'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {activeTab === 'speckit' && (
          <>
            <p className="text-[11px] text-subtext0 leading-relaxed">
              Spec-Driven Development: ensure your prompts have complete scope for high-quality code generation.
              Work through the steps in order, or jump to any step.
            </p>

            <button
              type="button"
              onClick={handleImportAsTickets}
              disabled={importing}
              className="w-full text-xs px-3 py-2 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors disabled:opacity-40 mb-2"
            >
              {importing ? 'Importing...' : '📋 Import Spec-Kit Workflow as Tickets'}
            </button>

            {importStatus && (
              <div
                className={`flex items-center justify-between text-xs px-2.5 py-1.5 rounded border mb-2 ${
                  importStatus.kind === 'success'
                    ? 'bg-green/15 text-green border-green/30'
                    : 'bg-red/15 text-red border-red/30'
                }`}
              >
                <span>{importStatus.message}</span>
                <button type="button" onClick={() => setImportStatus(null)} className="ml-2 opacity-75 hover:opacity-100">
                  {'\u00D7'}
                </button>
              </div>
            )}

            {SPECKIT_STEPS.map((step, i) => renderCard(step, `${i + 1}.`))}
          </>
        )}

        {activeTab === 'icm' && (
          <>
            {/* Live ICM Workspace Health Card */}
            <div className="rounded-lg border border-surface1 bg-surface0 p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-teal">Workspace ICM Status</span>
                <button
                  type="button"
                  onClick={() => void refreshIcmStatus()}
                  disabled={icmLoading}
                  className="text-[10px] px-2 py-0.5 rounded bg-surface1 text-subtext0 hover:text-text transition-colors"
                >
                  {icmLoading ? 'Checking…' : '↻ Refresh'}
                </button>
              </div>

              {icmStatus ? (
                <div className="flex flex-wrap gap-1.5 text-[10px] font-mono">
                  <span className={`px-1.5 py-0.5 rounded border ${icmStatus.hasAgentsMd ? 'bg-green/15 text-green border-green/30' : 'bg-surface1 text-subtext0 border-surface2'}`}>
                    AGENTS.md {icmStatus.hasAgentsMd ? '✓' : '✗'}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded border ${icmStatus.hasContextMd ? 'bg-green/15 text-green border-green/30' : 'bg-surface1 text-subtext0 border-surface2'}`}>
                    CONTEXT.md {icmStatus.hasContextMd ? '✓' : '✗'}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded border ${icmStatus.installedScripts.length > 0 ? 'bg-green/15 text-green border-green/30' : 'bg-surface1 text-subtext0 border-surface2'}`}>
                    _tools ({icmStatus.installedScripts.length}/4)
                  </span>
                  <span className="px-1.5 py-0.5 rounded border bg-surface1 text-subtext0 border-surface2">
                    {icmStatus.stageContextFiles.length} stages
                  </span>
                  {icmStatus.hasKeepOutFile && (
                    <span className="px-1.5 py-0.5 rounded border bg-green/15 text-green border-green/30" title="Automatic _meta/keep-out.txt write, stage, and /land publish guard active">
                      keep-out ✓ ({icmStatus.keepOutTermCount ?? 0})
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-[10px] text-subtext0">Checking active workspace…</p>
              )}

              <button
                type="button"
                onClick={() => void handleOpenIcmGraph()}
                disabled={graphLoading}
                className="w-full text-xs px-3 py-1.5 bg-teal/20 text-teal border border-teal/30 rounded hover:bg-teal/30 transition-colors disabled:opacity-40"
              >
                {graphLoading ? 'Building link graph…' : '🕸️ Open Offline ICM Link Graph'}
              </button>

              {graphError && (
                <div className="text-[10px] text-red bg-red/10 border border-red/30 rounded px-2 py-1">
                  {graphError}
                </div>
              )}
            </div>

            {icmStatus && (
              <IcmStageRunnerCard
                icmStatus={icmStatus}
                onRefresh={refreshIcmStatus}
                onInjectPrompt={injectIntoChat}
                onOpenFile={onOpenIcmFile}
              />
            )}

            <p className="text-[11px] text-subtext0 leading-relaxed">
              Interpretable Context Methodology: folder structure is the agent architecture (L0 AGENTS.md → L1 CONTEXT.md → L2 stage contracts).
            </p>

            {ICM_STEPS.map((step) => renderCard(step))}
          </>
        )}

        {activeTab === 'engineering' && (
          <div className="space-y-4">
            <p className="text-[11px] text-subtext0 leading-relaxed">
              High-leverage design, review, and shipping workflows. Every workflow is also directly invokable by typing <code className="font-mono text-mauve">/</code> in the agent prompt.
            </p>
            {ENGINEERING_GROUPS.map((group) => (
              <div key={group.title} className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-subtext0 px-0.5">
                  {group.title}
                </div>
                <div className="space-y-2">
                  {group.items.map((card) => renderCard(card))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Offline ICM Link Graph Modal */}
      {graphData && (
        <IcmGraphModal
          graph={graphData}
          cwd={graphData.cwd}
          onClose={() => setGraphData(null)}
          onOpenFile={
            onOpenIcmFile && graphData.cwd
              ? (relPath) => {
                  void onOpenIcmFile(graphData.cwd, relPath);
                  setGraphData(null);
                }
              : undefined
          }
        />
      )}
    </div>
  );
};

export default WorkflowsPanel;
