/**
 * unattended-guard.ts — deterministic safety checks for:
 *  1. Unattended / autonomous turns (AutoResearch, BatchRunner, Meta-Harness):
 *     hard-blocks shipping code (git push, git merge without a proven
 *     non-protected destination branch, git tag, package publishes, gh writes)
 *     even when auto-approve is active.
 *  2. Hardened shell command floor (all runs): catches commands hidden after
 *     heredocs (`<<EOF ... EOF ; cmd`), interpreter-fed or expanding heredocs,
 *     pipe-to-interpreter (`curl ... | python3`, `wget ... | node`), and
 *     quote-split/wrapped destructive invocations.
 */

export interface GuardVerdict {
  blocked: boolean;
  reason?: string;
}

/**
 * Allowlist check: returns true ONLY when a quoted-delimiter heredoc header line
 * is a simple literal file-output sink (`cat <<'EOF' > file`, `cat > file <<'EOF'`,
 * `tee [-a] file <<'EOF'`) with no pipes, subshells, process substitutions, command
 * chaining, or shell expansions. Everything else (e.g. `sudo bash <<'EOF'`,
 * `cat <<'EOF' > >(bash)`, `cat <<'EOF' | sh`) keeps its heredoc body visible to
 * the shell safety guards.
 */
function isLiteralFileSinkHeredocHeader(line: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) { i++; continue; }
      // Reject expansions inside double quotes on the header line
      if (ch === '$' || ch === '`') return false;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) { i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '#') break;
    // Reject pipes, command chains, backgrounding, subshells, process substitution, expansions
    if (ch === '|' || ch === ';' || ch === '&' || ch === '(' || ch === ')' || ch === '`' || ch === '$') {
      return false;
    }
  }
  if (inSingle || inDouble) return false;

  // Strip the heredoc operator + delimiter (`<<[-]? <delim>`) and inspect remaining command & redirections
  const stripped = line.replace(/<<-?\s*(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()])+/g, ' ').trim();
  if (!stripped) return false;

  // Tokenize respecting single/double quotes and `>` / `>>` redirections
  const tokens: string[] = [];
  let tok = '';
  let hasFileRedirect = false;
  let expectingRedirectTarget = false;
  let redirectTarget = '';
  inSingle = false;
  inDouble = false;
  const flush = () => {
    if (!tok) return;
    if (expectingRedirectTarget) {
      redirectTarget = tok;
      hasFileRedirect = true;
      expectingRedirectTarget = false;
    } else {
      tokens.push(tok);
    }
    tok = '';
  };

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else tok += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < stripped.length) { tok += stripped[i + 1]; i++; }
      else if (ch === '"') inDouble = false;
      else tok += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < stripped.length) { tok += stripped[i + 1]; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '#') break;
    if (ch === '>') {
      // Allow optional fd digit `1>`
      if (tok === '1') tok = '';
      flush();
      if (stripped[i + 1] === '>') i++;
      expectingRedirectTarget = true;
      continue;
    }
    if (ch === '<') {
      // Unexpected extra input redirection on a literal sink header
      return false;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    tok += ch;
  }
  flush();
  if (expectingRedirectTarget) return false;
  if (tokens.length === 0) return false;

  const cmd = tokens[0].split('/').pop()?.toLowerCase();
  if (cmd === 'cat') {
    // `cat <<'EOF' > file.txt` — must have a literal file redirect and no extra args
    return tokens.length === 1 && hasFileRedirect && redirectTarget.length > 0;
  }
  if (cmd === 'tee') {
    // `tee [-a] file.txt <<'EOF'` — only `-a`/`--append` flags + at least one file arg
    const fileArgs: string[] = [];
    for (let i = 1; i < tokens.length; i++) {
      const a = tokens[i];
      if (a === '-a' || a === '--append' || a === '--') continue;
      if (a.startsWith('-')) return false;
      fileArgs.push(a);
    }
    return fileArgs.length > 0;
  }
  return false;
}

/**
 * Scan a shell line outside single/double quotes for a real heredoc operator
 * (`<<` or `<<-`, NOT `<<<`). Returns the delimiter, whether tabs are stripped,
 * and whether the delimiter was quoted (suppressing shell expansion inside body).
 */
