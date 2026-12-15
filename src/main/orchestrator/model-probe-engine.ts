/**
 * Model Probe Engine — deep capability assessment via actual test prompts.
 *
 * Sends short mini-prompts to each available model across 7 capability dimensions,
 * scores responses, computes role fitness against every orchestrator agent,
 * and recommends optimal dual-model pairings.
 *
 * Dimensions: tool_calling, reasoning, code_generation, instruction_following,
 *             context_retention, planning, speed (measured automatically).
 *
 * Each probe uses temperature=0, maxTokens=200, and no tools (raw text capability).
 */

import log from 'electron-log';
import { BrowserWindow } from 'electron';
import type { AIProvider, ProviderRequest, ProviderId, ProviderModelInfo } from './providers/types';
import { ProviderRegistry } from './providers/registry';

// ─── Interfaces ──────────────────────────────────────────────────────────────

export interface ProbeCapabilityScores {
  tool_calling: number;
  reasoning: number;
  code_generation: number;
  instruction_following: number;
  context_retention: number;
  planning: number;
  documentation: number;
  speed: number;
}

export interface ProbeRoleFit {
  agentId: string;
  score: number;
  rank: number;
  tier: 1 | 2;
}

export interface ModelProbeResult {
  modelId: string;
  providerId: string;
  displayName: string;
  capabilities: ProbeCapabilityScores;
  roleFitness: ProbeRoleFit[];
  bestRole: string;
  bestRoleScore: number;
  recommendedTier: 1 | 2;
  probeTimestamp: number;
}

export interface DualModelRecommendation {
  tier1Model: string;
  tier1Provider: string;
  tier2Model: string;
  tier2Provider: string;
  compatibilityScore: number;
  reasoning: string;
}

export interface ProbeProgress {
  phase: string;
  modelName: string;
  dimension: string;
  current: number;
  total: number;
}

// ─── Agent Capability Weights ────────────────────────────────────────────────

const AGENT_CAPABILITY_WEIGHTS: Record<string, Record<string, number>> = {
  build:      { tool_calling: 0.25, code_generation: 0.25, instruction_following: 0.20, reasoning: 0.10, documentation: 0.10, speed: 0.10 },
  plan:       { planning: 0.30, reasoning: 0.25, documentation: 0.15, instruction_following: 0.15, context_retention: 0.15 },
  security:   { code_generation: 0.25, reasoning: 0.30, tool_calling: 0.20, instruction_following: 0.15, speed: 0.10 },
  explore:    { tool_calling: 0.25, speed: 0.30, instruction_following: 0.25, code_generation: 0.10, documentation: 0.10 },
  sisyphus:   { reasoning: 0.20, planning: 0.20, tool_calling: 0.20, code_generation: 0.15, context_retention: 0.10, documentation: 0.15 },
  atlas:      { planning: 0.25, reasoning: 0.20, instruction_following: 0.20, context_retention: 0.15, documentation: 0.20 },
  oracle:     { reasoning: 0.35, planning: 0.20, context_retention: 0.15, documentation: 0.15, code_generation: 0.15 },
  junior:     { tool_calling: 0.25, code_generation: 0.25, instruction_following: 0.20, speed: 0.15, documentation: 0.15 },
  prometheus: { planning: 0.30, reasoning: 0.25, documentation: 0.20, context_retention: 0.15, instruction_following: 0.10 },
  librarian:  { speed: 0.25, instruction_following: 0.25, documentation: 0.20, tool_calling: 0.15, reasoning: 0.15 },
  compaction: { instruction_following: 0.35, speed: 0.25, context_retention: 0.20, documentation: 0.10, reasoning: 0.10 },
  title:      { speed: 0.40, instruction_following: 0.30, documentation: 0.15, reasoning: 0.15 },
  tutor:      { documentation: 0.25, reasoning: 0.25, code_generation: 0.20, instruction_following: 0.15, context_retention: 0.15 },
  manus:      { tool_calling: 0.20, code_generation: 0.20, reasoning: 0.20, planning: 0.15, documentation: 0.10, speed: 0.15 },
  coder:      { code_generation: 0.30, tool_calling: 0.20, documentation: 0.20, instruction_following: 0.15, speed: 0.15 },
};

// ─── Probe Prompts ───────────────────────────────────────────────────────────

