/**
 * code-intelligence.ts — read-only compiler diagnostics & symbol intelligence
 * tools (`get_diagnostics`, `find_references`, `go_to_definition`) backed by
 * the TypeScript Compiler / Language Service API.
 *
 * Security & performance guarantees:
 *   - Strictly read-only (never executes project code or modifies files).
 *   - Enforces `isPathAllowed` path-jail checks on every requested file path.
 *   - Lazy-loads `typescript` so packaged builds without devDependencies
 *     degrade gracefully instead of crashing.
 */

import * as fs from 'fs';
import * as path from 'path';
import type ts from 'typescript';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'release', '.next', 'coverage']);
const MAX_FALLBACK_FILES = 200;

export interface CodeDiagnosticItem {
  file: string;
  line: number;
  col: number;
  code: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

export interface SymbolLocationItem {
  file: string;
  line: number;
  col: number;
  isDefinition?: boolean;
  preview: string;
}

let cachedTs: typeof ts | null | undefined;

function loadTypeScript(): typeof ts | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedTs = require('typescript') as typeof ts;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

function walkSourceFiles(rootDir: string, limit = MAX_FALLBACK_FILES): string[] {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name.startsWith('.') && entry.name !== '.') continue;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && TS_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        results.push(full);
      }
    }
  }
  return results;
}

interface ProjectService {
  tsMod: typeof ts;
  service: ts.LanguageService;
  fileNames: string[];
}

interface CachedProjectService extends ProjectService {
  configPath: string | undefined;
  configMtimeMs: number;
  configDeps: Map<string, string>;
  lastUsedAt: number;
}

const MAX_CACHED_PROJECT_SERVICES = 4;
const PROJECT_SERVICE_IDLE_TTL_MS = 5 * 60_000;
const projectServiceCache = new Map<string, CachedProjectService>();

