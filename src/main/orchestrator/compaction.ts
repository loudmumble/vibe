/**
 * ContextCompactor — Shared two-layer context management for all orchestrator engines.
 *
 * Extracted from AgentLoop to be reused by LegacyAgentLoop and MythosAgentLoop without
 * code duplication. This is the ONLY production-approved compaction implementation.
 *
 * Two-Layer Architecture (JetBrains NeurIPS 2025 + Aider + Cline research):
 *
 *  Layer 1 — Observation masking (zero LLM cost, always runs):
 *    • Replace old tool outputs with truncated placeholders
 *    • Deduplicate repeated file reads
 *    • Preserve landmark messages (errors, decisions)
 *    • Keep last 10 turns verbatim
 *
 *  Layer 2 — Budget-aware LLM summarization (only if Layer 1 isn't enough):
 *    • Summarize oldest 40% of remaining content
 *    • Hard-cap summary to ~500 tokens via structured prompt
 *    • Use SAME model as triggering agent (no VRAM thrash)
 */

import log from 'electron-log';
import { getAgent } from './agents';
import { hooksEngine } from './hooks-engine';
import { isLocalInferenceProvider, localInferenceScheduler } from './local-inference-scheduler';
import type { SessionManager } from './session-manager';
import type { ModelManager } from './model-manager';
import type { ProviderRegistry } from './providers/registry';
import type { AgentId, OrchestratorStreamEvent } from './types';
import type { ContentPart, ProviderMessage, ProviderId } from './providers/types';
import { countImageParts, IMAGE_ESTIMATE_CHARS } from './image-parts';
import { formatPinnedGoalBlock, stripPinnedGoalBlocks, type GoalWorkflowConfig } from './goal-contract';

/** Token estimation rate — matches agent-loop.ts and session-manager.ts. */
const CHARS_PER_TOKEN = 2.5;

// ─── Unicode safety ────────────────────────────────────────────────────────────

/**
 * Replace unpaired UTF-16 surrogates with U+FFFD (replacement character).
 *
 * JS strings are UTF-16, so slicing by character count (e.g. `.slice(-N)` during
 * compaction, or `.slice(0, N)` when truncating tool output) can cut a surrogate
 * pair in half — leaving an orphaned high (U+D800..U+DBFF) or low (U+DC00..U+DFFF)
 * surrogate. Such strings pass through `JSON.stringify` without error, but strict
 * JSON parsers (llama.cpp / nlohmann, Ollama) reject them with a parse error,
 * producing an HTTP 500 that aborts the whole session. Sanitizing outbound content
 * keeps request bodies valid no matter how the text was truncated upstream.
 */
export function stripLoneSurrogates(s: string): string {
  return s.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '�',
  );
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CompactorOptions {
  sessionManager: SessionManager;
  modelManager: ModelManager;
  providerRegistry: ProviderRegistry;
  emit: (event: OrchestratorStreamEvent) => void;
}

/** Result of a compaction attempt */
export interface CompactionResult {
  compacted: boolean;
  layer: 1 | 2 | null;
  tokensBefore?: number;
  tokensAfter?: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_COMPACTION_FAILURES = 3;

/** Tools whose output is ephemeral — included as a size note, not verbatim in summaries. */
const READ_TOOLS = new Set(['read_file', 'list_dir', 'glob', 'search_code', 'git_show', 'git_log', 'git_diff']);

/** Default compaction threshold ratio. Compact when context > this fraction of limit. */
const DEFAULT_THRESHOLD_RATIO = 0.75;

// Per-family compaction thresholds: smaller models need earlier compaction to preserve quality
const COMPACTION_THRESHOLD_BY_SIZE: Record<string, number> = {
  tiny:   0.50,   // 1-3B: very limited context, compact early
  small:  0.55,   // 7-9B: still constrained
  medium: 0.65,   // 14-15B: moderate headroom
  large:  0.75,   // 35B+: standard threshold
  cloud:  0.80,   // Cloud models: generous context windows
};

const FAMILY_COMPACTION_ADJUSTMENTS: Record<string, number> = {
  'phi': -0.10,      // Phi loses track fast, compact 10% earlier
  'gemma': -0.05,    // Gemma quality degrades past half context
  'qwen': 0.05,      // Qwen handles context well
  'deepseek': 0.05,  // DeepSeek efficient with context
  'llama': 0.0,      // Llama neutral
  'mistral': 0.0,    // Mistral neutral
};

function getFamilyCompactionAdjustment(modelName: string): number {
  const name = modelName.toLowerCase();
  for (const [family, adj] of Object.entries(FAMILY_COMPACTION_ADJUSTMENTS)) {
    if (name.includes(family)) return adj;
  }
  return 0;
}

export function getCompactionThreshold(modelInfo: { contextLength: number; provider: string } | undefined, modelName?: string): number {
  if (!modelInfo) return DEFAULT_THRESHOLD_RATIO;
  if (modelInfo.provider !== 'ollama' && modelInfo.provider !== 'llamacpp') return COMPACTION_THRESHOLD_BY_SIZE.cloud;

  const ctx = modelInfo.contextLength;
  let baseThreshold: number;
  if (ctx <= 8192)  baseThreshold = COMPACTION_THRESHOLD_BY_SIZE.tiny;
  else if (ctx <= 32768) baseThreshold = COMPACTION_THRESHOLD_BY_SIZE.small;
  else baseThreshold = 0.80;

  const familyAdj = getFamilyCompactionAdjustment(modelName || '');
  return Math.max(0.50, Math.min(0.90, baseThreshold + familyAdj));
}

// ─── Single-result output cap ──────────────────────────────────────────────────

/** A single tool result must never consume more than this fraction of the
 * context window. History compaction reduces accumulated turns; it cannot shrink
 * one oversized observation, and the over-limit request still reaches the provider
 * (→ 400 exceed_context_size). This is the per-result safety invariant. */
export const TOOL_OUTPUT_CONTEXT_FRACTION = 0.35;

/** Cap a single tool result to fit within remaining context. Deterministic
 * (not a heuristic): only truncates when over the limit, leaving normal/small
 * outputs untouched. Used by every engine at its tool-result sink so no single
 * engine can diverge.
 *
 * @param output - The raw tool output string
 * @param contextLimit - Total context window in tokens
 * @param currentUsage - Current context usage in tokens (0 if unknown)
 */
export function capToolOutput(output: string, contextLimit: number, currentUsage: number = 0): string {
  if (!output) return output;
  // Calculate remaining context budget
  const remainingTokens = Math.max(0, contextLimit - currentUsage);
  // Cap at 35% of remaining context, but NEVER drop to 0 chars when context is full —
  // otherwise every tiny tool result (e.g. 14 chars) gets replaced with a ~200-char
  // "Showing the first 0" warning that hides the result and triggers endless retry loops.
  const minReadableChars = Math.min(2000, Math.max(512, Math.floor(contextLimit * CHARS_PER_TOKEN * 0.08)));
  const maxChars = Math.max(
    minReadableChars,
    Math.floor(remainingTokens * CHARS_PER_TOKEN * TOOL_OUTPUT_CONTEXT_FRACTION),
  );
  if (output.length <= maxChars) return output;
  const notice =
    `\n\n[OUTPUT CAPPED — result was ${output.length} chars (~${Math.ceil(output.length / CHARS_PER_TOKEN)} tokens), ` +
    `${remainingTokens} tokens remaining (showing first ${maxChars} chars). ` +
    `Re-run with a narrower scope (read_file offset/limit, grep, head/sed).]`;
  const capped = stripLoneSurrogates(output.slice(0, maxChars)) + notice;
  // Never replace an output with a capped message that is longer than the output itself.
  return capped.length < output.length ? capped : output;
}

// ─── Cache-aware & structural compaction helpers ──────────────────────────────

/**
 * Group messages into indivisible API rounds so trimming/compaction NEVER splits
 * an assistant message containing `toolCalls` from its immediately following
 * `role === 'tool'` results (splitting them causes HTTP 400 provider errors).
 */
export function groupMessagesByApiRound(messages: ProviderMessage[]): ProviderMessage[][] {
  const rounds: ProviderMessage[][] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const round: ProviderMessage[] = [msg];
      i++;
      while (i < messages.length && messages[i].role === 'tool') {
        round.push(messages[i]);
        i++;
      }
      rounds.push(round);
    } else {
      rounds.push([msg]);
      i++;
    }
  }

  return rounds;
}

