/**
 * ICM Architect Tools — safe workspace inspection, script installation,
 * validation (`links.py`, `index.py`, `quotes.py`), and offline graph loading
 * for RinDig/icm-architect workspaces.
 *
 * Respects Vibe's path jail, canonical realpath checks, abort signal, and
 * Tool Runner isolation (`auto` / `required` / `off`).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import type {
  IcmWorkspaceStatus,
  IcmGraphNode,
  IcmGraphEdge,
  IcmGraphData,
  IcmReadFileIpcResult,
} from '../icm-types';
import { isPathWithinRoot, resolveBundledSkillsDir } from '../bundled-skills-loader';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import { writeFileTool } from './write';
import { bashTool } from './bash';
import { runUnifiedCommand } from '../../sandbox/unified-bash-runner';
import {
  buildIcmStageSummaries,
  discoverIcmTemplates,
  inspectKeepOutStatus,
  instantiateIcmTemplate,
  lintIcmWorkspace,
  parseIcmStageContract,
  runIcmStageCheck,
} from '../icm-stage-runner';

export type { IcmWorkspaceStatus, IcmGraphNode, IcmGraphEdge, IcmGraphData, IcmReadFileIpcResult };

const ICM_SCRIPT_NAMES = ['links.py', 'viz.py', 'index.py', 'quotes.py'] as const;
const MAX_EXEC_OUTPUT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GRAPH_FILE_READ_BYTES = 5 * 1024 * 1024;

function getBundledIcmScriptsDir(): string | null {
  const bundled = resolveBundledSkillsDir();
  if (!bundled) return null;
  const scriptsDir = path.join(bundled, 'icm-architect', 'scripts');
  try {
    if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
      return scriptsDir;
    }
  } catch {
    // ignore
  }
  return null;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function resolveTargetDir(rawDir: unknown, cwd: string): string {
  const requested = typeof rawDir === 'string' && rawDir.trim() ? rawDir.trim() : '.';
  return path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(cwd, requested);
}

/**
 * Validate that a destination file path (and its existing parent directory)
 * resides strictly within `realWorkspace` and does not traverse or overwrite
 * a symlink. Returns the canonical parent directory path on success.
 */
function ensureContainedOutputPath(
  targetFile: string,
  realWorkspace: string,
): { ok: true; realParent: string; canonicalTarget: string } | { ok: false; error: string } {
  const resolvedTarget = path.resolve(targetFile);
  if (!isPathWithinRoot(resolvedTarget, realWorkspace)) {
    return { ok: false, error: `Refusing output path outside workspace: ${targetFile}` };
  }

  const parentDir = path.dirname(resolvedTarget);
  // Check existing path components between realWorkspace and parentDir for symlink escapes
  const relParent = path.relative(realWorkspace, parentDir);
  if (relParent.startsWith('..') || path.isAbsolute(relParent)) {
    return { ok: false, error: `Refusing output parent outside workspace: ${parentDir}` };
  }

  let cursor = realWorkspace;
  for (const seg of relParent.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    try {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        return { ok: false, error: `Refusing to write through symlinked directory: ${cursor}` };
      }
      if (!lstat.isDirectory()) {
        return { ok: false, error: `Expected directory at ${cursor}` };
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      return { ok: false, error: `Cannot inspect output directory ${cursor}` };
    }
  }

  // If destination file already exists, reject symlinks or anything outside workspace
  try {
    const lstat = fs.lstatSync(resolvedTarget);
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: `Refusing to write to symlink destination: ${resolvedTarget}` };
    }
    if (!lstat.isFile()) {
      return { ok: false, error: `Refusing to write to non-regular destination: ${resolvedTarget}` };
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, error: `Cannot inspect output path ${resolvedTarget}` };
    }
  }

  fs.mkdirSync(parentDir, { recursive: true });
  let realParent: string;
  try {
    realParent = fs.realpathSync(parentDir);
  } catch {
    return { ok: false, error: `Failed to resolve output directory: ${parentDir}` };
  }
  if (!isPathWithinRoot(realParent, realWorkspace)) {
    return { ok: false, error: `Output directory escapes workspace root: ${parentDir}` };
  }

  const canonicalTarget = path.join(realParent, path.basename(resolvedTarget));
  if (!isPathWithinRoot(canonicalTarget, realWorkspace)) {
    return { ok: false, error: `Output path escapes workspace root: ${canonicalTarget}` };
  }

  return { ok: true, realParent, canonicalTarget };
}