function readMtimeMs(filePath: string | undefined): number {
  if (!filePath) return -1;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function readConfigSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

interface ResolvedExtendedConfig {
  configPath: string | null;
  extraDeps: string[];
}

function isFilePath(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolvePackageJsonTsconfig(dir: string): { configPath: string | null; pkgJsonPath: string } {
  const pkgJsonPath = path.resolve(dir, 'package.json');
  if (!isFilePath(pkgJsonPath)) {
    return { configPath: null, pkgJsonPath };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as { tsconfig?: unknown };
    if (typeof raw.tsconfig === 'string' && raw.tsconfig.trim()) {
      const target = path.resolve(dir, raw.tsconfig.trim());
      for (const cand of [target, `${target}.json`]) {
        if (isFilePath(cand)) {
          return { configPath: path.resolve(cand), pkgJsonPath };
        }
      }
    }
  } catch {
    // Malformed package.json — fall through to tsconfig.json lookup
  }
  return { configPath: null, pkgJsonPath };
}

function resolveExtendedConfigPath(baseDir: string, spec: string): ResolvedExtendedConfig {
  const tryFileOrJson = (p: string): string | null => {
    for (const c of [p, `${p}.json`]) {
      if (isFilePath(c)) return path.resolve(c);
    }
    return null;
  };

  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    const abs = path.resolve(baseDir, spec);
    const direct = tryFileOrJson(abs);
    if (direct) return { configPath: direct, extraDeps: [] };
    const dirTsconfig = path.join(abs, 'tsconfig.json');
    if (isFilePath(dirTsconfig)) return { configPath: path.resolve(dirTsconfig), extraDeps: [] };
    return { configPath: null, extraDeps: [] };
  }

  // Package specifier (e.g. "@tsconfig/node20", "@tsconfig/node20/tsconfig.json", "my-pkg/base")
  // Follow TypeScript's node_modules lookup order, including package.json's "tsconfig" field.
  const extraDeps: string[] = [];
  const parts = spec.split('/');
  const isScoped = spec.startsWith('@') && parts.length >= 2;
  const pkgName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
  const subPath = isScoped ? parts.slice(2).join('/') : parts.slice(1).join('/');

  let cur = path.resolve(baseDir);
  for (let depth = 0; depth < 16; depth++) {
    const pkgDir = path.join(cur, 'node_modules', pkgName);
    const candidateBase = subPath ? path.join(pkgDir, subPath) : pkgDir;

    if (!subPath) {
      // 1. Bare specifier: probe direct file / .json in node_modules first
      // (e.g. node_modules/shared-config.json), then package.json "tsconfig" / tsconfig.json.
      const directBare = tryFileOrJson(candidateBase);
      if (directBare) {
        return { configPath: directBare, extraDeps };
      }
      const fromPkg = resolvePackageJsonTsconfig(pkgDir);
      if (isFilePath(fromPkg.pkgJsonPath)) {
        extraDeps.push(fromPkg.pkgJsonPath);
      }
      if (fromPkg.configPath) {
        return { configPath: fromPkg.configPath, extraDeps };
      }
      const rootTsconfig = path.join(pkgDir, 'tsconfig.json');
      if (isFilePath(rootTsconfig)) {
        // Also track package.json (even if currently absent) so adding a "tsconfig" field invalidates cache
        if (!extraDeps.includes(fromPkg.pkgJsonPath)) extraDeps.push(fromPkg.pkgJsonPath);
        return { configPath: path.resolve(rootTsconfig), extraDeps };
      }
    } else {
      // 2. Package subpath: file / file.json / subpath package.json "tsconfig" / subpath/tsconfig.json
      const rootPkgJson = path.resolve(pkgDir, 'package.json');
      if (isFilePath(rootPkgJson)) {
        extraDeps.push(rootPkgJson);
      }
      const direct = tryFileOrJson(candidateBase);
      if (direct) {
        return { configPath: direct, extraDeps };
      }
      const fromSubPkg = resolvePackageJsonTsconfig(candidateBase);
      if (isFilePath(fromSubPkg.pkgJsonPath)) {
        extraDeps.push(fromSubPkg.pkgJsonPath);
      }
      if (fromSubPkg.configPath) {
        return { configPath: fromSubPkg.configPath, extraDeps };
      }
      const subTsconfig = path.join(candidateBase, 'tsconfig.json');
      if (isFilePath(subTsconfig)) {
        return { configPath: path.resolve(subTsconfig), extraDeps };
      }
    }

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { configPath: null, extraDeps };
}

function collectConfigDeps(tsMod: typeof ts, configPath: string | undefined): Map<string, string> {
  const deps = new Map<string, string>();
  if (!configPath) return deps;

  const visit = (cfgPath: string): void => {
    const abs = path.resolve(cfgPath);
    if (deps.has(abs)) return;
    deps.set(abs, readConfigSig(abs));

    const read = tsMod.readConfigFile(abs, tsMod.sys.readFile);
    if (read.error || !read.config || typeof read.config !== 'object') return;
    const ext = (read.config as { extends?: unknown }).extends;
    const list = typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext : [];
    const baseDir = path.dirname(abs);
    for (const item of list) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const trimmed = item.trim();
      const resolved = resolveExtendedConfigPath(baseDir, trimmed);
      for (const extra of resolved.extraDeps) {
        const absExtra = path.resolve(extra);
        if (!deps.has(absExtra)) {
          deps.set(absExtra, readConfigSig(absExtra));
        }
      }
      if (resolved.configPath) {
        visit(resolved.configPath);
      } else {
        // Record unresolved target and its .json / directory candidates so creating any invalidates cache
        const fallback = path.resolve(baseDir, trimmed);
        if (!deps.has(fallback)) deps.set(fallback, 'missing');
        if (!fallback.endsWith('.json')) {
          const withJson = `${fallback}.json`;
          if (!deps.has(withJson)) deps.set(withJson, 'missing');
          const dirTsconfig = path.join(fallback, 'tsconfig.json');
          if (!deps.has(dirTsconfig)) deps.set(dirTsconfig, 'missing');
        }
      }
    }
  };

  visit(configPath);
  return deps;
}

function areConfigDepsFresh(configDeps: Map<string, string>): boolean {
  for (const [depPath, prevSig] of configDeps.entries()) {
    if (readConfigSig(depPath) !== prevSig) {
      return false;
    }
  }
  return true;
}

function discoverProjectFiles(
  tsMod: typeof ts,
  resolvedCwd: string,
  configPath: string | undefined,
  ensureFile?: string,
): { fileNames: string[]; parsedOptions?: ts.CompilerOptions } {
  let fileNames: string[] = [];
  let parsedOptions: ts.CompilerOptions | undefined;

  if (configPath) {
    const configFile = tsMod.readConfigFile(configPath, tsMod.sys.readFile);
    if (!configFile.error && configFile.config) {
      const parsed = tsMod.parseJsonConfigFileContent(
        configFile.config,
        tsMod.sys,
        path.dirname(configPath),
      );
      parsedOptions = parsed.options;
      fileNames = parsed.fileNames.filter((f) => fs.existsSync(f));
    }
  }

  if (fileNames.length === 0) {
    fileNames = walkSourceFiles(resolvedCwd);
  }

  if (ensureFile) {
    const abs = path.resolve(resolvedCwd, ensureFile);
    if (fs.existsSync(abs) && !fileNames.includes(abs)) {
      fileNames.push(abs);
    }
  }

  return { fileNames, parsedOptions };
}

export function clearProjectLanguageServiceCache(): void {
  for (const entry of projectServiceCache.values()) {
    try {
      entry.service.dispose();
    } catch {
      // best effort
    }
  }
  projectServiceCache.clear();
}

function createProjectLanguageService(cwd: string, ensureFile?: string): ProjectService | null {
  const tsMod = loadTypeScript();
  if (!tsMod) return null;

  const resolvedCwd = path.resolve(cwd);
  const now = Date.now();
  const configPath = tsMod.findConfigFile(resolvedCwd, tsMod.sys.fileExists, 'tsconfig.json');
  const configMtimeMs = readMtimeMs(configPath);

  const existing = projectServiceCache.get(resolvedCwd);
  if (
    existing &&
    now - existing.lastUsedAt < PROJECT_SERVICE_IDLE_TTL_MS &&
    existing.configPath === configPath &&
    existing.configMtimeMs === configMtimeMs &&
    areConfigDepsFresh(existing.configDeps)
  ) {
    existing.lastUsedAt = now;
    // Refresh LRU order
    projectServiceCache.delete(resolvedCwd);
    projectServiceCache.set(resolvedCwd, existing);

    // Refresh root-file membership in place so newly added/removed project files
    // are visible to the cached LanguageService while keeping warm AST/type caches.
    const { fileNames: freshFileNames } = discoverProjectFiles(tsMod, resolvedCwd, configPath, ensureFile);
    existing.fileNames.splice(0, existing.fileNames.length, ...freshFileNames);
    return existing;
  }

  if (existing) {
    try {
      existing.service.dispose();
    } catch {
      // best effort
    }
    projectServiceCache.delete(resolvedCwd);
  }

  const configDeps = collectConfigDeps(tsMod, configPath);
  const { fileNames, parsedOptions } = discoverProjectFiles(tsMod, resolvedCwd, configPath, ensureFile);

  const compilerOptions: ts.CompilerOptions = parsedOptions
    ? {
        ...parsedOptions,
        noEmit: true,
        skipLibCheck: true,
      }
    : {
        target: tsMod.ScriptTarget.ES2022,
        module: tsMod.ModuleKind.CommonJS,
        moduleResolution: tsMod.ModuleResolutionKind.Node10,
        allowJs: true,
        checkJs: false,
        strict: false,
        noEmit: true,
        skipLibCheck: true,
        esModuleInterop: true,
      };

  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => fileNames,
    getScriptVersion: (fileName) => {
      try {
        const st = fs.statSync(fileName);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return '0';
      }
    },
    getScriptSnapshot: (fileName) => {
      try {
        if (!fs.existsSync(fileName)) return undefined;
        return tsMod.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf-8'));
      } catch {
        return undefined;
      }
    },
    getCurrentDirectory: () => resolvedCwd,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: (opts) => tsMod.getDefaultLibFilePath(opts),
    fileExists: tsMod.sys.fileExists,
    readFile: tsMod.sys.readFile,
    readDirectory: tsMod.sys.readDirectory,
    directoryExists: tsMod.sys.directoryExists,
    getDirectories: tsMod.sys.getDirectories,
  };

  const service = tsMod.createLanguageService(host, tsMod.createDocumentRegistry());
  const cached: CachedProjectService = {
    tsMod,
    service,
    fileNames,
    configPath,
    configMtimeMs,
    configDeps,
    lastUsedAt: now,
  };

  // Evict oldest entry when cache exceeds capacity
  if (projectServiceCache.size >= MAX_CACHED_PROJECT_SERVICES) {
    const oldestKey = projectServiceCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = projectServiceCache.get(oldestKey);
      try {
        oldest?.service.dispose();
      } catch {
        // best effort
      }
      projectServiceCache.delete(oldestKey);
    }
  }
  projectServiceCache.set(resolvedCwd, cached);
  return cached;
}

