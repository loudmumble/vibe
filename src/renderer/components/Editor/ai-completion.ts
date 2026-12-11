/**
 * AI inline (ghost-text) completion — Phase 7 / A1.
 *
 * Builds a fill-in-the-middle prompt from the code around the cursor and asks a
 * local model (via the isolated, non-streaming `chatOllama` IPC) for the raw
 * continuation. Local-first and isolated so it never blocks typing or interferes
 * with the chat stream.
 */

const PREFIX_CHARS = 2000;
const SUFFIX_CHARS = 600;

export function buildFimPrompt(prefix: string, suffix: string, language: string): string {
  return [
    `You are a code completion engine for ${language}. Continue the code at the <CURSOR>.`,
    'Return ONLY the raw code that should be inserted at the cursor — no explanation, no markdown fences, no repetition of the surrounding code.',
    'If no completion is appropriate, return nothing.',
    '',
    '```',
    `${prefix}<CURSOR>${suffix}`,
    '```',
    '',
    'Insertion at <CURSOR>:',
  ].join('\n');
}

/** Slice the prefix/suffix windows around a cursor offset in the full document text. */
export function sliceAroundCursor(fullText: string, offset: number): { prefix: string; suffix: string } {
  return {
    prefix: fullText.slice(Math.max(0, offset - PREFIX_CHARS), offset),
    suffix: fullText.slice(offset, offset + SUFFIX_CHARS),
  };
}

/** Remove a wrapping ```lang … ``` markdown fence if the model added one. */
export function stripCodeFences(raw: string): string {
  const fenced = raw.match(/^\s*```[a-zA-Z0-9]*\n([\s\S]*?)\n?```\s*$/);
  if (fenced) return fenced[1];
  return raw.replace(/^\s*```[a-zA-Z0-9]*\n?/, '').replace(/\n?```\s*$/, '');
}

import { useAIStore } from '../../stores/aiStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

/** Strip markdown fences and cap the suggestion to a few lines (for ghost-text). */
export function cleanCompletion(raw: string, maxLines = 6): string {
  let t = stripCodeFences(raw);
  const lines = t.split('\n');
  if (lines.length > maxLines) t = lines.slice(0, maxLines).join('\n');
  // Trim trailing whitespace only (preserve the continuation's leading indentation).
  return t.replace(/\s+$/, '');
}

/**
 * Route an editor AI request (InlineEdit, AI Review, Ghost-Text) through the
 * currently active provider (Ollama via `chatOllama`, or cloud/llama.cpp via
 * `chatCloudStream`), falling back to the orchestrator's configured default
 * provider when AI Chat is on disconnected default Ollama.
 */
export async function callActiveAIProvider(
  messages: Array<{ role: string; content: string }>,
  opts: { temperature?: number; maxTokens?: number } = {},
): Promise<{ success: boolean; text?: string; error?: string }> {
  const aiState = useAIStore.getState();
  const orchState = useOrchestratorStore.getState();

  let provider: string = aiState.provider || 'ollama';
  let model: string = aiState.model || '';

  if (
    provider === 'ollama' &&
    aiState.ollamaStatus === 'disconnected' &&
    orchState.defaultProvider &&
    orchState.defaultModel
  ) {
    provider = orchState.defaultProvider;
    model = orchState.defaultModel;
  }

  if (!model) {
    model = orchState.defaultModel || 'qwen3-coder';
  }

  if (provider === 'ollama') {
    const r = await window.electronAPI.chatOllama(
      messages,
      model,
      undefined,
      opts.temperature,
      opts.maxTokens,
    );
    return {
      success: Boolean(r?.success),
      text: r?.response ?? (r as { text?: string })?.text,
      error: r?.error,
    };
  }

  const r = await window.electronAPI.chatCloudStream(
    provider,
    messages,
    model,
    opts.temperature,
    opts.maxTokens,
  );
  return {
    success: Boolean(r?.success),
    text: (r as { text?: string })?.text ?? r?.response,
    error: r?.error,
  };
}
