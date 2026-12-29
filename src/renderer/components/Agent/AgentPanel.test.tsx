// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

const renderedOrchestratorProps = vi.hoisted(() => [] as Array<{ defaultAgentId?: string; defaultEngine?: string }>);

vi.mock('./OrchestratorPanel', () => ({
  OrchestratorPanel: (props: { defaultAgentId?: string; defaultEngine?: string }) => {
    renderedOrchestratorProps.push(props);
    return <div data-testid="mock-orchestrator-panel" data-default-engine={props.defaultEngine ?? ''} />;
  },
}));
vi.mock('./ClaudeCodePanel', () => ({
  ClaudeCodePanel: () => <div data-testid="mock-claudecode-panel" />,
}));
vi.mock('./QwenCodePanel', () => ({
  QwenCodePanel: () => <div data-testid="mock-qwencode-panel" />,
}));
vi.mock('./HermesAgentPanel', () => ({
  HermesAgentPanel: () => <div data-testid="mock-hermes-panel" />,
}));
vi.mock('./HardwareOptimizationPanel', () => ({
  HardwareOptimizationPanel: () => <div data-testid="mock-hw-panel" />,
}));
vi.mock('../Monitor/ResourceMonitorPanel', () => ({
  default: () => <div data-testid="mock-resources-panel" />,
}));
vi.mock('./InsightsPanel', () => ({
  InsightsPanel: () => <div data-testid="mock-insights-panel" />,
}));
vi.mock('./PromptFeedbackPanel', () => ({
  PromptFeedbackPanel: () => <div data-testid="mock-feedback-panel" />,
}));
vi.mock('../Terminal/TUIOrchestratorLayout', () => ({
  TUIOrchestratorLayout: () => <div data-testid="mock-mux-panel" />,
}));

import AgentPanel, { AGENT_TOOL_ITEMS, isAgentToolMode, normalizeAgentMode } from './AgentPanel';

