import log from 'electron-log';
import { MemoryStore, type MemoryType } from './memory-store';
import { ProviderRegistry } from './providers/registry';
import { ModelManager } from './model-manager';

/**
 * Shared utility to perform LLM-assisted background memory extraction across all agent loops.
 */
export async function extractMemoriesLLMAsync(
  userMessage: string,
  assistantResponse: string,
  memoryStore: MemoryStore | null,
  providerRegistry: ProviderRegistry,
  modelManager: ModelManager,
  agentId: string,
  sessionId: string,
): Promise<void> {
  if (!memoryStore || userMessage.length < 10) return;

  // 1. Fast path: Heuristic extraction
  const heuristicMemories = memoryStore.extractPotentialMemories(userMessage, assistantResponse);
  for (const mem of heuristicMemories) {
    await memoryStore.add({
      type: mem.type,
      content: mem.content,
      pinned: false,
      sourceSessionId: sessionId,
      relevanceScore: 1.0,
      importance: 0.5,
    });
  }

  // If the user's message is very long (e.g. pasted code), skip LLM extraction to save tokens/time
  if (userMessage.length > 3000) return;

  // 2. Smart path: Async LLM extraction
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

  const payload = `User: \${userMessage}\nAssistant: \${assistantResponse}`;

  try {
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 10000); // 10s max timeout

    const stream = provider.stream({
      model: extractionModel.model,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: payload }
      ],
      temperature: 0.1,
      maxTokens: 300,
      signal: abortController.signal
    });

    let jsonStr = '';
    for await (const chunk of stream) {
      if (chunk.type === 'text') {
        jsonStr += chunk.text;
      }
    }

    if (jsonStr) {
      jsonStr = jsonStr.trim();
      if (jsonStr.startsWith('\`\`\`json')) jsonStr = jsonStr.replace(/\`\`\`json/g, '').replace(/\`\`\`/g, '').trim();
      if (jsonStr.startsWith('\`\`\`')) jsonStr = jsonStr.replace(/\`\`\`/g, '').trim();

      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        for (const mem of parsed) {
          if (!mem.type || !mem.content || typeof mem.content !== 'string') continue;

          // Deduplicate against heuristics
          if (heuristicMemories.some(hm => hm.content.toLowerCase() === mem.content.toLowerCase())) continue;

          await memoryStore.add({
            type: mem.type as MemoryType,
            content: mem.content,
            pinned: false,
            sourceSessionId: sessionId,
            relevanceScore: 1.0,
            importance: 0.7, // LLM extractions have slightly higher importance
            metadata: { learnedFrom: 'llm_extraction' }
          });
        }
      }
    }
  } catch (err) {
    // Silent failure for background processing
    log.debug('[MemoryExtractor] Async LLM extraction failed:', err);
  }
}
