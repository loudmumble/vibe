/**
 * Unified effective context window resolution for orchestrator agents, IPC state,
 * and provider requests.
 *
 * Prevents silent fallbacks to 4096 when a newly loaded model is not yet in the
 * discovery cache or when conservative local VRAM heuristics underestimate a
 * model's capacity, while honoring the user's explicit Context Budget setting
 * (`maxContextBudget`) for local Ollama models and server-reported `n_ctx` for
 * llama.cpp servers.
 */

import type { ProviderId, ProviderModelInfo, ProviderSettings } from './providers/types';

export const DEFAULT_LOCAL_CONTEXT_LIMIT = 32_768;
export const DEFAULT_CLOUD_CONTEXT_LIMIT = 128_000;

export interface EffectiveContextLimitInput {
  modelInfo?: Pick<ProviderModelInfo, 'provider' | 'contextLength'> & { metadata?: Record<string, string> };
  providerId?: ProviderId | string;
  settings?: Partial<Pick<ProviderSettings, 'maxContextBudget' | 'providers'>>;
}

function parsePositiveInt(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    const parsed = parseInt(val, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function resolveEffectiveContextLimit(input: EffectiveContextLimitInput): number {
  const { modelInfo, settings } = input;
  const provider = (modelInfo?.provider ?? input.providerId ?? '').toLowerCase();

  const modelCtx = parsePositiveInt(modelInfo?.contextLength);
  const nativeCtx = parsePositiveInt(modelInfo?.metadata?.nativeContextLength);
  const loadedCtx = parsePositiveInt(modelInfo?.metadata?.loadedContextLength);
  const serverReportedCtx = parsePositiveInt(modelInfo?.metadata?.serverContextLength);

  const userBudget = parsePositiveInt(settings?.maxContextBudget);
  const llamacppConfig = settings?.providers?.llamacpp?.llamacpp;
  const llamacppConfiguredCtx = parsePositiveInt(llamacppConfig?.contextSize);

  // Cloud providers have large fixed context windows; never clamp them down to
  // the local-oriented maxContextBudget default (32k), and never fall back to 4096.
  if (
    provider === 'anthropic' ||
    provider === 'openai' ||
    provider === 'google' ||
    provider === 'openrouter'
  ) {
    if (modelCtx > 0) return modelCtx;
    return Math.max(userBudget, DEFAULT_CLOUD_CONTEXT_LIMIT);
  }

  // Ollama accepts num_ctx at runtime up to the model's native trained context.
  // Respect the user's explicit Context Budget slider (e.g. 88K) capped only by
  // the model's true native context length (never by a 4096 fallback).
  if (provider === 'ollama') {
    const modelCeiling = Math.max(nativeCtx, loadedCtx, modelCtx);
    if (userBudget > 0) {
      if (modelCeiling > 0) {
        return Math.min(userBudget, modelCeiling);
      }
      return userBudget;
    }
    if (loadedCtx > 0) return Math.max(loadedCtx, modelCtx);
    if (modelCtx > 0) return modelCtx;
    return DEFAULT_LOCAL_CONTEXT_LIMIT;
  }

  // llama.cpp:
  // - In server mode, an authoritative /props n_ctx (serverReportedCtx) reflects
  //   the actual KV cache allocated by llama-server; when /props did not report a
  //   usable context (or the newly loaded model isn't cached yet), fall back to
  //   the user's configured Context Size / Context Budget instead of 4096.
  // - In binary mode, Vibe passes `-c` directly, so honor userBudget / contextSize.
  if (provider === 'llamacpp') {
    const isBinaryMode = llamacppConfig?.mode === 'binary';
    if (isBinaryMode) {
      const requested = userBudget || llamacppConfiguredCtx || modelCtx || DEFAULT_LOCAL_CONTEXT_LIMIT;
      return nativeCtx > 0 ? Math.min(requested, nativeCtx) : requested;
    }
    if (serverReportedCtx > 0) {
      return serverReportedCtx;
    }
    if (modelCtx > 0) {
      // If modelCtx came from a stale/fallback value smaller than the user's
      // configured contextSize/budget, prefer the larger configured limit unless
      // constrained by nativeCtx.
      const configured = Math.max(llamacppConfiguredCtx, userBudget);
      const effective = configured > modelCtx ? configured : modelCtx;
      return nativeCtx > 0 ? Math.min(effective, nativeCtx) : effective;
    }
    const fallback = Math.max(llamacppConfiguredCtx, userBudget);
    return fallback > 0 ? fallback : DEFAULT_LOCAL_CONTEXT_LIMIT;
  }

  // Fallback for unknown/mock providers
  if (modelCtx > 0) return modelCtx;
  if (userBudget > 0) return userBudget;
  return DEFAULT_LOCAL_CONTEXT_LIMIT;
}