function findUnquotedHeredoc(line: string): {
  delimiter: string;
  stripTabs: boolean;
  quotedDelimiter: boolean;
} | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#') break; // shell comment
    if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') {
        i += 2; // here-string `<<<`, not a heredoc
        continue;
      }
      let pos = i + 2;
      let stripTabs = false;
      if (line[pos] === '-') {
        stripTabs = true;
        pos++;
      }
      while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++;
      if (pos >= line.length) return null;

      let delimiter = '';
      let quotedDelimiter = false;
      while (pos < line.length && !/[\s;&|<>()]/.test(line[pos])) {
        const c = line[pos];
        if (c === "'" || c === '"') {
          quotedDelimiter = true;
          const q = c;
          pos++;
          while (pos < line.length && line[pos] !== q) {
            delimiter += line[pos];
            pos++;
          }
          if (pos < line.length && line[pos] === q) pos++;
        } else if (c === '\\' && pos + 1 < line.length) {
          quotedDelimiter = true;
          delimiter += line[pos + 1];
          pos += 2;
        } else {
          delimiter += c;
          pos++;
        }
      }
      if (delimiter.length > 0) {
        return { delimiter, stripTabs, quotedDelimiter };
      }
      return null;
    }
  }
  return null;
}

/**
 * Normalize shell commands for safety inspection:
 *  - Strips heredoc bodies ONLY when the heredoc has a quoted delimiter AND
 *    feeds a literal file-output sink (`cat <<'EOF' > notes.txt`, `tee notes.txt <<'EOF'`).
 *  - Keeps heredoc bodies visible to guards for all other cases (interpreters,
 *    sudo/wrapper-invoked shells, process substitutions, pipelines, unquoted
 *    expanding heredocs), as well as commands after the closing delimiter.
 */
export function extractExecutableShellLines(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let activeDelimiter: string | null = null;
  let stripTabs = false;
  let keepBody = false;

  for (const line of lines) {
    if (activeDelimiter !== null) {
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate.trim() === activeDelimiter) {
        activeDelimiter = null;
        stripTabs = false;
        keepBody = false;
        continue;
      }
      if (keepBody) {
        kept.push(line);
      }
      continue;
    }

    const hd = findUnquotedHeredoc(line);
    if (hd) {
      activeDelimiter = hd.delimiter;
      stripTabs = hd.stripTabs;
      const isLiteralSink = hd.quotedDelimiter && isLiteralFileSinkHeredocHeader(line);
      keepBody = !isLiteralSink;
    }
    kept.push(line);
  }

  return kept.join('\n');
}

/**
 * Decode the interior of a Bash ANSI-C quoted string (`$'...'`) per Bash rules
 * (`\xHH`, `\uHHHH`, `\UHHHHHHHH`, octal `\NNN`, `\a\b\e\E\f\n\r\t\v\\\'\"\?`, `\cX`).
 */
function decodeAnsiCString(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\' || i + 1 >= body.length) {
      out += ch;
      continue;
    }
    const next = body[i + 1];
    switch (next) {
      case 'a': out += '\x07'; i++; break;
      case 'b': out += '\b'; i++; break;
      case 'e':
      case 'E': out += '\x1b'; i++; break;
      case 'f': out += '\f'; i++; break;
      case 'n': out += '\n'; i++; break;
      case 'r': out += '\r'; i++; break;
      case 't': out += '\t'; i++; break;
      case 'v': out += '\v'; i++; break;
      case '\\': out += '\\'; i++; break;
      case "'": out += "'"; i++; break;
      case '"': out += '"'; i++; break;
      case '?': out += '?'; i++; break;
      case 'x': {
        const hex = body.slice(i + 2, i + 4).match(/^[0-9a-fA-F]{1,2}/)?.[0];
        if (hex) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 1 + hex.length;
        } else {
          out += '\\x';
          i++;
        }
        break;
      }
      case 'u': {
        const hex = body.slice(i + 2, i + 6).match(/^[0-9a-fA-F]{1,4}/)?.[0];
        if (hex) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 1 + hex.length;
        } else {
          out += '\\u';
          i++;
        }
        break;
      }
      case 'U': {
        const hex = body.slice(i + 2, i + 10).match(/^[0-9a-fA-F]{1,8}/)?.[0];
        if (hex) {
          const cp = parseInt(hex, 16);
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          i += 1 + hex.length;
        } else {
          out += '\\U';
          i++;
        }
        break;
      }
      case 'c': {
        if (i + 2 < body.length) {
          out += String.fromCharCode(body.charCodeAt(i + 2) & 0x1f);
          i += 2;
        } else {
          out += '\\c';
          i++;
        }
        break;
      }
      default: {
        if (next >= '0' && next <= '7') {
          const oct = body.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)![0];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
          i += oct.length;
        } else {
          out += '\\' + next;
          i++;
        }
      }
    }
  }
  return out;
}