/**
 * Replace binary/multimodal `image`, `document`, and `media` `ContentPart` blocks
 * with compact text placeholders before summarization so binary payloads cannot
 * blow up the summarization context. Does not mutate the input messages.
 */
export function stripMediaForCompaction(messages: ProviderMessage[]): ProviderMessage[] {
  return messages.map((msg) => {
    if (!msg.contentParts || msg.contentParts.length === 0) {
      return msg;
    }

    let changed = false;
    const strippedParts: ContentPart[] = msg.contentParts.map((part) => {
      switch (part.type) {
        case 'image':
          changed = true;
          return { type: 'text', text: '[image omitted]' };
        case 'document':
          changed = true;
          return { type: 'text', text: `[document: ${part.name || 'unnamed'} omitted]` };
        case 'media':
          changed = true;
          return { type: 'text', text: `[media: ${part.name || 'unnamed'} omitted]` };
        case 'text':
        default:
          return part;
      }
    });

    return changed ? { ...msg, contentParts: strippedParts } : msg;
  });
}

/**
 * True when a `role: 'user'` message is a synthetic steering/recovery nudge
 * injected by the orchestrator loop (e.g. `STOP REPEATING:`, `COURSE CORRECTION:`,
 * Ralph-Loop continuation prompts, truncation continuations) rather than a real
 * prompt written by the user. Filtering these out prevents transient harness
 * nudges from being preserved as permanent "User requests:" after compaction.
 */
export function isSyntheticHarnessMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /^STOP REPEATING:/i.test(trimmed) ||
    /^STOP:\s+You (?:have )?called\b/i.test(trimmed) ||
    /^COURSE CORRECTION:/i.test(trimmed) ||
    /^Your previous response was cut off while making tool calls\b/i.test(trimmed) ||
    /^(?:\[Ralph-Loop \d+\/[^\]]+\]\s*)?Your last response was empty\b/i.test(trimmed) ||
    /^(?:\[Ralph-Loop \d+\/[^\]]+\]\s*)?(?:Your last response was empty\.\s*)?(?:Continue with the next step\b|If there are remaining steps, continue with the next one\.\s+If the task is already complete, reply with <promise>DONE<\/promise>)/i.test(trimmed) ||
    /^\[Observation(?:\s+from\s+[^\]]+)?\]/.test(trimmed) ||
    /^\[Geometric Reasoner Gate\b/i.test(trimmed)
  );
}

/**
 * Extract a concise verbatim bullet list of non-empty user prompts (excluding
 * tool results and synthetic harness nudges) so compaction summaries preserve
 * the user's exact requirements and constraints.
 */
export function extractVerbatimUserRequests(
  messages: ProviderMessage[],
  maxChars: number = 2000,
): string {
  if (maxChars <= 0) return '';

  const bullets: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'user') continue;

    let text = (msg.content ?? '').trim();
    if (!text && msg.contentParts && msg.contentParts.length > 0) {
      text = msg.contentParts
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join(' ')
        .trim();
    }

    if (!text || isSyntheticHarnessMessage(text)) continue;
    bullets.push(`- ${text}`);
  }

  if (bullets.length === 0) return '';

  const joined = bullets.join('\n');
  if (joined.length <= maxChars) return joined;

  const ellipsis = '...';
  if (maxChars <= ellipsis.length) {
    return stripLoneSurrogates(joined.slice(0, maxChars));
  }
  return stripLoneSurrogates(joined.slice(0, maxChars - ellipsis.length)) + ellipsis;
}

export interface MicrocompactCacheAwareOptions {
  tokenBudget: number;
  currentTokens: number;
  cacheBreakRatio?: number;
  keepRecentRounds?: number;
}

export interface MicrocompactCacheAwareResult {
  messages: ProviderMessage[];
  clearedCount: number;
  deferredForCache: boolean;
}

const MICROCOMPACT_TOOL_CHAR_THRESHOLD = 800;

/**
 * Cache-aware Layer 1 micro-compaction.
 *
 * When `currentTokens < tokenBudget * (cacheBreakRatio ?? 0.70)`, defers all
 * mutations (`deferredForCache: true`) so the Anthropic prompt cache prefix
 * stays intact. Otherwise clears bulky old `tool` result bodies (> 800 chars)
 * outside the last `keepRecentRounds` (default 4) atomic API rounds while
 * preserving atomic tool_use / tool_result round structure.
 */
export function microcompactCacheAware(
  messages: ProviderMessage[],
  options: MicrocompactCacheAwareOptions,
): MicrocompactCacheAwareResult {
  const cacheBreakRatio = options.cacheBreakRatio ?? 0.70;
  const keepRecentRounds = Math.max(0, options.keepRecentRounds ?? 4);

  if (options.currentTokens < options.tokenBudget * cacheBreakRatio) {
    return { messages, clearedCount: 0, deferredForCache: true };
  }

  const rounds = groupMessagesByApiRound(messages);
  const cutoffRoundIdx = Math.max(0, rounds.length - keepRecentRounds);

  let clearedCount = 0;
  const result: ProviderMessage[] = [];

  for (let r = 0; r < rounds.length; r++) {
    const round = rounds[r];
    if (r >= cutoffRoundIdx) {
      result.push(...round);
      continue;
    }

    for (const msg of round) {
      if (msg.role === 'tool' && msg.content.length > MICROCOMPACT_TOOL_CHAR_THRESHOLD) {
        clearedCount++;
        result.push({
          ...msg,
          content: `[cleared tool output: ${msg.content.length} chars]`,
        });
      } else {
        result.push(msg);
      }
    }
  }

  return { messages: result, clearedCount, deferredForCache: false };
}