async function runPythonScriptLocal(
  scriptPath: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  audit?: { toolId?: string; sessionId?: string; agentId?: string },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const res = await runUnifiedCommand('python3', [scriptPath, ...args], {
    toolId: audit?.toolId ?? 'icm_validate',
    cwd,
    sessionId: audit?.sessionId,
    agentId: audit?.agentId,
    allowNetwork: false,
    readOnlyGrantedPaths: [path.dirname(scriptPath)],
    env: { PYTHONUTF8: '1' },
    timeoutMs,
    maxBuffer: MAX_EXEC_OUTPUT,
    signal,
  });
  if (res.aborted) {
    return { stdout: res.stdout, stderr: res.stderr || 'Aborted', exitCode: 1 };
  }
  if (res.timedOut) {
    return { stdout: res.stdout, stderr: res.stderr || `Timed out after ${timeoutMs}ms`, exitCode: 124 };
  }
  if (res.error) {
    return { stdout: res.stdout, stderr: res.stderr || res.error.message, exitCode: 1 };
  }
  return {
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode ?? 1,
  };
}

/**
 * Inspect a workspace directory for ICM Architect structure without modifying anything.
 */
export function inspectIcmWorkspace(cwd: string): IcmWorkspaceStatus {
  const empty: IcmWorkspaceStatus = {
    cwd,
    isIcmWorkspace: false,
    hasAgentsMd: false,
    hasContextMd: false,
    hasToolsDir: false,
    hasTemplatesDir: false,
    installedScripts: [],
    stageContextFiles: [],
    graphPath: null,
  };
  if (!cwd) return empty;

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(realCwd).isDirectory()) return empty;
  } catch {
    return empty;
  }

  const hasFile = (rel: string): boolean => {
    try {
      const p = path.join(realCwd, rel);
      if (!fs.existsSync(p)) return false;
      const real = fs.realpathSync(p);
      return isPathWithinRoot(real, realCwd) && fs.statSync(real).isFile();
    } catch {
      return false;
    }
  };

  const hasDir = (rel: string): boolean => {
    try {
      const p = path.join(realCwd, rel);
      if (!fs.existsSync(p)) return false;
      const real = fs.realpathSync(p);
      return isPathWithinRoot(real, realCwd) && fs.statSync(real).isDirectory();
    } catch {
      return false;
    }
  };

  const hasAgentsMd = hasFile('AGENTS.md');
  const hasContextMd = hasFile('CONTEXT.md');
  const hasToolsDir = hasDir('_tools');
  const hasTemplatesDir = hasDir('_templates');

  const installedScripts: string[] = [];
  if (hasToolsDir) {
    for (const s of ICM_SCRIPT_NAMES) {
      if (hasFile(path.join('_tools', s))) {
        installedScripts.push(s);
      }
    }
  }

  // Shallow scan (depth <= 2) for stage CONTEXT.md files
  const stageContextFiles: string[] = [];
  const scanStages = (dir: string, depth: number): void => {
    if (depth > 2 || stageContextFiles.length >= 60) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') {
        continue;
      }
      const full = path.join(dir, entry.name);
      try {
        const real = fs.realpathSync(full);
        if (!isPathWithinRoot(real, realCwd)) continue;
        const stat = fs.statSync(real);
        if (stat.isDirectory()) {
          const ctxFile = path.join(real, 'CONTEXT.md');
          if (fs.existsSync(ctxFile) && fs.statSync(ctxFile).isFile()) {
            stageContextFiles.push(path.relative(realCwd, ctxFile).split(path.sep).join('/'));
          }
          scanStages(real, depth + 1);
        }
      } catch {
        // ignore
      }
    }
  };
  scanStages(realCwd, 0);
  stageContextFiles.sort();

  const graphCandidates = [
    path.join('.vibe', 'icm-graph.jsonl'),
    'graph.jsonl',
    path.join('_meta', 'graph.jsonl'),
  ];
  let graphPath: string | null = null;
  for (const cand of graphCandidates) {
    if (hasFile(cand)) {
      graphPath = cand;
      break;
    }
  }

  const isIcmWorkspace = (hasAgentsMd && hasContextMd) || stageContextFiles.length > 0 || installedScripts.length > 0;
  const keepOutStatus = inspectKeepOutStatus(realCwd);
  const stages = buildIcmStageSummaries(realCwd, stageContextFiles);
  const lintWarnings = isIcmWorkspace ? lintIcmWorkspace(realCwd, stages) : [];
  const templates = hasTemplatesDir ? discoverIcmTemplates(realCwd) : [];

  return {
    cwd: realCwd,
    isIcmWorkspace,
    hasAgentsMd,
    hasContextMd,
    hasToolsDir,
    hasTemplatesDir,
    installedScripts,
    stageContextFiles,
    graphPath,
    hasKeepOutFile: keepOutStatus.hasKeepOutFile,
    keepOutTermCount: keepOutStatus.keepOutTermCount,
    stages,
    lintWarnings,
    templates,
  };
}

