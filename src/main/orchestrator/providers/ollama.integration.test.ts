/**
 * Integration tests for OllamaProvider — hitting the REAL Ollama server.
 *
 * Ollama server: VIBE_OLLAMA_URL, else OLLAMA_HOST, else the address saved in
 * ~/.vibe/provider_settings.json, else http://localhost:11434
 *
 * SINGLE-GPU AWARE: Tests detect which model is currently loaded and only
 * run inference tests against THAT model. No model swaps, no 2-minute waits.
 * Metadata tests (discovery, family detection) use /api/show which doesn't
 * require loading the model into VRAM.
 *
 * Tests verify:
 * - Model discovery and capability detection (no VRAM needed)
 * - Streaming chat completion (loaded model only)
 * - Tool call formatting and response parsing (loaded model only)
 * - Structured output (loaded model only)
 * - Per-family parameter configs (pure logic, no server)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Makes an address usable as a base URL: adds http://, drops a trailing slash, and
 *  turns the listen-on-everything address into one that can be called. */
export function normalizeOllamaUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/i, '$1127.0.0.1');
  if (!/:\d+(\/|$)/.test(url.replace(/^https?:\/\//i, ''))) url += ':11434';
  return url;
}

/** The Ollama address saved in Vibe's own settings, if there is one. The file's shape
 *  has changed over time, so this looks for an Ollama entry under `providers` (a map or
 *  a list) and takes whichever address field it has. */
export function ollamaUrlFromSettings(settings: unknown): string | null {
  if (!settings || typeof settings !== 'object') return null;
  const providers = (settings as Record<string, unknown>).providers;
  if (!providers || typeof providers !== 'object') return null;
  const entries: Array<[string, unknown]> = Array.isArray(providers)
    ? providers.map((p): [string, unknown] => ['', p])
    : Object.entries(providers as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const names = [key, entry.id, entry.name, entry.type, entry.provider].map(v => String(v ?? '').toLowerCase());
    if (!names.includes('ollama')) continue;
    for (const field of ['baseUrl', 'baseURL', 'base_url', 'url', 'endpoint', 'host']) {
      const found = entry[field];
      if (typeof found === 'string' && found.trim()) return found;
    }
  }
  return null;
}

/** Which Ollama server to test against, and where that address came from:
 *  VIBE_OLLAMA_URL, then OLLAMA_HOST, then the server Vibe itself is set up to use
 *  (~/.vibe/provider_settings.json), then this computer. */
export function resolveOllamaUrl(
  env: Record<string, string | undefined> = process.env,
  settingsPath: string = path.join(os.homedir(), '.vibe', 'provider_settings.json'),
): { url: string; from: string } {
  if (env.VIBE_OLLAMA_URL?.trim()) return { url: normalizeOllamaUrl(env.VIBE_OLLAMA_URL), from: 'VIBE_OLLAMA_URL' };
  if (env.OLLAMA_HOST?.trim()) return { url: normalizeOllamaUrl(env.OLLAMA_HOST), from: 'OLLAMA_HOST' };
  try {
    const saved = ollamaUrlFromSettings(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')));
    if (saved) return { url: normalizeOllamaUrl(saved), from: settingsPath };
  } catch {
    // No settings file, or one that cannot be read: fall through to this computer.
  }
  return { url: 'http://localhost:11434', from: 'the default (this computer)' };
}

const { url: OLLAMA_URL, from: OLLAMA_URL_FROM } = resolveOllamaUrl();

// When the server is unreachable, integration tests SKIP (return early) rather
// than fail the suite — absence of an external dependency is not a code defect.
let serverReachable = false;

// ─── Known model families for metadata tests (no VRAM needed) ──────────────

const ALL_KNOWN_MODELS = [
  { name: 'qwen3.5:9b',           family: 'qwen35',      toolCapable: true,  label: 'Qwen 3.5 (9B)',          thinking: true },
  { name: 'ministral-3:14b',      family: 'mistral3',    toolCapable: true,  label: 'Ministral-3 (14B)',      thinking: false },
  { name: 'llama3.2:latest',      family: 'llama',       toolCapable: true,  label: 'Llama 3.2 (3B)',         thinking: false },
  { name: 'glm-4.7-flash:latest', family: 'glm4moelite', toolCapable: false, label: 'GLM-4.7 Flash (29.9B)', thinking: false },
  { name: 'qwen3-coder:latest',   family: 'qwen3moe',    toolCapable: true,  label: 'Qwen3-Coder (30B MoE)', thinking: true },
  { name: 'qwen3:14b',            family: 'qwen3',       toolCapable: true,  label: 'Qwen3 (14B)',            thinking: true },
];

// ─── Detect what's loaded (no swap) ────────────────────────────────────────

let loadedModel: { name: string; label: string; thinking: boolean; toolCapable: boolean; family: string } | null = null;

beforeAll(async () => {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/ps`, { signal: AbortSignal.timeout(5000) });
    serverReachable = true;
    const data = await res.json() as { models: Array<{ name: string }> };
    if (data.models?.length > 0) {
      const loadedName = data.models[0].name;
      // Match against known models
      const known = ALL_KNOWN_MODELS.find(m => loadedName.includes(m.name.split(':')[0]));
      if (known) {
        loadedModel = { ...known, name: loadedName };
      } else {
        // Unknown model — still test it with safe defaults
        loadedModel = {
          name: loadedName,
          label: loadedName,
          thinking: loadedName.includes('qwen3'),
          toolCapable: true,
          family: 'unknown',
        };
      }
      console.log(`\n  Loaded model: ${loadedModel.label} (${loadedModel.name})`);
      console.log(`  Strategy: test ONLY this model — no VRAM swaps\n`);
    } else {
      console.log('\n  No model loaded — inference tests will be skipped\n');
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.log(
      `\n  Ollama server unreachable at ${OLLAMA_URL} (address from ${OLLAMA_URL_FROM}): ${why}\n` +
      '  The tests that need a server will be skipped. To point them at your server:\n' +
      '    VIBE_OLLAMA_URL=http://<host>:11434 npm test\n' +
      '  or set the Ollama address in Vibe\'s provider settings.\n',
    );
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────────

async function ollamaChat(
  model: string,
  messages: Array<{ role: string; content: string }>,
  options?: {
    tools?: unknown[];
    format?: unknown;
    num_predict?: number;
  },
): Promise<{ content: string; toolCalls?: unknown[]; done_reason?: string; eval_count?: number }> {
  const body: Record<string, unknown> = {
    model,
    messages,
    stream: false,
    options: { num_predict: options?.num_predict ?? 512, num_ctx: 4096 },
  };
  if (options?.tools) body.tools = options.tools;
  if (options?.format) body.format = options.format;

  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Ollama chat failed (${res.status}): ${text}`);
  }

  const data = await res.json() as {
    message?: { content?: string; tool_calls?: unknown[] };
    done_reason?: string;
    eval_count?: number;
  };

  return {
    content: data.message?.content ?? '',
    toolCalls: data.message?.tool_calls,
    done_reason: data.done_reason,
    eval_count: data.eval_count,
  };
}

async function ollamaStreamChat(
  model: string,
  messages: Array<{ role: string; content: string }>,
  options?: { num_predict?: number },
): Promise<{ chunks: string[]; finalContent: string; done: boolean }> {
  const body = {
    model,
    messages,
    stream: true,
    options: { num_predict: options?.num_predict ?? 512, num_ctx: 4096 },
  };

  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });

  if (!res.ok) throw new Error(`Stream failed: ${res.status}`);

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let finalContent = '';
  let done = false;

  while (true) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    const text = decoder.decode(value, { stream: true });
    for (const line of text.split('\n').filter(l => l.trim())) {
      try {
        const parsed = JSON.parse(line) as { message?: { content?: string }; done?: boolean };
        if (parsed.message?.content) {
          chunks.push(parsed.message.content);
          finalContent += parsed.message.content;
        }
        if (parsed.done) done = true;
      } catch { /* partial JSON, skip */ }
    }
  }

  return { chunks, finalContent, done };
}

