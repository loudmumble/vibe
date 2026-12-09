import * as dns from 'dns';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { Browser, Page } from 'puppeteer';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import log from 'electron-log';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
]);

function isBlockedBrowserIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (BLOCKED_METADATA_HOSTS.has(normalized)) return true;
  // Integer/hex representations of 169.254.169.254 (0xa9fea9fe = 2852039166) or 100.100.100.200
  if (normalized === '2852039166' || normalized === '0xa9fea9fe' || normalized === '1684300900') return true;
  // IPv4 link-local (169.254.0.0/16) and Alibaba metadata (100.100.100.200)
  if (normalized.startsWith('169.254.') || normalized === '100.100.100.200') return true;
  // IPv6 link-local (fe80::/10)
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;
  // IPv4-mapped IPv6 dotted (::ffff:169.254.x.x)
  const v4Dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (v4Dotted) return isBlockedBrowserIp(v4Dotted[1]);
  // IPv4-mapped IPv6 hex (::ffff:a9fe:a9fe)
  const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (v4Hex) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedBrowserIp(dotted);
  }
  return false;
}

function isCloudMetadataHost(hostname: string): boolean {
  return isBlockedBrowserIp(hostname);
}

function isSensitiveFilePath(filePath: string): boolean {
  const home = path.resolve(os.homedir());
  const resolved = path.resolve(filePath);
  const sensitiveRoots = [
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    path.join(home, '.vibe'),
    path.join(home, '.vibe_config.json'),
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/sudoers',
    '/etc/sudoers.d',
  ];
  const check = (p: string) =>
    sensitiveRoots.some((root) => p === root || p.startsWith(root + path.sep));
  if (check(resolved)) return true;
  try {
    return check(fs.realpathSync(resolved));
  } catch {
    return false;
  }
}

export async function assertBrowserDnsSafe(rawUrl: string): Promise<{ ok: true } | { ok: false; output: string; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, output: `Invalid URL: ${rawUrl}`, error: 'InvalidURL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: true };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedBrowserIp(host)) {
    return {
      ok: false,
      output: `Navigation blocked: "${parsed.hostname}" is a restricted cloud metadata host.`,
      error: 'SSRFBlocked',
    };
  }
  try {
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
      if (isBlockedBrowserIp(rec.address)) {
        return {
          ok: false,
          output: `Navigation blocked: "${parsed.hostname}" resolves to restricted IP ${rec.address}.`,
          error: 'SSRFBlocked',
        };
      }
    }
  } catch {
    // Allow DNS resolution errors to surface naturally from Puppeteer
  }
  return { ok: true };
}

/**
 * puppeteer v25+ is published as ESM-only. This file is compiled to CommonJS
 * (tsconfig.main.json → module: "CommonJS"), where both a static `import` and a
 * tsc-downleveled dynamic `import()` collapse to `require()`, which cannot load
 * an ESM-only package. Wrapping the import specifier in `Function` keeps a real
 * runtime dynamic `import()` that tsc does not rewrite, so the ESM package loads
 * correctly from this CommonJS module. The `Browser`/`Page` types are imported
 * type-only above (erased at compile time — no runtime `require`).
 */
const importPuppeteer = new Function(
  'return import("puppeteer")',
) as () => Promise<typeof import('puppeteer')>;

/**
 * Singleton Browser Manager to handle Puppeteer lifecycle.
 */
/**
 * A Chrome or Chromium installed on this machine. Puppeteer only looks for its
 * own downloaded copy, which is often missing in packaged builds.
 */
function findSystemChrome(): string | undefined {
  const fromEnv = [process.env.PUPPETEER_EXECUTABLE_PATH, process.env.CHROME_PATH].filter((p): p is string => !!p);
  const candidates: string[] =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : process.platform === 'win32'
        ? [
            `${process.env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
            `${process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
          ]
        : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome',
           '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  return [...fromEnv, ...candidates].find((p) => {
    try { return fs.statSync(p).isFile(); } catch (_e: unknown) { return false; }
  });
}

class BrowserManager {
  private static instance: BrowserManager;
  private browser: Browser | null = null;
  private page: Page | null = null;

  private constructor() {}

  static getInstance(): BrowserManager {
    if (!BrowserManager.instance) {
      BrowserManager.instance = new BrowserManager();
    }
    return BrowserManager.instance;
  }