/**
 * Normalize quote-split, ANSI-C-escaped, and backslash-escaped shell tokens
 * (e.g. `g"i"t`, `g''i""t`, `$'\x67it'`, `'rm'`, `\rm`) into their effective
 * command words while preserving quoted arguments that contain whitespace or
 * metacharacters.
 */
function deobfuscateShellCommand(cmd: string): string {
  // Replace single non-whitespace shell words that contain syntactic quotes/escapes
  // without touching quoted strings that contain spaces or newlines.
  const lines = cmd.split('\n');
  const normalizedLines = lines.map((line) => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (/[\s;&|<>()]/.test(ch)) {
        out += ch;
        i++;
        continue;
      }
      // Read one shell word respecting quotes/escapes
      let raw = '';
      let unquoted = '';
      let hasWhitespaceInsideQuote = false;
      let inSingle = false;
      let inDouble = false;
      while (i < line.length) {
        const c = line[i];
        if (!inSingle && !inDouble && /[\s;&|<>()]/.test(c)) break;
        raw += c;
        if (inSingle) {
          if (c === "'") inSingle = false;
          else {
            if (/\s/.test(c)) hasWhitespaceInsideQuote = true;
            unquoted += c;
          }
          i++;
        } else if (inDouble) {
          if (c === '\\' && i + 1 < line.length) {
            const next = line[i + 1];
            raw += next;
            unquoted += next;
            i += 2;
          } else if (c === '"') {
            inDouble = false;
            i++;
          } else {
            if (/\s/.test(c)) hasWhitespaceInsideQuote = true;
            unquoted += c;
            i++;
          }
        } else if (c === '$' && line[i + 1] === "'") {
          // Decode ANSI-C quoting `$'...'` so escapes like `$'\x67it'` normalize to `git`
          raw += "'";
          i += 2;
          let ansiBody = '';
          let closed = false;
          while (i < line.length) {
            const ac = line[i];
            raw += ac;
            if (ac === '\\' && i + 1 < line.length) {
              ansiBody += ac + line[i + 1];
              raw += line[i + 1];
              i += 2;
            } else if (ac === "'") {
              closed = true;
              i++;
              break;
            } else {
              ansiBody += ac;
              i++;
            }
          }
          if (!closed) {
            // Preserve unclosed ANSI-C quote verbatim so splitShellSegments fails closed
            hasWhitespaceInsideQuote = true;
          } else {
            const decoded = decodeAnsiCString(ansiBody);
            if (/[\s;&|<>()'"]/.test(decoded)) {
              hasWhitespaceInsideQuote = true;
            }
            unquoted += decoded;
          }
        } else if (c === "'") {
          inSingle = true;
          i++;
        } else if (c === '"') {
          inDouble = true;
          i++;
        } else if (c === '\\' && i + 1 < line.length) {
          const next = line[i + 1];
          raw += next;
          unquoted += next;
          i += 2;
        } else {
          unquoted += c;
          i++;
        }
      }
      // Collapse syntactic quotes inside word-like tokens (e.g. g"i"t -> git, $'\x67it' -> git)
      // while preserving quoted arguments that hold spaces/prose.
      if (!hasWhitespaceInsideQuote && !inSingle && !inDouble && unquoted.length > 0 && /^[A-Za-z0-9_./:=+-]+$/.test(unquoted)) {
        out += unquoted;
      } else {
        out += raw;
      }
    }
    return out;
  });
  return normalizedLines.join('\n');
}

/**
 * Check for fetch-then-execute or pipe-to-interpreter patterns across the
 * executable shell segments (outside safe literal heredoc bodies).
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
 * Inspect executable shell lines (including commands placed AFTER heredocs,
 * inside non-sink/expanding heredocs, or obfuscated with quotes/backslashes)
 * for hardline destructive or fetch-and-exec patterns.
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

/** Git global flags that consume the next separate argument token. */
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

