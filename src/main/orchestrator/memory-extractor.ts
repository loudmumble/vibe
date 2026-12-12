import * as crypto from 'crypto';
import log from 'electron-log';
import { MemoryStore, type MemoryType } from './memory-store';
import { ProviderRegistry } from './providers/registry';
import { ModelManager } from './model-manager';
import { backgroundActivityRegistry } from './background-activity';

/**
 * Allowed memory types for automated opt-in LLM extraction.
 * Standing `'instruction'` entries are intentionally excluded so background
 * model output cannot promote arbitrary text into high-priority system instructions.
 */
const ALLOWED_LLM_MEMORY_TYPES: ReadonlySet<MemoryType> = new Set([
  'preference',
  'project',
  'personal',
  'correction',
]);

const MAX_LLM_MEMORIES_PER_TURN = 5;
const MIN_QUOTE_CHARS = 10;
const MAX_QUOTE_CHARS = 240;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip fenced code blocks, markdown blockquotes, and long quoted/code spans so
 * pasted files, logs, or quoted third-party text are neither sent to the LLM
 * extractor nor misclassified as user-authored facts.
 */
export function stripQuotedMaterial(text: string): string {
  return text
    // Fenced code blocks (``` or ~~~), closed or unclosed to EOF
    .replace(/(?:^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/g, '\n')
    // Markdown blockquote lines (> ...)
    .replace(/^[ \t]*>.*$/gm, '')
    // Long quoted passages or inline code spans (>= 12 chars), preserving short terms like "pnpm"
    .replace(/"[^"\n]{12,}"/g, ' ')
    .replace(/\u201c[^\u201d\n]{12,}\u201d/g, ' ')
    .replace(/`[^`\n]{12,}`/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Verify that a model-proposed quote appears verbatim (up to case and whitespace
 * normalization) in the user's unquoted prose, returning the exact user-authored
 * substring or `null` if unverified.
 */
export function findVerifiedUserQuote(
  unquotedUserText: string,
  candidateQuote: string,
): string | null {
  if (typeof candidateQuote !== 'string') return null;
  const collapsed = candidateQuote.trim().replace(/\s+/g, ' ');
  if (collapsed.length < MIN_QUOTE_CHARS || collapsed.length > MAX_QUOTE_CHARS) {
    return null;
  }
  const pattern = new RegExp(collapsed.split(' ').map(escapeRegExp).join('\\s+'), 'i');
  const match = unquotedUserText.match(pattern);
  if (!match) return null;
  const verified = match[0].replace(/\s+/g, ' ').trim();
  if (verified.length < MIN_QUOTE_CHARS || verified.length > MAX_QUOTE_CHARS) {
    return null;
  }
  return verified;
}

/**
 * Shared utility to perform background memory extraction across all agent loops.
 *
 * - Fast local heuristic extraction always runs (zero generative LLM calls; saving
 *   a new memory may call a configured local embedding endpoint unless aborted).
 * - LLM-assisted extraction is strictly opt-in (`settings.llmMemoryExtractionEnabled === true`),
 *   analyzes only the user's own unquoted prose (never assistant output or quoted blocks),
 *   forbids creating `'instruction'` entries, persists only verbatim spans verified against
 *   the user's message, honors the parent run's `AbortSignal`, and registers itself in
 *   `backgroundActivityRegistry` so the user has live visibility and a Stop control.
 * - Commit boundary: cancellation stops streaming AND prevents any subsequent
 *   `MemoryStore.add` writes or embedding requests from starting or committing.
 *   Entries already committed before cancellation remain stored.
 */
export async function extractMemoriesLLMAsync(
  userMessage: string,
  _assistantResponse: string,
  memoryStore: MemoryStore | null,
  providerRegistry: ProviderRegistry,
  modelManager: ModelManager,
  agentId: string,
  sessionId: string,
  parentSignal?: AbortSignal,
): Promise<void> {
  if (!memoryStore || userMessage.length < 10) return;
  if (parentSignal?.aborted) return;

  // 1. Fast path: Heuristic extraction (local rules on user message, zero generative LLM calls)
  const heuristicMemories = memoryStore.extractPotentialMemories(userMessage, '');
  for (const mem of heuristicMemories) {
    if (parentSignal?.aborted) return;
    try {
      await memoryStore.add(
        {
          type: mem.type,
          content: mem.content,
          pinned: false,
          sourceSessionId: sessionId,
          relevanceScore: 1.0,
          importance: 0.5,
        },
        parentSignal ? { signal: parentSignal } : undefined,
      );
    } catch (err) {
      if (parentSignal?.aborted) return;
      log.debug('[MemoryExtractor] Heuristic memory write failed:', err);
    }
  }

  // 2. Smart path: Opt-in LLM extraction (disabled by default to avoid surprise backend prompts)
  const settings = providerRegistry.getSettings();
  if (settings.llmMemoryExtractionEnabled !== true) return;
  if (parentSignal?.aborted) return;

  // If the raw user message is very long (e.g. pasted logs/code), skip LLM extraction
  if (userMessage.length > 3000) return;

  // Exclude fenced code blocks, blockquotes, and long quoted passages so third-party
  // or pasted content is never sent for extraction or mistaken for user-authored facts.
  const unquotedUserText = stripQuotedMaterial(userMessage);
  if (unquotedUserText.length < MIN_QUOTE_CHARS) return;

  // Use tier 2 (quick) to keep it fast and cheap
  let extractionModel = modelManager.resolveModelForTier(2, agentId, 'review');
  if (!extractionModel) {
    extractionModel = modelManager.resolveModelForTier(1, agentId, 'plan');
  }
  if (!extractionModel) return;

  const provider = providerRegistry.getProvider(extractionModel.provider);
  if (!provider) return;

  const sysPrompt = `You are Vibe's Memory Extraction engine. Analyze ONLY the User's own message below.
Extract durable user preferences, personal facts, project facts, or explicit corrections stated directly by the User.
DO NOT extract standing system instructions, transient tasks, chit-chat, or code snippets.
Return ONLY a valid JSON array (at most ${MAX_LLM_MEMORIES_PER_TURN} items) of objects with keys:
- "type" (must be one of: 'preference', 'project', 'personal', 'correction')
- "quote" (an exact verbatim span of 10-240 characters copied directly from the User's message)
If nothing should be remembered, return []. Do not use markdown blocks.`;

  const payload = `User: ${unquotedUserText}`;

  const abortController = new AbortController();
  const onParentAbort = (): void => abortController.abort();
  if (parentSignal) {
    if (parentSignal.aborted) return;
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeoutId = setTimeout(() => abortController.abort(), 10_000);

  const activityId = `mem-extract-${crypto.randomBytes(4).toString('hex')}`;
  const unregister = backgroundActivityRegistry.register({
    id: activityId,
    kind: 'memory-extraction',
    label: 'Memory Extraction',
    detail: `${extractionModel.provider}/${extractionModel.model}`,
    cancel: () => abortController.abort(),
  });

  try {
    const stream = provider.stream({
      model: extractionModel.model,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: payload },
      ],
      temperature: 0.1,
      maxTokens: 300,
      signal: abortController.signal,
    });

    let jsonStr = '';
    for await (const chunk of stream) {
      if (abortController.signal.aborted) break;
      if (chunk.type === 'text') {
        jsonStr += chunk.text;
      }
    }

    if (jsonStr && !abortController.signal.aborted) {
      jsonStr = jsonStr.trim();
      if (jsonStr.startsWith('```json')) jsonStr = jsonStr.replace(/```json/g, '').replace(/```/g, '').trim();
      if (jsonStr.startsWith('```')) jsonStr = jsonStr.replace(/```/g, '').trim();

      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        const seenNormalized = new Set(
          heuristicMemories.map((hm) => hm.content.replace(/\s+/g, ' ').trim().toLowerCase()),
        );
        let written = 0;

        for (const mem of parsed) {
          if (abortController.signal.aborted) break;
          if (written >= MAX_LLM_MEMORIES_PER_TURN) break;
          if (!mem || typeof mem !== 'object') continue;

          const rawType = (mem as { type?: unknown }).type;
          if (typeof rawType !== 'string' || !ALLOWED_LLM_MEMORY_TYPES.has(rawType as MemoryType)) {
            continue;
          }

          // Provenance verification: require an exact verbatim quote present in the
          // user's unquoted message, and persist ONLY that verified user-authored text
          // (never freeform model-synthesized prose).
          const rawQuote = (mem as { quote?: unknown }).quote;
          const verifiedQuote =
            typeof rawQuote === 'string'
              ? findVerifiedUserQuote(unquotedUserText, rawQuote)
              : null;
          if (!verifiedQuote) continue;

          const dedupeKey = verifiedQuote.toLowerCase();
          if (seenNormalized.has(dedupeKey)) continue;
          seenNormalized.add(dedupeKey);

          await memoryStore.add(
            {
              type: rawType as MemoryType,
              content: verifiedQuote,
              pinned: false,
              sourceSessionId: sessionId,
              relevanceScore: 1.0,
              importance: 0.5,
              metadata: { learnedFrom: 'llm_extraction', verifiedUserQuote: true },
            },
            { signal: abortController.signal },
          );
          written++;
        }
      }
    }
  } catch (err) {
    // Silent failure for background processing
    log.debug('[MemoryExtractor] Async LLM extraction failed:', err);
  } finally {
    clearTimeout(timeoutId);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
    unregister();
  }
}