function lineColToOffset(content: string, line1: number, col1: number): number {
  const lines = content.split('\n');
  const clampedLine = Math.max(1, Math.min(line1, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i++) {
    offset += lines[i].length + 1;
  }
  const lineText = lines[clampedLine - 1] ?? '';
  const clampedCol = Math.max(1, Math.min(col1, lineText.length + 1));
  return offset + (clampedCol - 1);
}

function offsetToLineCol(content: string, offset: number): { line: number; col: number; preview: string } {
  const clamped = Math.max(0, Math.min(offset, content.length));
  const before = content.slice(0, clamped);
  const lines = before.split('\n');
  const line = lines.length;
  const col = (lines[lines.length - 1]?.length ?? 0) + 1;
  const allLines = content.split('\n');
  const preview = (allLines[line - 1] ?? '').trim().slice(0, 140);
  return { line, col, preview };
}

function findSymbolOffsetInFile(content: string, symbol: string): number {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${escaped}\\b`);
  const match = re.exec(content);
  return match ? match.index : -1;
}

function formatDiagnostic(
  tsMod: typeof ts,
  diag: ts.Diagnostic,
  cwd: string,
): CodeDiagnosticItem | null {
  if (!diag.file || diag.start === undefined) return null;
  const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
  const severity: CodeDiagnosticItem['severity'] =
    diag.category === tsMod.DiagnosticCategory.Error
      ? 'error'
      : diag.category === tsMod.DiagnosticCategory.Warning
        ? 'warning'
        : 'info';
  return {
    file: path.relative(cwd, diag.file.fileName) || diag.file.fileName,
    line: line + 1,
    col: character + 1,
    code: diag.code,
    severity,
    message: tsMod.flattenDiagnosticMessageText(diag.messageText, ' '),
  };
}

/**
 * Lightweight post-edit diagnostic check for `.ts`/`.tsx` files.
 * Returns a concise formatted block of up to `maxErrors` compiler errors, or `null` if clean.
 * Never throws.
 */
export function runQuickFileDiagnostics(
  filePath: string,
  cwd: string,
  maxErrors = 5,
): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.ts' && ext !== '.tsx' && ext !== '.mts' && ext !== '.cts') {
    return null;
  }
  try {
    const abs = path.resolve(cwd, filePath);
    if (!fs.existsSync(abs)) return null;
    const proj = createProjectLanguageService(cwd, abs);
    if (!proj) return null;
    const { tsMod, service } = proj;
    const diags = [
      ...service.getSyntacticDiagnostics(abs),
      ...service.getSemanticDiagnostics(abs),
    ].filter((d) => d.category === tsMod.DiagnosticCategory.Error);

    if (diags.length === 0) return null;

    const items = diags
      .slice(0, maxErrors)
      .map((d) => formatDiagnostic(tsMod, d, cwd))
      .filter((d): d is CodeDiagnosticItem => d !== null);

    if (items.length === 0) return null;
    const rel = path.relative(cwd, abs) || abs;
    const extra = diags.length > items.length ? ` (+${diags.length - items.length} more)` : '';
    const lines = items.map((d) => `  - ${d.file}:${d.line}:${d.col} TS${d.code}: ${d.message}`);
    return `\n\n[Auto-Diagnostics] ${diags.length} TypeScript error(s) in ${rel}${extra}:\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

function resolveTargetPosition(
  args: Record<string, unknown>,
  ctx: ToolContext,
  proj: ProjectService,
): { ok: true; filePath: string; offset: number } | { ok: false; output: string; error: string } {
  const rawFile = typeof args.file === 'string' ? args.file.trim() : '';
  const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';

  if (rawFile) {
    const filePath = path.isAbsolute(rawFile) ? rawFile : path.resolve(ctx.cwd, rawFile);
    if (!isPathAllowed(filePath, ctx, 'read')) {
      return { ok: false, output: pathDeniedMessage(rawFile, ctx, 'path'), error: 'PathDenied' };
    }
    if (!fs.existsSync(filePath)) {
      return { ok: false, output: `File not found: ${filePath}`, error: 'FileNotFound' };
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    if (typeof args.line === 'number' && Number.isFinite(args.line)) {
      const col = typeof args.col === 'number' && Number.isFinite(args.col) ? args.col : 1;
      return { ok: true, filePath, offset: lineColToOffset(content, args.line, col) };
    }
    if (symbol) {
      const offset = findSymbolOffsetInFile(content, symbol);
      if (offset >= 0) return { ok: true, filePath, offset };
      return { ok: false, output: `Symbol "${symbol}" not found in ${rawFile}.`, error: 'SymbolNotFound' };
    }
    return {
      ok: false,
      output: 'Provide either (line, col) or symbol along with file.',
      error: 'InvalidArguments',
    };
  }

  if (symbol) {
    for (const candidate of proj.fileNames) {
      if (!isPathAllowed(candidate, ctx, 'read')) continue;
      try {
        const content = fs.readFileSync(candidate, 'utf-8');
        const offset = findSymbolOffsetInFile(content, symbol);
        if (offset >= 0) {
          return { ok: true, filePath: candidate, offset };
        }
      } catch {
        // skip unreadable file
      }
    }
    return { ok: false, output: `Symbol "${symbol}" not found in project files.`, error: 'SymbolNotFound' };
  }

  return {
    ok: false,
    output: 'Provide either file + (line, col) or symbol.',
    error: 'InvalidArguments',
  };
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

export const getDiagnosticsTool: ToolDefinition = {
  id: 'get_diagnostics',
  description:
    'Run read-only TypeScript/JavaScript compiler diagnostics on a specific file or the project. ' +
    'Returns structured line/column error and warning reports without modifying files or executing code.',
  parameters: [
    {
      name: 'file',
      type: 'string',
      description: 'Optional relative or absolute file path. Omit to check all project files.',
      required: false,
    },
    {
      name: 'maxErrors',
      type: 'number',
      description: 'Maximum number of diagnostics to return (default 25, max 100).',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawFile = typeof args.file === 'string' ? args.file.trim() : '';
    const maxErrors = Math.min(100, Math.max(1, typeof args.maxErrors === 'number' ? Math.floor(args.maxErrors) : 25));

    let targetFile: string | undefined;
    if (rawFile) {
      targetFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(ctx.cwd, rawFile);
      if (!isPathAllowed(targetFile, ctx, 'read')) {
        return { success: false, output: pathDeniedMessage(rawFile, ctx, 'path'), error: 'PathDenied' };
      }
      if (!fs.existsSync(targetFile)) {
        return { success: false, output: `File not found: ${targetFile}`, error: 'FileNotFound' };
      }
    }

    const proj = createProjectLanguageService(ctx.cwd, targetFile);
    if (!proj) {
      return {
        success: false,
        output: 'TypeScript compiler API is unavailable in this environment.',
        error: 'TypeScriptUnavailable',
      };
    }

    const { tsMod, service, fileNames } = proj;
    const filesToCheck = targetFile ? [targetFile] : fileNames.slice(0, MAX_FALLBACK_FILES);
    const items: CodeDiagnosticItem[] = [];

    for (const f of filesToCheck) {
      if (items.length >= maxErrors) break;
      const diags = [
        ...service.getSyntacticDiagnostics(f),
        ...service.getSemanticDiagnostics(f),
      ];
      for (const d of diags) {
        if (items.length >= maxErrors) break;
        const formatted = formatDiagnostic(tsMod, d, ctx.cwd);
        if (formatted) items.push(formatted);
      }
    }

    if (items.length === 0) {
      return {
        success: true,
        output: targetFile
          ? `No compiler diagnostics in ${path.relative(ctx.cwd, targetFile) || targetFile}.`
          : `No compiler diagnostics across ${filesToCheck.length} file(s).`,
        metadata: { diagnostics: [], count: 0 },
      };
    }

    const lines = items.map(
      (d) => `[${d.severity.toUpperCase()}] ${d.file}:${d.line}:${d.col} TS${d.code} — ${d.message}`,
    );
    return {
      success: true,
      output: `Found ${items.length} diagnostic(s):\n${lines.join('\n')}`,
      metadata: { diagnostics: items, count: items.length },
    };
  },
};

export const findReferencesTool: ToolDefinition = {
  id: 'find_references',
  description:
    'Find all cross-file TypeScript/JavaScript references to a symbol by (file, line, col) or symbol name. Strictly read-only.',
  parameters: [
    {
      name: 'file',
      type: 'string',
      description: 'Relative or absolute path to the file containing the symbol (optional if symbol is provided).',
      required: false,
    },
    {
      name: 'line',
      type: 'number',
      description: '1-based line number of the symbol.',
      required: false,
    },
    {
      name: 'col',
      type: 'number',
      description: '1-based column number of the symbol (default 1).',
      required: false,
    },
    {
      name: 'symbol',
      type: 'string',
      description: 'Identifier name to locate if (line, col) is not specified.',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawFile = typeof args.file === 'string' ? args.file.trim() : undefined;
    const proj = createProjectLanguageService(ctx.cwd, rawFile);
    if (!proj) {
      return {
        success: false,
        output: 'TypeScript compiler API is unavailable in this environment.',
        error: 'TypeScriptUnavailable',
      };
    }

    const pos = resolveTargetPosition(args, ctx, proj);
    if (!pos.ok) {
      return { success: false, output: pos.output, error: pos.error };
    }

    const refGroups = proj.service.findReferences(pos.filePath, pos.offset) ?? [];
    const locations: SymbolLocationItem[] = [];
    const seen = new Set<string>();
    const refFileCache = new Map<string, string | null>();
    const readCachedRef = (fileName: string): string | null => {
      if (refFileCache.has(fileName)) return refFileCache.get(fileName) ?? null;
      try {
        const text = fs.readFileSync(fileName, 'utf-8');
        refFileCache.set(fileName, text);
        return text;
      } catch {
        refFileCache.set(fileName, null);
        return null;
      }
    };

    for (const group of refGroups) {
      for (const ref of group.references) {
        if (!isPathAllowed(ref.fileName, ctx, 'read')) continue;
        const key = `${ref.fileName}:${ref.textSpan.start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const content = readCachedRef(ref.fileName);
        if (content === null) continue;
        const { line, col, preview } = offsetToLineCol(content, ref.textSpan.start);
        locations.push({
          file: path.relative(ctx.cwd, ref.fileName) || ref.fileName,
          line,
          col,
          isDefinition: Boolean(ref.isDefinition),
          preview,
        });
      }
    }

    if (locations.length === 0) {
      return {
        success: true,
        output: 'No references found.',
        metadata: { references: [], count: 0 },
      };
    }

    const lines = locations.map(
      (l) => `- ${l.file}:${l.line}:${l.col}${l.isDefinition ? ' (def)' : ''} — ${l.preview}`,
    );
    return {
      success: true,
      output: `Found ${locations.length} reference(s):\n${lines.join('\n')}`,
      metadata: { references: locations, count: locations.length },
    };
  },
};

export const goToDefinitionTool: ToolDefinition = {
  id: 'go_to_definition',
  description:
    'Resolve the exact definition location(s) of a TypeScript/JavaScript symbol across imports and re-exports. Strictly read-only.',
  parameters: [
    {
      name: 'file',
      type: 'string',
      description: 'Relative or absolute path to the file containing the symbol usage.',
      required: true,
    },
    {
      name: 'line',
      type: 'number',
      description: '1-based line number of the symbol.',
      required: false,
    },
    {
      name: 'col',
      type: 'number',
      description: '1-based column number of the symbol (default 1).',
      required: false,
    },
    {
      name: 'symbol',
      type: 'string',
      description: 'Identifier name to locate inside `file` if (line, col) is omitted.',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawFile = typeof args.file === 'string' ? args.file.trim() : undefined;
    const proj = createProjectLanguageService(ctx.cwd, rawFile);
    if (!proj) {
      return {
        success: false,
        output: 'TypeScript compiler API is unavailable in this environment.',
        error: 'TypeScriptUnavailable',
      };
    }

    const pos = resolveTargetPosition(args, ctx, proj);
    if (!pos.ok) {
      return { success: false, output: pos.output, error: pos.error };
    }

    const defs = proj.service.getDefinitionAtPosition(pos.filePath, pos.offset) ?? [];
    const locations: SymbolLocationItem[] = [];
    const defFileCache = new Map<string, string | null>();
    const readCachedDef = (fileName: string): string | null => {
      if (defFileCache.has(fileName)) return defFileCache.get(fileName) ?? null;
      try {
        const text = fs.readFileSync(fileName, 'utf-8');
        defFileCache.set(fileName, text);
        return text;
      } catch {
        defFileCache.set(fileName, null);
        return null;
      }
    };

    for (const def of defs) {
      if (!isPathAllowed(def.fileName, ctx, 'read')) continue;
      const content = readCachedDef(def.fileName);
      if (content === null) continue;
      const { line, col, preview } = offsetToLineCol(content, def.textSpan.start);
      locations.push({
        file: path.relative(ctx.cwd, def.fileName) || def.fileName,
        line,
        col,
        isDefinition: true,
        preview,
      });
    }

    if (locations.length === 0) {
      return {
        success: true,
        output: 'No definition found within allowed workspace paths.',
        metadata: { definitions: [], count: 0 },
      };
    }

    const lines = locations.map((l) => `- ${l.file}:${l.line}:${l.col} — ${l.preview}`);
    return {
      success: true,
      output: `Found ${locations.length} definition(s):\n${lines.join('\n')}`,
      metadata: { definitions: locations, count: locations.length },
    };
  },
};

export const codeIntelligenceTools: ToolDefinition[] = [
  getDiagnosticsTool,
  findReferencesTool,
  goToDefinitionTool,
];