/** Git global flags or env overrides that redirect which repository/worktree git operates on. */
const GIT_REPO_SELECTOR_FLAGS = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_REPO_SELECTOR_PREFIX_RE = /^(?:--git-dir=|--work-tree=|-C.)/;
const GIT_REPO_SELECTOR_ENV_RE = /^(?:GIT_DIR|GIT_WORK_TREE)=/;
const DIR_CHANGE_BINS = new Set(['cd', 'pushd', 'popd']);

const PROTECTED_BRANCH_RE = /^(?:main|master|origin\/main|origin\/master|head)$/i;
const SHELL_INTERPRETER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const MAX_SUBST_DEPTH = 16;

type SegmentChainOp = 'start' | 'seq' | '&&' | '||' | 'other';
interface ShellSegment {
  tokens: string[];
  prevOp: SegmentChainOp;
  inSubshell: boolean;
}

/**
 * Split a normalized command into inspectable shell command segments, handling
 * backslash escapes & line continuations, ANSI-C `$'...'` quoting, word-start `#`
 * comments, `<`/`>` redirections, lone `&` backgrounding, `&&`/`||`/`;`/`|`,
 * `$(...)` and backtick substitutions (with finite recursion depth), and
 * reporting unclosed quotes so callers can fail closed.
 */
function splitShellSegments(
  normalized: string,
  depth = 0,
): { segments: ShellSegment[]; hasUnclosedQuote: boolean } {
  if (depth > MAX_SUBST_DEPTH) {
    return { segments: [], hasUnclosedQuote: true };
  }

  const segments: ShellSegment[] = [];
  let current: string[] = [];
  let currentPrevOp: SegmentChainOp = 'start';
  let currentInSubshell = false;
  let parenDepth = 0;
  let tok = '';
  let inSingle = false;
  let inDouble = false;
  let inAnsiSingle = false;
  let ansiBuf = '';
  let hasUnclosedQuote = false;

  const pushTok = () => {
    if (tok.length > 0) {
      current.push(tok);
      tok = '';
    }
  };
  const pushSeg = (nextOp: SegmentChainOp) => {
    pushTok();
    if (current.length > 0) {
      segments.push({ tokens: current, prevOp: currentPrevOp, inSubshell: currentInSubshell });
      current = [];
      currentPrevOp = nextOp;
      currentInSubshell = parenDepth > 0;
    } else if (nextOp === 'other' || nextOp === '||' || nextOp === 'seq') {
      currentPrevOp = nextOp;
      currentInSubshell = parenDepth > 0;
    }
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else tok += ch;
      continue;
    }
    if (inAnsiSingle) {
      if (ch === '\\' && i + 1 < normalized.length) {
        ansiBuf += ch + normalized[i + 1];
        i++;
      } else if (ch === "'") {
        tok += decodeAnsiCString(ansiBuf);
        ansiBuf = '';
        inAnsiSingle = false;
      } else {
        ansiBuf += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < normalized.length) {
        if (normalized[i + 1] === '\n') {
          i++; // backslash-newline continuation inside double quotes
        } else {
          tok += normalized[i + 1];
          i++;
        }
      } else if (ch === '$' && normalized[i + 1] === '(') {
        let substDepth = 1;
        let j = i + 2;
        while (j < normalized.length && substDepth > 0) {
          if (normalized[j] === '\\' && j + 1 < normalized.length) { j += 2; continue; }
          if (normalized[j] === '(') substDepth++;
          else if (normalized[j] === ')') substDepth--;
          j++;
        }
        const inner = normalized.slice(i + 2, substDepth === 0 ? j - 1 : j);
        const sub = splitShellSegments(inner, depth + 1);
        for (const s of sub.segments) {
          segments.push({ tokens: s.tokens, prevOp: 'other', inSubshell: true });
        }
        if (sub.hasUnclosedQuote) hasUnclosedQuote = true;
        i = j - 1;
      } else if (ch === '`') {
        let j = i + 1;
        while (j < normalized.length && normalized[j] !== '`') {
          if (normalized[j] === '\\' && j + 1 < normalized.length) j += 2;
          else j++;
        }
        const inner = normalized.slice(i + 1, j);
        const sub = splitShellSegments(inner, depth + 1);
        for (const s of sub.segments) {
          segments.push({ tokens: s.tokens, prevOp: 'other', inSubshell: true });
        }
        if (sub.hasUnclosedQuote) hasUnclosedQuote = true;
        i = j;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        tok += ch;
      }
      continue;
    }

    // Outside quotes: handle backslash escapes and line continuations first
    if (ch === '\\') {
      if (i + 1 < normalized.length) {
        if (normalized[i + 1] === '\n') {
          i++; // line continuation — join lines seamlessly
        } else {
          tok += normalized[i + 1];
          i++;
        }
      }
      continue;
    }

    // Shell comment ONLY when `#` begins a new word
    if (ch === '#' && tok.length === 0) {
      while (i + 1 < normalized.length && normalized[i + 1] !== '\n') i++;
      continue;
    }

    // ANSI-C quoting $'...'
    if (ch === '$' && normalized[i + 1] === "'") {
      inAnsiSingle = true;
      ansiBuf = '';
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }

    if (ch === '$' && normalized[i + 1] === '(') {
      parenDepth++;
      pushSeg('other');
      currentInSubshell = true;
      i++;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      pushSeg('other');
      currentInSubshell = true;
      continue;
    }
    if (ch === ')') {
      pushSeg('other');
      if (parenDepth > 0) parenDepth--;
      currentInSubshell = parenDepth > 0;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      pushSeg('seq');
      continue;
    }
    if (ch === '|' && normalized[i + 1] === '|') {
      pushSeg('||');
      i++;
      continue;
    }
    if (ch === '|' || ch === '`') {
      pushSeg('other');
      continue;
    }
    if (ch === '&' && normalized[i + 1] === '&') {
      pushSeg('&&');
      i++;
      continue;
    }
    if (ch === '&') {
      // Lone `&` (background operator) terminates the current command segment
      pushSeg('other');
      continue;
    }
    if (ch === '<' || ch === '>') {
      // Redirections are token boundaries; consume `>&` / `<&` so fd duplications
      // like `git status 2>&1` keep `git status` in the same segment without
      // triggering a lone-`&` split.
      pushTok();
      if (normalized[i + 1] === '&' || normalized[i + 1] === ch) i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushTok();
      continue;
    }
    tok += ch;
  }
  pushSeg('other');
  if (inSingle || inDouble || inAnsiSingle) {
    hasUnclosedQuote = true;
  }
  return { segments, hasUnclosedQuote };
}

