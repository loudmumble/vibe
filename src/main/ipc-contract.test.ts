/**
 * IPC contract gate (FIX_PLAN §X2 + Track M1-B).
 *
 * Statically asserts the renderer↔main IPC wiring and preload↔types parity:
 *   - every `ipcRenderer.invoke('ch')` in preload has a matching `ipcMain.handle('ch')`
 *   - every `ipcRenderer.send('ch')`   in preload has a matching `ipcMain.on('ch')`
 *   - zero duplicate `ipcMain.handle('ch')` registrations across `src/main`
 *   - every method exposed on `electronAPI` in `src/main/preload.ts` is declared in
 *     `src/renderer/types/electron.d.ts`
 *
 * (The reverse — main→renderer `webContents.send` / `ipcRenderer.on` listeners —
 * is intentionally excluded, per the plan.)
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';

const MAIN_DIR = join(process.cwd(), 'src/main');
const PRELOAD = 'src/main/preload.ts';
const ELECTRON_DTS = 'src/renderer/types/electron.d.ts';

function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8');
}

/** Every non-test .ts file under src/main — so dynamically-registered handlers
 *  (e.g. the per-request approval listener in agent-loop.ts) are not missed. */
function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(p));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

const HANDLER_FILES = walkTsFiles(MAIN_DIR);

/**
 * Extract all first string-literal arguments of `prefix(` calls (preserving duplicates).
 * Tolerates whitespace/newlines between the paren and the channel string
 * (handlers are frequently registered across multiple lines).
 */
function extractChannelList(src: string, prefix: string): string[] {
  const re = new RegExp(prefix.replace(/[.()]/g, '\\$&') + "\\(\\s*['\"`]([^'\"`]+)['\"`]", 'g');
  const out: string[] = [];
  for (const m of src.matchAll(re)) out.push(m[1]);
  return out;
}

function extractChannels(src: string, prefix: string): Set<string> {
  return new Set(extractChannelList(src, prefix));
}

/** Extract top-level property names exposed on `electronAPI` in preload.ts. */
function extractPreloadApiMethods(src: string): Set<string> {
  const startIdx = src.indexOf('contextBridge.exposeInMainWorld');
  if (startIdx < 0) return new Set();
  const body = src.slice(startIdx);
  const out = new Set<string>();
  for (const line of body.split('\n')) {
    const m = line.match(/^\s{2}([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:/);
    if (m) out.add(m[1]);
  }
  return out;
}

/** Extract property names declared on `export interface ElectronAPI { ... }` in electron.d.ts. */
function extractElectronDtsMethods(src: string): Set<string> {
  const startIdx = src.indexOf('export interface ElectronAPI {');
  if (startIdx < 0) return new Set();
  const endIdx = src.indexOf('\n}', startIdx);
  const body = endIdx >= 0 ? src.slice(startIdx, endIdx) : src.slice(startIdx);
  const out = new Set<string>();
  for (const line of body.split('\n')) {
    const m = line.match(/^\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\??\s*:/);
    if (m) out.add(m[1]);
  }
  return out;
}

const handles = new Set<string>();
const handleLocations = new Map<string, string[]>();
const ons = new Set<string>();

for (const f of HANDLER_FILES) {
  const src = readFileSync(f, 'utf8');
  const rel = relative(process.cwd(), f);
  for (const c of extractChannelList(src, 'ipcMain.handle')) {
    handles.add(c);
    const locs = handleLocations.get(c) ?? [];
    locs.push(rel);
    handleLocations.set(c, locs);
  }
  for (const c of extractChannels(src, 'ipcMain.on')) ons.add(c);
}

const preloadSrc = read(PRELOAD);
const invokes = extractChannels(preloadSrc, 'ipcRenderer.invoke');
const sends = extractChannels(preloadSrc, 'ipcRenderer.send');
const preloadMethods = extractPreloadApiMethods(preloadSrc);
const electronDtsMethods = extractElectronDtsMethods(read(ELECTRON_DTS));

describe('IPC contract: preload ↔ main parity', () => {
  it('extracts a non-trivial number of channels (guards against a broken regex)', () => {
    expect(invokes.size).toBeGreaterThan(100);
    expect(handles.size).toBeGreaterThan(100);
    expect(preloadMethods.size).toBeGreaterThan(100);
    expect(electronDtsMethods.size).toBeGreaterThan(100);
  });

  it('every ipcRenderer.invoke(channel) has a matching ipcMain.handle(channel)', () => {
    const missing = [...invokes].filter((c) => !handles.has(c)).sort();
    expect(
      missing,
      `Dead-wire: ${missing.length} invoke channel(s) with no ipcMain.handle — ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('every ipcRenderer.send(channel) has a matching ipcMain.on(channel)', () => {
    const missing = [...sends].filter((c) => !ons.has(c)).sort();
    expect(
      missing,
      `Dead-wire: ${missing.length} send channel(s) with no ipcMain.on — ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('has zero duplicate ipcMain.handle(channel) registrations across src/main/**/*.ts', () => {
    const duplicates = [...handleLocations.entries()]
      .filter(([, locs]) => locs.length > 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ch, locs]) => `${ch} (${locs.join(', ')})`);
    expect(
      duplicates,
      `Duplicate ipcMain.handle registration(s): ${duplicates.join('; ')}`,
    ).toEqual([]);
  });

  it('every method exposed on electronAPI in preload.ts is declared in electron.d.ts', () => {
    const missing = [...preloadMethods].filter((m) => !electronDtsMethods.has(m)).sort();
    expect(
      missing,
      `Missing ElectronAPI declaration(s) in ${ELECTRON_DTS}: ${missing.join(', ')}`,
    ).toEqual([]);
  });
});
