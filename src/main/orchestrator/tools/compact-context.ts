import type { ToolDefinition, ToolResult, OrchestratorStreamEvent } from '../types';
import type { CompactionMode } from '../providers/types';
import type { SessionManager } from '../session-manager';
import { stripLoneSurrogates } from '../compaction';

const CHARS_PER_TOKEN = 2.5;

export interface CompactionSessionBinding {
  sessionManager: SessionManager;
  emit?: (ev: OrchestratorStreamEvent) => void;
}

const activeCompactionSessions = new Map<string, CompactionSessionBinding>();

/**
 * Bind an active loop's SessionManager and event emitter by sessionId so
 * `compact_context` always compacts the calling run's session (including
 * parallel slots and delegated sub-agents) rather than a global active session.
 */
export function registerCompactionSession(
  sessionId: string,
  sessionManager: SessionManager,
  emit?: (ev: OrchestratorStreamEvent) => void,
): void {
  if (!sessionId) return;
  activeCompactionSessions.set(sessionId, { sessionManager, emit });
}

export function unregisterCompactionSession(
  sessionId: string,
  sessionManager?: SessionManager,
): void {
  if (!sessionId) return;
  const current = activeCompactionSessions.get(sessionId);
  if (!current) return;
  if (sessionManager && current.sessionManager !== sessionManager) return;
  activeCompactionSessions.delete(sessionId);
}

/**
 * Factory for the `compact_context` tool used when `compactionMode === 'model'`.
 * Lets the model decide *when* to compact and write its own structured handoff
 * summary, persisting a standard compaction entry into the calling run's SessionManager.
 */
export function createCompactContextTool(
  getDefaultSessionManager: () => SessionManager | null,
  emitEvent?: (ev: OrchestratorStreamEvent) => void,
  getCompactionMode?: () => CompactionMode,
): ToolDefinition {
  return {
    id: 'compact_context',
    description:
      'Self-compact older conversation history using your own concise handoff summary. ' +
      'Call this when context usage is getting high (e.g. >60%) or after completing a major phase. ' +
      'Include the user goal, key decisions, files read/modified, errors resolved, and remaining next steps.',
    parameters: [
      {
        name: 'summary',
        type: 'string',
        description:
          'Concise structured summary to preserve across compaction (goal, decisions, file paths, current state, next steps).',
        required: true,
      },
    ],
    async execute(args, ctx): Promise<ToolResult> {
      if (getCompactionMode && getCompactionMode() !== 'model') {
        return {
          success: false,
          output: 'compact_context is only available when Compaction Mode is set to Model.',
          error: 'CompactionModeDenied',
        };
      }

      let sm: SessionManager | null = null;
      let targetEmit = emitEvent;

      if (ctx?.sessionId) {
        const bound = activeCompactionSessions.get(ctx.sessionId);
        if (bound) {
          sm = bound.sessionManager;
          targetEmit = bound.emit ?? emitEvent;
        } else {
          // Never fall back to a different session if the caller specified a sessionId
          const fallback = getDefaultSessionManager();
          if (fallback && typeof fallback.getSessionId === 'function' && fallback.getSessionId() === ctx.sessionId) {
            sm = fallback;
          } else {
            return {
              success: false,
              output: `Session "${ctx.sessionId}" is no longer active; skipping compaction to avoid modifying another session.`,
            };
          }
        }
      } else {
        sm = getDefaultSessionManager();
      }

      if (!sm) {
        return { success: false, output: 'No active session available to compact.' };
      }

      const rawSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
      if (!rawSummary) {
        return {
          success: false,
          output: 'Missing required parameter: summary (provide a concise handoff summary to preserve).',
        };
      }

      const candidates = sm.getCompactionCandidates();
      if (candidates.length === 0) {
        return {
          success: false,
          output: 'No older conversation history qualifies for compaction yet — keep working normally.',
        };
      }

      const cleanSummary = stripLoneSurrogates(rawSummary.slice(0, 6000));
      const lastCandidate = candidates[candidates.length - 1];
      const branch = typeof sm.getBranch === 'function' ? sm.getBranch() : [];
      const lastCandidateIdx = branch.findIndex((e) => e.id === lastCandidate.id);
      let firstKeptEntryId = '';
      if (lastCandidateIdx >= 0) {
        for (let i = lastCandidateIdx + 1; i < branch.length; i++) {
          if (branch[i].type !== 'compaction') {
            firstKeptEntryId = branch[i].id;
            break;
          }
        }
      }
      if (!firstKeptEntryId) {
        firstKeptEntryId = sm.getLeafId() ?? '';
      }

      const tokensBefore = sm.getTokenUsage();
      sm.appendCompaction(cleanSummary, firstKeptEntryId, tokensBefore);
      const tokensAfter = Math.max(
        Math.ceil(cleanSummary.length / CHARS_PER_TOKEN),
        sm.getTokenUsage(),
      );

      if (targetEmit) {
        try {
          targetEmit({
            type: 'compaction',
            requestId: ctx?.messageId || 'model-compact',
            summary: cleanSummary,
            contextUsage: sm.getTokenUsage(),
          });
        } catch {
          // Non-fatal UI notification
        }
      }

      return {
        success: true,
        output: `Context compacted by model (${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} est. tokens). Older turns replaced with your summary.`,
        metadata: {
          mode: 'model',
          tokensBefore,
          tokensAfter,
          compactedEntries: candidates.length,
        },
      };
    },
  };
}