interface ParsedGitCandidate {
  subcommand: string;
  args: string[];
  hasRepoSelector: boolean;
  isDirectInvocation: boolean;
}

/**
 * Parse EVERY candidate `git` invocation in a command segment so deny rules
 * (`push`, `tag`, `merge`) inspect all candidates (including multiple `find -exec`
 * actions or `find -name git -exec git push ...`), while keeping
 * `isDirectInvocation` strictly limited to the segment's actual executed command
 * (after optional leading `VAR=val` / `command`) so non-executed `git` args can
 * never establish branch permission.
 */
function parseGitSegments(tokens: string[]): ParsedGitCandidate[] {
  const candidates: ParsedGitCandidate[] = [];
  let sawEnvRepoSelector = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (GIT_REPO_SELECTOR_ENV_RE.test(tok)) {
      sawEnvRepoSelector = true;
    }
    const cleaned = tok.replace(/^\{+/, '');
    const bin = cleaned.split('/').pop()?.toLowerCase();
    if (bin !== 'git') continue;

    // Direct invocation check is separate from deny-rule scanning: true ONLY when
    // this `git` token is the actual executed command of the segment.
    let isDirectInvocation = !tok.startsWith('{');
    if (isDirectInvocation) {
      for (let k = 0; k < i; k++) {
        const prefixTok = tokens[k];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(prefixTok) || prefixTok === 'command') continue;
        isDirectInvocation = false;
        break;
      }
    }

    let idx = i + 1;
    let hasRepoSelector = sawEnvRepoSelector;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t === '--') {
        idx++;
        break;
      }
      if (GIT_REPO_SELECTOR_FLAGS.has(t)) {
        hasRepoSelector = true;
        idx += 2;
        continue;
      }
      if (GIT_REPO_SELECTOR_PREFIX_RE.test(t)) {
        hasRepoSelector = true;
        idx++;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
        idx += 2; // skip flag and its operand
        continue;
      }
      if (t.startsWith('-')) {
        idx++;
        continue;
      }
      break;
    }
    if (idx < tokens.length) {
      candidates.push({
        subcommand: tokens[idx].toLowerCase(),
        args: tokens.slice(idx + 1),
        hasRepoSelector,
        isDirectInvocation,
      });
    }
  }

  return candidates;
}

