/**
 * unattended-guard.ts — deterministic safety checks for:
 *  1. Unattended / autonomous turns (AutoResearch, BatchRunner, Meta-Harness):
 *     hard-blocks shipping code (git push to main/master or any remote push,
 *     git merge into main, release tags, package publishes) even when
 *     auto-approve is active.
 *  2. Hardened shell command floor (all runs): catches commands hidden after
 *     heredocs (`<<EOF ... EOF ; cmd`), pipe-to-interpreter (`curl ... | python3`,
 *     `wget ... | node`), and quoted/wrapped destructive invocations.
 */

export interface GuardVerdict {
  blocked: boolean;
  reason?: string;
}

/**
 * Normalize shell commands for safety inspection:
 *  - Strips heredoc bodies while preserving anything on the header line after the
 *    redirection and any commands that follow the heredoc closing delimiter.
 *  - Unwraps simple single/double quotes around command names (e.g. `g"i"t` or `'rm'`).
 */
export function extractExecutableShellLines(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let activeDelimiter: string | null = null;
  let stripTabs = false;

  for (const line of lines) {
    if (activeDelimiter !== null) {
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate.trim() === activeDelimiter) {
        activeDelimiter = null;
        stripTabs = false;
      }
      continue;
    }

    // Detect heredoc start: <<EOF, <<-EOF, <<'EOF', <<"EOF"
    const hdMatch = /<<(-?)\s*(?:['"\\]?([A-Za-z_][A-Za-z0-9_]*)['"]?)/.exec(line);
    if (hdMatch) {
      stripTabs = hdMatch[1] === '-';
      activeDelimiter = hdMatch[2];
    }
    kept.push(line);
  }

  return kept.join('\n');
}

/** Remove trivial quote-splitting tricks inside tokens (e.g. `'git'`, `g"i"t`, `\rm`). */
function deobfuscateShellCommand(cmd: string): string {
  return cmd
    .replace(/\\([a-zA-Z0-9_/-])/g, '$1')
    .replace(/(^|[\s;&|()])['"]([a-zA-Z0-9_./-]+)['"](?=[\s;&|()]|$)/g, '$1$2')
    .replace(/([a-zA-Z])['"]([a-zA-Z])/g, '$1$2');
}

/**
 * Check for fetch-then-execute or pipe-to-interpreter patterns across the
 * executable shell segments (outside heredoc bodies).
 */
const PIPE_TO_INTERPRETER_RE =
  /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:env\s+)?(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python[23]?|node|nodejs|perl|ruby|php|pwsh)\b/i;

const HARDENED_DESTRUCTIVE_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /(^|[\s;&|()])rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)*\/(?:\s|$|[;&|])/m, label: 'rm on filesystem root (/)' },
  { re: /(^|[\s;&|()])mkfs(?:\.[a-z0-9]+)?\b/m, label: 'mkfs filesystem format' },
  { re: /(^|[\s;&|()])dd\b[^\n;&|]*\bof=\/dev\/(?!null\b|zero\b|stderr\b|stdout\b)/m, label: 'dd write to block device' },
  { re: /(^|[\s;&|()])(?:shutdown|reboot|poweroff|halt)\b/m, label: 'system shutdown/reboot' },
  { re: PIPE_TO_INTERPRETER_RE, label: 'piping remote content into an interpreter' },
];

/**
 * Inspect executable shell lines (including commands placed AFTER heredocs or
 * obfuscated with quotes/backslashes) for hardline destructive or fetch-and-exec
 * patterns.
 */
export function checkHardenedShellFloor(command: string): GuardVerdict {
  const executable = deobfuscateShellCommand(extractExecutableShellLines(command));
  for (const { re, label } of HARDENED_DESTRUCTIVE_PATTERNS) {
    if (re.test(executable)) {
      return {
        blocked: true,
        reason: `Command blocked by hardened shell safety floor (${label}).`,
      };
    }
  }
  return { blocked: false };
}

/** Shell patterns that ship code / publish artifacts / push to protected branches. */
const UNATTENDED_SHIP_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /(^|[\s;&|()])git\s+(?:-[^\s]+\s+)*push\b/i, label: 'git push' },
  { re: /(^|[\s;&|()])git\s+(?:-[^\s]+\s+)*merge\b[^\n;&|]*\b(?:main|master|origin\/main|origin\/master)\b/i, label: 'git merge targeting main/master' },
  { re: /(^|[\s;&|()])git\s+(?:-[^\s]+\s+)*tag\b/i, label: 'git tag' },
  { re: /(^|[\s;&|()])(?:npm|pnpm|yarn)\s+publish\b/i, label: 'npm/pnpm/yarn publish' },
  { re: /(^|[\s;&|()])cargo\s+publish\b/i, label: 'cargo publish' },
  { re: /(^|[\s;&|()])twine\s+upload\b/i, label: 'twine upload' },
  { re: /(^|[\s;&|()])gh\s+(?:pr\s+(?:merge|create)|release\s+create|api\b)/i, label: 'GitHub CLI write/release' },
];

/**
 * Check whether a tool call attempts to ship code, publish packages, or push to
 * a remote during an unattended / autonomous run. Always enforced regardless of
 * `autoApproveAll`.
 */
export function checkUnattendedShippingGuard(
  toolName: string,
  args: Record<string, unknown>,
  unattended: boolean | undefined,
): GuardVerdict {
  if (!unattended) return { blocked: false };

  if (toolName === 'git_push') {
    return {
      blocked: true,
      reason: 'Unattended run guardrail: `git_push` is blocked during autonomous/background runs. Review and push manually.',
    };
  }

  if (toolName === 'bash' || toolName === 'shell_execute') {
    const cmd = typeof args.command === 'string' ? args.command : '';
    if (!cmd) return { blocked: false };
    const executable = deobfuscateShellCommand(extractExecutableShellLines(cmd));
    for (const { re, label } of UNATTENDED_SHIP_PATTERNS) {
      if (re.test(executable)) {
        return {
          blocked: true,
          reason: `Unattended run guardrail: "${label}" is blocked during autonomous/background runs (even with auto-approve enabled).`,
        };
      }
    }
  }

  return { blocked: false };
}
