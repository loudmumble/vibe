/**
 * Where Qwen Code should find a model, read from Vibe's own provider settings
 * (~/.vibe/provider_settings.json). Used by the Qwen Code panel and by the orchestrator's
 * Qwen engine, so both mean the same thing by "the local model".
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QwenCodeConfig } from './qwencode-bridge';

export const PROVIDER_SETTINGS_PATH = path.join(os.homedir(), '.vibe', 'provider_settings.json');

/** The Ollama address and model saved in Vibe, if any. */
export function readQwenCodeConfig(file: string = PROVIDER_SETTINGS_PATH): Partial<QwenCodeConfig> {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    const providers = settings.providers as Record<string, Record<string, unknown>> | undefined;
    const ollama = providers?.ollama;
    if (ollama) {
      const model = typeof ollama.model === 'string' && ollama.model.trim() ? ollama.model.trim() : undefined;
      const ollamaUrl = typeof ollama.baseUrl === 'string' && ollama.baseUrl.trim() ? ollama.baseUrl.trim() : undefined;
      return { ...(model ? { model } : {}), ...(ollamaUrl ? { ollamaUrl } : {}) };
    }
  } catch {
    // No settings yet, or not readable: qwen is left to its own configuration.
  }
  return {};
}

/**
 * The model to ask qwen for. With the Ollama backend that is the model saved in Vibe.
 * Otherwise an agent's model is passed on only when it is one of Qwen's: agents also carry
 * names from other providers, which qwen's own account would refuse.
 */
export function qwenModel(saved: string | undefined, agentModel: string | undefined | null): string | undefined {
  if (saved?.trim()) return saved.trim();
  const m = (agentModel ?? '').trim();
  return /^(qwen|qwq|coder-model|vision-model)/i.test(m) ? m : undefined;
}