  async getPage(): Promise<Page> {
    if (!this.browser) {
      log.info('[BrowserManager] Launching browser...');
      const { default: puppeteer } = await importPuppeteer();
      const launchOptions = {
        headless: true, // Default to headless
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      };
      try {
        // Puppeteer's own downloaded Chrome, when `npx puppeteer browsers install chrome` was run.
        this.browser = await puppeteer.launch(launchOptions);
      } catch (launchErr: unknown) {
        const reason = launchErr instanceof Error ? launchErr.message : String(launchErr);
        if (!/could not find (chrome|chromium|browser)|executable doesn't exist|no such file/i.test(reason)) throw launchErr;
        // Not downloaded — use a Chrome/Chromium that is installed on the system instead.
        const systemChrome = findSystemChrome();
        if (!systemChrome) {
          throw new Error(
            'No Chrome/Chromium available for the browser tool. Install Google Chrome or Chromium, ' +
            'set PUPPETEER_EXECUTABLE_PATH to a Chrome binary, or run `npx puppeteer browsers install chrome`.',
          );
        }
        log.info(`[BrowserManager] Puppeteer's Chrome is not installed — using system browser ${systemChrome}`);
        this.browser = await puppeteer.launch({ ...launchOptions, executablePath: systemChrome });
      }
    }

    if (!this.page) {
      const pages = await this.browser.pages();
      this.page = pages.length > 0 ? pages[0] : await this.browser.newPage();
      
      // Set a standard viewport
      await this.page.setViewport({ width: 1280, height: 800 });

      // Intercept redirects and sub-requests to block SSRF to cloud metadata
      // endpoints or sensitive local files even after HTTP 3xx redirects.
      try {
        await this.page.setRequestInterception(true);
        this.page.on('request', async (req) => {
          try {
            const reqUrl = req.url();
            if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl.startsWith('about:')) {
              await req.continue();
              return;
            }
            const staticCheck = validateBrowserUrl(reqUrl);
            if (!staticCheck.ok) {
              log.warn(`[BrowserManager] Blocked intercepted request to ${reqUrl}: ${staticCheck.output}`);
              await req.abort('blockedbyclient');
              return;
            }
            const dnsCheck = await assertBrowserDnsSafe(staticCheck.target);
            if (!dnsCheck.ok) {
              log.warn(`[BrowserManager] Blocked redirected/resolved request to ${reqUrl}: ${dnsCheck.output}`);
              await req.abort('blockedbyclient');
              return;
            }
            await req.continue();
          } catch {
            try { await req.abort('failed'); } catch { /* already handled */ }
          }
        });
      } catch (interceptErr: unknown) {
        log.warn('[BrowserManager] Could not enable request interception:', interceptErr instanceof Error ? interceptErr.message : String(interceptErr));
      }
    }

    return this.page;
  }

  async close(): Promise<void> {
    if (this.browser) {
      log.info('[BrowserManager] Closing browser...');
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }

  async screenshot(): Promise<Buffer> {
    const page = await this.getPage();
    return await page.screenshot() as Buffer;
  }

  async getDOM(): Promise<string> {
    const page = await this.getPage();
    return await page.content();
  }
}

const manager = BrowserManager.getInstance();

export function getSharedBrowserPage(): Promise<Page> {
  return manager.getPage();
}

export function validateBrowserUrl(
  rawUrl: string,
  ctx?: ToolContext,
): { ok: true; target: string } | { ok: false; output: string; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, output: 'Missing required parameter: url', error: 'InvalidURL' };
  }

  let target = trimmed;
  // Support local file paths if they don't have a protocol
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    target = pathToFileURL(path.resolve(ctx?.cwd ?? process.cwd(), target)).href;
  }

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, output: `Invalid URL: ${trimmed}`, error: 'InvalidURL' };
  }

  if (parsed.protocol === 'file:') {
    let filePath: string;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      return { ok: false, output: `Malformed file URL: ${trimmed}`, error: 'InvalidURL' };
    }
    if (isSensitiveFilePath(filePath)) {
      return {
        ok: false,
        output: `Navigation blocked: sensitive local path "${filePath}" is protected.`,
        error: 'PathDenied',
      };
    }
    if (ctx && !isPathAllowed(filePath, ctx, 'read')) {
      return { ok: false, output: pathDeniedMessage(filePath, ctx), error: 'PathDenied' };
    }
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (isCloudMetadataHost(parsed.hostname)) {
      return {
        ok: false,
        output: `Navigation blocked: "${parsed.hostname}" is a restricted cloud metadata host.`,
        error: 'SSRFBlocked',
      };
    }
  } else {
    return {
      ok: false,
      output: `Navigation blocked: unsupported protocol "${parsed.protocol}". Only http:, https:, and file: are allowed.`,
      error: 'UnsupportedProtocol',
    };
  }

  return { ok: true, target };
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

