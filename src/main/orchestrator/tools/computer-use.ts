import { createHash } from 'crypto';
import type { KeyInput, Page } from 'puppeteer';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { permissionStore } from '../permission-store';
import { getSharedBrowserPage, validateBrowserUrl } from './browser';

export const VIEWPORT_WIDTH = 1280;
export const VIEWPORT_HEIGHT = 800;

interface ComputerUseSessionGuard {
  lastActionKey: string | null;
  lastScreenshotHash: string | null;
  consecutiveUnchangedCount: number;
}

const sessionGuards = new Map<string, ComputerUseSessionGuard>();

/** Reset per-session unchanged-frame tracking (used in tests and on session cleanup). */
export function resetComputerUseLoopState(sessionId?: string): void {
  if (sessionId) {
    sessionGuards.delete(sessionId);
  } else {
    sessionGuards.clear();
  }
}

function hashScreenshot(rawShot: Buffer | Uint8Array): string {
  return createHash('sha256').update(rawShot).digest('hex');
}

function buildRepeatableActionKey(
  action: ComputerUseAction,
  args: Record<string, unknown>,
  validatedCoords?: { x: number; y: number },
  button?: MouseButton,
): string | null {
  switch (action) {
    case 'click':
      return `click:${validatedCoords!.x}:${validatedCoords!.y}:${button ?? 'left'}`;
    case 'double_click':
      return `double_click:${validatedCoords!.x}:${validatedCoords!.y}:${button ?? 'left'}`;
    case 'key':
      return `key:${String(args.key ?? '').trim()}`;
    case 'scroll': {
      const dx = typeof args.deltaX === 'number' ? args.deltaX : 0;
      const dy = typeof args.deltaY === 'number' ? args.deltaY : 300;
      return `scroll:${dx}:${dy}`;
    }
    default:
      return null;
  }
}

export type ComputerUseAction =
  | 'screenshot'
  | 'click'
  | 'double_click'
  | 'type'
  | 'key'
  | 'scroll'
  | 'navigate';

export const ALLOWED_ACTIONS: readonly ComputerUseAction[] = [
  'screenshot',
  'click',
  'double_click',
  'type',
  'key',
  'scroll',
  'navigate',
] as const;

export type MouseButton = 'left' | 'right' | 'middle';

export const ALLOWED_BUTTONS: readonly MouseButton[] = ['left', 'right', 'middle'] as const;