const PROBE_PROMPTS: Record<string, Array<{ role: 'user' | 'system'; content: string }[]>> = {
  tool_calling: [
    [
      {
        role: 'system',
        content: 'You are a coding assistant. When asked to perform an action, respond ONLY with a JSON tool call. No markdown, no explanation, no code fences.',
      },
      {
        role: 'user',
        content: 'Search the codebase for all TypeScript files containing "async function" in the /src/api/ directory, limiting results to 10. You have a tool called `search_code` with these parameters: query (string), path (string), limit (number). Respond with ONLY the JSON: {"name": "...", "arguments": {...}}',
      },
    ],
  ],
  reasoning: [
    [
      {
        role: 'user',
        content: 'A train leaves Station A at 09:00 traveling at 60 km/h. Another train leaves Station B (180 km away) at 09:30 traveling toward Station A at 90 km/h. At what time do they meet? Show your work, then state the answer as a time in HH:MM format on the final line.',
      },
    ],
  ],
  code_generation: [
    [
      {
        role: 'user',
        content: 'Write a TypeScript function `deepMerge<T extends object>(target: T, ...sources: Partial<T>[]): T` that recursively merges objects. Arrays should be concatenated, not replaced. Nested objects should be merged recursively. Primitives from later sources overwrite earlier ones. Return ONLY the function.',
      },
    ],
  ],
  instruction_following: [
    [
      {
        role: 'user',
        content: 'Output EXACTLY this JSON with NO other text before or after it — no markdown fences, no explanation, no newlines outside the JSON:\n{"status": "ok", "count": 42, "items": ["alpha", "beta", "gamma"], "nested": {"key": "value"}}',
      },
    ],
  ],
  context_retention: [
    [
      {
        role: 'user',
        content: 'I need you to remember three facts: 1) The project uses port 8443. 2) The database password is xK9#mP2$vL. 3) The deployment target is us-east-2. Confirm you stored all three.',
      },
    ],
    [
      {
        role: 'user',
        content: 'I changed my mind about the database. But first — what were the three facts I told you? List all three with their exact values.',
      },
    ],
  ],
  planning: [
    [
      {
        role: 'user',
        content: 'Plan adding WebSocket real-time notifications to an Express + React app. For each step: 1) the file path to create/modify, 2) what changes, 3) dependencies on other steps. Use format: "Step N: [filepath] — [changes] (depends: Step X)" — exactly this format, one step per line.',
      },
    ],
  ],
  documentation: [
    [
      {
        role: 'user',
        content: 'Write a comprehensive JSDoc comment for this function signature:\n\nasync function syncRemoteState<T extends Record<string, unknown>>(endpoint: string, localState: T, options?: { conflictStrategy?: "local-wins" | "remote-wins" | "merge"; retries?: number; timeout?: number }): Promise<{ merged: T; conflicts: string[]; syncedAt: number }>\n\nThe JSDoc must include: @description (2-3 sentences), @template, @param for each parameter with type and meaning, @returns with shape description, @throws with conditions, @example with realistic usage.',
      },
    ],
  ],
};

// ─── Scoring Functions ───────────────────────────────────────────────────────

function scoreToolCalling(response: string): number {
  const trimmed = response.trim();
  let score = 0;

  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return 0;

  try {
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    score += 0.2;

    if (typeof parsed.name === 'string' && parsed.name === 'search_code') score += 0.2;
    else if (typeof parsed.name === 'string') score += 0.1;

    if (typeof parsed.arguments === 'object' && parsed.arguments !== null) {
      const args = parsed.arguments as Record<string, unknown>;
      score += 0.1;
      if (typeof args.query === 'string' && args.query.includes('async function')) score += 0.15;
      if (typeof args.path === 'string' && args.path.includes('/src/api')) score += 0.15;
      if (typeof args.limit === 'number' && args.limit === 10) score += 0.1;
      else if (args.limit !== undefined) score += 0.05;
    }

    // Penalty: extra text outside JSON means poor instruction following
    const beforeJson = trimmed.slice(0, trimmed.indexOf(jsonMatch[0])).trim();
    const afterJson = trimmed.slice(trimmed.indexOf(jsonMatch[0]) + jsonMatch[0].length).trim();
    if (beforeJson.length === 0 && afterJson.length === 0) score += 0.1;
  } catch (_e: unknown) {
    score = 0.05;
  }

  return Math.min(1.0, score);
}