/** True if a segment invokes a directory-changing builtin (`cd`, `pushd`, `popd`). */
function changesDirectoryScope(tokens: string[]): boolean {
  for (const t of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
    const cleaned = t.replace(/^\{+/, '');
    const bin = cleaned.split('/').pop()?.toLowerCase() ?? '';
    if (bin === 'builtin' || bin === 'command' || bin === 'then' || bin === 'do' || bin === 'else') continue;
    return DIR_CHANGE_BINS.has(bin);
  }
  return false;
}

/**
 * Extract embedded command strings passed to string-taking wrappers (`eval`,
 * `xargs`, `sh -c` / `bash -lc`, etc.) for recursive inspection.
 */
function extractWrappedCommandStrings(tokens: string[]): string[] {
  const embedded: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const cleaned = tokens[i].replace(/^\{+/, '');
    const bin = cleaned.split('/').pop()?.toLowerCase() ?? '';
    if (bin === 'eval') {
      const rest = tokens.slice(i + 1).join(' ').trim();
      if (rest) embedded.push(rest);
      break;
    }
    if (SHELL_INTERPRETER_BINS.has(bin)) {
      for (let j = i + 1; j < tokens.length; j++) {
        const a = tokens[j];
        if (a === '--') break;
        if (a === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
          const script = tokens[j + 1];
          if (script) embedded.push(script);
          break;
        }
        if (!a.startsWith('-')) break;
      }
    }
    if (bin === 'xargs') {
      // Skip xargs flags (and operands for common value flags) to inspect the
      // invoked command string when xargs runs a quoted command or shell wrapper.
      let j = i + 1;
      const xargsValFlags = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--replace', '--delimiter']);
      while (j < tokens.length) {
        const a = tokens[j];
        if (a === '--') { j++; break; }
        if (xargsValFlags.has(a)) { j += 2; continue; }
        if (a.startsWith('-')) { j++; continue; }
        break;
      }
      const rest = tokens.slice(j);
      if (rest.length > 0) {
        embedded.push(rest.join(' '));
      }
      break;
    }
  }
  return embedded;
}

/**
 * Determine the destination branch established by `git checkout` / `git switch`:
 *  - Stops parsing at `--`.
 *  - Accepts non-protected destinations ONLY for branch-creation options (`-b`, `-B`, `-c`, `-C`).
 *  - Accepts plain positional arguments ONLY when they match `PROTECTED_BRANCH_RE`.
 *  - Treats `-` (previous branch) and any other ambiguous target as unknown (`null`).
 */
function extractCheckedOutBranch(subcommand: string, args: string[]): string | null {
  if (subcommand !== 'checkout' && subcommand !== 'switch') return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '-b' || a === '-B' || a === '-c' || a === '-C') {
      const target = args[i + 1];
      if (!target || target === '-' || target.startsWith('-')) return null;
      return target;
    }
    if (a === '-') return null;
    if (a.startsWith('-')) continue;
    return PROTECTED_BRANCH_RE.test(a) ? a : null;
  }
  return null;
}

/** Non-git shell patterns that publish packages or write to GitHub. */
const UNATTENDED_NON_GIT_SHIP_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /(^|[\s;&|()])(?:npm|pnpm|yarn)\s+publish\b/i, label: 'npm/pnpm/yarn publish' },
  { re: /(^|[\s;&|()])cargo\s+publish\b/i, label: 'cargo publish' },
  { re: /(^|[\s;&|()])twine\s+upload\b/i, label: 'twine upload' },
  { re: /(^|[\s;&|()])gh\s+(?:pr\s+(?:merge|create)|release\s+create|api\b)/i, label: 'GitHub CLI write/release' },
];