export interface ComputerUsePageLike {
  url(): string;
  goto(url: string, options?: { waitUntil?: 'networkidle0' | 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  screenshot(): Promise<Buffer | Uint8Array>;
  mouse: {
    click(x: number, y: number, options?: { button?: MouseButton; clickCount?: number }): Promise<void>;
    wheel(options?: { deltaX?: number; deltaY?: number }): Promise<void>;
  };
  keyboard: {
    type(text: string): Promise<void>;
    press(key: KeyInput): Promise<void>;
  };
}

let pageProvider: () => Promise<ComputerUsePageLike> = () => getSharedBrowserPage() as Promise<ComputerUsePageLike>;

/** Test hook to inject a mocked Puppeteer page; pass null to restore default shared browser page. */
export function setComputerUsePageProvider(provider: (() => Promise<ComputerUsePageLike>) | null): void {
  pageProvider = provider ?? (() => getSharedBrowserPage() as Promise<ComputerUsePageLike>);
}

export function validateViewportCoordinates(
  x: unknown,
  y: unknown,
): { ok: true; x: number; y: number } | { ok: false; output: string; error: string } {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return {
      ok: false,
      output: 'Coordinates x and y must be finite numbers.',
      error: 'InvalidCoordinates',
    };
  }
  if (x < 0 || x >= VIEWPORT_WIDTH || y < 0 || y >= VIEWPORT_HEIGHT) {
    return {
      ok: false,
      output: `Coordinates (${x}, ${y}) are out of bounds for the ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT} browser viewport.`,
      error: 'CoordinatesOutOfBounds',
    };
  }
  return { ok: true, x, y };
}

export const computerUseTool: ToolDefinition = {
  id: 'computer_use',
  description:
    'Sandboxed visual computer-use strictly scoped to Vibe\'s isolated 1280x800 headless browser viewport ' +
    '(never controls the host OS desktop). Supports screenshot, click, double_click, type, key, scroll, and navigate. ' +
    'Returns a base64 PNG screenshot + viewport metadata after each action.',
  parameters: [
    {
      name: 'action',
      type: 'string',
      description: 'Action to perform: screenshot | click | double_click | type | key | scroll | navigate',
      required: true,
    },
    {
      name: 'x',
      type: 'number',
      description: `X coordinate in pixels (0..${VIEWPORT_WIDTH - 1}) for click or double_click.`,
      required: false,
    },
    {
      name: 'y',
      type: 'number',
      description: `Y coordinate in pixels (0..${VIEWPORT_HEIGHT - 1}) for click or double_click.`,
      required: false,
    },
    {
      name: 'button',
      type: 'string',
      description: 'Mouse button for click/double_click: left (default) | right | middle.',
      required: false,
    },
    {
      name: 'text',
      type: 'string',
      description: 'Text to type for action="type".',
      required: false,
    },
    {
      name: 'key',
      type: 'string',
      description: 'Key name for action="key" (e.g. Enter, Tab, Escape, ArrowDown, Backspace).',
      required: false,
    },
    {
      name: 'deltaX',
      type: 'number',
      description: 'Horizontal scroll delta in pixels for action="scroll" (default 0).',
      required: false,
    },
    {
      name: 'deltaY',
      type: 'number',
      description: 'Vertical scroll delta in pixels for action="scroll" (default 300).',
      required: false,
    },
    {
      name: 'url',
      type: 'string',
      description: 'URL (http/https) or workspace-allowed file path for action="navigate".',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> => {
    if (!permissionStore.getComputerUseEnabled()) {
      return {
        success: false,
        output: 'computer_use is disabled in Settings → Permissions.',
        error: 'ComputerUseDisabled',
      };
    }

    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!ALLOWED_ACTIONS.includes(action as ComputerUseAction)) {
      return {
        success: false,
        output: `Invalid action "${action}". Allowed actions: ${ALLOWED_ACTIONS.join(', ')}.`,
        error: 'InvalidAction',
      };
    }

    // Validate parameters BEFORE launching/touching the browser page.
    let validatedCoords: { x: number; y: number } | undefined;
    let button: MouseButton = 'left';
    let validatedUrl: string | undefined;

    if (action === 'click' || action === 'double_click') {
      const coordCheck = validateViewportCoordinates(args.x, args.y);
      if (!coordCheck.ok) {
        return { success: false, output: coordCheck.output, error: coordCheck.error };
      }
      validatedCoords = { x: coordCheck.x, y: coordCheck.y };
      if (args.button !== undefined) {
        const rawBtn = String(args.button);
        if (!ALLOWED_BUTTONS.includes(rawBtn as MouseButton)) {
          return {
            success: false,
            output: `Invalid button "${rawBtn}". Allowed buttons: ${ALLOWED_BUTTONS.join(', ')}.`,
            error: 'InvalidButton',
          };
        }
        button = rawBtn as MouseButton;
      }
    } else if (action === 'type') {
      if (typeof args.text !== 'string' || args.text.length === 0) {
        return { success: false, output: 'Missing required parameter: text', error: 'InvalidArguments' };
      }
    } else if (action === 'key') {
      if (typeof args.key !== 'string' || args.key.trim().length === 0) {
        return { success: false, output: 'Missing required parameter: key', error: 'InvalidArguments' };
      }
    } else if (action === 'scroll') {
      const dx = args.deltaX === undefined ? 0 : args.deltaX;
      const dy = args.deltaY === undefined ? 300 : args.deltaY;
      if (typeof dx !== 'number' || !Number.isFinite(dx) || typeof dy !== 'number' || !Number.isFinite(dy)) {
        return { success: false, output: 'Scroll deltaX and deltaY must be finite numbers.', error: 'InvalidArguments' };
      }
    } else if (action === 'navigate') {
      const rawUrl = typeof args.url === 'string' ? args.url : '';
      const urlCheck = validateBrowserUrl(rawUrl, ctx);
      if (!urlCheck.ok) {
        return { success: false, output: urlCheck.output, error: urlCheck.error };
      }
      validatedUrl = urlCheck.target;
    }

    try {
      const page = await pageProvider();
      let summary = '';

      switch (action as ComputerUseAction) {
        case 'screenshot':
          summary = 'Captured browser viewport screenshot.';
          break;
        case 'click':
          await page.mouse.click(validatedCoords!.x, validatedCoords!.y, { button });
          summary = `Clicked (${validatedCoords!.x}, ${validatedCoords!.y}) with ${button} button.`;
          break;
        case 'double_click':
          await page.mouse.click(validatedCoords!.x, validatedCoords!.y, { button, clickCount: 2 });
          summary = `Double-clicked (${validatedCoords!.x}, ${validatedCoords!.y}) with ${button} button.`;
          break;
        case 'type':
          await page.keyboard.type(args.text as string);
          summary = `Typed ${(args.text as string).length} character(s).`;
          break;
        case 'key':
          await page.keyboard.press((args.key as string).trim() as KeyInput);
          summary = `Pressed key "${(args.key as string).trim()}".`;
          break;
        case 'scroll': {
          const deltaX = typeof args.deltaX === 'number' ? args.deltaX : 0;
          const deltaY = typeof args.deltaY === 'number' ? args.deltaY : 300;
          await page.mouse.wheel({ deltaX, deltaY });
          summary = `Scrolled viewport by (${deltaX}, ${deltaY}).`;
          break;
        }
        case 'navigate':
          await page.goto(validatedUrl!, { waitUntil: 'networkidle0', timeout: 30000 });
          summary = `Navigated to ${validatedUrl!}.`;
          break;
      }

      const rawShot = await page.screenshot();
      const base64 = Buffer.from(rawShot).toString('base64');
      const currentUrl = typeof page.url === 'function' ? page.url() : '';
      const afterHash = hashScreenshot(rawShot);

      // Detect blind repeated no-op actions (e.g. clicking the same coordinate
      // repeatedly on an unchanged cookie-consent dialog) without needing a
      // generic agent-loop doom heuristic.
      const sessionKey = ctx?.sessionId ?? '__default__';
      const guard = sessionGuards.get(sessionKey) ?? {
        lastActionKey: null,
        lastScreenshotHash: null,
        consecutiveUnchangedCount: 0,
      };
      const actionKey = buildRepeatableActionKey(action as ComputerUseAction, args, validatedCoords, button);

      if (actionKey && guard.lastActionKey === actionKey && guard.lastScreenshotHash === afterHash) {
        guard.consecutiveUnchangedCount += 1;
      } else {
        guard.lastActionKey = actionKey;
        guard.consecutiveUnchangedCount = 0;
      }
      guard.lastScreenshotHash = afterHash;
      sessionGuards.set(sessionKey, guard);

      if (actionKey && guard.consecutiveUnchangedCount >= 1) {
        return {
          success: false,
          output:
            `No visual change detected after repeated identical action (${summary.replace(/\.$/, '')}). ` +
            'The viewport frame is identical to the previous screenshot — stop repeating this action, try a different approach, or answer directly.',
          error: 'NoVisualChange',
          metadata: {
            screenshot: base64,
            mimeType: 'image/png',
            viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
            url: currentUrl,
            action,
            unchangedFrame: true,
          },
        };
      }

      return {
        success: true,
        output: `${summary} Viewport: ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}${currentUrl ? ` (${currentUrl})` : ''}.`,
        metadata: {
          screenshot: base64,
          mimeType: 'image/png',
          viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
          url: currentUrl,
          action,
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `computer_use (${action}) failed: ${message}`,
        error: message,
      };
    }
  },
};