/**
 * Shared outbound prompt-size clamp for all in-process engines (Pi, OpenMythos,
 * Legacy, AgentLoop). Prevents oversized assembled prompts (e.g. long reasoning
 * chains or recent large tool outputs) from exceeding `contextLimit` on local
 * servers (llama-server / Ollama) while preserving the live system prompt (idx 0),
 * compaction summaries, and the most recent message.
 */
export function clampProviderMessagesToBudget(
  providerMessages: ProviderMessage[],
  contextLimit: number,
  compactionMode: 'deterministic' | 'hybrid' | 'model' = 'hybrid',
  logPrefix = '[Compaction]',
): number {
  const estimateMsgTokens = (m: ProviderMessage): number => {
    const contentLen = (m.content ?? '').length;
    const toolCallsLen = m.toolCalls ? JSON.stringify(m.toolCalls).length : 0;
    const partsLen = m.contentParts
      ? m.contentParts.reduce((s, p) => s + (p.type === 'text' ? p.text.length : 1000), 0)
      : 0;
    return Math.ceil((contentLen + toolCallsLen + partsLen + 32) / CHARS_PER_TOKEN);
  };

  const reserveTokens = compactionMode === 'model'
    ? Math.floor(contextLimit * 0.10)
    : Math.floor(contextLimit * 0.35);
  const maxPromptTokens = Math.max(512, contextLimit - reserveTokens);
  let estimatedTokens = providerMessages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);

  if (estimatedTokens <= maxPromptTokens) {
    return estimatedTokens;
  }

  log.warn(`${logPrefix} Assembled prompt exceeds model limit (${estimatedTokens} est. tokens vs ${maxPromptTokens} max) — clamping before send`);

  // Trim oldest non-system messages first (preserving index 0 system prompt and compaction summaries).
  // Keep assistant.toolCalls paired atomically with immediately following role === 'tool' results
  // so cloud providers (Anthropic/OpenAI/Google) never receive orphaned tool_result blocks (HTTP 400).
  let trimIdx = 1;
  while (estimatedTokens > maxPromptTokens && trimIdx < providerMessages.length - 1) {
    if (providerMessages[trimIdx].role === 'system') {
      trimIdx++;
      continue;
    }
    let groupLen = 1;
    if (
      providerMessages[trimIdx].role === 'assistant' &&
      providerMessages[trimIdx].toolCalls &&
      providerMessages[trimIdx].toolCalls!.length > 0
    ) {
      while (
        trimIdx + groupLen < providerMessages.length &&
        providerMessages[trimIdx + groupLen].role === 'tool'
      ) {
        groupLen++;
      }
      // Never split or delete the active trailing tool round at the end of the conversation
      if (trimIdx + groupLen >= providerMessages.length) {
        break;
      }
    }
    const removed = providerMessages.splice(trimIdx, groupLen);
    for (const r of removed) {
      estimatedTokens -= estimateMsgTokens(r);
    }
  }

  // Still over: trim historical system messages (keep index 0 live system prompt & trailing round)
  let sysIdx = 1;
  while (estimatedTokens > maxPromptTokens && sysIdx < providerMessages.length - 1) {
    if (providerMessages[sysIdx].role !== 'system') {
      sysIdx++;
      continue;
    }
    const removed = providerMessages.splice(sysIdx, 1)[0];
    estimatedTokens -= estimateMsgTokens(removed);
  }

  // Retained active trailing tool round: reduce content across ALL tool results in the
  // trailing round while preserving assistant.toolCalls and every matching toolCallId.
  if (estimatedTokens > maxPromptTokens && providerMessages.length > 2) {
    let trailingToolStart = providerMessages.length;
    while (trailingToolStart > 1 && providerMessages[trailingToolStart - 1].role === 'tool') {
      trailingToolStart--;
    }
    const assistantIdx = trailingToolStart - 1;
    if (
      trailingToolStart < providerMessages.length &&
      assistantIdx >= 1 &&
      providerMessages[assistantIdx].role === 'assistant' &&
      (providerMessages[assistantIdx].toolCalls?.length ?? 0) > 0
    ) {
      const nonToolTokens = providerMessages
        .slice(0, trailingToolStart)
        .reduce((sum, m) => sum + estimateMsgTokens(m), 0);
      const toolCount = providerMessages.length - trailingToolStart;
      const availableForToolsTokens = Math.max(
        toolCount * 32,
        Math.floor((maxPromptTokens - nonToolTokens) * 0.9),
      );
      const totalToolChars = providerMessages
        .slice(trailingToolStart)
        .reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
      const budgetToolChars = Math.max(toolCount * 64, availableForToolsTokens * CHARS_PER_TOKEN);

      if (totalToolChars > budgetToolChars) {
        const suffix = '\n\n[... truncated by safety layer]';
        for (let i = trailingToolStart; i < providerMessages.length; i++) {
          const msg = providerMessages[i];
          if (!msg.content) continue;
          const share = Math.max(
            64,
            Math.floor((msg.content.length / totalToolChars) * budgetToolChars) - suffix.length,
          );
          if (msg.content.length > share) {
            msg.content = stripLoneSurrogates(msg.content.slice(0, share)) + suffix;
          }
        }
        estimatedTokens = providerMessages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
      }

      // If still over budget and the trailing assistant turn itself has a huge text preamble,
      // trim only its text content (preserving toolCalls intact).
      if (estimatedTokens > maxPromptTokens && providerMessages[assistantIdx].content) {
        const maxAssistChars = Math.max(256, Math.floor(maxPromptTokens * 0.15 * CHARS_PER_TOKEN));
        if (providerMessages[assistantIdx].content!.length > maxAssistChars) {
          providerMessages[assistantIdx].content =
            stripLoneSurrogates(providerMessages[assistantIdx].content!.slice(0, maxAssistChars)) +
            '\n\n[... truncated by safety layer]';
          estimatedTokens = providerMessages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
        }
      }
    }
  }

  // Extreme overflow: truncate huge last message or system prompt
  if (estimatedTokens > maxPromptTokens && providerMessages.length > 0) {
    const lastMsg = providerMessages.length > 1 ? providerMessages[providerMessages.length - 1] : null;
    if (lastMsg && lastMsg.content) {
      const allowedLastMsgChars = Math.floor(maxPromptTokens * 0.6 * CHARS_PER_TOKEN);
      if (lastMsg.content.length > allowedLastMsgChars) {
        lastMsg.content = stripLoneSurrogates(lastMsg.content.slice(0, allowedLastMsgChars)) + '\n\n[... truncated by safety layer]';
      }
    }
    const nonSystemTokens = providerMessages
      .slice(1)
      .reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    const availableForSystem = Math.max(1500, (maxPromptTokens - nonSystemTokens) * CHARS_PER_TOKEN);
    if (providerMessages[0].role === 'system' && providerMessages[0].content && providerMessages[0].content.length > availableForSystem) {
      const limit = Math.floor(availableForSystem);
      providerMessages[0].content = stripLoneSurrogates(providerMessages[0].content.slice(0, limit)) + '\n\n[System prompt truncated to fit context window]';
    }
    estimatedTokens = providerMessages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
  }

  return estimatedTokens;
}

