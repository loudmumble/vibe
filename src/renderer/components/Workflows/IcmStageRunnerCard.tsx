import React, { useEffect, useState } from 'react';
import type { IcmStageSummary, IcmWorkspaceStatus } from '../../../main/orchestrator/icm-types';

interface IcmStageRunnerCardProps {
  icmStatus: IcmWorkspaceStatus;
  onRefresh: () => Promise<void>;
  onInjectPrompt: (prompt: string) => void;
  onOpenFile?: (cwd: string, relPath: string) => void | Promise<void>;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return String(tokens);
}

const IcmStageRunnerCard: React.FC<IcmStageRunnerCardProps> = ({
  icmStatus,
  onRefresh,
  onInjectPrompt,
  onOpenFile,
}) => {
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const [failPromptStage, setFailPromptStage] = useState<string | null>(null);
  const [failReason, setFailReason] = useState('');
  const [stageNotice, setStageNotice] = useState<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

  // Template instantiation state
  const templates = icmStatus.templates ?? [];
  const [selectedTemplate, setSelectedTemplate] = useState<string>(templates[0]?.name ?? '');
  const [templateDest, setTemplateDest] = useState('');
  const [templateInstanceName, setTemplateInstanceName] = useState('');
  const [instantiating, setInstantiating] = useState(false);

  useEffect(() => {
    setBusyStage(null);
    setFailPromptStage(null);
    setFailReason('');
    setStageNotice(null);
    setTemplateDest('');
    setTemplateInstanceName('');
  }, [icmStatus.cwd]);

  useEffect(() => {
    if (templates.length > 0 && !templates.some((t) => t.name === selectedTemplate)) {
      setSelectedTemplate(templates[0].name);
    }
  }, [templates, selectedTemplate]);

  const stages = icmStatus.stages ?? [];
  const lintWarnings = icmStatus.lintWarnings ?? [];

  const isBlockedByPrior = (idx: number): IcmStageSummary | null => {
    for (let i = 0; i < idx; i++) {
      if (stages[i].checkStatus !== 'pass') return stages[i];
    }
    return null;
  };

  const handleCheckStage = async (
    stage: IcmStageSummary,
    mode: 'auto' | 'pass' | 'fail',
    reason?: string,
  ) => {
    setBusyStage(stage.contextFile);
    setStageNotice(null);
    try {
      const res = await window.electronAPI.orchestratorIcmCheckStage(
        stage.contextFile,
        mode,
        reason,
        icmStatus.cwd,
      );
      if (res.success) {
        setStageNotice({
          kind: 'success',
          message: res.output || `${stage.stageDir}: ${res.status ?? mode}`,
        });
        setFailPromptStage(null);
        setFailReason('');
      } else {
        setStageNotice({
          kind: 'error',
          message: res.error || res.reason || res.output || `Check failed for ${stage.stageDir}`,
        });
      }
      await onRefresh();
    } catch (err) {
      setStageNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to run stage check.',
      });
    } finally {
      setBusyStage(null);
    }
  };

  const handleOpenOutput = async (stage: IcmStageSummary, relPath: string) => {
    // Capture a pre-edit snapshot first if one doesn't exist yet so human edits can feed "Debug Context"
    if (!stage.hasSnapshot) {
      try {
        await window.electronAPI.orchestratorIcmSnapshotStage(stage.contextFile, icmStatus.cwd);
        void onRefresh();
      } catch {
        // Non-fatal
      }
    }
    if (onOpenFile && icmStatus.cwd) {
      await onOpenFile(icmStatus.cwd, relPath);
    }
  };

  const handleDebugContext = async (stage: IcmStageSummary) => {
    setBusyStage(stage.contextFile);
    setStageNotice(null);
    try {
      const res = await window.electronAPI.orchestratorIcmStageDiff(stage.contextFile, icmStatus.cwd);
      if (!res.success) {
        setStageNotice({ kind: 'error', message: res.error ?? 'Failed to compute human-edit diff.' });
        return;
      }
      if (!res.hasEdits || !res.suggestedPrompt) {
        setStageNotice({
          kind: 'info',
          message: `No human edits detected in ${stage.stageDir} outputs since the last agent snapshot. Edit the output file first, then click Debug Context.`,
        });
        return;
      }
      onInjectPrompt(res.suggestedPrompt);
      setStageNotice({
        kind: 'success',
        message: `Loaded "Debug the Context" prompt for ${stage.stageDir} (${res.editedFiles?.length ?? 1} edited file(s)).`,
      });
    } catch (err) {
      setStageNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to compute human-edit diff.',
      });
    } finally {
      setBusyStage(null);
    }
  };

  const handleInstantiate = async () => {
    if (!selectedTemplate || !templateDest.trim()) return;
    setInstantiating(true);
    setStageNotice(null);
    try {
      const res = await window.electronAPI.orchestratorIcmInstantiateTemplate(
        selectedTemplate,
        templateDest.trim(),
        templateInstanceName.trim() || undefined,
        icmStatus.cwd,
      );
      if (!res.success) {
        setStageNotice({ kind: 'error', message: res.error ?? 'Template instantiation failed.' });
        return;
      }
      setStageNotice({
        kind: 'success',
        message: `Created ${res.createdPaths?.length ?? 1} file(s) from _templates/${selectedTemplate}.`,
      });
      setTemplateDest('');
      setTemplateInstanceName('');
      await onRefresh();
      if (res.primaryFile && onOpenFile && icmStatus.cwd) {
        await onOpenFile(icmStatus.cwd, res.primaryFile);
      }
    } catch (err) {
      setStageNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Template instantiation failed.',
      });
    } finally {
      setInstantiating(false);
    }
  };

  if (stages.length === 0 && lintWarnings.length === 0 && templates.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2">
      {/* Shared action feedback banner */}
      {stageNotice && (
        <div
          className={`flex items-start justify-between gap-2 text-[10px] px-2.5 py-1.5 rounded border ${
            stageNotice.kind === 'success'
              ? 'bg-green/15 text-green border-green/30'
              : stageNotice.kind === 'error'
                ? 'bg-red/15 text-red border-red/30'
                : 'bg-blue/15 text-blue border-blue/30'
          }`}
        >
          <span className="leading-snug break-words">{stageNotice.message}</span>
          <button
            type="button"
            onClick={() => setStageNotice(null)}
            className="opacity-75 hover:opacity-100 flex-shrink-0"
          >
            {'\u00D7'}
          </button>
        </div>
      )}

      {/* Phase 4: Catalog-Drift & Contract Lint Warnings */}
      {lintWarnings.length > 0 && (
        <div className="rounded-lg border border-yellow/30 bg-yellow/10 p-2.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-yellow">
              ⚠ Catalog &amp; Budget Lint ({lintWarnings.length})
            </span>
          </div>
          <div className="space-y-1">
            {lintWarnings.map((w, i) => (
              <div key={`${w.code}-${w.file}-${i}`} className="text-[10px] text-subtext1 leading-snug flex items-start gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenFile && icmStatus.cwd && void onOpenFile(icmStatus.cwd, w.file)}
                  className="font-mono text-yellow hover:underline flex-shrink-0"
                  title={`Open ${w.file}`}
                >
                  {w.file}
                </button>
                <span className="text-subtext0">— {w.message}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Phase 1, 2 & 5: Native Stage Pipeline + Stop-and-Check Gate + Context Debugger */}
      {stages.length > 0 && (
        <div className="rounded-lg border border-surface1 bg-surface0 p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-mauve">
              🚦 Stage Pipeline &amp; Stop-and-Check
            </span>
            <span className="text-[9px] font-mono text-overlay1">
              {stages.filter((s) => s.checkStatus === 'pass').length}/{stages.length} passed
            </span>
          </div>

          <div className="space-y-1.5">
            {stages.map((stage, idx) => {
              const priorBlocker = isBlockedByPrior(idx);
              const isBusy = busyStage === stage.contextFile;
              const statusColor =
                stage.checkStatus === 'pass'
                  ? 'bg-green/15 text-green border-green/30'
                  : stage.checkStatus === 'fail'
                    ? 'bg-red/15 text-red border-red/30'
                    : 'bg-surface1 text-subtext0 border-surface2';
              const statusLabel =
                stage.checkStatus === 'pass'
                  ? '✓ pass'
                  : stage.checkStatus === 'fail'
                    ? '✗ fail'
                    : '○ pending';

              return (
                <div
                  key={stage.contextFile}
                  className="rounded border border-surface1 bg-base/70 p-2 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => onOpenFile && icmStatus.cwd && void onOpenFile(icmStatus.cwd, stage.contextFile)}
                      className="text-[11px] font-semibold text-text hover:text-mauve text-left truncate"
                      title={`Open ${stage.contextFile}`}
                    >
                      {stage.stageDir}
                    </button>
                    <div className="flex items-center gap-1 flex-wrap">
                      <span
                        className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                          stage.budget.overBudget
                            ? 'bg-peach/15 text-peach border-peach/30'
                            : 'bg-teal/10 text-teal border-teal/25'
                        }`}
                        title={`L0=${stage.budget.l0Tokens}, L1=${stage.budget.l1Tokens}, L2=${stage.budget.l2Tokens}, Inputs=${stage.budget.l3l4Tokens} tokens`}
                      >
                        ~{formatTokenCount(stage.budget.estimatedTokens)}/{formatTokenCount(stage.budget.budgetTokens)} tok
                      </span>
                      {stage.declaredTools && (
                        <span
                          className="text-[9px] font-mono px-1.5 py-0.5 rounded border bg-surface1 text-subtext0 border-surface2"
                          title={`Stage-scoped tools: ${stage.declaredTools.join(', ')}`}
                        >
                          🔧 {stage.declaredTools.length}
                        </span>
                      )}
                      <span className={`text-[9px] font-mono px-1.5 py-0.5 rounded border ${statusColor}`}>
                        {statusLabel}
                      </span>
                    </div>
                  </div>

                  {stage.checkStatus === 'fail' && stage.checkReason && (
                    <div className="text-[10px] text-red bg-red/10 border border-red/25 rounded px-2 py-1 leading-snug">
                      fail: {stage.checkReason}
                    </div>
                  )}

                  <div className="flex items-center gap-1 flex-wrap">
                    <button
                      type="button"
                      disabled={isBusy || Boolean(priorBlocker)}
                      onClick={() => onInjectPrompt(`/icm.run ${stage.stageDir}`)}
                      title={
                        priorBlocker
                          ? `Blocked: pass "${priorBlocker.stageDir}" first`
                          : `Run ${stage.stageDir} in stage-scoped context`
                      }
                      className="text-[10px] px-2 py-0.5 rounded bg-mauve/20 text-mauve border border-mauve/30 hover:bg-mauve/30 disabled:opacity-40 transition-colors"
                    >
                      ▶ Run
                    </button>

                    {priorBlocker && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onInjectPrompt(`/icm.run ${stage.stageDir} --force`)}
                        title={`Force run ${stage.stageDir} bypassing prior check.md gate`}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-surface1 text-subtext0 border border-surface2 hover:text-text transition-colors"
                      >
                        Force
                      </button>
                    )}

                    {stage.existingOutputs.length > 0 && onOpenFile && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleOpenOutput(stage, stage.existingOutputs[0])}
                        title={`Open ${stage.existingOutputs[0]} in editor`}
                        className="text-[10px] px-2 py-0.5 rounded bg-surface1 text-text border border-surface2 hover:bg-surface2 transition-colors"
                      >
                        📄 Output
                      </button>
                    )}

                    {stage.checkKind === 'script' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleCheckStage(stage, 'auto')}
                        title={stage.checkCommand ? `Run: ${stage.checkCommand}` : 'Run script check'}
                        className="text-[10px] px-2 py-0.5 rounded bg-teal/15 text-teal border border-teal/30 hover:bg-teal/25 disabled:opacity-40 transition-colors"
                      >
                        ⚡ Check
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleCheckStage(stage, 'pass')}
                      title="Record pass in check.md (scans _meta/keep-out.txt first)"
                      className="text-[10px] px-1.5 py-0.5 rounded bg-green/15 text-green border border-green/30 hover:bg-green/25 disabled:opacity-40 transition-colors"
                    >
                      ✓ Pass
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setFailPromptStage(failPromptStage === stage.contextFile ? null : stage.contextFile);
                        setFailReason('');
                      }}
                      title="Record fail: <why> in check.md and hard-stop pipeline"
                      className="text-[10px] px-1.5 py-0.5 rounded bg-red/15 text-red border border-red/30 hover:bg-red/25 disabled:opacity-40 transition-colors"
                    >
                      ✗ Fail
                    </button>

                    {stage.hasSnapshot && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDebugContext(stage)}
                        title="Diff your manual edits against the agent draft and propose L2/L3 rule updates"
                        className="text-[10px] px-2 py-0.5 rounded bg-blue/15 text-blue border border-blue/30 hover:bg-blue/25 disabled:opacity-40 transition-colors"
                      >
                        🧠 Debug Context
                      </button>
                    )}
                  </div>

                  {failPromptStage === stage.contextFile && (
                    <div className="flex gap-1 pt-1">
                      <input
                        type="text"
                        value={failReason}
                        onChange={(e) => setFailReason(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && failReason.trim()) {
                            void handleCheckStage(stage, 'fail', failReason.trim());
                          }
                        }}
                        placeholder="Why did this stage fail?"
                        className="flex-1 text-[10px] bg-base border border-red/40 rounded px-2 py-1 text-text placeholder-subtext0 focus:outline-none focus:border-red"
                        autoFocus
                      />
                      <button
                        type="button"
                        disabled={!failReason.trim() || isBusy}
                        onClick={() => void handleCheckStage(stage, 'fail', failReason.trim())}
                        className="text-[10px] px-2 py-1 rounded bg-red/20 text-red border border-red/40 hover:bg-red/30 disabled:opacity-40"
                      >
                        Save fail
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Phase 4: Deterministic One-Click Instantiation from _templates/ */}
      {templates.length > 0 && (
        <div className="rounded-lg border border-surface1 bg-surface0 p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-sapphire">
              📋 New from _templates/ ({templates.length})
            </span>
          </div>
          <div className="space-y-1.5">
            <select
              value={selectedTemplate}
              onChange={(e) => setSelectedTemplate(e.target.value)}
              className="w-full text-[11px] bg-base border border-surface1 rounded px-2 py-1 text-text focus:border-mauve focus:outline-none font-mono"
            >
              {templates.map((t) => (
                <option key={t.relPath} value={t.name}>
                  {t.name} ({t.kind})
                </option>
              ))}
            </select>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={templateDest}
                onChange={(e) => setTemplateDest(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && templateDest.trim()) void handleInstantiate();
                }}
                placeholder="Destination path (e.g. 03_review/CONTEXT.md)"
                className="flex-1 text-[11px] bg-base border border-surface1 rounded px-2 py-1 text-text placeholder-subtext0 focus:border-mauve focus:outline-none font-mono"
              />
              <button
                type="button"
                disabled={instantiating || !selectedTemplate || !templateDest.trim()}
                onClick={() => void handleInstantiate()}
                className="text-[11px] px-2.5 py-1 rounded bg-sapphire/20 text-sapphire border border-sapphire/30 hover:bg-sapphire/30 disabled:opacity-40 transition-colors flex-shrink-0"
              >
                {instantiating ? 'Copying…' : 'Create'}
              </button>
            </div>
            <input
              type="text"
              value={templateInstanceName}
              onChange={(e) => setTemplateInstanceName(e.target.value)}
              placeholder="Optional {{name}} value (defaults to destination basename)"
              className="w-full text-[10px] bg-base border border-surface1 rounded px-2 py-1 text-text placeholder-subtext0 focus:border-mauve focus:outline-none"
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default IcmStageRunnerCard;
