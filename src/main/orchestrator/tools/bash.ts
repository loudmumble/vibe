import log from 'electron-log';
import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { processRegistry } from '../../process-registry';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { getTMuxManager } from '../../tmux-manager';
import { getSandboxConfig } from '../../sandbox/sandbox-config';
import { buildSandboxCommand, resolveSandboxBackend } from '../../sandbox/execution-backend';
import { checkHardenedShellFloor, checkUnattendedShippingGuard } from '../unattended-guard';
import { wrapWithSystemdOomScope } from '../bg-process-manager';

/**
 * Recover gracefully when the requested `cwd` was deleted (e.g. a cleaned-up
 * worktree or temp directory) by walking up to the nearest existing ancestor
 * inside the workspace (falling back to `ctxCwd` or `os.tmpdir()`).
 */
export function resolveRecoverableCwd(
  requestedCwd: string,
  workspaceRoot: string,
): { cwd: string; recoveredNotice: string | null } {
  if (fs.existsSync(requestedCwd)) {
    return { cwd: requestedCwd, recoveredNotice: null };
  }
  const absRoot = path.resolve(workspaceRoot);
  let cursor = path.resolve(requestedCwd);
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    if (fs.existsSync(cursor)) {
      const rel = path.relative(absRoot, cursor);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        return {
          cwd: cursor,
          recoveredNotice: `[Recovered missing cwd "${requestedCwd}" -> "${cursor}"]\n`,
        };
      }
      break;
    }
  }
  if (fs.existsSync(absRoot)) {
    return {
      cwd: absRoot,
      recoveredNotice: `[Recovered missing cwd "${requestedCwd}" -> "${absRoot}"]\n`,
    };
  }
  const fallback = os.tmpdir();
  return {
    cwd: fallback,
    recoveredNotice: `[Recovered missing cwd "${requestedCwd}" -> "${fallback}"]\n`,
  };
}

// ── GitHub credential containment helpers (shared by spawn + tmux paths) ──────
// The credential is the gate: an agent must be unable to obtain OR use a GitHub
// token. These work regardless of the env var's NAME (value-shape based).

/** GitHub token value shapes (modern prefixed tokens — unambiguous, low false-positive). */
const GH_TOKEN_VALUE_RE = /(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/;
const GH_TOKEN_NAME_DENYLIST = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_PAT'];

/** Names of env vars holding a GitHub credential — by known name OR token-shaped value. */
function githubCredVarNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const names = new Set<string>(GH_TOKEN_NAME_DENYLIST.filter((n) => n in env));
  for (const [k, v] of Object.entries(env)) {
    if (v && GH_TOKEN_VALUE_RE.test(v)) names.add(k);
  }
  return [...names];
}

/** True if a `git push` command would target a github.com remote — resolving the
 *  ACTUAL remote URL so a github remote named origin/upstream (or SSH) can't slip
 *  the static string match. Best-effort; fail-open (static patterns are the backstop). */
function gitPushTargetsGitHub(command: string, cwd: string): boolean {
  if (!/\bgit\s+push\b/.test(command)) return false;
  try {
    const rest = (/\bgit\s+push\b(.*)/.exec(command)?.[1] ?? '').trim();
    let remote = rest.split(/\s+/).filter(Boolean).find((t) => !t.startsWith('-')) ?? null;
    if (!remote) {
      try {
        const up = execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        remote = up.split('/')[0] || 'origin';
      } catch { remote = 'origin'; }
    }
    const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', remote],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /github\.com/i.test(url);
  } catch { return false; }
}

/** Maximum output size from shell commands (1 MB) */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Default command timeout (30 seconds) */
const DEFAULT_TIMEOUT_MS = 30000;

/** Maximum allowed timeout (5 minutes) */
const MAX_TIMEOUT_MS = 300000;