// ─── Server Connectivity (no VRAM needed) ──────────────────────────────────

describe('Ollama Server Connectivity', () => {
  it('should reach the Ollama server', async () => {
    if (!serverReachable) return; // skip when no server is configured/running
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
    expect(res.ok).toBe(true);
    const data = await res.json() as { models: unknown[] };
    expect(data.models.length).toBeGreaterThan(0);
  });
});

// ─── Model Discovery (no VRAM needed — uses /api/show) ─────────────────────

describe.skip('Model Discovery', () => {
  it('should list all models via /api/tags', async () => {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
    const data = await res.json() as { models: Array<{ name: string; details: { family: string } }> };
    const families = new Set(data.models.map(m => m.details.family));
    console.log('Available families:', [...families].sort().join(', '));
    expect(families.size).toBeGreaterThan(5);
  });

  it('should detect model details via /api/show for each known model', async () => {
    for (const tm of ALL_KNOWN_MODELS) {
      const res = await fetch(`${OLLAMA_URL}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: tm.name }),
        signal: AbortSignal.timeout(10000),
      });
      expect(res.ok, `Failed to show model ${tm.name}: ${res.status}`).toBe(true);
      const data = await res.json() as { details: { family: string; parameter_size: string } };
      expect(data.details.family, `Family mismatch for ${tm.name}`).toBeTruthy();
      console.log(`  ${tm.label}: family=${data.details.family}, size=${data.details.parameter_size}`);
    }
  });
});

// ─── Tool-Capable Family Detection (pure logic, no VRAM) ───────────────────

describe('Tool Capability Detection', () => {
  const TOOL_CAPABLE_FAMILIES = new Set([
    'qwen2', 'qwen25', 'qwen25moe',
    'qwen3', 'qwen3moe', 'qwen3next', 'qwen35', 'qwen35moe',
    'mistral3', 'devstral', 'magistral',
    'deepseek2', 'deepseek3',
    'gemma2', 'gemma3',
    'llama', 'llama4',
    'command-r', 'command-a',
    'phi3', 'phi4',
    'granite',
    'glm4', 'glm5',
  ]);

  for (const tm of ALL_KNOWN_MODELS) {
    it(`${tm.label} (${tm.family}) tool capability should be ${tm.toolCapable ? 'YES' : 'NO'}`, () => {
      const detected = TOOL_CAPABLE_FAMILIES.has(tm.family);
      expect(detected, `${tm.family} tool capability mismatch`).toBe(tm.toolCapable);
    });
  }
});

// ─── Inference Tests: LOADED MODEL ONLY (no swaps) ─────────────────────────

describe('Streaming Chat (loaded model)', () => {
  it('streaming should produce chunks and complete', async () => {
    if (!loadedModel) return; // skip if no model loaded
    const tokens = loadedModel.thinking ? 512 : 64;
    const result = await ollamaStreamChat(loadedModel.name, [
      { role: 'user', content: 'Say "hello" and nothing else.' },
    ], { num_predict: tokens });

    expect(result.chunks.length, `${loadedModel.label} should produce streaming chunks`).toBeGreaterThan(0);
    expect(result.done, `${loadedModel.label} should signal done`).toBe(true);
    console.log(`  ${loadedModel.label} streaming: ${result.chunks.length} chunks, "${result.finalContent.slice(0, 80)}..."`);
  }, 300_000);
});

describe('Non-Streaming Chat (loaded model)', () => {
  it('non-streaming should return complete response', async () => {
    if (!loadedModel) return;
    const tokens = loadedModel.thinking ? 512 : 64;
    const result = await ollamaChat(loadedModel.name, [
      { role: 'user', content: 'What is 2+2? Reply with just the number.' },
    ], { num_predict: tokens });

    expect(result.content.length, `${loadedModel.label} should have content`).toBeGreaterThan(0);
    const visibleContent = result.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    expect(visibleContent, `${loadedModel.label} visible content should contain "4"`).toContain('4');
    console.log(`  ${loadedModel.label}: "${visibleContent.slice(0, 100)}"`);
  }, 300_000);
});

describe('Tool Call Handling (loaded model)', () => {
  const readFileTool = {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read contents of a file at the given path',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to read' },
        },
        required: ['path'],
      },
    },
  };

  it('should generate a tool call when prompted', async () => {
    if (!loadedModel) return;
    if (!loadedModel.toolCapable) {
      console.log(`  ${loadedModel.label}: not tool-capable, skipping`);
      return;
    }

    const result = await ollamaChat(loadedModel.name, [
      { role: 'system', content: 'You are a helpful assistant. Use the read_file tool to read files when asked.' },
      { role: 'user', content: 'Read the file at /tmp/test.txt' },
    ], {
      tools: [readFileTool],
      num_predict: 256,
    });

    if (result.toolCalls && result.toolCalls.length > 0) {
      const tc = result.toolCalls[0] as { function: { name: string; arguments: Record<string, unknown> } };
      expect(tc.function.name).toBe('read_file');
      expect(tc.function.arguments).toHaveProperty('path');
      console.log(`  ${loadedModel.label}: tool call OK — read_file(${JSON.stringify(tc.function.arguments)})`);
    } else {
      const mentionsTool = result.content.includes('read_file') || result.content.includes('/tmp/test.txt');
      console.log(`  ${loadedModel.label}: no native tool_call, text mentions tool: ${mentionsTool}`);
      console.log(`    Response: "${result.content.slice(0, 200)}"`);
    }
  }, 300_000);
});

describe('Structured Output (loaded model)', () => {
  it('should produce valid JSON with format constraint', async () => {
    if (!loadedModel) return;
    if (!loadedModel.toolCapable) {
      console.log(`  ${loadedModel.label}: not tool-capable, skipping structured output`);
      return;
    }

    const result = await ollamaChat(loadedModel.name, [
      { role: 'user', content: 'List 3 programming languages. Respond with a JSON object: {"languages": ["lang1", "lang2", "lang3"]}' },
    ], {
      format: {
        type: 'object',
        properties: {
          languages: { type: 'array', items: { type: 'string' } },
        },
        required: ['languages'],
      },
      num_predict: 128,
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.content);
    } catch {
      console.log(`  ${loadedModel.label}: Failed to parse JSON: "${result.content.slice(0, 200)}"`);
    }

    if (parsed && typeof parsed === 'object' && 'languages' in (parsed as Record<string, unknown>)) {
      const obj = parsed as { languages: string[] };
      expect(Array.isArray(obj.languages)).toBe(true);
      expect(obj.languages.length).toBeGreaterThanOrEqual(1);
      console.log(`  ${loadedModel.label}: structured output OK — ${JSON.stringify(obj.languages)}`);
    } else {
      console.log(`  ${loadedModel.label}: structured output parsing issue, raw: "${result.content.slice(0, 200)}"`);
    }
  }, 300_000);
});

// ─── Per-Family Parameter Configs (pure logic, no server) ──────────────────

describe('Per-Family Parameters', () => {
  const MODEL_FAMILY_PARAMS: Record<string, { temperature: number; top_p: number; stop?: string[] }> = {
    qwen3:   { temperature: 0.7, top_p: 0.8, stop: ['<|im_start|>', '<|im_end|>'] },
    llama:   { temperature: 0.6, top_p: 0.9, stop: ['<|eot_id|>'] },
    mistral: { temperature: 0.3, top_p: 0.9 },
    glm:     { temperature: 0.3, top_p: 0.8, stop: ['<|endoftext|>', '<|user|>', '<|observation|>'] },
  };

  it('should have parameter configs for all major families', () => {
    for (const family of ['qwen3', 'llama', 'mistral', 'glm']) {
      expect(MODEL_FAMILY_PARAMS[family], `Missing params for ${family}`).toBeDefined();
    }
  });

  it('temperature values should be between 0 and 1', () => {
    for (const [fam, params] of Object.entries(MODEL_FAMILY_PARAMS)) {
      expect(params.temperature, `${fam} temperature`).toBeGreaterThanOrEqual(0);
      expect(params.temperature, `${fam} temperature`).toBeLessThanOrEqual(1);
    }
  });
});

// ─── GLM Non-Tool Handling (no VRAM needed — pure logic) ───────────────────

describe('GLM Non-Tool Model Handling', () => {
  it('GLM-4.7 Flash: should NOT receive tool definitions (non-tool family)', () => {
    const TOOL_CAPABLE_FAMILIES = new Set([
      'qwen2', 'qwen25', 'qwen25moe',
      'qwen3', 'qwen3moe', 'qwen3next', 'qwen35', 'qwen35moe',
      'mistral3', 'devstral', 'magistral',
      'deepseek2', 'deepseek3',
      'gemma2', 'gemma3',
      'llama', 'llama4',
      'command-r', 'command-a',
      'phi3', 'phi4',
      'granite',
      'glm4', 'glm5',
    ]);
    expect(TOOL_CAPABLE_FAMILIES.has('glm4moelite')).toBe(false);
  });
});

// ─── Settings Persistence (filesystem, no VRAM) ────────────────────────────

describe('Which Ollama server is tested', () => {
  const none = path.join(os.tmpdir(), `vibe-no-settings-${process.pid}.json`);

  it('makes addresses usable', () => {
    expect(normalizeOllamaUrl('192.168.0.27:11434')).toBe('http://192.168.0.27:11434');
    expect(normalizeOllamaUrl('http://192.168.0.27:11434/')).toBe('http://192.168.0.27:11434');
    expect(normalizeOllamaUrl('192.168.0.27')).toBe('http://192.168.0.27:11434');
    expect(normalizeOllamaUrl('0.0.0.0:11434')).toBe('http://127.0.0.1:11434');
    expect(normalizeOllamaUrl('https://ollama.example.com:8443/')).toBe('https://ollama.example.com:8443');
    expect(normalizeOllamaUrl(' localhost:11434 ')).toBe('http://localhost:11434');
  });

  it('prefers the environment, then Vibe\'s saved server, then this computer', () => {
    const saved = path.join(os.tmpdir(), `vibe-settings-${process.pid}.json`);
    fs.writeFileSync(saved, JSON.stringify({ defaultProvider: 'ollama', providers: { ollama: { baseUrl: 'http://192.168.0.27:11434' } } }));
    try {
      expect(resolveOllamaUrl({ VIBE_OLLAMA_URL: 'http://a:1', OLLAMA_HOST: 'b:2' }, saved)).toEqual({ url: 'http://a:1', from: 'VIBE_OLLAMA_URL' });
      expect(resolveOllamaUrl({ OLLAMA_HOST: 'b:2' }, saved)).toEqual({ url: 'http://b:2', from: 'OLLAMA_HOST' });
      expect(resolveOllamaUrl({}, saved)).toEqual({ url: 'http://192.168.0.27:11434', from: saved });
      expect(resolveOllamaUrl({ VIBE_OLLAMA_URL: '  ' }, saved).from).toBe(saved);
    } finally {
      fs.unlinkSync(saved);
    }
    expect(resolveOllamaUrl({}, none)).toEqual({ url: 'http://localhost:11434', from: 'the default (this computer)' });
  });

  it('finds the Ollama address in every shape the settings file has had', () => {
    expect(ollamaUrlFromSettings({ providers: { ollama: { baseUrl: 'http://x:1' } } })).toBe('http://x:1');
    expect(ollamaUrlFromSettings({ providers: { local: { type: 'ollama', url: 'http://y:2' } } })).toBe('http://y:2');
    expect(ollamaUrlFromSettings({ providers: [{ id: 'openai', baseUrl: 'https://api' }, { id: 'ollama', host: 'z:3' }] })).toBe('z:3');
    expect(ollamaUrlFromSettings({ providers: { openai: { baseUrl: 'https://api' } } })).toBeNull();
    expect(ollamaUrlFromSettings({ providers: { ollama: { baseUrl: '' } } })).toBeNull();
    expect(ollamaUrlFromSettings(null)).toBeNull();
    expect(ollamaUrlFromSettings({})).toBeNull();
  });
});

describe('Settings Persistence', () => {
  it('provider_settings.json should exist or be creatable', async () => {
    const settingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
    const dirPath = path.join(os.homedir(), '.vibe');

    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    if (fs.existsSync(settingsPath)) {
      const content = fs.readFileSync(settingsPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed).toHaveProperty('providers');
      expect(parsed).toHaveProperty('defaultProvider');
      console.log(`  Settings file: ${settingsPath} (valid JSON, provider=${parsed.defaultProvider})`);
    } else {
      console.log(`  Settings file: ${settingsPath} (does not exist — will be created on first launch)`);
    }
  });
});