function classifyIcmLayer(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/');
  if (norm === 'AGENTS.md' || norm === 'CLAUDE.md') return 'L0';
  if (norm === 'CONTEXT.md') return 'L1';
  if (norm.endsWith('/CONTEXT.md')) return 'L2';
  if (norm.includes('/references/') || norm.startsWith('_shared/') || norm.startsWith('_templates/') || norm.startsWith('_tools/')) return 'L3';
  if (norm.includes('/output/') || norm.startsWith('output/')) return 'L4';
  return 'file';
}

/**
 * Parse a `graph.jsonl` produced by `icm-architect/scripts/links.py --graph`
 * (`{"root": ...}`, `{"node": rel, "type": ..., "title": ...}`, `{"edge": [a, b]}`)
 * into an offline-renderable node/edge structure.
 */
export function parseIcmGraphJsonl(
  raw: string,
  sourceFile: string,
  brokenLinks: string[] = [],
  summary = '',
  cwd = '',
): IcmGraphData {
  const nodeMap = new Map<string, IcmGraphNode>();
  const links: IcmGraphEdge[] = [];
  let brokenCount = brokenLinks.length;

  const ensureNode = (
    id: string,
    opts?: { label?: string; kind?: string; description?: string; broken?: boolean },
  ): void => {
    const existing = nodeMap.get(id);
    if (!existing) {
      nodeMap.set(id, {
        id,
        label: opts?.label?.trim() || path.basename(id) || id,
        kind: opts?.kind?.trim() || 'file',
        layer: classifyIcmLayer(id),
        description: opts?.description?.trim() || undefined,
        broken: opts?.broken || undefined,
      });
    } else {
      if (opts?.label?.trim()) existing.label = opts.label.trim();
      if (opts?.kind?.trim()) existing.kind = opts.kind.trim();
      if (opts?.description?.trim()) existing.description = opts.description.trim();
      if (opts?.broken) existing.broken = true;
    }
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      if (typeof rec.node === 'string') {
        ensureNode(rec.node, {
          label: typeof rec.title === 'string' ? rec.title : undefined,
          kind: typeof rec.type === 'string' && rec.type ? rec.type : 'file',
          description: typeof rec.description === 'string' ? rec.description : undefined,
        });
      } else if (Array.isArray(rec.edge) && rec.edge.length >= 2) {
        const source = String(rec.edge[0] ?? '');
        const target = String(rec.edge[1] ?? '');
        if (!source || !target) continue;
        ensureNode(source);
        ensureNode(target);
        links.push({ source, target, kind: 'link' });
      } else if (typeof rec.from === 'string' && typeof rec.to === 'string') {
        const broken = rec.broken === true || rec.ok === false;
        if (broken) brokenCount++;
        ensureNode(rec.from);
        ensureNode(rec.to, { broken });
        links.push({ source: rec.from, target: rec.to, kind: String(rec.kind ?? 'link'), broken: broken || undefined });
      }
    } catch {
      // Skip malformed line
    }
  }

  return {
    cwd,
    nodes: Array.from(nodeMap.values()),
    links,
    brokenCount,
    brokenLinks,
    summary,
    sourceFile,
  };
}

/**
 * Validate that a generated JSONL payload is a complete, non-truncated graph
 * produced by `links.py --graph`:
 *   - First non-empty line is `{"root": ...}`
 *   - Last non-empty line is `{"complete": true, "nodes": N, "edges": M}`
 *   - Observed `node` and `edge` record counts match the producer's completion marker
 */
