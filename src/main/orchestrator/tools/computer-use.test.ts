import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESTRUCTIVE_TOOLS } from '../providers/types';
import { permissionStore } from '../permission-store';
import {
  computerUseTool,
  resetComputerUseLoopState,
  setComputerUsePageProvider,
  validateViewportCoordinates,
  VIEWPORT_HEIGHT,
  VIEWPORT_WIDTH,
  type ComputerUsePageLike,
} from './computer-use';
import { extractVisiblePageText, stripHtmlNoise } from './browser';
import { SessionManager } from '../session-manager';
import { AnthropicProvider } from '../providers/anthropic';
import { CONDENSED_SYSTEM_PROMPT_SISYPHUS, SYSTEM_PROMPT_SISYPHUS } from '../personas/sisyphus-prompt';
import type { ToolContext } from '../types';

function createMockPage(): {
  page: ComputerUsePageLike;
  clicks: Array<{ x: number; y: number; options?: { button?: string; clickCount?: number } }>;
  wheels: Array<{ deltaX?: number; deltaY?: number }>;
  typed: string[];
  keys: string[];
  navigations: string[];
} {
  const clicks: Array<{ x: number; y: number; options?: { button?: string; clickCount?: number } }> = [];
  const wheels: Array<{ deltaX?: number; deltaY?: number }> = [];
  const typed: string[] = [];
  const keys: string[] = [];
  const navigations: string[] = [];
  let currentUrl = 'https://example.com/';

  const page: ComputerUsePageLike = {
    url: () => currentUrl,
    goto: async (url: string) => {
      navigations.push(url);
      currentUrl = url;
    },
    screenshot: async () => Buffer.from('fake-png-bytes'),
    mouse: {
      click: async (x, y, options) => {
        clicks.push({ x, y, options });
      },
      wheel: async (options) => {
        wheels.push(options ?? {});
      },
    },
    keyboard: {
      type: async (text) => {
        typed.push(text);
      },
      press: async (key) => {
        keys.push(String(key));
      },
    },
  };

  return { page, clicks, wheels, typed, keys, navigations };
}

