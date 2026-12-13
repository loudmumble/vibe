import React, { useEffect, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type { GoalGateStrictness, GoalWorkflowConfig } from '../../../main/orchestrator/goal-types';

/**
 * Clean, structured settings card for Vibe's Compaction-Pinned `/goal` Workflow
 * and 3-Axis Geometric Reasoner Verification Gate.
 *
 * Lives inside Settings ▸ Goals & Prompts (utilizing the spacious Prompts tab
 * without adding clutter to the top tab bar). Uses 2-column paired grids to avoid
 * wasted horizontal space and keep vertical scrolling minimal.
 */
export const GoalWorkflowSettingsSection: React.FC = () => {
  const goalWorkflowConfig = useOrchestratorStore((s) => s.goalWorkflowConfig);
  const loadGoalWorkflowConfig = useOrchestratorStore((s) => s.loadGoalWorkflowConfig);
  const saveGoalWorkflowConfig = useOrchestratorStore((s) => s.saveGoalWorkflowConfig);

  const [verifyCmdDraft, setVerifyCmdDraft] = useState(goalWorkflowConfig.verifyCommand ?? '');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void loadGoalWorkflowConfig();
  }, [loadGoalWorkflowConfig]);

  useEffect(() => {
    setVerifyCmdDraft(goalWorkflowConfig.verifyCommand ?? '');
  }, [goalWorkflowConfig.verifyCommand]);

  const applyPatch = async (patch: Partial<GoalWorkflowConfig>, savedLabel = 'Saved') => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await saveGoalWorkflowConfig(patch);
      if (res.success) {
        setStatus({ ok: true, text: savedLabel });
      } else {
        setStatus({ ok: false, text: res.error || 'Failed to save goal workflow settings' });
      }
    } finally {
      setBusy(false);
    }
  };

  const toggleCardCls = (active: boolean) =>
    `flex items-start gap-2 rounded border px-2.5 py-2 cursor-pointer transition-colors ${
      active
        ? 'bg-mauve/10 border-mauve/40 text-text'
        : 'bg-surface0 border-surface1 text-subtext0 hover:border-surface2'
    }`;

  return (
    <div className="panel p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-mauve">🎯 Goal Workflow &amp; Geometric Gate</h3>
          <p className="text-[10px] text-subtext0 mt-0.5">
            Configures <span className="font-mono text-text">/goal &lt;objective&gt;</span> compaction pinning, automatic context enrichment, and post-turn verification.
          </p>
        </div>
        {status && (
          <span
            role={status.ok ? 'status' : 'alert'}
            className={`text-[11px] font-medium shrink-0 ${status.ok ? 'text-green' : 'text-red'}`}
          >
            {status.text}
          </span>
        )}
      </div>

      {/* Section 1: Compaction-Pinned Contract & Phase Execution (2x2 balanced grid) */}
      <div className="space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-subtext0">
          Contract &amp; Execution Pipeline
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className={toggleCardCls(goalWorkflowConfig.pinGoalInCompaction)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.pinGoalInCompaction}
              disabled={busy}
              onChange={(e) => void applyPatch({ pinGoalInCompaction: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">Pin Goal in Compaction</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Prepends the compact goal contract verbatim above every summary so long runs never drift.
              </div>
            </div>
          </label>

          <label className={toggleCardCls(goalWorkflowConfig.autoEnrichContext)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.autoEnrichContext}
              disabled={busy}
              onChange={(e) => void applyPatch({ autoEnrichContext: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">Auto-Enrich Planning Context</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Injects deterministic git state, manifests, ICM status, and pinned folders on kickoff.
              </div>
            </div>
          </label>

          <label className={toggleCardCls(goalWorkflowConfig.strictDeterministicTools)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.strictDeterministicTools}
              disabled={busy}
              onChange={(e) => void applyPatch({ strictDeterministicTools: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">Strict Deterministic Tools</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Scopes <span className="font-mono">/goal</span> runs to file/diff/LSP/ICM tools + unified bash runner.
              </div>
            </div>
          </label>

          <label className={toggleCardCls(goalWorkflowConfig.icmKickoffEnabled)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.icmKickoffEnabled}
              disabled={busy}
              onChange={(e) => void applyPatch({ icmKickoffEnabled: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">ICM Architect Kickoff</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Adds an ICM contract/link check kickoff step automatically (or invoke per-run with <span className="font-mono">--icm</span>).
              </div>
            </div>
          </label>
        </div>
      </div>

      {/* Section 2: Geometric Reasoner Verification Gate */}
      <div className="border-t border-surface1 pt-3 space-y-2.5">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-subtext0">
          Geometric Reasoner Verification Gate
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className={toggleCardCls(goalWorkflowConfig.geometricGateEnabled)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.geometricGateEnabled}
              disabled={busy}
              onChange={(e) => void applyPatch({ geometricGateEnabled: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">Enable Geometric Gate</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Scores Coverage × Constraints × Coherence before completing a <span className="font-mono">/goal</span> run.
              </div>
            </div>
          </label>

          <label className={toggleCardCls(goalWorkflowConfig.deterministicVerifyFirst)}>
            <input
              type="checkbox"
              checked={goalWorkflowConfig.deterministicVerifyFirst}
              disabled={busy || !goalWorkflowConfig.geometricGateEnabled}
              onChange={(e) => void applyPatch({ deterministicVerifyFirst: e.target.checked })}
              className="mt-0.5 accent-mauve"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-text">Deterministic Verify First</div>
              <div className="text-[10px] text-subtext0 leading-snug">
                Runs typecheck/build/tests before scoring so hallucinated passes are caught immediately.
              </div>
            </div>
          </label>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-[11px] text-subtext0 block">Gate Strictness</span>
            <select
              value={goalWorkflowConfig.gateStrictness}
              disabled={busy || !goalWorkflowConfig.geometricGateEnabled}
              onChange={(e) =>
                void applyPatch({ gateStrictness: e.target.value as GoalGateStrictness })
              }
              className="input text-xs w-full"
            >
              <option value="balanced">Balanced (score ≥ 0.70, 0 violations)</option>
              <option value="strict">Strict (score ≥ 0.85, all criteria met)</option>
              <option value="advisory">Advisory (score &amp; report only)</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] text-subtext0 block">Max Remediation Retries</span>
            <input
              type="number"
              min={0}
              max={5}
              value={goalWorkflowConfig.maxRemediationRetries}
              disabled={busy || !goalWorkflowConfig.geometricGateEnabled || goalWorkflowConfig.gateStrictness === 'advisory'}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(parsed)) {
                  void applyPatch({ maxRemediationRetries: Math.max(0, Math.min(5, parsed)) });
                }
              }}
              className="input text-xs w-full font-mono"
            />
          </label>
        </div>

        <div className="space-y-1">
          <span className="text-[11px] text-subtext0 block">
            Verify Command Override <span className="text-overlay0">(blank = auto-detect typecheck / cargo / pytest)</span>
          </span>
          <div className="flex gap-1.5">
            <input
              type="text"
              value={verifyCmdDraft}
              disabled={busy || !goalWorkflowConfig.geometricGateEnabled || !goalWorkflowConfig.deterministicVerifyFirst}
              onChange={(e) => setVerifyCmdDraft(e.target.value)}
              placeholder="e.g. npm run typecheck && npm test"
              className="input text-xs font-mono flex-1"
            />
            <button
              type="button"
              disabled={busy || verifyCmdDraft === (goalWorkflowConfig.verifyCommand ?? '')}
              onClick={() => void applyPatch({ verifyCommand: verifyCmdDraft }, 'Command saved')}
              className="btn-secondary text-xs px-2.5 py-1 disabled:opacity-40"
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default GoalWorkflowSettingsSection;