function isCompleteGraphJsonl(raw: string): boolean {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  try {
    const first = JSON.parse(lines[0]) as Record<string, unknown>;
    if (!first || typeof first !== 'object' || typeof first.root !== 'string') {
      return false;
    }
    let nodeCount = 0;
    let edgeCount = 0;
    for (let i = 1; i < lines.length - 1; i++) {
      const rec = JSON.parse(lines[i]) as Record<string, unknown>;
      if (!rec || typeof rec !== 'object') return false;
      if (typeof rec.node === 'string') nodeCount++;
      else if (Array.isArray(rec.edge) && rec.edge.length >= 2) edgeCount++;
    }
    const last = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
    if (
      !last ||
      typeof last !== 'object' ||
      last.complete !== true ||
      typeof last.nodes !== 'number' ||
      typeof last.edges !== 'number'
    ) {
      return false;
    }
    return last.nodes === nodeCount && last.edges === edgeCount;
  } catch {
    return false;
  }
}

/**
 * Read a node file referenced by an ICM graph after validating that `relPath`
 * resolves strictly inside the graph's canonical workspace root (`graphCwd`).
 */
export function readIcmGraphFile(graphCwd: string, relPath: string): IcmReadFileIpcResult {
  if (!graphCwd || typeof graphCwd !== 'string') {
    return { success: false, error: 'Missing graph workspace root.' };
  }
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0') || path.isAbsolute(relPath)) {
    return { success: false, error: 'Invalid graph node file path.' };
  }
  const normalizedSegments = relPath.replace(/\\/g, '/').split('/');
  if (normalizedSegments.some((seg) => seg === '..')) {
    return { success: false, error: 'Path traversal is not permitted when opening graph nodes.' };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(graphCwd));
    if (!fs.statSync(realRoot).isDirectory()) {
      return { success: false, error: 'Graph workspace root is not a directory.' };
    }
  } catch {
    return { success: false, error: 'Graph workspace root does not exist.' };
  }

  const candidate = path.resolve(realRoot, relPath);
  let realTarget: string;
  let stat: fs.Stats;
  try {
    realTarget = fs.realpathSync(candidate);
    stat = fs.statSync(realTarget);
  } catch {
    return { success: false, error: `File not found in workspace: ${relPath}` };
  }

  if (!isPathWithinRoot(realTarget, realRoot)) {
    return { success: false, error: `Refusing to open file outside graph workspace: ${relPath}` };
  }
  if (!stat.isFile()) {
    return { success: false, error: `Target is not a regular file: ${relPath}` };
  }
  if (stat.size > MAX_GRAPH_FILE_READ_BYTES) {
    return { success: false, error: `File exceeds ${MAX_GRAPH_FILE_READ_BYTES} byte preview limit.` };
  }

  try {
    const buf = fs.readFileSync(realTarget);
    const sampleLen = Math.min(buf.length, 8192);
    let isBinary = false;
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        isBinary = true;
        break;
      }
    }
    return {
      success: true,
      filePath: realTarget,
      content: isBinary ? buf.subarray(0, 4096).toString('hex') : buf.toString('utf-8'),
      isBinary,
      fileSize: stat.size,
    };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Generate (or refresh) `.vibe/icm-graph.jsonl` using bundled `links.py --graph`
 * and return the parsed graph data for offline rendering inside Vibe.
 *
 * Security & reliability invariants:
 * - Enforces Tool Runner isolation policy (`auto` / `required` / `off`) identical
 *   to the agent validation path (`icm_validate`).
 * - Validates canonical workspace containment and rejects symlinked `.vibe/` or
 *   symlinked output targets before launching `links.py`.
 * - Writes to a unique per-attempt temporary file so a failed refresh can never
 *   return stale data from an older `.vibe/icm-graph.jsonl`, and validates complete
 *   JSONL structure before accepting (preserving valid nonzero exits when broken
 *   links are reported alongside a complete fresh graph).
 */