// ─── ContextCompactor ─────────────────────────────────────────────────────────

export class ContextCompactor {
  private _compactionFailures = 0;

  constructor(private readonly opts: CompactorOptions) {}

  // ─── Public API ─────────────────────────────────────────────────────────────

  /**
   * Automatic compaction gate — checks whether compaction is needed and applies it.
   * Call this at the start of each iteration in the engine loop.
   *
   * @param requestId   Current run's request ID (for event emission)
   * @param contextLimit  Model's full context size in tokens
   * @param signal      AbortSignal from the current run
   * @param agentId     Current agent (used to pick the compaction model)
   * @param modelName   Current active model name for threshold detection
   * @returns A CompactionResult describing what was done
   */
  async maybeCompact(
    requestId: string,
    contextLimit: number,
    signal: AbortSignal,
    agentId: AgentId,
    modelName?: string,
    triggerRatioOverride?: number,
  ): Promise<CompactionResult> {
    const compactionMode =
      (typeof this.opts.providerRegistry.getSettings === 'function'
        ? this.opts.providerRegistry.getSettings()?.compactionMode
        : undefined) ?? 'hybrid';

    const assignment = this.opts.modelManager.getAssignment(agentId);
    const activeModelName = modelName ?? assignment?.modelName;
    const modelInfo = activeModelName ? this.opts.modelManager.getModel(activeModelName) : undefined;
    const defaultRatio = getCompactionThreshold(
      modelInfo ? { contextLength: contextLimit, provider: modelInfo.provider } : undefined,
      activeModelName
    );
    const ratio = triggerRatioOverride !== undefined
      ? Math.min(defaultRatio, triggerRatioOverride)
      : defaultRatio;

    // Model self-compaction mode: stay hands-off so the model decides when and what
    // to compact via `compact_context`, intervening ONLY at the >=90% hard overflow guard
    // against the real contextLimit (ignoring any reduced triggerRatioOverride).
    const effectiveRatio = compactionMode === 'model' ? Math.max(0.90, defaultRatio) : ratio;
    const threshold = Math.floor(contextLimit * effectiveRatio);
    if (!this.opts.sessionManager.shouldCompact(threshold)) {
      return { compacted: false, layer: null };
    }
    if (signal.aborted) return { compacted: false, layer: null };

    // ── Layer 1: Cache-aware microcompaction + observation masking ──────────
    const estimateMsgChars = (m: {
      role?: string;
      content?: string;
      contentParts?: unknown;
      toolCalls?: unknown;
      toolCallId?: string;
      toolName?: string;
    }): number => {
      let chars = 24 + (m.role?.length ?? 0) + (m.content?.length ?? 0) + (m.toolCallId?.length ?? 0) + (m.toolName?.length ?? 0);
      const imageCount = countImageParts(m);
      if (imageCount > 0) {
        chars += imageCount * IMAGE_ESTIMATE_CHARS;
      }
      if (m.toolCalls && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
        chars += JSON.stringify(m.toolCalls).length;
      }
      return chars;
    };
    const ctx = this.opts.sessionManager.buildSessionContext();
    const originalChars = ctx.messages.reduce((sum, m) => sum + estimateMsgChars(m), 0);
    const currentTokens = Math.ceil(originalChars / CHARS_PER_TOKEN);

    if (compactionMode === 'model') {
      const pct = contextLimit > 0 ? Math.round((currentTokens / contextLimit) * 100) : 100;
      log.warn(
        `[ContextCompactor] Model self-compaction safety guard triggered at ${currentTokens}/${contextLimit} tokens (${pct}% >= 90%)`,
      );
    }

    const providerMsgs: ProviderMessage[] = ctx.messages.map((m) => ({
      role: m.role as ProviderMessage['role'],
      content: m.content || '',
      ...(m.contentParts && m.contentParts.length > 0 ? { contentParts: m.contentParts } : {}),
      ...(m.toolCalls && m.toolCalls.length > 0
        ? { toolCalls: m.toolCalls.map((tc) => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments })) }
        : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
    }));

    // Preserve prompt cache prefix on cloud/Anthropic models until cacheBreakRatio (0.70);
    // small local models with lower thresholds (0.50-0.65) still compact at their ratio.
    const isLocalModel = modelInfo?.provider === 'ollama' || modelInfo?.provider === 'llamacpp';
    const cacheBreakRatio = isLocalModel ? Math.min(0.70, effectiveRatio) : 0.70;
    const micro = microcompactCacheAware(providerMsgs, {
      tokenBudget: contextLimit,
      currentTokens,
      cacheBreakRatio,
    });

    if (micro.deferredForCache) {
      log.info(
        `[ContextCompactor] Layer 1 deferred to preserve prompt cache prefix (${currentTokens} < ${Math.floor(contextLimit * cacheBreakRatio)} tokens)`,
      );
      return { compacted: false, layer: null };
    }

    log.info('[ContextCompactor] Context approaching limit — applying observation masking (Layer 1)');

    // Measure Layer 1 savings using SessionManager.maskObservations (what the engine
    // actually sends to the provider). Do not credit unapplied microcompactCacheAware
    // savings here, otherwise Layer 1 falsely reports "sufficient" and prevents Layer 2
    // from ever compacting the session when raw usage reaches 100%.
    const maskedMessages = this.opts.sessionManager.maskObservations(ctx.messages);
    const maskedChars = maskedMessages.reduce((sum, m) => sum + estimateMsgChars(m), 0);
    const maskedTokens = maskedChars / CHARS_PER_TOKEN;
    const savedPct = originalChars > 0 ? Math.round((1 - maskedChars / originalChars) * 100) : 0;
    log.info(
      `[ContextCompactor] Layer 1: ${originalChars} → ${maskedChars} chars (${savedPct}% reduction, microCleared=${micro.clearedCount})`,
    );

    // Deterministic-only mode: never invoke an LLM summarization call — stop at Layer 1
    // (observation masking + round-atomic request clamping). When raw session usage has
    // overflowed >= 100% of contextLimit, persist a deterministic extractive boundary so
    // SessionManager does not stay permanently pegged above 100%.
    if (compactionMode === 'deterministic') {
      const rawUsage = typeof this.opts.sessionManager.getTokenUsage === 'function'
        ? this.opts.sessionManager.getTokenUsage()
        : currentTokens;
      if (contextLimit > 0 && rawUsage >= contextLimit) {
        this._commitDeterministicCompaction(requestId, contextLimit, 0.75);
      }
      log.info('[ContextCompactor] Deterministic mode active — skipping Layer 2 LLM summarization');
      return { compacted: true, layer: 1, tokensBefore: currentTokens, tokensAfter: Math.ceil(maskedTokens) };
    }