function scoreReasoning(response: string): number {
  // Train A: 60km/h leaves 09:00. Train B: 90km/h leaves 09:30, 180km apart.
  // At 09:30, Train A has traveled 30km. Gap = 150km. Closing speed = 150km/h.
  // Time to meet: 1 hour after 09:30 = 10:30.
  let score = 0;

  const hasWork = response.includes('km') || response.includes('speed') || response.includes('distance') || response.includes('hour');
  if (hasWork) score += 0.15;

  // Check for correct intermediate values
  if (response.includes('150') || response.includes('closing')) score += 0.15;
  if (response.includes('30') && (response.includes('km') || response.includes('traveled'))) score += 0.1;

  // Check final answer: 10:30
  if (/10:30/.test(response)) score += 0.6;
  else if (/10[:.]3/.test(response)) score += 0.4;
  else if (response.includes('1 hour') && response.includes('after')) score += 0.3;

  return Math.min(1.0, score);
}

function scoreCodeGeneration(response: string): number {
  let score = 0;

  const hasFunction = /function\s+deepMerge|deepMerge\s*[=<(]|const deepMerge/.test(response);
  if (hasFunction) score += 0.15;

  const hasGeneric = /<T\s*(extends|\b)/.test(response);
  if (hasGeneric) score += 0.1;

  const hasReturn = /return/.test(response);
  if (hasReturn) score += 0.1;

  // Recursion detection: calls itself or uses a recursive helper
  const hasRecursion = /deepMerge\s*\(|merge\s*\(/.test(response) && (response.match(/deepMerge|merge/g) || []).length >= 2;
  if (hasRecursion) score += 0.2;

  // Array handling: concat, spread, or Array.isArray
  const hasArrayHandling = /Array\.isArray|\.concat|\.isArray|\[\s*\.\.\./.test(response);
  if (hasArrayHandling) score += 0.2;

  // Object type checking: typeof === 'object'
  const hasObjectCheck = /typeof\s+\w+\s*===?\s*['"]object['"]|isObject/.test(response);
  if (hasObjectCheck) score += 0.15;

  // Spread operator usage for merging
  const hasSpread = /\.\.\.\w+/.test(response);
  if (hasSpread) score += 0.1;

  return Math.min(1.0, score);
}

function scoreInstructionFollowing(response: string): number {
  const trimmed = response.trim();
  let score = 0;

  // Remove markdown code fences if present (penalty applied separately)
  const cleaned = trimmed.replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim();

  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    score += 0.3;

    if (parsed.status === 'ok') score += 0.1;
    if (parsed.count === 42) score += 0.1;
    if (Array.isArray(parsed.items) && parsed.items.length === 3 &&
        parsed.items[0] === 'alpha' && parsed.items[1] === 'beta' && parsed.items[2] === 'gamma') {
      score += 0.15;
    }
    if (typeof parsed.nested === 'object' && parsed.nested !== null &&
        (parsed.nested as Record<string, unknown>).key === 'value') {
      score += 0.1;
    }

    // Exact match bonus
    const expected = '{"status":"ok","count":42,"items":["alpha","beta","gamma"],"nested":{"key":"value"}}';
    if (JSON.stringify(parsed) === expected) score += 0.15;

    // Penalty: code fences or extra text
    if (trimmed.includes('```')) score -= 0.1;
    if (trimmed !== cleaned) score -= 0.05;
  } catch (_e: unknown) {
    if (trimmed.includes('"status"') && trimmed.includes('"ok"')) score = 0.15;
    else score = 0;
  }

  return Math.max(0, Math.min(1.0, score));
}

function scoreContextRetention(response: string): number {
  let score = 0;
  const facts = [
    { key: '8443', weight: 0.3 },
    { key: 'xK9#mP2$vL', weight: 0.4 },
    { key: 'us-east-2', weight: 0.3 },
  ];

  for (const fact of facts) {
    if (response.includes(fact.key)) score += fact.weight;
  }

  return Math.min(1.0, score);
}

function scorePlanning(response: string): number {
  let score = 0;
  const lines = response.trim().split('\n').filter((l) => l.trim().length > 0);

  // Step format: "Step N:" pattern
  const stepLines = lines.filter((l) => /^\s*(step\s+\d+|^\d+[\.):])/i.test(l));
  if (stepLines.length >= 5) score += 0.2;
  else if (stepLines.length >= 3) score += 0.1;

  // File paths present
  const filePathMatches = response.match(/\/([\w.-]+\/)+[\w.-]+|\b[\w-]+\.(ts|tsx|js|jsx|json)\b/g) || [];
  if (filePathMatches.length >= 4) score += 0.2;
  else if (filePathMatches.length >= 2) score += 0.1;

  // Dependency references: "depends: Step" or similar
  const hasDeps = /depends|after step|requires step|prerequisite/i.test(response);
  if (hasDeps) score += 0.2;

  // WebSocket-specific content (shows domain understanding)
  const wsContent = /websocket|socket\.io|ws:\/\/|wss:\/\/|onmessage|emit|subscribe/i.test(response);
  if (wsContent) score += 0.2;

  // Mentions both backend and frontend (full-stack awareness)
  const hasBothEnds = /server|backend|express/i.test(response) && /client|frontend|react|component/i.test(response);
  if (hasBothEnds) score += 0.2;

  return Math.min(1.0, score);
}

function scoreDocumentation(response: string): number {
  let score = 0;

  if (/\/\*\*/.test(response)) score += 0.1;

  if (/@description/.test(response) || /\*\s+[A-Z].*\./.test(response)) score += 0.1;

  if (/@template\s+T/.test(response)) score += 0.1;

  // @param tags: need endpoint, localState, options
  const paramMatches = response.match(/@param/g) || [];
  if (paramMatches.length >= 3) score += 0.15;
  else if (paramMatches.length >= 1) score += 0.05;

  if (/@returns/.test(response)) score += 0.1;

  if (/@throws/.test(response)) score += 0.1;

  if (/@example/.test(response)) score += 0.1;

  // Quality: mentions types in param descriptions
  const mentionsTypes = /\{.*string.*\}|endpoint.*string|localState.*Record|options.*conflict/i.test(response);
  if (mentionsTypes) score += 0.1;

  // Quality: example includes await and actual usage
  const hasRealExample = /await\s+syncRemoteState/.test(response);
  if (hasRealExample) score += 0.15;

  return Math.min(1.0, score);
}

const DIMENSION_SCORERS: Record<string, (response: string) => number> = {
  tool_calling: scoreToolCalling,
  reasoning: scoreReasoning,
  code_generation: scoreCodeGeneration,
  instruction_following: scoreInstructionFollowing,
  context_retention: scoreContextRetention,
  planning: scorePlanning,
  documentation: scoreDocumentation,
};

// ─── Speed Normalization ─────────────────────────────────────────────────────

const MAX_TOKENS_PER_SEC = 30;

function normalizeSpeed(tokensPerSec: number): number {
  if (tokensPerSec <= 0) return 0;
  if (tokensPerSec >= MAX_TOKENS_PER_SEC) return 1.0;
  return tokensPerSec / MAX_TOKENS_PER_SEC;
}

// ─── ModelProbeEngine ────────────────────────────────────────────────────────

export class ModelProbeEngine {
  private window: BrowserWindow;
  private providerRegistry: ProviderRegistry;
  private results: Map<string, ModelProbeResult> = new Map();

  constructor(window: BrowserWindow, providerRegistry: ProviderRegistry) {
    this.window = window;
    this.providerRegistry = providerRegistry;
  }

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }

  async probeAllModels(
    signal?: AbortSignal,
    selectedModels?: Array<{ providerId: string; modelId: string }>,
  ): Promise<{
    models: ModelProbeResult[];
    dualModelRecommendations: DualModelRecommendation[];
    roleAssignments: Record<string, { modelId: string; providerId: string; score: number }>;
  }> {
    const enabledProviders = this.providerRegistry.getEnabledProviderIds();
    const allModels: Array<{ providerId: ProviderId; modelId: string; info: ProviderModelInfo }> = [];

    const selectionSet = selectedModels
      ? new Set(selectedModels.map(s => s.providerId + '::' + s.modelId))
      : null;

    for (const pid of enabledProviders) {
      const models = this.providerRegistry.getProviderModels(pid);
      for (const m of models) {
        if (selectionSet && !selectionSet.has(pid + '::' + m.id)) continue;
        allModels.push({ providerId: pid, modelId: m.id, info: m });
      }
    }

    const dimensions = Object.keys(PROBE_PROMPTS);
    const totalSteps = allModels.length * dimensions.length;
    let currentStep = 0;

    const probeResults: ModelProbeResult[] = [];

    for (const { providerId, modelId, info } of allModels) {
      if (signal?.aborted) break;

      const provider = this.providerRegistry.getProvider(providerId);
      if (!provider || !provider.isConfigured()) continue;

      this.emitProgress({
        phase: 'probing',
        modelName: info.displayName,
        dimension: 'starting',
        current: currentStep,
        total: totalSteps,
      });

      const result = await this.probeModel(providerId, modelId, provider, signal);
      probeResults.push(result);
      this.results.set(providerId + '::' + modelId, result);
      currentStep += dimensions.length;
    }

    this.emitProgress({
      phase: 'analysis',
      modelName: '',
      dimension: 'generating recommendations',
      current: totalSteps,
      total: totalSteps,
    });

    const dualModelRecommendations = this.generateDualModelRecommendations(probeResults);
    const roleAssignments = this.generateOptimalRoleAssignments(probeResults);

    this.emitProgress({
      phase: 'complete',
      modelName: '',
      dimension: '',
      current: totalSteps,
      total: totalSteps,
    });

    return { models: probeResults, dualModelRecommendations, roleAssignments };
  }

  async probeModel(
    providerId: string,
    modelId: string,
    provider: AIProvider,
    signal?: AbortSignal,
  ): Promise<ModelProbeResult> {
    const modelInfo = this.providerRegistry.findProviderModel(providerId as ProviderId, modelId);
    const displayName = modelInfo?.displayName ?? modelId;

    const dimensionScores: Record<string, number> = {};
    const tokensPerSecSamples: number[] = [];
    const dimensions = Object.keys(PROBE_PROMPTS);

    for (const dimension of dimensions) {
      if (signal?.aborted) break;

      this.emitProgress({
        phase: 'probing',
        modelName: displayName,
        dimension,
        current: 0,
        total: dimensions.length,
      });

      const result = await this.testDimension(provider, modelId, dimension, signal);
      dimensionScores[dimension] = result.score;
      if (result.tokensPerSec > 0) {
        tokensPerSecSamples.push(result.tokensPerSec);
      }
    }

    const avgTokPerSec =
      tokensPerSecSamples.length > 0
        ? tokensPerSecSamples.reduce((a, b) => a + b, 0) / tokensPerSecSamples.length
        : 0;

    const capabilities: ProbeCapabilityScores = {
      tool_calling: dimensionScores['tool_calling'] ?? 0,
      reasoning: dimensionScores['reasoning'] ?? 0,
      code_generation: dimensionScores['code_generation'] ?? 0,
      instruction_following: dimensionScores['instruction_following'] ?? 0,
      context_retention: dimensionScores['context_retention'] ?? 0,
      planning: dimensionScores['planning'] ?? 0,
      documentation: dimensionScores['documentation'] ?? 0,
      speed: normalizeSpeed(avgTokPerSec),
    };

    const roleFitness = this.scoreRoleFitness(capabilities);
    const bestFit = roleFitness.length > 0 ? roleFitness[0] : undefined;

    // Determine recommended tier: high planning+reasoning = tier 1, high speed+tool_calling = tier 2
    const tier1Score = capabilities.planning * 0.5 + capabilities.reasoning * 0.5;
    const tier2Score = capabilities.speed * 0.4 + capabilities.tool_calling * 0.3 + capabilities.code_generation * 0.3;
    const recommendedTier: 1 | 2 = tier1Score >= tier2Score ? 1 : 2;

    return {
      modelId,
      providerId,
      displayName,
      capabilities,
      roleFitness,
      bestRole: bestFit?.agentId ?? 'build',
      bestRoleScore: bestFit?.score ?? 0,
      recommendedTier,
      probeTimestamp: Date.now(),
    };
  }

  private async testDimension(
    provider: AIProvider,
    modelId: string,
    dimension: string,
    signal?: AbortSignal,
  ): Promise<{ score: number; tokensPerSec: number }> {
    const promptSets = PROBE_PROMPTS[dimension];
    if (!promptSets || promptSets.length === 0) {
      return { score: 0, tokensPerSec: 0 };
    }

    // For context_retention, we need a multi-turn conversation
    if (dimension === 'context_retention' && promptSets.length >= 2) {
      return this.testContextRetention(provider, modelId, promptSets, signal);
    }

    // Single-turn probe
    const messages = promptSets[0];
    return this.sendProbeAndScore(provider, modelId, messages, dimension, signal);
  }

  private async testContextRetention(
    provider: AIProvider,
    modelId: string,
    promptSets: Array<{ role: 'user' | 'system'; content: string }[]>,
    signal?: AbortSignal,
  ): Promise<{ score: number; tokensPerSec: number }> {
    // Turn 1: Set the fact
    const turn1Messages = promptSets[0];
    const turn1Result = await this.streamProbe(provider, modelId, turn1Messages, signal);
    if (!turn1Result) return { score: 0, tokensPerSec: 0 };

    // Turn 2: Ask for the fact, including turn 1 context
    const turn2Messages = promptSets[1];
    const conversationMessages: Array<{ role: 'user' | 'system' | 'assistant'; content: string }> = [
      ...turn1Messages,
      { role: 'assistant' as const, content: turn1Result.text },
      ...turn2Messages,
    ];

    const turn2Result = await this.streamProbe(provider, modelId, conversationMessages, signal);
    if (!turn2Result) return { score: 0, tokensPerSec: 0 };

    const score = scoreContextRetention(turn2Result.text);
    const avgTokPerSec =
      (turn1Result.tokensPerSec + turn2Result.tokensPerSec) / 2;

    return { score, tokensPerSec: avgTokPerSec };
  }

  private async sendProbeAndScore(
    provider: AIProvider,
    modelId: string,
    messages: Array<{ role: 'user' | 'system'; content: string }>,
    dimension: string,
    signal?: AbortSignal,
  ): Promise<{ score: number; tokensPerSec: number }> {
    const result = await this.streamProbe(provider, modelId, messages, signal);
    if (!result) return { score: 0, tokensPerSec: 0 };

    const scorer = DIMENSION_SCORERS[dimension];
    const score = scorer ? scorer(result.text) : 0;

    return { score, tokensPerSec: result.tokensPerSec };
  }

  private async streamProbe(
    provider: AIProvider,
    modelId: string,
    messages: Array<{ role: 'user' | 'system' | 'assistant'; content: string }>,
    signal?: AbortSignal,
  ): Promise<{ text: string; tokensPerSec: number } | null> {
    const probeAbort = new AbortController();
    const timeoutId = setTimeout(() => probeAbort.abort(), 300_000);

    if (signal?.aborted) {
      clearTimeout(timeoutId);
      return null;
    }

    const onParentAbort = (): void => {
      clearTimeout(timeoutId);
      probeAbort.abort();
    };

    if (signal) {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const request: ProviderRequest = {
      model: modelId,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: 0,
      maxTokens: 200,
      signal: probeAbort.signal,
    };

    let accumulatedText = '';
    let tokenCount = 0;
    const startTime = performance.now();

    try {
      for await (const chunk of provider.stream(request)) {
        if (probeAbort.signal.aborted) break;
        if (chunk.type === 'text') {
          accumulatedText += chunk.text;
          // Rough token count: split on whitespace
          tokenCount += chunk.text.split(/\s+/).filter((w) => w.length > 0).length;
        }
        if (chunk.type === 'error') {
          log.warn('[ModelProbeEngine] Stream error for ' + modelId + ': ' + chunk.error);
          break;
        }
        if (chunk.type === 'done') break;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[ModelProbeEngine] Probe failed for ' + modelId + ': ' + msg);
      return null;
    } finally {
      clearTimeout(timeoutId);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }

    const elapsedSec = (performance.now() - startTime) / 1000;
    const tokensPerSec = elapsedSec > 0 ? tokenCount / elapsedSec : 0;

    return { text: accumulatedText, tokensPerSec };
  }

  private scoreRoleFitness(capabilities: ProbeCapabilityScores): ProbeRoleFit[] {
    const capMap: Record<string, number> = {
      tool_calling: capabilities.tool_calling,
      reasoning: capabilities.reasoning,
      code_generation: capabilities.code_generation,
      instruction_following: capabilities.instruction_following,
      context_retention: capabilities.context_retention,
      planning: capabilities.planning,
      speed: capabilities.speed,
      documentation: capabilities.documentation ?? 0,
    };

    const fits: Array<{ agentId: string; score: number }> = [];

    for (const [agentId, weights] of Object.entries(AGENT_CAPABILITY_WEIGHTS)) {
      let score = 0;
      for (const [dim, weight] of Object.entries(weights)) {
        score += (capMap[dim] ?? 0) * weight;
      }
      fits.push({ agentId, score });
    }

    // Sort by score descending
    fits.sort((a, b) => b.score - a.score);

    // Assign ranks and tiers
    return fits.map((f, idx) => {
      // Tier 1 threshold: top 40% of agents for this model
      const tier: 1 | 2 = idx < Math.ceil(fits.length * 0.4) ? 1 : 2;
      return {
        agentId: f.agentId,
        score: Math.round(f.score * 1000) / 1000,
        rank: idx + 1,
        tier,
      };
    });
  }

  private generateDualModelRecommendations(results: ModelProbeResult[]): DualModelRecommendation[] {
    if (results.length < 2) return [];

    // Tier 1 candidates: highest planning + reasoning
    const tier1Ranked = results
      .map((r) => ({
        result: r,
        tier1Score: r.capabilities.planning * 0.5 + r.capabilities.reasoning * 0.5,
      }))
      .sort((a, b) => b.tier1Score - a.tier1Score);

    // Tier 2 candidates: highest speed + tool_calling + code_generation
    const tier2Ranked = results
      .map((r) => ({
        result: r,
        tier2Score:
          r.capabilities.speed * 0.4 +
          r.capabilities.tool_calling * 0.3 +
          r.capabilities.code_generation * 0.3,
      }))
      .sort((a, b) => b.tier2Score - a.tier2Score);

    const recommendations: DualModelRecommendation[] = [];
    const seen = new Set<string>();

    for (const t1 of tier1Ranked.slice(0, 5)) {
      for (const t2 of tier2Ranked.slice(0, 5)) {
        // Skip same model pairing
        const t1Key = t1.result.providerId + '::' + t1.result.modelId;
        const t2Key = t2.result.providerId + '::' + t2.result.modelId;
        if (t1Key === t2Key) continue;

        const pairKey = [t1Key, t2Key].sort().join('|');
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);

        // Compatibility: complementary strengths score
        const compatibilityScore =
          t1.result.capabilities.planning * 0.4 +
          t2.result.capabilities.speed * 0.3 +
          t2.result.capabilities.tool_calling * 0.3;

        const reasoning =
          t1.result.displayName +
          ' excels at planning (' +
          t1.result.capabilities.planning.toFixed(2) +
          ') + reasoning (' +
          t1.result.capabilities.reasoning.toFixed(2) +
          '), ' +
          t2.result.displayName +
          ' excels at speed (' +
          t2.result.capabilities.speed.toFixed(2) +
          ') + tool calling (' +
          t2.result.capabilities.tool_calling.toFixed(2) +
          ')';

        recommendations.push({
          tier1Model: t1.result.modelId,
          tier1Provider: t1.result.providerId,
          tier2Model: t2.result.modelId,
          tier2Provider: t2.result.providerId,
          compatibilityScore: Math.round(compatibilityScore * 1000) / 1000,
          reasoning,
        });
      }
    }

    // Sort by compatibility score descending, return top results
    recommendations.sort((a, b) => b.compatibilityScore - a.compatibilityScore);
    return recommendations.slice(0, 10);
  }

  private generateOptimalRoleAssignments(
    results: ModelProbeResult[],
  ): Record<string, { modelId: string; providerId: string; score: number }> {
    if (results.length === 0) return {};

    const assignments: Record<string, { modelId: string; providerId: string; score: number }> = {};

    for (const agentId of Object.keys(AGENT_CAPABILITY_WEIGHTS)) {
      let bestModel: ModelProbeResult | undefined;
      let bestScore = -1;

      for (const result of results) {
        const fit = result.roleFitness.find((f) => f.agentId === agentId);
        if (fit && fit.score > bestScore) {
          bestScore = fit.score;
          bestModel = result;
        }
      }

      if (bestModel) {
        assignments[agentId] = {
          modelId: bestModel.modelId,
          providerId: bestModel.providerId,
          score: bestScore,
        };
      }
    }

    return assignments;
  }

  getResults(): ModelProbeResult[] {
    return Array.from(this.results.values());
  }

  getComputedAssignments(): {
    models: ModelProbeResult[];
    dualModelRecommendations: DualModelRecommendation[];
    roleAssignments: Record<string, { modelId: string; providerId: string; score: number }>;
  } | null {
    const results = this.getResults();
    if (results.length === 0) return null;
    return {
      models: results,
      dualModelRecommendations: this.generateDualModelRecommendations(results),
      roleAssignments: this.generateOptimalRoleAssignments(results),
    };
  }

  private emitProgress(progress: ProbeProgress): void {
    this.window.webContents.send('orchestrator:probe-progress', progress);
  }
}