export const bashTool: ToolDefinition = {
  id: 'bash',
  description:
    'Execute a shell command and return stdout + stderr. Commands run in bash with a configurable ' +
    'timeout (default 30s, max 5min). Output is limited to 1MB. Use cwd to set the working directory. ' +
    'Set isolated=true to run in a TMUX session for process isolation.',
  parameters: [
    { name: 'command', type: 'string', description: 'The shell command to execute', required: true },
    { name: 'cwd', type: 'string', description: 'Working directory for the command (default: session cwd)', required: false },
    { name: 'timeout', type: 'number', description: 'Timeout in milliseconds (default: 30000, max: 300000)', required: false, default: 30000 },
    { name: 'isolated', type: 'boolean', description: 'Run in isolated TMUX session for long-running processes', required: false, default: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const command = args.command as string | undefined;
    if (!command) {
      return { success: false, output: 'Missing required parameter: command' };
    }

    const BLOCKED_PATTERNS = [
      // Direct destructive commands
      /^\s*rm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)*\/\s*$/,
      /^\s*mkfs\./,
      /^\s*dd\s+.*of=\/dev\//,
      /^\s*:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/,
      /^\s*chmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)*777\s+\//,
      /^\s*chown\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)*.*\s+\//,
      // Command chaining that could bypass direct checks
      /;\s*rm\s+(-\w+\s+)*\/\s*;/,
      /&&\s*rm\s+(-\w+\s+)*\/\s*;/,
      /\|\s*sh\s*$/,
      /\|\s*bash\s*$/,
      /bash\s+-c\s+/,
      /sh\s+-c\s+/,
      /\$\((?:rm|mkfs|dd|chmod|chown)\s/,
      // ── GitHub public-push containment ──────────────────────────────────────
      // Agents must NEVER push to GitHub directly. The sanitized publish pipeline
      // (main process, human-supplied transient token) is the ONLY sanctioned path.
      // GitLab pushes stay allowed (canonical). Reading public GitHub is fine; only
      // the push/release/remote-wiring vectors are blocked. Paired with env-scrub
      // below + non-persisted token, an agent has neither the key nor the command.
      /(^|[\s;&|(/])gh\s/,                                    // GitHub CLI (push/release/repo)
      /git\s+push\b[\s\S]*github/i,                           // push to a github remote (name or URL)
      /git\s+remote\s+(add|set-url)\b[\s\S]*github\.com/i,    // wiring a pushable github remote
      /\b(api|uploads)\.github\.com\b/i,                      // raw HTTP to the GitHub API (curl/wget/node/etc.) — mutation vector
    ];
    if (BLOCKED_PATTERNS.some(p => p.test(command))) {
      // Say which rule and what to do instead: a bare "blocked" made models
      // resend the identical command over and over.
      const githubRule = BLOCKED_PATTERNS.slice(-4).some(p => p.test(command));
      const why = githubRule
        ? 'it uses the GitHub API (api.github.com / uploads.github.com), the gh CLI, or a push to GitHub, which agents may not do. ' +
          'To READ public GitHub content, fetch the github.com page or https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path> instead.'
        : 'it matches a destructive-command rule (e.g. rm/chmod/chown on /, mkfs, dd to a device, piping into a shell, sh -c / bash -c). ' +
          'Run the command directly, without the wrapper.';
      return {
        success: false,
        output: `Command blocked for safety: ${command}\nReason: ${why}\nDo not retry the same command — it will be blocked again.`,
      };
    }

    const floorVerdict = checkHardenedShellFloor(command);
    if (floorVerdict.blocked) {
      return {
        success: false,
        output: `${floorVerdict.reason}\nDo not retry the same command — it will be blocked again.`,
      };
    }

    const unattendedVerdict = checkUnattendedShippingGuard('bash', args, ctx.unattended);
    if (unattendedVerdict.blocked) {
      return {
        success: false,
        output: unattendedVerdict.reason ?? 'Command blocked in unattended mode.',
      };
    }

    const rawCwd = args.cwd as string | undefined;
    const requestedCwd = rawCwd
      ? (path.isAbsolute(rawCwd) ? rawCwd : path.resolve(ctx.cwd, rawCwd))
      : ctx.cwd;
    const { cwd, recoveredNotice } = resolveRecoverableCwd(requestedCwd, ctx.cwd);

    // Resolve-aware GitHub push block: catches a github remote under ANY name
    // (origin/upstream/SSH) by resolving its actual URL — not just the literal string.
    if (gitPushTargetsGitHub(command, cwd)) {
      return { success: false, output: 'Command blocked: this push targets a GitHub remote. Use the sanitized publish pipeline (Git ▸ Publish) for public releases.' };
    }

    const rawTimeout = Number(args.timeout) || DEFAULT_TIMEOUT_MS;
    const timeout = Math.min(Math.max(rawTimeout, 1000), MAX_TIMEOUT_MS);
    const isolated = args.isolated === true;

    const cfg = getSandboxConfig();
    const backend = resolveSandboxBackend(cfg.backend);
    const useSandbox = backend === 'bwrap' || backend === 'podman' || backend === 'docker';

    // TMUX isolation mode for long-running commands — never bypass an active
    // ephemeral sandbox (bwrap, podman, docker) with host tmux.
    if (isolated && !useSandbox) {
      const tmux = getTMuxManager();
      if (tmux.isAvailable) {
        const sessionName = `vibe-cmd-${Date.now().toString(36)}`;
        try {
          // Value-based scrub for the isolated path: build a scrubbed env from
          // process.env + ctx.env (stripping GitHub creds by name or token shape)
          // and also unset any GitHub cred vars in the session shell before running.
          const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...(ctx?.env ?? {}) };
          const credNames = githubCredVarNames(mergedEnv);
          if ('VIBE_SUDO_PASSWORD' in mergedEnv) credNames.push('VIBE_SUDO_PASSWORD');
          for (const k of credNames) delete mergedEnv[k];
          const tmuxEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(mergedEnv)) {
            if (typeof v === 'string') {
              tmuxEnv[k] = v;
            }
          }
          const guarded = credNames.length ? `unset ${credNames.join(' ')}; ${command}` : command;
          tmux.createSession({ name: sessionName, cwd, env: tmuxEnv, timeoutMs: timeout });
          tmux.sendKeys(sessionName, guarded);
          
          // Poll for output completion
          const startTime = Date.now();
          let lastOutput = '';
          let settled = false;
          
          while (Date.now() - startTime < timeout) {
            await new Promise(r => setTimeout(r, 500));
            const capture = tmux.captureOutput(sessionName);
            if (capture.lines.length > 0) {
              lastOutput = capture.lines.join('\n');
            }
            
            // Check if command completed (look for exit code or shell prompt)
            if (lastOutput.includes('\n$ ') || lastOutput.match(/\n.*\(\d+\)\n$/)) {
              settled = true;
              break;
            }
          }
          
          // Kill the TMUX session after completion
          try { tmux.killSession(sessionName); } catch (err) { log.debug(`[BashTool] Failed to kill tmux session ${sessionName}: ${err}`); }
          
          const output = lastOutput.replace(/\x1b\[[0-9;]*[mGKHFJABCDST]/g, '').trim();
          if (!settled) {
            return { success: false, output: `${recoveredNotice ?? ''}Command timed out after ${timeout}ms (TMUX isolated)`, metadata: { exitCode: -1, timedOut: true, cwd } };
          }
          return { success: true, output: `${recoveredNotice ?? ''}${output || '(no output)'}`, metadata: { exitCode: 0, cwd, isolated: true } };
        } catch (err) {
          return { success: false, output: `TMUX isolated command failed: ${err}`, metadata: { cwd } };
        }
      }
      // Fall through to spawn if TMUX not available
    } else if (isolated && useSandbox) {
      log.debug(`[BashTool] Ignoring isolated=true TMUX path while ephemeral sandbox (${backend}) is active; running inside sandbox`);
    }

    // Non-blocking async execution: spawn the command so the Electron main
    // process is never blocked, and so the command can be killed on timeout OR
    // when the user aborts the run (ctx.abort). execSync (the previous impl)
    // blocked the main thread and ignored the abort signal — leaving orphaned
    // work running after Stop.
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[mGKHFJABCDST]/g, '');

    // Scrub GitHub credentials and VIBE_SUDO_PASSWORD from the child env — never
    // expose raw sudo passwords or child-readable askpass scripts to arbitrary shell children.
    const safeEnv: NodeJS.ProcessEnv = { ...process.env, ...(ctx?.env ?? {}) };
    for (const k of githubCredVarNames(safeEnv)) delete safeEnv[k];
    delete safeEnv.VIBE_SUDO_PASSWORD;

    const built = useSandbox
      ? buildSandboxCommand('/bin/bash', ['-c', command], {
          profile: 'agent-workspace',
          cwd,
          backend,
          allowNetwork: cfg.allowNetworkInAgent,
          containerImage: cfg.containerImage,
          ...(ctx?.env ? { env: ctx.env } : {}),
        })
      : null;

    // On Linux host runs (without bwrap/podman/docker), wrap in a transient user
    // systemd scope with OOMPolicy=kill when available so runaway allocations
    // cannot bring down the desktop/Electron session.
    const hostCmd = built ? null : wrapWithSystemdOomScope('/bin/bash', ['-c', command]);
    const spawnBin = built ? built.executable : hostCmd!.executable;
    const spawnArgs = built ? built.args : hostCmd!.args;
    const spawnEnv: NodeJS.ProcessEnv = built ? { ...built.env } : safeEnv;
    for (const k of githubCredVarNames(spawnEnv)) delete spawnEnv[k];
    delete spawnEnv.VIBE_SUDO_PASSWORD;

    return await new Promise<ToolResult>((resolve) => {
      // Own process group (Unix): Stop and timeouts must end everything the
      // command started — killing only bash left e.g. `sleep 20` or a dev server running.
      const ownGroup = process.platform !== 'win32';
      const child = spawn(spawnBin, spawnArgs, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: spawnEnv, detached: ownGroup });
      processRegistry.register(child);

      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      // Cap captured output at MAX_OUTPUT_BYTES (preserves execSync's maxBuffer behavior).
      const appendCapped = (buf: Buffer, which: 'out' | 'err'): void => {
        if (which === 'out') {
          if (stdoutBytes >= MAX_OUTPUT_BYTES) { truncated = true; return; }
          const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
          if (buf.length > remaining) { stdout += buf.toString('utf-8', 0, remaining); stdoutBytes = MAX_OUTPUT_BYTES; truncated = true; }
          else { stdout += buf.toString('utf-8'); stdoutBytes += buf.length; }
        } else {
          if (stderrBytes >= MAX_OUTPUT_BYTES) { truncated = true; return; }
          const remaining = MAX_OUTPUT_BYTES - stderrBytes;
          if (buf.length > remaining) { stderr += buf.toString('utf-8', 0, remaining); stderrBytes = MAX_OUTPUT_BYTES; truncated = true; }
          else { stderr += buf.toString('utf-8'); stderrBytes += buf.length; }
        }
      };

      const killChild = (signal: NodeJS.Signals): void => {
        if (ownGroup && child.pid) {
          try { process.kill(-child.pid, signal); return; } catch (_e: unknown) { /* group already gone — fall back to the child */ }
        }
        try { child.kill(signal); } catch (_e: unknown) { /* already exited */ }
      };

      const finish = (result: ToolResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        processRegistry.unregister(child);
        ctx.abort?.removeEventListener('abort', onAbort);
        if (recoveredNotice && result.output && !result.output.startsWith(recoveredNotice)) {
          resolve({ ...result, output: `${recoveredNotice}${result.output}` });
          return;
        }
        resolve(result);
      };

      // Timeout: SIGTERM, then SIGKILL after a 2s grace window.
      const timer = setTimeout(() => {
        timedOut = true;
        killChild('SIGTERM');
        setTimeout(() => killChild('SIGKILL'), 2000);
      }, timeout);

      // Abort: kill the child when the user stops the run.
      const onAbort = (): void => {
        aborted = true;
        killChild('SIGTERM');
        setTimeout(() => killChild('SIGKILL'), 2000);
      };
      if (ctx.abort) {
        if (ctx.abort.aborted) onAbort();
        else ctx.abort.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (d: Buffer) => appendCapped(d, 'out'));
      child.stderr?.on('data', (d: Buffer) => appendCapped(d, 'err'));

      child.on('error', (err) => {
        finish({ success: false, output: `Command failed: ${err.message}`, metadata: { cwd } });
      });

      child.on('close', (code) => {
        const out = stripAnsi(stdout).trim();
        const errOut = stripAnsi(stderr).trim();
        const truncNote = truncated ? `\n\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` : '';

        if (aborted) {
          finish({ success: false, output: `Command aborted.\n\nPartial stdout:\n${out}\n\nPartial stderr:\n${errOut}`, metadata: { exitCode: -1, aborted: true, cwd } });
          return;
        }
        if (timedOut) {
          finish({ success: false, output: `Command timed out after ${timeout}ms.\n\nPartial stdout:\n${out}\n\nPartial stderr:\n${errOut}`, metadata: { exitCode: -1, timedOut: true, cwd } });
          return;
        }
        if (code === 0) {
          finish({ success: true, output: (out || '(no output)') + truncNote, metadata: { exitCode: 0, cwd } });
          return;
        }
        // Non-zero exit
        let output = '';
        if (out) output += `STDOUT:\n${out}\n`;
        if (errOut) output += `STDERR:\n${errOut}\n`;
        if (!out && !errOut) output = `Command failed with exit code ${code ?? 1}`;
        finish({ success: false, output: output.trim() + truncNote, metadata: { exitCode: code ?? 1, cwd } });
      });
    });
  },
};
