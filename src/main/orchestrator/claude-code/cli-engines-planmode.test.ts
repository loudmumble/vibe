import { beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  claudeConfigs: [] as Array<Record<string, unknown>>,
  qwenConfigs: [] as Array<Record<string, unknown>>,
  hermesConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../claudecode-bridge', async () => {
  const { EventEmitter } = await import('events');
  const actual = await vi.importActual<typeof import('../../claudecode-bridge')>('../../claudecode-bridge');
  return {
    ...actual,
    ClaudeCodeBridge: class extends EventEmitter {
      send = vi.fn(() => {
        queueMicrotask(() => this.emit('status', { running: false }));
      });
      abort = vi.fn();
      constructor(cfg: Record<string, unknown>) {
        super();
        captured.claudeConfigs.push(cfg);
      }
    },
  };
});

vi.mock('../../qwencode-bridge', async () => {
  const { EventEmitter } = await import('events');
  const actual = await vi.importActual<typeof import('../../qwencode-bridge')>('../../qwencode-bridge');
  return {
    ...actual,
    QwenCodeBridge: class extends EventEmitter {
      send = vi.fn(() => {
        queueMicrotask(() => this.emit('status', { running: false }));
      });
      abort = vi.fn();
      constructor(cfg: Record<string, unknown>) {
        super();
        captured.qwenConfigs.push(cfg);
      }
    },
  };
});

vi.mock('../../qwencode-settings', () => ({
  readQwenCodeConfig: () => ({ excludeTools: ['custom_danger'] }),
  qwenModel: () => undefined,
}));

vi.mock('../../hermesagent-bridge', async () => {
  const { EventEmitter } = await import('events');
  const actual = await vi.importActual<typeof import('../../hermesagent-bridge')>('../../hermesagent-bridge');
  return {
    ...actual,
    HermesAgentBridge: class extends EventEmitter {
      send = vi.fn(() => {
        queueMicrotask(() => this.emit('status', { running: false }));
      });
      abort = vi.fn();
      constructor(cfg: Record<string, unknown>) {
        super();
        captured.hermesConfigs.push(cfg);
      }
    },
  };
});

import { ClaudeCodeEngine } from './claude-code-engine';
import { QwenCodeEngine } from './qwen-code-engine';
import { HermesAgentEngine } from './hermes-agent-engine';
import { READ_ONLY_TOOLS } from '../../claudecode-bridge';
import { QC_EXEC_TOOLS, QC_READ_TOOLS, QC_WRITE_TOOLS } from '../../qwencode-bridge';

function createMockWindow() {
  const sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload: Record<string, unknown>) => {
        sent.push({ channel, payload });
      },
    },
  };
  return { win: win as unknown as import('electron').BrowserWindow, sent };
}

describe('CLI subprocess engines planMode enforcement', () => {
  beforeEach(() => {
    captured.claudeConfigs.length = 0;
    captured.qwenConfigs.length = 0;
    captured.hermesConfigs.length = 0;
  });

  it('ClaudeCodeEngine enforces plan permissionMode, read-only tools, and disables skip-permissions on planMode=true', async () => {
    const { win } = createMockWindow();
    const engine = new ClaudeCodeEngine({ window: win, cwd: '/tmp' });
    await engine.run({
      requestId: 'cc-plan-1',
      agentId: 'sisyphus',
      userMessage: 'Plan auth refactor',
      approvalMode: 'autoApproveAll',
      planMode: true,
    });

    expect(captured.claudeConfigs).toHaveLength(1);
    const cfg = captured.claudeConfigs[0];
    expect(cfg.permissionMode).toBe('plan');
    expect(cfg.dangerouslySkipPermissions).toBe(false);
    expect(cfg.allowedTools).toEqual([...READ_ONLY_TOOLS]);

    // Ordinary run retains bypassPermissions under autoApproveAll
    await engine.run({
      requestId: 'cc-normal-1',
      agentId: 'sisyphus',
      userMessage: 'Implement auth refactor',
      approvalMode: 'autoApproveAll',
      planMode: false,
    });
    expect(captured.claudeConfigs[1].permissionMode).toBe('bypassPermissions');
  });

  it('QwenCodeEngine enforces plan permissionMode, read-only tools, and excludes write/exec tools on planMode=true', async () => {
    const { win } = createMockWindow();
    const engine = new QwenCodeEngine({ window: win, cwd: '/tmp' });
    await engine.run({
      requestId: 'qc-plan-1',
      agentId: 'sisyphus',
      userMessage: 'Plan auth refactor',
      approvalMode: 'autoApproveAll',
      planMode: true,
    });

    expect(captured.qwenConfigs).toHaveLength(1);
    const cfg = captured.qwenConfigs[0];
    expect(cfg.permissionMode).toBe('plan');
    expect(cfg.allowedTools).toEqual([...QC_READ_TOOLS]);
    const excluded = cfg.excludeTools as string[];
    for (const t of [...QC_WRITE_TOOLS, ...QC_EXEC_TOOLS, 'custom_danger']) {
      expect(excluded).toContain(t);
    }

    // Ordinary run retains yolo under autoApproveAll
    await engine.run({
      requestId: 'qc-normal-1',
      agentId: 'sisyphus',
      userMessage: 'Implement auth refactor',
      approvalMode: 'autoApproveAll',
      planMode: false,
    });
    expect(captured.qwenConfigs[1].permissionMode).toBe('yolo');
  });

  it('HermesAgentEngine rejects planMode=true before spawning HermesAgentBridge', async () => {
    const { win, sent } = createMockWindow();
    const engine = new HermesAgentEngine({ window: win, cwd: '/tmp' });
    await engine.run({
      requestId: 'ha-plan-1',
      agentId: 'sisyphus',
      userMessage: 'Plan auth refactor',
      approvalMode: 'autoApproveAll',
      planMode: true,
    });

    expect(captured.hermesConfigs).toHaveLength(0);
    expect(sent.some((e) => e.payload.type === 'error' && String(e.payload.error).includes('Plan Mode'))).toBe(true);
    expect(sent.some((e) => e.payload.type === 'done' && e.payload.doneReason === 'error')).toBe(true);
  });
});
