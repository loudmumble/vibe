/**
 * Tests for agents.ts — agent definitions, prompt optimization, model classification
 */
import { describe, it, expect } from 'vitest';
import {
  AGENT_DEFINITIONS,
  getAgent,
  listAgents,
  getOptimizedPrompt,
  CONDENSED_PROMPT_CONTEXT_THRESHOLD,
  MODEL_PROMPT_PROFILES,
  getAgentSystemPrompt,
} from './agents';
import type { AgentId, AgentDefinition } from './types';

// ─── Agent Definition Integrity ─────────────────────────────────────────────

describe('AGENT_DEFINITIONS', () => {
  const allIds: AgentId[] = [
    'build', 'plan', 'security', 'explore', 'compaction', 'title',
    'sisyphus', 'atlas', 'prometheus', 'metis', 'momus', 'oracle',
    'junior', 'librarian', 'looker', 'tutor', 'coder', 'manus',
    'daedalus', 'verifier',
  ];

  it('should have all 20 agent definitions', () => {
    for (const id of allIds) {
      expect(AGENT_DEFINITIONS[id], `Missing agent definition for "${id}"`).toBeDefined();
    }
  });

  it('every agent should have required fields', () => {
    for (const id of allIds) {
      const agent = AGENT_DEFINITIONS[id];
      expect(agent.id).toBe(id);
      expect(agent.name).toBeTruthy();
      expect(agent.description).toBeTruthy();
      expect(agent.systemPrompt).toBeTruthy();
      expect(agent.maxIterations).toBeGreaterThan(0);
      expect(agent.temperature).toBeGreaterThanOrEqual(0);
      expect(agent.temperature).toBeLessThanOrEqual(1);
      expect(agent.topP).toBeGreaterThan(0);
      expect(agent.topP).toBeLessThanOrEqual(1);
      expect(agent.permissions).toBeDefined();
      expect(agent.defaultModel).toBeTruthy();
    }
  });

  it('every agent should have a valid framework', () => {
    for (const id of allIds) {
      const agent = AGENT_DEFINITIONS[id];
      expect(['Native', 'OMO', 'Manus']).toContain(agent.framework);
    }
  });

  it('every agent should have a valid mode', () => {
    for (const id of allIds) {
      const agent = AGENT_DEFINITIONS[id];
      expect(['primary', 'subagent', 'hidden']).toContain(agent.mode);
    }
  });

  it('read-only agents should NOT have write/exec tools', () => {
    const readOnlyAgents: AgentId[] = ['plan', 'explore', 'momus', 'oracle', 'librarian'];
    const writeExecTools = new Set(['write_file', 'edit_file', 'bash', 'git_stage', 'git_commit']);

    for (const id of readOnlyAgents) {
      const agent = AGENT_DEFINITIONS[id];
      const hasWriteExec = agent.tools.some(t => writeExecTools.has(t));
      expect(hasWriteExec, `Read-only agent "${id}" has write/exec tools: ${agent.tools.filter(t => writeExecTools.has(t))}`).toBe(false);
    }
  });

  it('read-only agents should have matching permission flags', () => {
    const readOnlyAgents: AgentId[] = ['plan', 'explore', 'momus', 'oracle', 'librarian'];

    for (const id of readOnlyAgents) {
      const agent = AGENT_DEFINITIONS[id];
      expect(agent.permissions.canWrite, `${id}.canWrite should be false`).toBe(false);
      expect(agent.permissions.canExecute, `${id}.canExecute should be false`).toBe(false);
    }
  });

  it('opus-tier agents should have correct defaultModel', () => {
    const opusAgents: AgentId[] = ['sisyphus', 'atlas', 'oracle', 'prometheus', 'daedalus'];
    for (const id of opusAgents) {
      const agent = AGENT_DEFINITIONS[id];
      expect(agent.defaultModel, `${id} should use opus model`).toContain('opus');
    }
  });

  it('haiku-tier agents should have correct defaultModel', () => {
    const haikuAgents: AgentId[] = ['explore', 'compaction', 'title', 'librarian', 'looker'];
    for (const id of haikuAgents) {
      const agent = AGENT_DEFINITIONS[id];
      expect(agent.defaultModel, `${id} should use haiku model`).toContain('haiku');
    }
  });

  it('no-tools agents (compaction, title) should have empty tools array', () => {
    for (const id of ['compaction', 'title'] as AgentId[]) {
      const agent = AGENT_DEFINITIONS[id];
      expect(agent.tools.length, `${id} should have no tools`).toBe(0);
    }
  });

  it('thinking budgets should follow tier pattern', () => {
    const opusAgents: AgentId[] = ['sisyphus', 'atlas', 'prometheus', 'oracle'];
    const sonnetAgents: AgentId[] = ['build', 'plan', 'security', 'metis', 'momus', 'junior', 'manus', 'coder'];

    for (const id of opusAgents) {
      const agent = AGENT_DEFINITIONS[id];
      if (agent.thinkingBudget !== undefined) {
        expect(agent.thinkingBudget, `${id} thinking budget should be 16000`).toBe(16000);
      }
    }

    for (const id of sonnetAgents) {
      const agent = AGENT_DEFINITIONS[id];
      if (agent.thinkingBudget !== undefined) {
        expect(agent.thinkingBudget, `${id} thinking budget should be 10000`).toBe(10000);
      }
    }
  });

  it('junior agent should have delegate blocked', () => {
    const junior = AGENT_DEFINITIONS.junior;
    expect(junior.blockedTools, 'junior should have blockedTools').toBeDefined();
    expect(junior.blockedTools).toContain('delegate');
  });
});