export async function buildAndLoadIcmGraph(cwd: string): Promise<{ ok: true; graph: IcmGraphData } | { ok: false; error: string }> {
  if (!cwd) return { ok: false, error: 'No active workspace directory.' };
  const scriptsDir = getBundledIcmScriptsDir();
  if (!scriptsDir) return { ok: false, error: 'Bundled icm-architect scripts directory not found.' };

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(realCwd).isDirectory()) {
      return { ok: false, error: `Workspace path is not a directory: ${cwd}` };
    }
  } catch {
    return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
  }

  // Enforce the same Tool Runner isolation policy as the agent validation path
  const runnerMode = permissionStore.getRunnerMode();
  const route = await toolRunnerClient.route('bash', runnerMode);
  if (typeof route === 'string') {
    return {
      ok: false,
      error: `Tool runner (${runnerMode}) refused ICM graph generation: ${route}`,
    };
  }

  const finalGraphFile = path.join(realCwd, '.vibe', 'icm-graph.jsonl');
  const finalCheck = ensureContainedOutputPath(finalGraphFile, realCwd);
  if (!finalCheck.ok) {
    return { ok: false, error: finalCheck.error };
  }

  const tempGraphFile = path.join(finalCheck.realParent, `icm-graph.${crypto.randomUUID()}.jsonl`);
  const tempCheck = ensureContainedOutputPath(tempGraphFile, realCwd);
  if (!tempCheck.ok) {
    return { ok: false, error: tempCheck.error };
  }

  const linksScript = path.join(scriptsDir, 'links.py');
  let stdout = '';
  let stderr = '';

  try {
    if (route === true) {
      const cmd = [
        'python3',
        shellQuote(linksScript),
        '--graph',
        shellQuote(tempCheck.canonicalTarget),
        shellQuote(realCwd),
      ].join(' ');
      const runnerCtx: ToolContext = {
        sessionId: 'icm-graph-ipc',
        messageId: `icm-graph-${Date.now()}`,
        agentId: 'sisyphus',
        abort: new AbortController().signal,
        cwd: realCwd,
      };
      const runnerRes = await toolRunnerClient.execute(bashTool, { command: cmd }, runnerCtx);
      stdout = runnerRes.output ?? '';
      stderr = runnerRes.error ?? '';
    } else {
      const res = await runPythonScriptLocal(
        linksScript,
        ['--graph', tempCheck.canonicalTarget, realCwd],
        realCwd,
      );
      stdout = res.stdout;
      stderr = res.stderr;
    }

    // Verify this exact attempt created a fresh, non-symlink regular file within realCwd
    let tempStat: fs.Stats;
    try {
      const lstat = fs.lstatSync(tempCheck.canonicalTarget);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { ok: false, error: 'Refusing unexpected non-regular or symlinked graph output.' };
      }
      const realProduced = fs.realpathSync(tempCheck.canonicalTarget);
      if (!isPathWithinRoot(realProduced, realCwd)) {
        return { ok: false, error: 'Generated graph file resolved outside workspace root.' };
      }
      tempStat = fs.statSync(realProduced);
    } catch {
      return {
        ok: false,
        error: stderr || stdout || 'links.py failed without producing fresh graph output.',
      };
    }

    if (tempStat.size === 0) {
      return {
        ok: false,
        error: stderr || stdout || 'links.py produced an empty graph file.',
      };
    }

    const raw = fs.readFileSync(tempCheck.canonicalTarget, 'utf-8');
    if (!isCompleteGraphJsonl(raw)) {
      return {
        ok: false,
        error: stderr || 'links.py produced incomplete or malformed graph JSONL output.',
      };
    }

    // Best-effort atomic refresh of the cached `.vibe/icm-graph.jsonl` after re-checking destination
    try {
      const postCheck = ensureContainedOutputPath(finalGraphFile, realCwd);
      if (postCheck.ok) {
        fs.renameSync(tempCheck.canonicalTarget, postCheck.canonicalTarget);
      }
    } catch {
      // Non-fatal: we already hold the validated fresh graph in `raw`
    }

    const outLines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const summary = outLines.length > 0 ? outLines[outLines.length - 1] : '';
    const brokenLinks = outLines.length > 1 ? outLines.slice(0, -1) : [];

    return {
      ok: true,
      graph: parseIcmGraphJsonl(raw, '.vibe/icm-graph.jsonl', brokenLinks, summary, realCwd),
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      if (fs.existsSync(tempCheck.canonicalTarget)) {
        fs.rmSync(tempCheck.canonicalTarget, { force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

export const icmInstallToolsTool: ToolDefinition = {
  id: 'icm_install_tools',
  description:
    'Install the stdlib Python ICM Architect helper scripts (links.py, viz.py, index.py, quotes.py) into <targetDir>/_tools/ inside the workspace.',
  parameters: [
    {
      name: 'directory',
      type: 'string',
      description: 'Target workspace subdirectory (defaults to current working directory).',
      required: false,
    },
    {
      name: 'overwrite',
      type: 'boolean',
      description: 'Overwrite existing scripts in _tools/ (default: false).',
      required: false,
      default: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const scriptsDir = getBundledIcmScriptsDir();
    if (!scriptsDir) {
      return {
        success: false,
        output: 'Bundled icm-architect scripts are not available.',
        error: 'Missing bundled icm-architect scripts',
      };
    }

    const targetDir = resolveTargetDir(args.directory, ctx.cwd);
    const overwrite = args.overwrite === true;

    const toolsDir = path.join(targetDir, '_tools');
    if (!isPathAllowed(toolsDir, ctx, 'write')) {
      return {
        success: false,
        output: pathDeniedMessage(toolsDir, ctx, 'directory'),
        error: 'Path outside workspace jail',
      };
    }

    const mode = permissionStore.getRunnerMode();
    const route = await toolRunnerClient.route('write_file', mode);
    if (typeof route === 'string') {
      return {
        success: false,
        output: `Tool runner (${mode}) refused icm_install_tools: ${route}`,
        error: route,
      };
    }

    const written: string[] = [];
    const skipped: string[] = [];

    if (route === true) {
      for (const script of ICM_SCRIPT_NAMES) {
        const src = path.join(scriptsDir, script);
        const dest = path.join(toolsDir, script);
        if (!overwrite && fs.existsSync(dest)) {
          skipped.push(script);
          continue;
        }
        const content = fs.readFileSync(src, 'utf-8');
        const res = await toolRunnerClient.execute(writeFileTool, { path: dest, content }, ctx);
        if (res.error || res.success === false) {
          return {
            success: false,
            output: `Failed installing ${script} via tool runner: ${res.output || res.error}`,
            error: res.error ?? res.output,
          };
        }
        written.push(script);
      }
    } else {
      fs.mkdirSync(toolsDir, { recursive: true });
      const realToolsDir = fs.realpathSync(toolsDir);
      const realTargetDir = fs.realpathSync(targetDir);
      if (!isPathWithinRoot(realToolsDir, realTargetDir)) {
        return {
          success: false,
          output: `Refusing to write to _tools/ symlink escaping ${targetDir}`,
          error: 'Symlink escape detected',
        };
      }

      for (const script of ICM_SCRIPT_NAMES) {
        const src = path.join(scriptsDir, script);
        const dest = path.join(realToolsDir, script);
        if (!overwrite && fs.existsSync(dest)) {
          skipped.push(script);
          continue;
        }
        // Reject existing symlink pointing outside toolsDir
        try {
          const lstat = fs.lstatSync(dest);
          if (lstat.isSymbolicLink()) {
            return {
              success: false,
              output: `Refusing to overwrite symlink at ${dest}`,
              error: 'Refusing symlink overwrite',
            };
          }
        } catch {
          // File does not exist yet
        }
        fs.copyFileSync(src, dest);
        fs.chmodSync(dest, 0o755);
        written.push(script);
      }
    }

    const summary = [
      `ICM tools target: ${toolsDir}`,
      written.length > 0 ? `Installed: ${written.join(', ')}` : 'Installed: (none)',
      skipped.length > 0 ? `Skipped (already present, pass overwrite=true to update): ${skipped.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      success: true,
      output: summary,
      metadata: { toolsDir, written, skipped },
    };
  },
};

export const icmValidateTool: ToolDefinition = {
  id: 'icm_validate',
  description:
    'Run an ICM Architect stdlib Python validator/generator on a workspace directory: "links" (check links & contracts), "graph" (emit .vibe/icm-graph.jsonl), "index" (rebuild _index.md files), or "quotes" (verify verbatim quotes & _meta/keep-out.txt).',
  parameters: [
    {
      name: 'mode',
      type: 'string',
      description: 'Operation: "links", "graph", "index", or "quotes".',
      required: true,
    },
    {
      name: 'directory',
      type: 'string',
      description: 'Target ICM workspace directory (defaults to current working directory).',
      required: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const op = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
    if (!['links', 'graph', 'index', 'quotes'].includes(op)) {
      return {
        success: false,
        output: `Invalid mode "${op}". Expected one of: links, graph, index, quotes.`,
        error: 'Invalid mode',
      };
    }

    const scriptsDir = getBundledIcmScriptsDir();
    if (!scriptsDir) {
      return {
        success: false,
        output: 'Bundled icm-architect scripts are not available.',
        error: 'Missing bundled icm-architect scripts',
      };
    }

    const targetDir = resolveTargetDir(args.directory, ctx.cwd);
    const access = op === 'links' || op === 'quotes' ? 'read' : 'write';
    if (!isPathAllowed(targetDir, ctx, access)) {
      return {
        success: false,
        output: pathDeniedMessage(targetDir, ctx, 'directory'),
        error: 'Path outside workspace jail',
      };
    }

    let realTargetDir: string;
    try {
      realTargetDir = fs.realpathSync(targetDir);
    } catch {
      return {
        success: false,
        output: `Target directory does not exist: ${targetDir}`,
        error: 'Target directory not found',
      };
    }

    const scriptFile =
      op === 'links' || op === 'graph'
        ? path.join(scriptsDir, 'links.py')
        : op === 'index'
          ? path.join(scriptsDir, 'index.py')
          : path.join(scriptsDir, 'quotes.py');

    let graphOutput = path.join(realTargetDir, '.vibe', 'icm-graph.jsonl');
    if (op === 'graph') {
      const check = ensureContainedOutputPath(graphOutput, realTargetDir);
      if (!check.ok) {
        return {
          success: false,
          output: check.error,
          error: check.error,
        };
      }
      graphOutput = check.canonicalTarget;
    }

    const scriptArgs = op === 'graph' ? ['--graph', graphOutput, realTargetDir] : [realTargetDir];

    const runnerMode = permissionStore.getRunnerMode();
    const route = await toolRunnerClient.route('bash', runnerMode);
    if (typeof route === 'string') {
      return {
        success: false,
        output: `Tool runner (${runnerMode}) refused icm_validate: ${route}`,
        error: route,
      };
    }

    if (route === true) {
      const cmdParts = [
        'python3',
        shellQuote(scriptFile),
        ...scriptArgs.map(shellQuote),
      ];
      return toolRunnerClient.execute(bashTool, { command: cmdParts.join(' ') }, ctx);
    }

    const res = await runPythonScriptLocal(
      scriptFile,
      scriptArgs,
      realTargetDir,
      ctx.abort,
      DEFAULT_TIMEOUT_MS,
      { toolId: 'icm_validate', sessionId: ctx.sessionId, agentId: ctx.agentId },
    );
    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');

    return {
      success: res.exitCode === 0,
      output: combined || (res.exitCode === 0 ? `icm_validate (${op}) passed with no issues.` : `icm_validate (${op}) exited with code ${res.exitCode}.`),
      error: res.exitCode === 0 ? undefined : `Exited with code ${res.exitCode}`,
      metadata: op === 'graph' ? { graphPath: graphOutput, exitCode: res.exitCode } : { exitCode: res.exitCode },
    };
  },
};

export const icmStageCheckTool: ToolDefinition = {
  id: 'icm_stage_check',
  description:
    'Run an ICM stage Stop-and-Check gate: scans stage outputs against _meta/keep-out.txt, executes any declared script check offline, and writes check.md ("pass" or "fail: <why>"). Cannot self-approve human checkpoints.',
  parameters: [
    {
      name: 'stage_context',
      type: 'string',
      description: 'Relative path to the stage CONTEXT.md file (e.g. "01_research/CONTEXT.md").',
      required: true,
    },
    {
      name: 'mode',
      type: 'string',
      description: 'Check mode: "auto" (run script check + keep-out guard), "fail" (record fail: <reason>), or "pass" (allowed only for non-human model checks). Defaults to "auto".',
      required: false,
    },
    {
      name: 'reason',
      type: 'string',
      description: 'Optional concise note or failure reason recorded on line 1 of check.md.',
      required: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const stageContext = typeof args.stage_context === 'string' ? args.stage_context.trim() : '';
    if (!stageContext) {
      return { success: false, output: 'Missing required parameter: stage_context', error: 'Missing stage_context' };
    }
    const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'auto';
    if (!['auto', 'pass', 'fail'].includes(rawMode)) {
      return { success: false, output: `Invalid mode "${rawMode}". Expected "auto", "pass", or "fail".`, error: 'Invalid mode' };
    }
    const mode = rawMode as 'auto' | 'pass' | 'fail';

    const targetAbs = path.resolve(ctx.cwd, stageContext);
    if (!isPathAllowed(targetAbs, ctx, 'write')) {
      return { success: false, output: pathDeniedMessage(stageContext, ctx, 'path'), error: 'Path outside workspace jail' };
    }

    // Agents may ONLY record explicit "pass" for model checks — never for human OR script stages!
    if (mode === 'pass') {
      const contract = parseIcmStageContract(ctx.cwd, stageContext);
      if (!contract) {
        return {
          success: false,
          output: `Refused: stage contract not found or outside workspace: ${stageContext}`,
          error: 'Stage contract not found',
        };
      }
      if (contract.checkKind !== 'model') {
        const guidance =
          contract.checkKind === 'script'
            ? `Run icm_stage_check(stage_context="${contract.contextFile}", mode="auto") to execute the declared script check instead.`
            : 'Pause and let the user review the output and approve in Workflows -> ICM Architect.';
        return {
          success: false,
          output: `Refused: stage "${contract.stageDir}" uses a ${contract.checkKind} check (${contract.checkSummary}). Agents cannot record an explicit "pass" for ${contract.checkKind} stages. ${guidance}`,
          error: `${contract.checkKind} checkpoint cannot be self-approved`,
        };
      }
    }

    const res = await runIcmStageCheck({
      cwd: ctx.cwd,
      contextRelPath: stageContext,
      mode,
      reason: typeof args.reason === 'string' ? args.reason : undefined,
      signal: ctx.abort,
    });

    return {
      success: res.success,
      output: res.output || res.reason,
      error: res.error,
      metadata: {
        status: res.status,
        checkFile: res.checkFile,
        keepOutViolations: res.keepOutViolations,
      },
    };
  },
};

export const icmInstantiateTemplateTool: ToolDefinition = {
  id: 'icm_instantiate_template',
  description:
    'Deterministically instantiate a file or folder scaffold by copying from _templates/ into a new workspace path (never overwrites existing files; optionally expands {{name}} and {{date}}).',
  parameters: [
    {
      name: 'template_name',
      type: 'string',
      description: 'Template filename or folder name inside _templates/ (e.g. "stage-CONTEXT.md" or "pilot-run").',
      required: true,
    },
    {
      name: 'destination',
      type: 'string',
      description: 'Target relative path in the workspace (must not already exist).',
      required: true,
    },
    {
      name: 'instance_name',
      type: 'string',
      description: 'Optional display name substituted for {{name}} placeholders.',
      required: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const templateName = typeof args.template_name === 'string' ? args.template_name.trim() : '';
    const destination = typeof args.destination === 'string' ? args.destination.trim() : '';
    const instanceName = typeof args.instance_name === 'string' ? args.instance_name.trim() : undefined;
    if (!templateName || !destination) {
      return {
        success: false,
        output: 'Missing required parameters: template_name and destination.',
        error: 'Missing parameters',
      };
    }

    const srcAbs = path.resolve(ctx.cwd, '_templates', templateName);
    if (!isPathAllowed(srcAbs, ctx, 'read')) {
      return { success: false, output: pathDeniedMessage(`_templates/${templateName}`, ctx, 'path'), error: 'Source path outside workspace jail' };
    }

    const destAbs = path.resolve(ctx.cwd, destination);
    if (!isPathAllowed(destAbs, ctx, 'write')) {
      return { success: false, output: pathDeniedMessage(destination, ctx, 'path'), error: 'Path outside workspace jail' };
    }

    const res = instantiateIcmTemplate({
      cwd: ctx.cwd,
      templateName,
      destinationRelPath: destination,
      instanceName,
    });
    if (!res.ok) {
      return { success: false, output: res.error, error: res.error };
    }
    return {
      success: true,
      output: `Instantiated _templates/${templateName} -> ${destination} (${res.createdPaths.length} file${res.createdPaths.length === 1 ? '' : 's'} created: ${res.createdPaths.slice(0, 10).join(', ')}).`,
      metadata: { createdPaths: res.createdPaths, primaryFile: res.primaryFile },
    };
  },
};

export const icmTools: ToolDefinition[] = [
  icmInstallToolsTool,
  icmValidateTool,
  icmStageCheckTool,
  icmInstantiateTemplateTool,
];