function inspectUnattendedShellCommand(
  cmd: string,
  state: { knownCurrentBranch: string | null; sawOrInCurrentChain: boolean },
  depth: number,
): GuardVerdict {
  if (depth > 4) {
    return {
      blocked: true,
      reason: 'Unattended run guardrail: nested shell wrapper depth exceeded safety limit.',
    };
  }

  const executable = deobfuscateShellCommand(extractExecutableShellLines(cmd));
  const { segments, hasUnclosedQuote } = splitShellSegments(executable);
  if (hasUnclosedQuote) {
    return {
      blocked: true,
      reason: 'Unattended run guardrail: command contains an unclosed shell quote or excessive nesting and cannot be safely verified.',
    };
  }

  // 1. Inspect every git candidate & recursive string-taking wrapper per segment.
  for (const seg of segments) {
    // Control-flow proof: only an unambiguous `&&`-chain (with no `||` short-circuit
    // that could skip checkout with exit status 0, and outside subshells) proves
    // the preceding branch-creation command executed and succeeded.
    if (seg.prevOp === 'start' || seg.prevOp === 'seq') {
      state.knownCurrentBranch = null;
      state.sawOrInCurrentChain = false;
    } else if (seg.prevOp === '||') {
      state.knownCurrentBranch = null;
      state.sawOrInCurrentChain = true;
    } else if (seg.prevOp !== '&&') {
      state.knownCurrentBranch = null;
      state.sawOrInCurrentChain = true;
    }

    if (seg.inSubshell || changesDirectoryScope(seg.tokens)) {
      state.knownCurrentBranch = null;
    }

    const gitCandidates = parseGitSegments(seg.tokens);
    let directGitHandled = false;

    for (const git of gitCandidates) {
      if (git.subcommand === 'push') {
        return {
          blocked: true,
          reason: 'Unattended run guardrail: "git push" is blocked during autonomous/background runs (even with auto-approve enabled).',
        };
      }
      if (git.subcommand === 'tag') {
        return {
          blocked: true,
          reason: 'Unattended run guardrail: "git tag" is blocked during autonomous/background runs (even with auto-approve enabled).',
        };
      }
      if (git.subcommand === 'merge') {
        // Reject unattended merges unless this segment is a direct merge targeting
        // an explicitly created non-protected branch in the same repository via an
        // unambiguous `&&` chain.
        const isPermittedDest =
          git.isDirectInvocation &&
          !seg.inSubshell &&
          !git.hasRepoSelector &&
          seg.prevOp === '&&' &&
          !state.sawOrInCurrentChain &&
          state.knownCurrentBranch !== null &&
          !PROTECTED_BRANCH_RE.test(state.knownCurrentBranch);
        if (!isPermittedDest) {
          return {
            blocked: true,
            reason:
              'Unattended run guardrail: "git merge" is blocked during autonomous/background runs unless targeting an explicitly created non-protected branch in the same repository.',
          };
        }
        directGitHandled = true;
      }
    }

    // Update branch evidence strictly from a direct `git checkout`/`git switch`
    // invocation; invalidate `knownCurrentBranch` after any other HEAD-changing
    // git operation or intervening command whose effects cannot be established.
    const directGit = gitCandidates.find((g) => g.isDirectInvocation);
    if (directGit && (directGit.subcommand === 'checkout' || directGit.subcommand === 'switch')) {
      const canEstablishBranch =
        !seg.inSubshell &&
        !directGit.hasRepoSelector &&
        !state.sawOrInCurrentChain &&
        (seg.prevOp === 'start' || seg.prevOp === 'seq' || seg.prevOp === '&&');
      state.knownCurrentBranch = canEstablishBranch
        ? extractCheckedOutBranch(directGit.subcommand, directGit.args)
        : null;
    } else if (!directGitHandled) {
      state.knownCurrentBranch = null;
    }

    // Recursively inspect wrapped command strings (`eval`, `xargs`, `sh -c`, etc.)
    const wrapped = extractWrappedCommandStrings(seg.tokens);
    for (const innerCmd of wrapped) {
      if (innerCmd !== cmd) {
        const innerVerdict = inspectUnattendedShellCommand(
          innerCmd,
          { knownCurrentBranch: null, sawOrInCurrentChain: false },
          depth + 1,
        );
        if (innerVerdict.blocked) return innerVerdict;
      }
    }
  }

  // 2. Inspect non-git package publish & GitHub CLI shipping commands.
  for (const { re, label } of UNATTENDED_NON_GIT_SHIP_PATTERNS) {
    if (re.test(executable)) {
      return {
        blocked: true,
        reason: `Unattended run guardrail: "${label}" is blocked during autonomous/background runs (even with auto-approve enabled).`,
      };
    }
  }

  return { blocked: false };
}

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
    return inspectUnattendedShellCommand(cmd, { knownCurrentBranch: null, sawOrInCurrentChain: false }, 0);
  }

  return { blocked: false };
}