// ─── getAgent ───────────────────────────────────────────────────────────────

describe('getAgent', () => {
  it('should return built-in agents', () => {
    const build = getAgent('build');
    expect(build.id).toBe('build');
    expect(build.name).toBe('Build');
  });

  it('should throw for unknown agent IDs', () => {
    expect(() => getAgent('nonexistent-agent')).toThrow(/Unknown agent/);
  });
});

// ─── listAgents ─────────────────────────────────────────────────────────────

describe('listAgents', () => {
  it('should exclude hidden agents by default', () => {
    const agents = listAgents();
    const ids = agents.map(a => a.id);
    expect(ids).not.toContain('compaction');
    expect(ids).not.toContain('title');
  });

  it('should include hidden agents when flag is true', () => {
    const agents = listAgents(true);
    const ids = agents.map(a => a.id);
    expect(ids).toContain('compaction');
    expect(ids).toContain('title');
  });

  it('should always include primary agents', () => {
    const agents = listAgents();
    const ids = agents.map(a => a.id);
    expect(ids).toContain('build');
    expect(ids).toContain('sisyphus');
    expect(ids).toContain('atlas');
  });
});

// ─── getOptimizedPrompt ─────────────────────────────────────────────────────

describe('getOptimizedPrompt', () => {
  const longPrompt = 'A'.repeat(20000);
  const condensed = 'Short condensed prompt for local models.';

  it('should return condensed for local/Ollama models when available', () => {
    const result = getOptimizedPrompt(longPrompt, 'qwen3-coder', condensed);
    expect(result).toContain('Short condensed prompt');
    expect(result.length).toBeLessThan(longPrompt.length);
  });

  it('should return full prompt for cloud models without condensed', () => {
    const result = getOptimizedPrompt(longPrompt, 'claude-sonnet-4-20250514');
    // Cloud profile has max 16000 chars, so it should be truncated
    expect(result.length).toBeLessThanOrEqual(16000);
  });

  it('should use condensed for small model patterns (3b, 7b, 8b)', () => {
    for (const size of ['3b', '7b', '8b', '9b']) {
      const result = getOptimizedPrompt(longPrompt, `model-${size}`, condensed);
      expect(result, `should use condensed for ${size}`).toContain('Short condensed prompt');
    }
  });

  it('should add code-first directive for code models', () => {
    const result = getOptimizedPrompt(longPrompt, 'devstral:8b', condensed);
    expect(result).toContain('Output code first');
  });

  it('should add think directive for reasoning models', () => {
    const result = getOptimizedPrompt(longPrompt, 'qwen3:14b', condensed);
    expect(result).toContain('<think>');
  });

  it('should strip examples for small models', () => {
    const promptWithExamples = 'Line 1\n- Example: this is an example\ne.g., something\nLine 4';
    const result = getOptimizedPrompt(promptWithExamples, 'model-3b');
    expect(result).not.toContain('Example:');
    expect(result).not.toContain('e.g.,');
  });

  it('should truncate when exceeding max chars', () => {
    const result = getOptimizedPrompt(longPrompt, 'claude-opus-4-20250514');
    expect(result.endsWith('...')).toBe(true);
    expect(result.length).toBeLessThanOrEqual(16000);
  });

  it('should use condensed when contextLength < threshold', () => {
    const result = getOptimizedPrompt(longPrompt, 'some-model-14b', condensed, 32768);
    expect(result).toContain('Short condensed prompt');
  });

  it('should use condensed for local models regardless of contextLength', () => {
    const result = getOptimizedPrompt(longPrompt, 'qwen3-coder', condensed, 200000);
    expect(result).toContain('Short condensed prompt');
  });

  it('should use full prompt for cloud models even with small contextLength', () => {
    const result = getOptimizedPrompt(longPrompt, 'claude-sonnet-4-20250514', undefined, 32768);
    expect(result).not.toContain('Short condensed prompt');
  });
});