    // Layer 1 masking is transient (it does not mutate SessionManager). Once raw session
    // usage reaches >= 85% (or effectiveRatio if higher, e.g. 90% in model mode), escalate
    // to Layer 2 so the session actually compacts instead of staying stuck at 100%.
    const rawEscalationThreshold = Math.floor(contextLimit * Math.max(effectiveRatio, 0.85));
    if (maskedTokens <= threshold && currentTokens < rawEscalationThreshold) {
      log.info(`[ContextCompactor] Layer 1 sufficient (${Math.round(maskedTokens)} vs threshold ${threshold}) — no LLM call needed`);
      return { compacted: true, layer: 1, tokensBefore: currentTokens, tokensAfter: Math.ceil(maskedTokens) };
    }

    // ── Layer 2: LLM Summarization ───────────────────────────────────────────
    log.info(
      maskedTokens <= threshold
        ? `[ContextCompactor] Raw session at ${currentTokens}/${contextLimit} tokens — escalating to Layer 2 summarization`
        : '[ContextCompactor] Layer 1 insufficient — running budget-aware summarization (Layer 2)',
    );
    return this._runLayer2(requestId, contextLimit, signal, agentId);
  }

  /**
   * Force compaction regardless of current usage — triggered by the UI "Compact" button.
   * Honors `deterministic` compaction mode (zero LLM calls) and otherwise runs Layer 2
   * with automatic deterministic fallback if Layer 2 fails or returns empty.
   */
  async forceCompact(
    requestId: string,
    contextLimit: number,
    signal: AbortSignal,
    agentId: AgentId,
  ): Promise<CompactionResult> {
    log.info('[ContextCompactor] Manual (forced) compaction requested');

    const compactionMode =
      (typeof this.opts.providerRegistry.getSettings === 'function'
        ? this.opts.providerRegistry.getSettings()?.compactionMode
        : undefined) ?? 'hybrid';

    // Layer 1: always apply observation masking
    const ctx = this.opts.sessionManager.buildSessionContext();
    const originalChars = ctx.messages.reduce((sum, m) => sum + JSON.stringify(m).length, 0);
    const maskedMessages = this.opts.sessionManager.maskObservations(ctx.messages);
    const maskedChars = maskedMessages.reduce((sum, m) => sum + JSON.stringify(m).length, 0);
    const savedPct = originalChars > 0 ? Math.round((1 - maskedChars / originalChars) * 100) : 0;
    log.info(`[ContextCompactor] Force compact Layer 1: ${originalChars} → ${maskedChars} chars (${savedPct}% reduction)`);

    const candidates = this.opts.sessionManager.getCompactionCandidates();
    if (candidates.length === 0) {
      this.opts.emit({
        type: 'compaction',
        requestId,
        summary: '(Layer 1 masking applied, no conversation history to summarize)',
        contextUsage: this.opts.sessionManager.getTokenUsage(),
        // contextLimit intentionally omitted: callers pass fractional targets (50%/60%)
        // as contextLimit to tune compaction aggressiveness; emitting that value here
        // causes the UI to display a shrunken context window for the rest of the session.
        // The model's real context limit is already correct in the store from iteration/done events.
      });
      return { compacted: true, layer: 1, tokensBefore: Math.ceil(originalChars / CHARS_PER_TOKEN), tokensAfter: Math.ceil(maskedChars / CHARS_PER_TOKEN) };
    }

    if (compactionMode === 'deterministic') {
      return this._commitDeterministicCompaction(requestId, contextLimit, 0.5);
    }

    return this._runLayer2(requestId, contextLimit, signal, agentId, true);
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  private async _runLayer2(
    requestId: string,
    contextLimit: number,
    signal: AbortSignal,
    agentId: AgentId,
    allowSmall = false,
  ): Promise<CompactionResult> {
    if (signal.aborted) {
      return { compacted: false, layer: null };
    }
    const rawUsage = typeof this.opts.sessionManager.getTokenUsage === 'function'
      ? this.opts.sessionManager.getTokenUsage()
      : 0;
    const isOverflow = typeof rawUsage === 'number' && contextLimit > 0 && rawUsage >= contextLimit;
    const isNearOverflow = typeof rawUsage === 'number' && contextLimit > 0 && rawUsage >= Math.floor(contextLimit * 0.90);

    if (this._compactionFailures >= MAX_COMPACTION_FAILURES) {
      log.warn('[ContextCompactor] Layer 2 circuit breaker tripped — skipping LLM summarization (Layer 1 already applied)');
      if (isNearOverflow || allowSmall) {
        return this._commitDeterministicCompaction(requestId, contextLimit, isOverflow ? 0.75 : 0.6);
      }
      return { compacted: false, layer: null };
    }

    const compactFraction = isOverflow ? 0.75 : 0.4;
    const candidates = this.opts.sessionManager.getCompactionCandidates(compactFraction);
    if (candidates.length === 0) return { compacted: false, layer: null };

    // Invoke PreCompact lifecycle hooks before running Layer 2 LLM summarization
    try {
      const sessionId = typeof this.opts.sessionManager.getSessionId === 'function'
        ? this.opts.sessionManager.getSessionId()
        : undefined;
      const cwd = typeof this.opts.sessionManager.getCwd === 'function'
        ? this.opts.sessionManager.getCwd()
        : process.cwd();
      const hookDecision = await hooksEngine.runHooks('PreCompact', { sessionId, cwd });
      if (hookDecision.deny) {
        log.info(
          `[ContextCompactor] Layer 2 compaction skipped by PreCompact hook${hookDecision.reason ? `: ${hookDecision.reason}` : ''}`,
        );
        return { compacted: false, layer: null };
      }
    } catch (err: unknown) {
      log.warn(`[ContextCompactor] PreCompact hook error (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }

    if (signal.aborted) {
      return { compacted: false, layer: null };
    }

    // Build candidate text with ephemeral read-tool outputs omitted and media stripped
    const toolCallIdToName = new Map<string, string>();
    const candidateProviderMessages: ProviderMessage[] = [];
    for (const entry of candidates) {
      if (entry.type === 'tool_call') {
        toolCallIdToName.set(entry.toolCall.id, entry.toolCall.toolId);
      } else if (entry.type === 'message') {
        if (entry.message.role === 'assistant' && entry.message.toolCalls) {
          for (const tc of entry.message.toolCalls) {
            if (tc.id && tc.function?.name) toolCallIdToName.set(tc.id, tc.function.name);
          }
        }
        candidateProviderMessages.push({
          role: entry.message.role as ProviderMessage['role'],
          content: entry.message.content || '',
          ...(entry.message.contentParts && entry.message.contentParts.length > 0
            ? { contentParts: entry.message.contentParts }
            : {}),
        });
      }
    }

    const strippedCandidateMessages = stripMediaForCompaction(candidateProviderMessages);
    const verbatimUserRequests = extractVerbatimUserRequests(strippedCandidateMessages);

    let msgIdx = 0;
    const candidateText = candidates
      .map((entry) => {
        switch (entry.type) {
          case 'message': {
            const sanitized = strippedCandidateMessages[msgIdx++];
            const mediaPlaceholders = sanitized?.contentParts
              ?.filter((p): p is { type: 'text'; text: string } => p.type === 'text')
              .map((p) => p.text)
              .filter((t) => t !== entry.message.content && t.startsWith('[') && t.endsWith('omitted]')) ?? [];
            const suffix = mediaPlaceholders.length > 0 ? `\n${mediaPlaceholders.join(' ')}` : '';
            return `[${entry.message.role}] ${entry.message.content}${suffix}`;
          }
          case 'tool_call':
            return `[tool_call] ${entry.toolCall.toolId}(${JSON.stringify(entry.toolCall.input).slice(0, 200)})`;
          case 'tool_result': {
            const toolName = toolCallIdToName.get(entry.toolCallId) ?? '';
            if (READ_TOOLS.has(toolName)) {
              return `[tool_result] ${toolName} output (${entry.output.length} chars, omitted — ephemeral)`;
            }
            const preview = entry.output.length > 300 ? entry.output.slice(0, 300) + '...' : entry.output;
            return `[tool_result] ${preview}`;
          }
          default:
            return '';
        }
      })
      .filter(Boolean)
      .join('\n\n');

    // Compute raw token volume BEFORE read-tool stubbing/truncation so sessions filled
    // with large read_file/search_code/bash outputs are not falsely skipped as "< 500 tokens".
    let rawCandidateChars = 0;
    for (const entry of candidates) {
      if (entry.type === 'message') {
        rawCandidateChars += (entry.message.content ?? '').length;
        if (entry.message.toolCalls) {
          rawCandidateChars += JSON.stringify(entry.message.toolCalls).length;
        }
      } else if (entry.type === 'tool_call') {
        rawCandidateChars += entry.toolCall.toolId.length + JSON.stringify(entry.toolCall.input ?? {}).length;
      } else if (entry.type === 'tool_result') {
        rawCandidateChars += (entry.output ?? '').length;
      }
    }
    const candidateTokens = Math.max(
      Math.ceil(candidateText.length / CHARS_PER_TOKEN),
      Math.ceil(rawCandidateChars / CHARS_PER_TOKEN),
    );
    if (candidateText.trim().length === 0 || (!allowSmall && candidateTokens < 500)) {
      log.debug(`[ContextCompactor] Skipping Layer 2 — candidate text too small (${candidateTokens} tokens)`);
      return { compacted: false, layer: null };
    }

    // Pick model — prefer same model as current agent (avoids VRAM swap on local)
    const currentAssignment = this.opts.modelManager.getAssignment(agentId);
    const compactionAgent = getAgent('compaction');
    const assignment = currentAssignment ?? this.opts.modelManager.getAssignment('compaction');
    if (!assignment) {
      log.warn('[ContextCompactor] No model assignment for compaction');
      return { compacted: false, layer: null };
    }

    const provider = this.opts.providerRegistry.getProvider(assignment.provider as ProviderId);
    if (!provider || !provider.isConfigured()) {
      log.warn('[ContextCompactor] Compaction provider not configured');
      return { compacted: false, layer: null };
    }

    const maxSummaryTokens = Math.min(500, Math.floor(contextLimit * 0.12));

    // Carry forward any previous compaction summary so rolling compactions preserve prior context.
    const branchSnapshot = this.opts.sessionManager.getBranch();
    let priorSummary = '';
    for (let i = branchSnapshot.length - 1; i >= 0; i--) {
      const entry = branchSnapshot[i];
      if (entry.type === 'compaction' && entry.summary) {
        priorSummary = stripPinnedGoalBlocks(entry.summary);
        break;
      }
    }

    const pinnedGoalBlock = this._getActivePinnedGoalBlock();

    // Safety truncate: candidate text must not exceed 60% of context limit
    // so system prompt + user prompt + output tokens fit comfortably inside n_ctx.
    let targetText = priorSummary
      ? `[previous_summary] ${priorSummary}\n\n${candidateText}`
      : candidateText;
    const maxCandidateChars = Math.floor(contextLimit * 0.60 * CHARS_PER_TOKEN);
    if (targetText.length > maxCandidateChars) {
      log.warn(`[ContextCompactor] Truncating candidateText (${targetText.length} chars) to ${maxCandidateChars}`);
      // slice(-N) can split a surrogate pair at the cut point; sanitize so the
      // truncated tail never carries an orphaned surrogate into the summary/history.
      targetText = '[... oldest history omitted to fit context window ...]\n\n' + stripLoneSurrogates(targetText.slice(-maxCandidateChars));
    }

    const promptSections: string[] = [
      `Summarize the following conversation history in AT MOST ${maxSummaryTokens} tokens.`,
      "Be extremely concise. ALWAYS PRESERVE: the user's original request/instructions (quote key phrases), decisions made, file paths modified, errors encountered, current task state.",
      'Omit: exploratory thoughts, verbose tool outputs, repeated attempts, pleasantries.',
    ];
    if (pinnedGoalBlock) {
      promptSections.push(
        '',
        'An immutable `/goal` contract is pinned automatically above your summary — do NOT restate it; focus strictly on progress, decisions, modified files, and remaining gaps relative to it:',
        pinnedGoalBlock,
      );
    }
    if (verbatimUserRequests) {
      promptSections.push('', '## User Requests (Verbatim)', verbatimUserRequests);
    }
    promptSections.push('', targetText);

    const compactionMessages: ProviderMessage[] = stripMediaForCompaction([
      { role: 'system', content: compactionAgent.systemPrompt },
      {
        role: 'user',
        content: promptSections.join('\n'),
      },
    ]);

    const tokensBefore = candidateTokens;

    const settings = typeof this.opts.providerRegistry.getSettings === 'function'
      ? this.opts.providerRegistry.getSettings()
      : undefined;
    const gpuPermit = isLocalInferenceProvider(assignment.provider)
      ? await localInferenceScheduler.acquire({
          slotId: `compaction:${requestId}`,
          provider: assignment.provider,
          model: assignment.modelName,
          singleGpuParallelEnabled: settings?.singleGpuParallelEnabled,
          maxLocalParallelSlots: settings?.ollamaParallelSlots,
          maxLoadedModels: settings?.ollamaMaxLoadedModels,
          signal,
        })
      : null;

    try {
      // Stream silently — no events emitted to renderer during summarization.
      // Disable thinking and cap maxTokens so hybrid-thinking models (e.g. Qwen4)
      // write the summary directly as text instead of burning tokens in <think>
      // or overflowing n_ctx with default 8192 max_tokens.
      let summaryText = '';
      for await (const chunk of provider.stream({
        model: assignment.modelName,
        messages: compactionMessages,
        contextLength: contextLimit,
        maxTokens: Math.min(1024, Math.max(512, maxSummaryTokens * 2)),
        temperature: 0.2,
        enableThinking: false,
        signal,
      })) {
        if (signal.aborted) break;
        if (chunk.type === 'text') summaryText += chunk.text;
        if (chunk.type === 'error') throw new Error(chunk.error);
      }

      // Never commit a truncated partial summary when aborted mid-stream (D-25)
      if (signal.aborted) {
        log.info('[ContextCompactor] Layer 2 aborted — discarding partial summary');
        return { compacted: false, layer: null };
      }

      if (!summaryText) {
        log.warn('[ContextCompactor] Layer 2 returned empty summary');
        if (isNearOverflow || allowSmall) {
          return this._commitDeterministicCompaction(requestId, contextLimit, compactFraction);
        }
        return { compacted: false, layer: null };
      }

      // Prepend the active `/goal` contract verbatim so rolling compactions never drift.
      const finalSummaryText = this._applyPinnedGoal(summaryText);

      // Find the first non-compaction entry AFTER the last candidate (the kept boundary)
      const branch = this.opts.sessionManager.getBranch();
      const lastCandidateId = candidates[candidates.length - 1]?.id;
      let firstKeptEntryId = '';
      if (lastCandidateId) {
        let foundLast = false;
        for (const entry of branch) {
          if (entry.id === lastCandidateId) { foundLast = true; continue; }
          if (foundLast && entry.type !== 'compaction') { firstKeptEntryId = entry.id; break; }
        }
      }

      this.opts.sessionManager.appendCompaction(finalSummaryText, firstKeptEntryId, tokensBefore);
      const tokensAfter = Math.ceil(finalSummaryText.length / CHARS_PER_TOKEN);
      const compressionRatio = tokensBefore > 0 ? (tokensAfter / tokensBefore * 100).toFixed(1) : '0';
      log.info(`[ContextCompactor] Layer 2: ~${tokensBefore} → ~${tokensAfter} tokens (${compressionRatio}% of original)`);

      this.opts.emit({
        type: 'compaction',
        requestId,
        summary: finalSummaryText,
        contextUsage: this.opts.sessionManager.getTokenUsage(),
        // contextLimit intentionally omitted — see Layer 1 emit comment above.
      });

      this._compactionFailures = 0;
      return { compacted: true, layer: 2, tokensBefore, tokensAfter };
    } catch (err: unknown) {
      if (signal.aborted) {
        log.info('[ContextCompactor] Layer 2 aborted during streaming');
        return { compacted: false, layer: null };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      this._compactionFailures++;
      log.error(`[ContextCompactor] Layer 2 failed (${this._compactionFailures}/${MAX_COMPACTION_FAILURES}):`, errMsg);
      if (isNearOverflow || allowSmall) {
        return this._commitDeterministicCompaction(requestId, contextLimit, compactFraction);
      }
      return { compacted: false, layer: null };
    } finally {
      gpuPermit?.release();
    }
  }

  /**
   * Zero-LLM extractive compaction fallback used when raw session usage reaches
   * overflow (>= 90-100% of contextLimit) and LLM summarization is unavailable,
   * disabled (deterministic mode), or tripped its circuit breaker.
   * Commits a real compaction entry to SessionManager so contextUsage drops
   * cleanly below 100% while merging (never nesting) prior state, user requests,
   * modified/inspected file paths, recent diagnostic outputs, and tool counts.
   */
  private _commitDeterministicCompaction(
    requestId: string,
    _contextLimit: number,
    fraction: number,
  ): CompactionResult {
    const candidates = this.opts.sessionManager.getCompactionCandidates(fraction);
    if (candidates.length === 0) return { compacted: false, layer: null };

    const branch = this.opts.sessionManager.getBranch();
    let priorSummary = '';
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === 'compaction' && entry.summary) {
        priorSummary = stripPinnedGoalBlocks(entry.summary);
        break;
      }
    }

    const MUTATION_TOOLS = new Set([
      'edit_file', 'write_file', 'create_file', 'delete_file',
      'patch_file', 'apply_patch', 'multi_edit', 'replace_in_file',
    ]);

    const userRequestLines: string[] = [];
    const seenRequests = new Set<string>();
    const addRequestLine = (line: string): void => {
      const trimmed = line.replace(/^-\s*/, '').trim();
      if (!trimmed || isSyntheticHarnessMessage(trimmed)) return;
      const key = trimmed.toLowerCase();
      if (seenRequests.has(key)) return;
      seenRequests.add(key);
      userRequestLines.push(`- ${trimmed}`);
    };

    const modifiedFiles = new Set<string>();
    const inspectedFiles = new Set<string>();
    const toolCounts = new Map<string, number>();
    let priorLlmSummary = '';

    // Merge prior deterministic summary sections instead of nesting headers repeatedly
    if (priorSummary) {
      if (priorSummary.startsWith('Deterministic context compaction (overflow guard):')) {
        let currentSection = '';
        for (const rawLine of priorSummary.split('\n')) {
          const line = rawLine.trim();
          if (!line || line === 'Deterministic context compaction (overflow guard):') continue;
          if (line.startsWith('Prior LLM summary:')) {
            currentSection = 'llm';
            priorLlmSummary = line.slice('Prior LLM summary:'.length).trim();
          } else if (line.startsWith('User requests:')) {
            currentSection = 'requests';
          } else if (line.startsWith('Files modified:')) {
            currentSection = 'modified';
            for (const f of line.slice('Files modified:'.length).split(',')) {
              const t = f.trim();
              if (t) modifiedFiles.add(t);
            }
          } else if (line.startsWith('Files inspected:') || line.startsWith('Files referenced:')) {
            currentSection = 'inspected';
            const prefix = line.startsWith('Files inspected:') ? 'Files inspected:' : 'Files referenced:';
            for (const f of line.slice(prefix.length).split(',')) {
              const t = f.trim();
              if (t) inspectedFiles.add(t);
            }
          } else if (line.startsWith('Recent diagnostics:') || line.startsWith('Recent progress:') || line.startsWith('Compacted tool activity:')) {
            currentSection = 'other';
          } else if (currentSection === 'requests' && line.startsWith('-')) {
            addRequestLine(line);
          } else if (currentSection === 'llm' && priorLlmSummary.length < 700) {
            priorLlmSummary += ' ' + line;
          }
        }
      } else {
        priorLlmSummary = priorSummary.replace(/\s+/g, ' ').trim().slice(0, 700);
      }
    }

    const recordToolCall = (toolName: string, rawArgs: unknown): void => {
      if (!toolName) return;
      toolCounts.set(toolName, (toolCounts.get(toolName) ?? 0) + 1);
      let argsObj: Record<string, unknown> = {};
      if (rawArgs && typeof rawArgs === 'object') {
        argsObj = rawArgs as Record<string, unknown>;
      } else if (typeof rawArgs === 'string') {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === 'object') argsObj = parsed as Record<string, unknown>;
        } catch {
          // Non-JSON arguments string — ignore
        }
      }
      const p =
        (typeof argsObj.path === 'string' && argsObj.path) ||
        (typeof argsObj.file_path === 'string' && argsObj.file_path) ||
        (typeof argsObj.target === 'string' && argsObj.target) ||
        '';
      if (p) {
        if (MUTATION_TOOLS.has(toolName)) {
          modifiedFiles.add(p);
        } else {
          inspectedFiles.add(p);
        }
      }
    };

    const candidateMsgs: ProviderMessage[] = [];
    const diagnosticLines: string[] = [];
    const seenDiagnostics = new Set<string>();
    const assistantNotes: string[] = [];
    const seenAssistantNotes = new Set<string>();
    let rawChars = 0;

    const recordDiagnostic = (text: string): void => {
      if (!text) return;
      const lines = text.split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (line.length < 6 || line.length > 220) continue;
        if (
          /^(?:✖|PASS|FAIL|Test Suites:|Tests:|Successfully edited|Successfully wrote|Error:|FATAL:|Command failed|Command timed out|\d+\s+problems\s*\()/.test(line)
        ) {
          const clipped = line.slice(0, 160);
          if (!seenDiagnostics.has(clipped)) {
            seenDiagnostics.add(clipped);
            diagnosticLines.push(clipped);
          }
        }
      }
    };

    for (const entry of candidates) {
      if (entry.type === 'message') {
        const content = entry.message.content ?? '';
        rawChars += content.length;
        candidateMsgs.push({
          role: entry.message.role as ProviderMessage['role'],
          content,
        });
        if (entry.message.role === 'assistant') {
          if (entry.message.toolCalls && entry.message.toolCalls.length > 0) {
            rawChars += JSON.stringify(entry.message.toolCalls).length;
            for (const tc of entry.message.toolCalls) {
              recordToolCall(tc.function?.name ?? '', tc.function?.arguments);
            }
          }
          const note = content.replace(/\s+/g, ' ').trim();
          if (note.length >= 25 && note.length <= 300) {
            const noteKey = note.toLowerCase();
            if (!seenAssistantNotes.has(noteKey)) {
              seenAssistantNotes.add(noteKey);
              assistantNotes.push(note.slice(0, 180));
            }
          }
        } else if (entry.message.role === 'tool') {
          recordDiagnostic(content);
        }
      } else if (entry.type === 'tool_call') {
        rawChars += entry.toolCall.toolId.length + JSON.stringify(entry.toolCall.input ?? {}).length;
        recordToolCall(entry.toolCall.toolId, entry.toolCall.input);
      } else if (entry.type === 'tool_result') {
        const out = entry.output ?? '';
        rawChars += out.length;
        recordDiagnostic(out);
      }
    }

    const tokensBefore = Math.max(1, Math.ceil(rawChars / CHARS_PER_TOKEN));
    const verbatimRequests = extractVerbatimUserRequests(stripMediaForCompaction(candidateMsgs));
    if (verbatimRequests) {
      for (const line of verbatimRequests.split('\n')) {
        addRequestLine(line);
      }
    }

    // Remove modified files from inspectedFiles to avoid duplication
    for (const f of modifiedFiles) {
      inspectedFiles.delete(f);
    }

    const sections: string[] = ['Deterministic context compaction (overflow guard):'];
    if (priorLlmSummary) {
      sections.push(`Prior LLM summary: ${priorLlmSummary}`);
    }
    if (userRequestLines.length > 0) {
      sections.push(`User requests:\n${userRequestLines.slice(-6).join('\n')}`);
    }
    if (modifiedFiles.size > 0) {
      sections.push(`Files modified: ${Array.from(modifiedFiles).slice(-25).join(', ')}`);
    }
    if (inspectedFiles.size > 0) {
      sections.push(`Files inspected: ${Array.from(inspectedFiles).slice(-20).join(', ')}`);
    }
    if (diagnosticLines.length > 0) {
      sections.push(`Recent diagnostics:\n${diagnosticLines.slice(-6).map((l) => `- ${l}`).join('\n')}`);
    }
    if (assistantNotes.length > 0) {
      sections.push(`Recent progress:\n${assistantNotes.slice(-3).map((l) => `- ${l}`).join('\n')}`);
    }
    if (toolCounts.size > 0) {
      const toolList = Array.from(toolCounts.entries())
        .map(([k, v]) => `${k}×${v}`)
        .join(', ');
      sections.push(`Compacted tool activity: ${toolList}`);
    }
    const rawSummary = sections.join('\n');
    const clippedBody = rawSummary.length > 3500
      ? stripLoneSurrogates(rawSummary.slice(0, 3497)) + '...'
      : rawSummary;
    const summaryText = this._applyPinnedGoal(clippedBody);

    const lastCandidateId = candidates[candidates.length - 1]?.id;
    let firstKeptEntryId = '';
    if (lastCandidateId) {
      let foundLast = false;
      for (const entry of branch) {
        if (entry.id === lastCandidateId) { foundLast = true; continue; }
        if (foundLast && entry.type !== 'compaction') { firstKeptEntryId = entry.id; break; }
      }
    }

    this.opts.sessionManager.appendCompaction(summaryText, firstKeptEntryId, tokensBefore);
    const tokensAfter = Math.ceil(summaryText.length / CHARS_PER_TOKEN);
    const updatedUsage = this.opts.sessionManager.getTokenUsage();
    log.info(`[ContextCompactor] Deterministic overflow compaction: ~${tokensBefore} → ~${tokensAfter} tokens (session now ~${updatedUsage} tokens)`);

    this.opts.emit({
      type: 'compaction',
      requestId,
      summary: summaryText,
      contextUsage: updatedUsage,
    });

    return { compacted: true, layer: 1, tokensBefore, tokensAfter };
  }

  /** Return the formatted `<pinned_goal_contract>` block if the session has an active goal and pinning is enabled. */
  private _getActivePinnedGoalBlock(): string | null {
    if (typeof this.opts.sessionManager.getGoalContract !== 'function') return null;
    const goal = this.opts.sessionManager.getGoalContract();
    if (!goal) return null;
    const settings =
      typeof this.opts.providerRegistry.getSettings === 'function'
        ? (this.opts.providerRegistry.getSettings() as { goalWorkflowConfig?: Partial<GoalWorkflowConfig> })
        : undefined;
    if (settings?.goalWorkflowConfig?.pinGoalInCompaction === false) {
      return null;
    }
    return formatPinnedGoalBlock(goal);
  }

  /** Prepend the active `<pinned_goal_contract>` verbatim, deduplicating any prior copy. */
  private _applyPinnedGoal(summaryText: string): string {
    const pinned = this._getActivePinnedGoalBlock();
    const cleaned = stripPinnedGoalBlocks(summaryText);
    if (!pinned) return cleaned || summaryText;
    return cleaned ? `${pinned}\n\n${cleaned}` : pinned;
  }
}