describe('computer_use sandboxed browser tool', () => {
  const ctx: ToolContext = {
    cwd: '/tmp/vibe-computer-use-test-workspace',
    agentId: 'build',
    sessionId: 'test-session',
    messageId: 'test-msg',
    abort: new AbortController().signal,
  };

  let origEnabled: boolean;

  beforeEach(() => {
    origEnabled = permissionStore.getComputerUseEnabled();
    permissionStore.setComputerUseEnabled(true);
  });

  afterEach(() => {
    setComputerUsePageProvider(null);
    resetComputerUseLoopState();
    permissionStore.setComputerUseEnabled(origEnabled);
    vi.restoreAllMocks();
  });

  it('classifies computer_use in DESTRUCTIVE_TOOLS for approval gating', () => {
    expect(DESTRUCTIVE_TOOLS.has('computer_use')).toBe(true);
    expect(permissionStore.getRiskyTools().has('computer_use')).toBe(true);
  });

  it('validates strict 1280x800 viewport coordinate bounds', () => {
    expect(validateViewportCoordinates(0, 0)).toEqual({ ok: true, x: 0, y: 0 });
    expect(validateViewportCoordinates(VIEWPORT_WIDTH - 1, VIEWPORT_HEIGHT - 1)).toEqual({
      ok: true,
      x: 1279,
      y: 799,
    });

    expect(validateViewportCoordinates(-1, 100).ok).toBe(false);
    expect(validateViewportCoordinates(1280, 100).ok).toBe(false);
    expect(validateViewportCoordinates(100, 800).ok).toBe(false);
    expect(validateViewportCoordinates(Number.NaN, 100).ok).toBe(false);
    expect(validateViewportCoordinates('100', 100).ok).toBe(false);
  });

  it('rejects out-of-bounds click coordinates without touching the browser', async () => {
    const providerSpy = vi.fn();
    setComputerUsePageProvider(providerSpy);

    const res = await computerUseTool.execute({ action: 'click', x: 1500, y: 400 }, ctx);
    expect(res.success).toBe(false);
    expect(res.error).toBe('CoordinatesOutOfBounds');
    expect(providerSpy).not.toHaveBeenCalled();
  });

  it('blocks SSRF cloud metadata hosts, unsupported protocols, and file:// paths outside the workspace jail', async () => {
    const providerSpy = vi.fn();
    setComputerUsePageProvider(providerSpy);

    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://0xa9fea9fe/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
    ]) {
      const res = await computerUseTool.execute({ action: 'navigate', url: badUrl }, ctx);
      expect(res.success).toBe(false);
      expect(res.error).toBe('SSRFBlocked');
    }

    const protoRes = await computerUseTool.execute({ action: 'navigate', url: 'javascript:alert(1)' }, ctx);
    expect(protoRes.success).toBe(false);
    expect(protoRes.error).toBe('UnsupportedProtocol');

    const jailRes = await computerUseTool.execute({ action: 'navigate', url: 'file:///etc/passwd' }, ctx);
    expect(jailRes.success).toBe(false);
    expect(jailRes.error).toBe('PathDenied');

    expect(providerSpy).not.toHaveBeenCalled();
  });

  it('refuses execution when disabled in Settings → Permissions', async () => {
    const providerSpy = vi.fn();
    setComputerUsePageProvider(providerSpy);
    permissionStore.setComputerUseEnabled(false);

    const res = await computerUseTool.execute({ action: 'screenshot' }, ctx);
    expect(res.success).toBe(false);
    expect(res.error).toBe('ComputerUseDisabled');
    expect(providerSpy).not.toHaveBeenCalled();
  });

  it('executes viewport actions and returns base64 PNG screenshot + viewport metadata', async () => {
    const mock = createMockPage();
    setComputerUsePageProvider(async () => mock.page);

    const nav = await computerUseTool.execute({ action: 'navigate', url: 'https://example.org/app' }, ctx);
    expect(nav.success).toBe(true);
    expect(mock.navigations).toEqual(['https://example.org/app']);
    expect(nav.metadata).toMatchObject({
      mimeType: 'image/png',
      screenshot: Buffer.from('fake-png-bytes').toString('base64'),
      viewport: { width: 1280, height: 800 },
      url: 'https://example.org/app',
      action: 'navigate',
    });

    const click = await computerUseTool.execute({ action: 'click', x: 640, y: 400, button: 'right' }, ctx);
    expect(click.success).toBe(true);
    expect(mock.clicks[0]).toEqual({ x: 640, y: 400, options: { button: 'right' } });

    const dbl = await computerUseTool.execute({ action: 'double_click', x: 100, y: 200 }, ctx);
    expect(dbl.success).toBe(true);
    expect(mock.clicks[1]).toEqual({ x: 100, y: 200, options: { button: 'left', clickCount: 2 } });

    const type = await computerUseTool.execute({ action: 'type', text: 'hello vibe' }, ctx);
    expect(type.success).toBe(true);
    expect(mock.typed).toEqual(['hello vibe']);

    const key = await computerUseTool.execute({ action: 'key', key: 'Enter' }, ctx);
    expect(key.success).toBe(true);
    expect(mock.keys).toEqual(['Enter']);

    const scroll = await computerUseTool.execute({ action: 'scroll', deltaX: 0, deltaY: 500 }, ctx);
    expect(scroll.success).toBe(true);
    expect(mock.wheels).toEqual([{ deltaX: 0, deltaY: 500 }]);

    const shot = await computerUseTool.execute({ action: 'screenshot' }, ctx);
    expect(shot.success).toBe(true);
    expect((shot.metadata as Record<string, unknown>).screenshot).toBe(
      Buffer.from('fake-png-bytes').toString('base64'),
    );
  });

  it('halts repeated identical clicks on an unchanged screenshot with NoVisualChange and resets when frame changes', async () => {
    let frame = Buffer.from('cookie-banner-frame-1');
    const mock = createMockPage();
    mock.page.screenshot = async () => frame;
    setComputerUsePageProvider(async () => mock.page);

    // First click succeeds
    const c1 = await computerUseTool.execute({ action: 'click', x: 1240, y: 680 }, ctx);
    expect(c1.success).toBe(true);

    // Second identical click with unchanged screenshot fails with NoVisualChange
    const c2 = await computerUseTool.execute({ action: 'click', x: 1240, y: 680 }, ctx);
    expect(c2.success).toBe(false);
    expect(c2.error).toBe('NoVisualChange');
    expect(c2.output).toContain('No visual change detected');

    // Changing the viewport frame resets the guard so subsequent clicks succeed
    frame = Buffer.from('after-dismissing-banner-frame-2');
    const c3 = await computerUseTool.execute({ action: 'click', x: 1240, y: 680 }, ctx);
    expect(c3.success).toBe(true);
  });

  it('strips script/style/svg/noscript noise in stripHtmlNoise and extracts visible text cleanly', async () => {
    const noisyHtml = `
      <!DOCTYPE html><html><head>
        <script>console.log("facebook pixel");</script>
        <style>.banner { display: block; }</style>
      </head><body>
        <!-- tracking comment -->
        <svg><path d="M0 0h10v10z"/></svg>
        <noscript>Enable JS</noscript>
        <main><h1>HTB Pivoting Lab</h1><p>Practice multi-hop pivoting.</p></main>
      </body></html>
    `;
    const cleaned = stripHtmlNoise(noisyHtml);
    expect(cleaned).not.toContain('facebook pixel');
    expect(cleaned).not.toContain('.banner');
    expect(cleaned).not.toContain('<svg>');
    expect(cleaned).not.toContain('Enable JS');
    expect(cleaned).not.toContain('tracking comment');
    expect(cleaned).toContain('HTB Pivoting Lab');

    // When evaluate is available, extractVisiblePageText prefers visible text over raw HTML
    const evalText = await extractVisiblePageText({
      evaluate: async () => 'HTB Pivoting Lab Practice multi-hop pivoting.' as unknown as never,
      content: async () => '<html><body>Consent Details Cookiebot wall</body></html>',
    });
    expect(evalText).toBe('HTB Pivoting Lab Practice multi-hop pivoting.');

    // Fallback when evaluate fails
    const fallbackText = await extractVisiblePageText({
      evaluate: async () => {
        throw new Error('eval unavailable');
      },
      content: async () => noisyHtml,
    });
    expect(fallbackText).toContain('HTB Pivoting Lab');
    expect(fallbackText).not.toContain('facebook pixel');
  });

  it('attaches screenshot image contentParts to only the 2 most recent screenshot tool results in SessionManager', () => {
    const sm = SessionManager.inMemory();
    sm.appendToolCall({ id: 'tc1', toolId: 'computer_use', input: { action: 'screenshot' }, state: 'completed' });
    sm.appendToolResult('tc1', 'Shot 1', { screenshot: 'b64-1', mimeType: 'image/png' });
    sm.appendToolCall({ id: 'tc2', toolId: 'computer_use', input: { action: 'click', x: 10, y: 10 }, state: 'completed' });
    sm.appendToolResult('tc2', 'Shot 2', { screenshot: 'b64-2', mimeType: 'image/png' });
    sm.appendToolCall({ id: 'tc3', toolId: 'browser_screenshot', input: {}, state: 'completed' });
    sm.appendToolResult('tc3', 'Shot 3', { screenshot: 'b64-3', mimeType: 'image/png' });

    const { messages } = sm.buildSessionContext();
    const toolMsgs = messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(3);
    // Oldest screenshot is text-only (no base64 bloat)
    expect(toolMsgs[0].contentParts).toBeUndefined();
    // Latest 2 screenshots carry image contentParts
    expect(toolMsgs[1].contentParts).toEqual([
      { type: 'text', text: 'Shot 2' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'b64-2' } },
    ]);
    expect(toolMsgs[2].contentParts).toEqual([
      { type: 'text', text: 'Shot 3' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'b64-3' } },
    ]);
  });

  it('serializes image contentParts inside Anthropic tool_result content blocks', () => {
    const provider = new AnthropicProvider();
    const build = (provider as unknown as {
      buildMessages: (req: { messages: unknown[] }) => {
        messages: Array<{ role: string; content: unknown }>;
      };
    }).buildMessages.bind(provider);

    const { messages } = build({
      messages: [
        {
          role: 'tool',
          toolCallId: 'toolu_shot_1',
          content: 'Clicked (100, 200).',
          contentParts: [
            { type: 'text', text: 'Clicked (100, 200).' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
      ],
    });

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    const blocks = messages[0].content as Array<{ type: string; tool_use_id: string; content: unknown }>;
    expect(blocks[0].type).toBe('tool_result');
    expect(blocks[0].tool_use_id).toBe('toolu_shot_1');
    expect(blocks[0].content).toEqual([
      { type: 'text', text: 'Clicked (100, 200).' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);
  });

  it('enforces direct-answer Q&A and browser restraint in both full and condensed Sisyphus prompts', () => {
    expect(SYSTEM_PROMPT_SISYPHUS).toContain('ANSWER DIRECTLY WITH ZERO TOOL CALLS');
    expect(SYSTEM_PROMPT_SISYPHUS).toContain('Never click the same coordinates repeatedly');
    expect(CONDENSED_SYSTEM_PROMPT_SISYPHUS).toContain('answer directly with ZERO tool calls');
    expect(CONDENSED_SYSTEM_PROMPT_SISYPHUS).toContain('stop after 1–2 attempts');
  });
});
