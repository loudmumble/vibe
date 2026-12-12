import * as crypto from 'crypto';
import log from 'electron-log';
import { MemoryStore, type MemoryType } from './memory-store';
import { ProviderRegistry } from './providers/registry';
import { ModelManager } from './model-manager';
import { backgroundActivityRegistry } from './background-activity';

/**
 * Shared utility to perform background memory extraction across all agent loops.
 *
 * - Fast local heuristic extraction always runs (zero generative LLM calls; saving
 *   a new memory may call a configured local embedding endpoint unless aborted).
 * - LLM-assisted extraction is strictly opt-in (`settings.llmMemoryExtractionEnabled === true`),
 *   honors the parent run's `AbortSignal`, and registers itself in `backgroundActivityRegistry`
 *   so the user has live visibility and a Stop control while it runs.
 * - Commit boundary: cancellation stops streaming AND prevents any subsequent
 *   `MemoryStore.add` writes or embedding requests from starting or committing.
 *   Entries already committed before cancellation remain stored.
 */
export async function extractMemoriesLLMAsync(
  userMessage: string,
  assistantResponse: string,
  memoryStore: MemoryStore | null,
  providerRegistry: ProviderRegistry,
  modelManager: ModelManager,
  agentId: string,
  sessionId: string,
  parentSignal?: AbortSignal,
): Promise<void> {
  if (!memoryStore || userMessage.length < 10) return;
  if (parentSignal?.aborted) return;

  // 1. Fast path: Heuristic extraction (local rules, zero generative LLM calls)
  const heuristicMemories = memoryStore.extractPotentialMemories(userMessage, assistantResponse);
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

  // If the user's message is very long (e.g. pasted code), skip LLM extraction to save tokens/time
  if (userMessage.length > 3000) return;

  // Use tier 2 (quick) to keep it fast and cheap
  let extractionModel = modelManager.resolveModelForTier(2, agentId, 'review');
  if (!extractionModel) {
    extractionModel = modelManager.resolveModelForTier(1, agentId, 'plan');
  }
  if (!extractionModel) return;

  const provider = providerRegistry.getProvider(extractionModel.provider);
  if (!provider) return;

  const sysPrompt = `You are Vibe's Memory Extraction engine. Analyze the User's message and the Assistant's response.
Extract permanent facts, user preferences, explicit instructions, or project-level rules that the User explicitly states.
DO NOT extract transient tasks, chit-chat, situational context, or code snippets unless they are stated as an overarching rule.
Return ONLY a valid JSON array of objects with keys:
- "type" (must be one of: 'preference', 'project', 'personal', 'instruction', 'correction')
- "content" (concise summary of the fact)
If nothing should be remembered, return []. Do not use markdown blocks.`;

  const boundedAssistant =
    assistantResponse.length > 3000 ? assistantResponse.slice(0, 3000) : assistantResponse;
  const payload = `User: ${userMessage}\nAssistant: ${boundedAssistant}`;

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
        for (const mem of parsed) {
          if (abortController.signal.aborted) break;
          if (!mem.type || !mem.content || typeof mem.content !== 'string') continue;

          // Deduplicate against heuristics
          if (heuristicMemories.some((hm) => hm.content.toLowerCase() === mem.content.toLowerCase())) continue;

          await memoryStore.add(
            {
              type: mem.type as MemoryType,
              content: mem.content,
              pinned: false,
              sourceSessionId: sessionId,
              relevanceScore: 1.0,
              importance: 0.7, // LLM extractions have slightly higher importance
              metadata: { learnedFrom: 'llm_extraction' },
            },
            { signal: abortController.signal },
          );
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