export const browserNavigate: ToolDefinition = {
  id: 'browser_navigate',
  description: 'Navigate to a URL or a local file path. Use this to view web outputs.',
  parameters: [
    {
      name: 'url',
      type: 'string',
      description: 'The URL or absolute local file path to navigate to.',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> => {
    const rawUrl = (args.url as string | undefined)?.trim();
    if (!rawUrl) {
      return { success: false, output: 'Missing required parameter: url' };
    }

    const validated = validateBrowserUrl(rawUrl, ctx);
    if (!validated.ok) {
      return { success: false, output: validated.output, error: validated.error };
    }
    const { target } = validated;

    const dnsCheck = await assertBrowserDnsSafe(target);
    if (!dnsCheck.ok) {
      return { success: false, output: dnsCheck.output, error: dnsCheck.error };
    }

    try {
      const page = await manager.getPage();
      await page.goto(target, { waitUntil: 'networkidle0', timeout: 30000 });

      return {
        success: true,
        output: `Successfully navigated to ${target}. The page is now loaded.`,
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to navigate: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

/**
 * Remove non-content HTML noise (`<script>`, `<style>`, `<svg>`, `<noscript>`,
 * and comments) and collapse excess whitespace so browser_inspect returns
 * readable DOM structure instead of hundreds of KB of ad/tracking scripts.
 */
export function stripHtmlNoise(html: string, maxChars = 24_000): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n... [truncated]` : cleaned;
}

/**
 * Extract visible page text while skipping common cookie-consent overlays
 * (Cookiebot, OneTrust, generic consent modals) so the model sees real page
 * content rather than 4 KB of hidden cookie definitions.
 */
export async function extractVisiblePageText(
  page: { evaluate?: <T>(fn: () => T) => Promise<T>; content: () => Promise<string> },
  maxChars = 4000,
): Promise<string> {
  if (typeof page.evaluate === 'function') {
    try {
      const visible = await page.evaluate(() => {
        interface DomElementLike {
          cloneNode(deep: boolean): DomElementLike;
          querySelectorAll(selector: string): ArrayLike<{ remove(): void }>;
          innerText?: string;
          textContent?: string | null;
        }
        const doc = (globalThis as unknown as { document?: { body?: DomElementLike } }).document;
        const body = doc?.body;
        if (!body) return '';
        const CONSENT_SELECTORS = [
          '#CybotCookiebotDialog',
          '#CybotCookiebotDialogBodyUnderlay',
          '#onetrust-banner-sdk',
          '#onetrust-consent-sdk',
          '[id*="cookiebot" i]',
          '[id*="onetrust" i]',
          '[class*="cookie-banner" i]',
          '[class*="consent-banner" i]',
          '[class*="cookie-consent" i]',
        ];
        const clone = body.cloneNode(true);
        for (const sel of CONSENT_SELECTORS) {
          const nodes = clone.querySelectorAll(sel);
          for (let i = 0; i < nodes.length; i++) nodes[i].remove();
        }
        const noise = clone.querySelectorAll('script, style, noscript, svg, template');
        for (let i = 0; i < noise.length; i++) noise[i].remove();
        return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
      });
      if (typeof visible === 'string' && visible.trim().length > 0) {
        return visible.trim().slice(0, maxChars);
      }
    } catch {
      // Fall back to static HTML stripping below.
    }
  }

  try {
    const html = await page.content();
    return stripHtmlNoise(html, maxChars * 4)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxChars);
  } catch {
    return '';
  }
}

export const browserScreenshot: ToolDefinition = {
  id: 'browser_screenshot',
  description: 'Capture a screenshot of the current page. Returns a base64 encoded image in metadata.',
  parameters: [],
  execute: async (): Promise<ToolResult> => {
    try {
      const page = await manager.getPage();
      const buffer = (await page.screenshot()) as Buffer;
      const base64 = buffer.toString('base64');
      const pageText = await extractVisiblePageText(page, 4000);

      return {
        success: true,
        output: pageText
          ? `Screenshot captured.\n\nPage text content:\n${pageText}`
          : 'Screenshot captured.',
        metadata: {
          screenshot: base64,
          mimeType: 'image/png',
        },
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to capture screenshot: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const browserInspect: ToolDefinition = {
  id: 'browser_inspect',
  description:
    'Get cleaned HTML content (DOM) of the current page with <script>, <style>, <svg>, and <noscript> stripped by default. Pass raw=true for unstripped HTML.',
  parameters: [
    {
      name: 'raw',
      type: 'boolean',
      description: 'If true, return raw unstripped HTML including script/style tags (default: false).',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown> = {}): Promise<ToolResult> => {
    try {
      const html = await manager.getDOM();
      const raw = args.raw === true;
      const output = raw ? html : stripHtmlNoise(html);
      return {
        success: true,
        output,
        truncated: raw ? html.length > 10000 : output.endsWith('... [truncated]'),
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to inspect DOM: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const browserClick: ToolDefinition = {
  id: 'browser_click',
  description: 'Click an element on the page using a CSS selector.',
  parameters: [
    {
      name: 'selector',
      type: 'string',
      description: 'CSS selector of the element to click.',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
    const selector = args.selector as string | undefined;
    if (!selector) {
      return { success: false, output: 'Missing required parameter: selector' };
    }

    try {
      const page = await manager.getPage();
      await page.click(selector);
      return {
        success: true,
        output: `Clicked element matching selector: ${selector}`,
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to click element: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const browserType: ToolDefinition = {
  id: 'browser_type',
  description: 'Type text into an element on the page.',
  parameters: [
    {
      name: 'selector',
      type: 'string',
      description: 'CSS selector of the element to type into.',
      required: true,
    },
    {
      name: 'text',
      type: 'string',
      description: 'The text to type.',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
    const selector = args.selector as string | undefined;
    const text = args.text as string | undefined;
    if (!selector) {
      return { success: false, output: 'Missing required parameter: selector' };
    }
    if (!text) {
      return { success: false, output: 'Missing required parameter: text' };
    }

    try {
      const page = await manager.getPage();
      await page.type(selector, text);
      return {
        success: true,
        output: `Typed text into element: ${selector}`,
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to type: ${err instanceof Error ? err.message : String(err)}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};