describe('AgentPanel tab simplification & migrations', () => {
  const originalElectronAPI = window.electronAPI;

  beforeEach(() => {
    cleanup();
    renderedOrchestratorProps.length = 0;
    localStorage.clear();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        providerPs: vi.fn().mockResolvedValue({ authorized: true, models: [] }),
      },
    });
    useOrchestratorStore.getState().reset();
    useOrchestratorStore.setState({
      activeEngine: 'pi',
      activeAgent: 'sisyphus',
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4',
      providers: [{ id: 'anthropic', name: 'Anthropic', isConfigured: true } as any],
    });
  });

  afterEach(() => {
    cleanup();
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
  });

  it('normalizes legacy, duplicate, consolidated, and invalid persisted modes safely', () => {
    expect(normalizeAgentMode('legacy')).toBe('orchestrator');
    expect(normalizeAgentMode('pi')).toBe('orchestrator');
    expect(normalizeAgentMode('claudecode')).toBe('claudecode-direct');
    expect(normalizeAgentMode('claudecode-local')).toBe('claudecode-direct');
    expect(normalizeAgentMode('qwencode')).toBe('qwencode-direct');
    expect(normalizeAgentMode('qwencode-local')).toBe('qwencode-direct');

    for (const valid of [
      'orchestrator',
      'mythos',
      'hermesagent',
      'claudecode-direct',
      'qwencode-direct',
      'cli',
      'hardware',
      'resources',
      'insights',
      'feedback',
    ] as const) {
      expect(normalizeAgentMode(valid)).toBe(valid);
    }

    expect(normalizeAgentMode(null)).toBe('orchestrator');
    expect(normalizeAgentMode(undefined)).toBe('orchestrator');
    expect(normalizeAgentMode('')).toBe('orchestrator');
    expect(normalizeAgentMode('nonexistent-mode')).toBe('orchestrator');
  });

  it('identifies tool modes accurately and exposes all four utility entries', () => {
    expect(AGENT_TOOL_ITEMS.map((i) => i.id)).toEqual(['hardware', 'resources', 'insights', 'feedback']);
    for (const item of AGENT_TOOL_ITEMS) {
      expect(isAgentToolMode(item.id)).toBe(true);
    }
    expect(isAgentToolMode('orchestrator')).toBe(false);
    expect(isAgentToolMode('mythos')).toBe(false);
    expect(isAgentToolMode('claudecode-direct')).toBe(false);
    expect(isAgentToolMode('cli')).toBe(false);
  });

  it('renders the simplified 6 primary tabs plus Tools menu and omits removed tabs', () => {
    localStorage.setItem('vibe_panel_mode', 'legacy');
    render(<AgentPanel />);

    // Saved `legacy` migrated cleanly to Orchestrator
    expect(screen.getByTestId('mock-orchestrator-panel')).toBeInTheDocument();
    expect(localStorage.getItem('vibe_panel_mode')).toBe('orchestrator');

    // Primary tabs present
    expect(screen.getByRole('button', { name: 'Orchestrator' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'OpenMythos' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ClaudeCode' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'QwenCode' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'HermesAgent' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '⬡ Mux' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tools/ })).toBeInTheDocument();

    // Removed / consolidated tabs absent from the top bar
    expect(screen.queryByRole('button', { name: 'Legacy' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pi.dev' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'ClaudeCode-Direct' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'QwenCode-Direct' })).toBeNull();
    expect(screen.queryByRole('button', { name: '⚡ HW' })).toBeNull();
    expect(screen.queryByRole('button', { name: '📈 Resources' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Insights' })).toBeNull();
    expect(screen.queryByRole('button', { name: '✍️ Feedback' })).toBeNull();
  });

  it('opens Tools menu, restores trigger focus on Escape, leaves outside-click focus untouched, and switches utility panels', async () => {
    render(<AgentPanel />);
    const trigger = screen.getByRole('button', { name: /Tools/ });

    // Open menu and dismiss with Escape -> focus returns to trigger
    fireEvent.click(trigger);
    expect(screen.getByRole('menu', { name: 'Agent tools' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Agent tools' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Open menu and select Insights -> renders Insights panel and reflects active tool on trigger
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: /Insights/ }));
    expect(screen.queryByRole('menu', { name: 'Agent tools' })).toBeNull();
    expect(await screen.findByTestId('mock-insights-panel')).toBeInTheDocument();
    expect(trigger.textContent).toContain('Insights');

    // Open menu and click outside -> closes without pulling focus back to trigger
    const orchBtn = screen.getByRole('button', { name: 'Orchestrator' });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu', { name: 'Agent tools' })).toBeInTheDocument();
    orchBtn.focus();
    fireEvent.mouseDown(orchBtn);
    expect(screen.queryByRole('menu', { name: 'Agent tools' })).toBeNull();
    expect(document.activeElement).toBe(orchBtn);
  });

  it('syncs OpenMythos engine and restores the user-selected non-Mythos engine when returning to Orchestrator', () => {
    render(<AgentPanel />);

    // User switches engine inside Orchestrator to claude_code
    act(() => {
      useOrchestratorStore.getState().setActiveEngine('claude_code');
    });
    expect(useOrchestratorStore.getState().activeEngine).toBe('claude_code');

    // Switch to OpenMythos tab -> engine becomes mythos
    fireEvent.click(screen.getByRole('button', { name: 'OpenMythos' }));
    expect(useOrchestratorStore.getState().activeEngine).toBe('mythos');
    expect(screen.getByTestId('mock-orchestrator-panel')).toHaveAttribute('data-default-engine', 'mythos');

    // Switch back to Orchestrator tab -> restores claude_code (user's last non-Mythos engine)
    fireEvent.click(screen.getByRole('button', { name: 'Orchestrator' }));
    expect(useOrchestratorStore.getState().activeEngine).toBe('claude_code');
    expect(screen.getByTestId('mock-orchestrator-panel')).toHaveAttribute('data-default-engine', '');
  });
});
