import { describe, it, expect, vi, beforeAll } from 'vitest';

const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
const invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
let exposedApi: Record<string, (...args: unknown[]) => unknown> = {};

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: Record<string, (...args: unknown[]) => unknown>) => {
      exposedApi = api;
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      invokeCalls.push({ channel, args });
      return Promise.resolve({ success: true });
    },
    send: vi.fn(),
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(handler);
    },
    removeListener: (channel: string, handler: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(handler);
    },
    removeAllListeners: (channel: string) => {
      listeners.delete(channel);
    },
  },
}));

describe('preload.ts listener contracts & security (D-32, D-38, D-69)', () => {
  beforeAll(async () => {
    await import('./preload');
  });

  it('does not expose raw getProviderKey', () => {
    expect(exposedApi.getProviderKey).toBeUndefined();
  });

  it('forwards backend parameter in graphifyBuild and graphifyRebuild', async () => {
    invokeCalls.length = 0;
    await exposedApi.graphifyBuild('ollama');
    await exposedApi.graphifyRebuild('claude');
    expect(invokeCalls).toEqual([
      { channel: 'orchestrator:graphify-build', args: ['ollama'] },
      { channel: 'orchestrator:graphify-rebuild', args: ['claude'] },
    ]);
  });

  it('returns working unsubscribe functions from all 14 menu/system listeners and never leaks IpcRendererEvent', () => {
    const fakeEvent = { sender: 'LEAKED_EVENT' };

    const zeroArgListeners: Array<[string, string]> = [
      ['onAITogglePanel', 'ai:toggle-panel'],
      ['onToggleAutocomplete', 'editor:toggle-autocomplete'],
      ['onTerminalNew', 'terminal:new'],
      ['onMenuSave', 'menu:save'],
      ['onMenuSaveAs', 'menu:save-as'],
      ['onMenuNewFile', 'menu:new-file'],
      ['onMenuCloseTab', 'menu:close-tab'],
      ['onViewToggleSidebar', 'view:toggle-sidebar'],
      ['onViewToggleTerminal', 'view:toggle-terminal'],
      ['onViewSearchPanel', 'view:search-panel'],
      ['onViewGotoLine', 'view:goto-line'],
      ['onQwencodeSessionCleared', 'qwencode:session-cleared'],
      ['onHermesagentSessionCleared', 'hermesagent:session-cleared'],
    ];

    for (const [method, channel] of zeroArgListeners) {
      const received: unknown[][] = [];
      const unsub = exposedApi[method]((...args: unknown[]) => received.push(args)) as () => void;
      expect(typeof unsub).toBe('function');
      expect(listeners.get(channel)?.size).toBe(1);

      for (const h of listeners.get(channel)!) h(fakeEvent);
      expect(received).toEqual([[]]);

      unsub();
      expect(listeners.get(channel)?.size ?? 0).toBe(0);
    }

    const oneArgListeners: Array<[string, string]> = [
      ['onFileOpen', 'file:open'],
      ['onFolderOpen', 'folder:open'],
      ['onDecompilerOpen', 'decompiler:open'],
      ['onClaudeCodeStderr', 'claudecode:stderr'],
      ['onTerminalOutput', 'terminal:output'],
    ];

    for (const [method, channel] of oneArgListeners) {
      const received: unknown[][] = [];
      const unsub = exposedApi[method]((...args: unknown[]) => received.push(args)) as () => void;
      expect(typeof unsub).toBe('function');
      expect(listeners.get(channel)?.size).toBe(1);

      for (const h of listeners.get(channel)!) h(fakeEvent, 'payload-value');
      expect(received).toEqual([['payload-value']]);

      unsub();
      expect(listeners.get(channel)?.size ?? 0).toBe(0);
    }
  });
});
