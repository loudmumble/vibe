/**
 * ICM Architect Tools — safe workspace inspection, script installation,
 * validation (`links.py`, `index.py`, `quotes.py`), and offline graph loading
 * for RinDig/icm-architect workspaces.
 *
 * Respects Vibe's path jail, canonical realpath checks, abort signal, and
 * Tool Runner isolation (`auto` / `required` / `off`).
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { isPathWithinRoot, resolveBundledSkillsDir } from '../bundled-skills-loader';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import { writeFileTool } from './write';
import { bashTool } from './bash';

const ICM_SCRIPT_NAMES = ['links.py', 'viz.py', 'index.py', 'quotes.py'] as const;
const MAX_EXEC_OUTPUT = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface IcmWorkspaceStatus {
  cwd: string;
  isIcmWorkspace: boolean;
  hasAgentsMd: boolean;
  hasContextMd: boolean;
  hasToolsDir: boolean;
  hasTemplatesDir: boolean;
  installedScripts: string[];
  stageContextFiles: string[];
  graphPath: string | null;
}

export interface IcmGraphNode {
  id: string;
  label: string;
  kind: string;
  layer: string;
  description?: string;
  broken?: boolean;
}

export interface IcmGraphEdge {
  source: string;
  target: string;
  kind: string;
  broken?: boolean;
}

export interface IcmGraphData {
  nodes: IcmGraphNode[];
  links: IcmGraphEdge[];
  brokenCount: number;
  brokenLinks: string[];
  summary: string;
  sourceFile: string;
}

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

function runPythonScriptLocal(
  scriptPath: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = execFile(
      'python3',
      [scriptPath, ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_EXEC_OUTPUT,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME ?? '',
          LANG: process.env.LANG ?? 'C.UTF-8',
          PYTHONUTF8: '1',
        },
        signal,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const code = typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
          ? ((err as unknown as { code: number }).code)
          : 1;
        resolve({
          stdout: stdout ?? '',
          stderr: stderr || err.message,
          exitCode: code,
        });
      },
    );
    void child;
  });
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
    nodes: Array.from(nodeMap.values()),
    links,
    brokenCount,
    brokenLinks,
    summary,
    sourceFile,
  };
}

/**
 * Generate (or refresh) `.vibe/icm-graph.jsonl` using bundled `links.py --graph`
 * and return the parsed graph data for offline rendering inside Vibe.
 */
export async function buildAndLoadIcmGraph(cwd: string): Promise<{ ok: true; graph: IcmGraphData } | { ok: false; error: string }> {
  if (!cwd) return { ok: false, error: 'No active workspace directory.' };
  const scriptsDir = getBundledIcmScriptsDir();
  if (!scriptsDir) return { ok: false, error: 'Bundled icm-architect scripts directory not found.' };

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
  }

  const vibeDir = path.join(realCwd, '.vibe');
  fs.mkdirSync(vibeDir, { recursive: true });
  const graphFile = path.join(vibeDir, 'icm-graph.jsonl');
  const linksScript = path.join(scriptsDir, 'links.py');

  const res = await runPythonScriptLocal(linksScript, ['--graph', graphFile, realCwd], realCwd);
  if (!fs.existsSync(graphFile)) {
    return {
      ok: false,
      error: res.stderr || res.stdout || 'links.py did not produce graph output.',
    };
  }

  const outLines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const summary = outLines.length > 0 ? outLines[outLines.length - 1] : '';
  const brokenLinks = outLines.length > 1 ? outLines.slice(0, -1) : [];

  try {
    const raw = fs.readFileSync(graphFile, 'utf-8');
    return {
      ok: true,
      graph: parseIcmGraphJsonl(raw, '.vibe/icm-graph.jsonl', brokenLinks, summary),
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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

    const scriptFile =
      op === 'links' || op === 'graph'
        ? path.join(scriptsDir, 'links.py')
        : op === 'index'
          ? path.join(scriptsDir, 'index.py')
          : path.join(scriptsDir, 'quotes.py');

    const graphOutput = path.join(targetDir, '.vibe', 'icm-graph.jsonl');
    const scriptArgs = op === 'graph' ? ['--graph', graphOutput, targetDir] : [targetDir];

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
        op === 'graph' ? `mkdir -p ${shellQuote(path.dirname(graphOutput))} &&` : '',
        'python3',
        shellQuote(scriptFile),
        ...scriptArgs.map(shellQuote),
      ].filter(Boolean);
      return toolRunnerClient.execute(bashTool, { command: cmdParts.join(' ') }, ctx);
    }

    if (op === 'graph') {
      fs.mkdirSync(path.dirname(graphOutput), { recursive: true });
    }

    const res = await runPythonScriptLocal(scriptFile, scriptArgs, targetDir, ctx.abort);
    const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');

    return {
      success: res.exitCode === 0,
      output: combined || (res.exitCode === 0 ? `icm_validate (${op}) passed with no issues.` : `icm_validate (${op}) exited with code ${res.exitCode}.`),
      error: res.exitCode === 0 ? undefined : `Exited with code ${res.exitCode}`,
      metadata: op === 'graph' ? { graphPath: graphOutput, exitCode: res.exitCode } : { exitCode: res.exitCode },
    };
  },
};

export const icmTools: ToolDefinition[] = [icmInstallToolsTool, icmValidateTool];
