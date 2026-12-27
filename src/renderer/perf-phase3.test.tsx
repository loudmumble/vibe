// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { useOrchestratorStore } from './stores/orchestratorStore';
import { createDebouncedLocalStorage } from './stores/debouncedStorage';
import {
  AssistantContent,
  CompletionSummary,
  PromptContent,
  UserPrompt,
} from './components/shared/MarkdownMessage';
import { LocalPrefill } from '../main/orchestrator/skydive';

describe('Phase 3 performance & streaming correctness', () => {
  const originalElectronAPI = window.electronAPI;

  beforeEach(() => {
    vi.clearAllMocks();
    useOrchestratorStore.getState().reset();
  });

  afterEach(() => {
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('orchestratorStore startup mutex & session context guards', () => {
    it('coalesces concurrent initialize() calls into a single IPC wave and avoids duplicate orchestratorState', async () => {
      const orchestratorState = vi.fn().mockResolvedValue({
        success: true,
        state: {
          cwd: '/repo',
          activeEngine: 'pi',
          activeAgent: 'sisyphus',
          activeSession: 'sess-1',
          isRunning: false,
          currentIteration: 0,
          maxIterations: 25,
          availableModels: [],
          modelAssignments: [],
          loadedExtensions: [],
        },
      });
      const orchestratorAgents = vi.fn().mockResolvedValue({ success: true, agents: [] });
      const orchestratorSessions = vi.fn().mockResolvedValue({ success: true, sessions: [] });
      const orchestratorSkills = vi.fn().mockResolvedValue({ success: true, skills: [] });
      const orchestratorTemplates = vi.fn().mockResolvedValue({ success: true, templates: [] });
      const orchestratorProviders = vi.fn().mockResolvedValue({ success: true, providers: [] });
      const orchestratorModels = vi.fn().mockResolvedValue({ success: true, models: [], assignments: [] });
      const orchestratorContext = vi.fn().mockResolvedValue({ success: true, messages: [], contextUsage: 0, contextLimit: 32000 });

      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: {
          orchestratorState,
          orchestratorAgents,
          orchestratorSessions,
          orchestratorSkills,
          orchestratorTemplates,
          orchestratorProviders,
          orchestratorModels,
          orchestratorSessionCtx: orchestratorContext,
          orchestratorProviderSettings: vi.fn().mockResolvedValue({ success: true, settings: {} }),
          orchestratorGoogleAccounts: vi.fn().mockResolvedValue({ success: true, accounts: [] }),
          orchestratorBenchmarkHistory: vi.fn().mockResolvedValue({ success: true, runs: [] }),
          orchestratorBenchmarkLatest: vi.fn().mockResolvedValue({ success: true, run: null }),
          graphifyStatus: vi.fn().mockResolvedValue({ success: true, status: null }),
        },
      });

      const store = useOrchestratorStore.getState();
      await Promise.all([store.initialize(), store.initialize(), store.initialize()]);
      await Promise.resolve();
      await Promise.resolve();

      expect(orchestratorState).toHaveBeenCalledTimes(1);
      expect(orchestratorAgents).toHaveBeenCalledTimes(1);
      expect(orchestratorSessions).toHaveBeenCalledTimes(1);
      expect(orchestratorModels).toHaveBeenCalledTimes(1);
      expect(useOrchestratorStore.getState().initialized).toBe(true);
    });

    it('clears the init mutex when initialize() fails so a retry can succeed', async () => {
      const orchestratorState = vi.fn().mockResolvedValue({
        success: false,
        error: 'backend starting',
      });

      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: {
          orchestratorState,
          orchestratorAgents: vi.fn().mockResolvedValue({ success: true, agents: [] }),
          orchestratorSessions: vi.fn().mockResolvedValue({ success: true, sessions: [] }),
          orchestratorSkills: vi.fn().mockResolvedValue({ success: true, skills: [] }),
          orchestratorTemplates: vi.fn().mockResolvedValue({ success: true, templates: [] }),
          orchestratorProviders: vi.fn().mockResolvedValue({ success: true, providers: [] }),
          orchestratorModels: vi.fn().mockResolvedValue({ success: true, models: [], assignments: [] }),
          orchestratorProviderSettings: vi.fn().mockResolvedValue({ success: true, settings: {} }),
          orchestratorGoogleAccounts: vi.fn().mockResolvedValue({ success: true, accounts: [] }),
          orchestratorBenchmarkHistory: vi.fn().mockResolvedValue({ success: true, runs: [] }),
          orchestratorBenchmarkLatest: vi.fn().mockResolvedValue({ success: true, run: null }),
          graphifyStatus: vi.fn().mockResolvedValue({ success: true, status: null }),
        },
      });

      vi.useFakeTimers();
      const firstAttempt = useOrchestratorStore.getState().initialize();
      await vi.runAllTimersAsync();
      await firstAttempt;
      expect(useOrchestratorStore.getState().initialized).toBe(false);

      orchestratorState.mockResolvedValue({
        success: true,
        state: {
          cwd: '/repo',
          activeEngine: 'pi',
          activeAgent: 'sisyphus',
          activeSession: null,
          isRunning: false,
          currentIteration: 0,
          maxIterations: 25,
          availableModels: [],
          modelAssignments: [],
          loadedExtensions: [],
        },
      });

      const secondAttempt = useOrchestratorStore.getState().initialize();
      await vi.runAllTimersAsync();
      await secondAttempt;
      expect(useOrchestratorStore.getState().initialized).toBe(true);
    });

    it('drops stale out-of-order loadSessionContext responses and preserves live streamingText while running', async () => {
      let resolveFirst!: (val: unknown) => void;
      let resolveSecond!: (val: unknown) => void;
      const firstPromise = new Promise((r) => { resolveFirst = r; });
      const secondPromise = new Promise((r) => { resolveSecond = r; });

      const orchestratorSessionCtx = vi
        .fn()
        .mockReturnValueOnce(firstPromise)
        .mockReturnValueOnce(secondPromise);

      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: { orchestratorSessionCtx },
      });

      useOrchestratorStore.setState({
        isRunning: true,
        streamingText: 'live partial tokens',
        streamingThoughts: 'live thinking',
      });

      const p1 = useOrchestratorStore.getState().loadSessionContext();
      const p2 = useOrchestratorStore.getState().loadSessionContext();

      // Newer response arrives first
      resolveSecond({
        success: true,
        context: {
          messages: [{ id: 'm2', role: 'assistant', content: 'newer', timestamp: 2 }],
        },
        contextUsage: 200,
        contextLimit: 32000,
      });
      await p2;

      // Stale response arrives later — must be ignored
      resolveFirst({
        success: true,
        context: {
          messages: [{ id: 'm1', role: 'assistant', content: 'stale', timestamp: 1 }],
        },
        contextUsage: 100,
        contextLimit: 32000,
      });
      await p1;

      const state = useOrchestratorStore.getState();
      expect(state.messages.map((m) => m.id)).toEqual(['m2']);
      expect(state.streamingText).toBe('live partial tokens');
      expect(state.streamingThoughts).toBe('live thinking');
    });

    it('skips loadSessionContext on iteration 1 and does not call ticketImportTasks on task_update', () => {
      const orchestratorSessionCtx = vi.fn().mockResolvedValue({ success: true, context: { messages: [] } });
      const ticketImportTasks = vi.fn().mockResolvedValue({ success: true });
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: { orchestratorSessionCtx, ticketImportTasks },
      });

      useOrchestratorStore.setState({ isRunning: true, currentRequestId: 'req-1' });
      useOrchestratorStore.getState().handleStreamEvent({
        type: 'iteration',
        requestId: 'req-1',
        current: 1,
        max: 10,
      });
      expect(orchestratorSessionCtx).not.toHaveBeenCalled();

      useOrchestratorStore.getState().handleStreamEvent({
        type: 'iteration',
        requestId: 'req-1',
        current: 2,
        max: 10,
      });
      expect(orchestratorSessionCtx).toHaveBeenCalledTimes(1);

      useOrchestratorStore.getState().handleStreamEvent({
        type: 'task_update',
        requestId: 'req-1',
        agentId: 'sisyphus',
        tasks: [{ id: 't1', content: 'Audit perf', status: 'in_progress' }],
      });
      expect(ticketImportTasks).not.toHaveBeenCalled();
      expect(useOrchestratorStore.getState().tasks).toHaveLength(1);
    });
  });

  describe('debouncedStorage deferred JSON.stringify', () => {
    it('defers JSON.stringify across rapid setItem bursts until flush and writes latest value once', () => {
      vi.useFakeTimers();
      localStorage.clear();
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      const { storage } = createDebouncedLocalStorage<{ count: number }>(500);

      for (let i = 1; i <= 20; i++) {
        storage.setItem('perf-test-key', { state: { count: i }, version: 0 });
      }

      // Zero synchronous JSON.stringify calls during the burst
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(localStorage.getItem('perf-test-key')).toBeNull();

      vi.advanceTimersByTime(500);
      expect(stringifySpy).toHaveBeenCalledTimes(1);
      expect(storage.getItem('perf-test-key')).toEqual({ state: { count: 20 }, version: 0 });
    });

    it('cancels pending writes when removeItem is called before debounce expires', () => {
      vi.useFakeTimers();
      localStorage.clear();
      const { storage, flushAll } = createDebouncedLocalStorage<{ count: number }>(500);

      storage.setItem('perf-cancel-key', { state: { count: 99 }, version: 0 });
      storage.removeItem('perf-cancel-key');
      flushAll();
      vi.advanceTimersByTime(1000);

      expect(localStorage.getItem('perf-cancel-key')).toBeNull();
    });
  });

  describe('MarkdownMessage plain fenced blocks & memoization', () => {
    it('renders language-less fenced code blocks without <pre> overhead while keeping copy button', () => {
      const { container } = render(
        <AssistantContent content={'```\nplain line 1\nplain line 2\n```'} />,
      );

      expect(container.querySelectorAll('pre')).toHaveLength(0);
      const code = container.querySelector('code');
      expect(code?.textContent).toContain('plain line 1\nplain line 2');
      expect(container.querySelector('button[title="Copy code to clipboard"]')).not.toBeNull();
    });

    it('exports memoized CompletionSummary, PromptContent, and UserPrompt components', () => {
      const memoSymbol = Symbol.for('react.memo');
      expect((CompletionSummary as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
      expect((PromptContent as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
      expect((UserPrompt as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    });
  });

  describe('Skydive parallel /tokenize and invariant prefix caching', () => {
    it('caches invariant beforeSpeech tokenization across partial() calls', async () => {
      const calls: Array<{ path: string; content?: string }> = [];
      const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        const parsed = typeof init?.body === 'string'
          ? (JSON.parse(init.body) as { content?: string; prompt?: number[]; messages?: Array<{ content: string }> })
          : undefined;
        calls.push({ path: pathname, content: parsed?.content });

        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });

        if (pathname === '/v1/models') {
          return okJson({ data: [{ id: 'test-model' }] });
        }
        if (pathname === '/slots') {
          return okJson([{ id: 0, is_processing: false, n_ctx: 4096 }]);
        }
        if (pathname === '/apply-template') {
          const userMsg = parsed?.messages?.at(-1)?.content ?? '';
          return okJson({ prompt: `<sys>USER:${userMsg}` });
        }
        if (pathname === '/tokenize') {
          const text = parsed?.content ?? '';
          return okJson({ tokens: Array.from({ length: text.length }, (_, i) => i + 1) });
        }
        if (pathname === '/completion') {
          const promptLen = Array.isArray(parsed?.prompt) ? parsed.prompt.length : 10;
          return okJson({
            id_slot: 0,
            truncated: false,
            tokens_evaluated: promptLen,
            tokens_predicted: 0,
            tokens_cached: promptLen,
            model: 'test-model',
            content: '',
            timings: { prompt_n: 5, cache_n: promptLen },
          });
        }
        return new Response('{}', { status: 404 });
      });

      const prefill = new LocalPrefill(
        {
          config: {
            id: 'llamacpp',
            enabled: true,
            llamacpp: { mode: 'server', baseUrl: 'http://127.0.0.1:8080', binaryPath: '', args: [] },
          },
          model: 'test-model',
          context: [{ role: 'system', content: 'You are helpful.' }],
          current: () => true,
        },
        transport as unknown as typeof fetch,
      );

      await prefill.open();

      calls.length = 0;
      await prefill.partial('hello', 'hello');
      const firstTokenizeCount = calls.filter((c) => c.path === '/tokenize').length;
      expect(firstTokenizeCount).toBe(2); // rendered + beforeSpeech (in parallel)

      calls.length = 0;
      await prefill.partial('hello world', 'hello world');
      const secondTokenizeCount = calls.filter((c) => c.path === '/tokenize').length;
      expect(secondTokenizeCount).toBe(1); // beforeSpeech served from cache!

      prefill.close();
    });
  });
});