// ─── MODEL_PROMPT_PROFILES ──────────────────────────────────────────────────

describe('MODEL_PROMPT_PROFILES', () => {
  it('should have entries for all size tiers', () => {
    expect(MODEL_PROMPT_PROFILES['3b']).toBeDefined();
    expect(MODEL_PROMPT_PROFILES['7b']).toBeDefined();
    expect(MODEL_PROMPT_PROFILES['14b']).toBeDefined();
    expect(MODEL_PROMPT_PROFILES['35b']).toBeDefined();
    expect(MODEL_PROMPT_PROFILES['cloud']).toBeDefined();
  });

  it('max chars should increase with model size', () => {
    expect(MODEL_PROMPT_PROFILES['3b'].maxSystemPromptChars).toBeLessThan(MODEL_PROMPT_PROFILES['14b'].maxSystemPromptChars);
    expect(MODEL_PROMPT_PROFILES['14b'].maxSystemPromptChars).toBeLessThan(MODEL_PROMPT_PROFILES['35b'].maxSystemPromptChars);
    expect(MODEL_PROMPT_PROFILES['35b'].maxSystemPromptChars).toBeLessThan(MODEL_PROMPT_PROFILES['cloud'].maxSystemPromptChars);
  });
});

// ─── getAgentSystemPrompt ───────────────────────────────────────────────────

describe('getAgentSystemPrompt', () => {
  it('should include VIBE_PREAMBLE for all agents', () => {
    const agent = AGENT_DEFINITIONS.build;
    const prompt = getAgentSystemPrompt(agent, [], []);
    expect(prompt).toContain('Vibe');
  });

  it('should inject task tracking for build agent', () => {
    const agent = AGENT_DEFINITIONS.build;
    // Build already has <task_list> in its prompt, so task_tracking shouldn't be duplicated
    const prompt = getAgentSystemPrompt(agent, [], []);
    expect(prompt).toContain('task_list');
  });

  it('should NOT inject task tracking for compaction agent', () => {
    const agent = AGENT_DEFINITIONS.compaction;
    const prompt = getAgentSystemPrompt(agent, [], []);
    expect(prompt).not.toContain('<task_tracking>');
  });

  it('should inject user prompt override when provided', () => {
    const agent = AGENT_DEFINITIONS.build;
    const prompt = getAgentSystemPrompt(agent, [], [], undefined, 'Custom user context here');
    expect(prompt).toContain('Custom user context here');
    expect(prompt).toContain('<user_system_context>');
  });

  it('should use condensed prompt for local models', () => {
    const agent = AGENT_DEFINITIONS.sisyphus;
    const prompt = getAgentSystemPrompt(agent, [], [], 'qwen3-coder:latest');
    // Condensed prompt should be shorter than the verbose one
    expect(prompt.length).toBeLessThan(agent.systemPrompt.length + 2000);
  });
});
