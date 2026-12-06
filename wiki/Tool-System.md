# Tool System

Complete reference for all tools available to Vibe agents.

---

## Overview

Vibe's built-in tools are registered at orchestrator init and routed through the unified **`ToolExecutionPipeline`** (`tool-pipeline.ts`) and cross-engine **`harness-middleware.ts`** (`PiAgentLoop`, `MythosAgentLoop`, `LegacyAgentLoop`). Tools are categorized by capability and filtered by agent permissions, with deferred discovery via `tool_search`. (The Pry proxy bridge, approved MCP servers, and user-installed extensions can register additional tools at runtime.)

### Tool Categories

| Category | Tools | Required Permission |
|----------|-------|---------------------|
| File Read | `read_file`, `list_dir`, `search_code`, `glob`, `semantic_search` | `canRead` |
| File Write | `write_file`, `edit_file` | `canWrite` |
| Code Intelligence | `get_diagnostics`, `find_references`, `go_to_definition` | `canRead` (read-only TS compiler) |
| Shell | `bash` | `canExecute` |
| Git | `git_status`, `git_diff`, `git_log`, `git_stage`, `git_commit`, `git_fetch`, `git_pull`, `git_push` | `canGit` |
| Knowledge / Memory | `wiki_search`, `wiki_read`, `wiki_write`, `wiki_lint`, `compile_brain` | `canRead` (`canWrite` for `wiki_write`) |
| Binary | `binary_analyze`, `decompile`, Mona tools | `canAnalyzeBinary` |
| Browser & Visual | `browser_navigate`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_inspect`, `youtube_transcript`, `computer_use` | Special (`computer_use` in `DESTRUCTIVE_TOOLS`) |
| Knowledge graph | `graphify_query`, `graphify_path`, `graphify_explain` | `canRead` |
| Productivity | `email_list`, `email_read`, `email_send`, `calendar_list`, `calendar_create`, `calendar_delete` | Special |
| Security | `attack_path_generate`, `exploit_guidance_get`, `athena_ingest`, `atlas_matrix_get`, `probe_payload_select`, `evasion_mutate` | `canExecute` |
| Benchmark | `mojodojo_benchmark`, `mojodojo_profile`, `mojodojo_compare` | Special (requires MojoDojo connection) |
| Agent / System | `delegate`, `task_complete`, `update_task_list`, `tool_search` | Orchestrator / Harness |

Tools marked **(runner)** below run as the `vibe-agent` service account when it is installed — see [Tool runner](#tool-runner-service-account--ephemeral-sandbox).

---

## File Operations

### read_file (runner)

Read a file (budget-aware: large files are returned in parts). Records file `mtime` in `file-state-tracker.ts` to protect subsequent edits against external staleness.

```
Parameters:
  path: string     — File path (absolute, relative to the working directory, or ~/…)
  offset?: number  — First line to read
  limit?: number   — Number of lines

Security:
  - Path jail (working directory, /tmp, or a folder the user granted)
  - Hard-blocked locations (whole ~/.vibe, ~/.ssh, ~/.gnupg, ~/.aws, /etc/shadow, …) are refused
```

### write_file (runner)

Write or overwrite a file. Creates parent directories. Triggers automatic post-edit `[Auto-Diagnostics]` for TypeScript files.

```
Parameters:
  path: string     — File to create/overwrite
  content: string  — File contents

Security:
  - Path jail with write access (a read-only folder grant is not enough)
  - Per-session mtime staleness guard blocks overwriting externally modified files
  - Blocked in harness-enforced read-only Plan Mode
  - Hard-blocked locations refused, even with Path Jail Override
  - Approval card unless auto-approved or allowed by a saved rule
```

### edit_file (runner)

Replace the first occurrence of exact text in a file. Triggers automatic post-edit `[Auto-Diagnostics]` for TypeScript files.

```
Parameters:
  path: string     — File to edit
  oldText: string  — Exact text to find
  newText: string  — Replacement text

Security: same as write_file
```

### list_dir (runner)

```
Parameters:
  path?: string  — Directory (default: working directory)
```

### search_code (runner)

Search the codebase with a regex (ripgrep, grep fallback).

```
Parameters:
  query: string         — Regex pattern
  directory?: string    — Directory to search (default: working directory)
  filePattern?: string  — File glob (e.g. "*.ts")
  maxResults?: number
```

### glob (runner)

```
Parameters:
  pattern: string  — Glob pattern (e.g. "**/*.ts")
  path?: string    — Base directory
```

---

## Code Intelligence (Read-Only TypeScript Compiler)

Defined in `src/main/orchestrator/tools/code-intelligence.ts` — fast, read-only compiler intelligence that runs without spawning external builds:

- **`get_diagnostics`** — returns TypeScript compiler errors/warnings for a file or project.
- **`find_references`** — locates all symbol references at a given file/line/column.
- **`go_to_definition`** — resolves symbol definitions across the project.
- **`[Auto-Diagnostics]`** — after `write_file` or `edit_file` on TypeScript files, Vibe automatically appends fresh compiler diagnostics to the tool result so agents fix type errors immediately.

---

## Shell Execution

### bash (runner + Ephemeral Sandbox)

```
Parameters:
  command: string    — Command to run (/bin/bash -c)
  cwd?: string       — Working directory (default: the session's)
  timeout?: number   — Milliseconds (capped)
  isolated?: boolean — Run in a tmux session (long-running commands)

Behaviour:
  - Runs in its own process group: Stop and timeouts end everything the
    command started, not just the shell
  - Routed through vibe-agent and the Ephemeral Sandbox (bwrap / Podman / Docker)
  - GitHub credentials are scrubbed from the environment
```

**Blocked command patterns** (refused before running, with the reason shown to the model):
- `rm -rf /`, `mkfs.*`, `dd … of=/dev/…`, the fork bomb, `chmod -R 777 /`, `chown -R … /`
- piping into a shell (`… | sh`, `… | bash`) and `bash -c` / `sh -c` wrappers
- GitHub containment: the `gh` CLI, `git push` to a GitHub remote, wiring a GitHub remote, and raw calls to `api.github.com` / `uploads.github.com`

The tool registry adds its own command blocklist (destructive patterns, `~/.vibe`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, `/etc/passwd`, `curl|wget … | sh`).

---

## Git Operations (runner)

All take `cwd?: string` (repository directory, default: working directory).

| Tool | Extra parameters | Notes |
|------|------------------|-------|
| `git_status` | — | |
| `git_diff` | `staged?: boolean` | |
| `git_log` | `limit?: number` | |
| `git_stage` | `files: string[]` | approval card (risky) |
| `git_commit` | `message: string` | approval card (risky) |
| `git_fetch` | — | `git fetch --all --prune` |
| `git_pull` | — | fast-forward only |
| `git_push` | — | pushes to GitHub are blocked |

Remote operations require a configured upstream. When the tool runner is in use, git runs as `vibe-agent`, which does **not** have your SSH keys or tokens: pushes need credentials given to that account.

---

## Knowledge / Memory

### wiki_search / wiki_read / wiki_write / wiki_lint

The Karpathy LLM-wiki: an agent-owned synthesis wiki under `<cwd>/.vibe/wiki/` (pages + auto-maintained `index.md` + append-only `log.md`). The agent reads the wiki back instead of re-deriving.

```
wiki_search(query, limit?)   — search compiled pages (read-back)
wiki_read(page)              — read a page (or "index")
wiki_write(page, content)    — create/update a page (requires canWrite); auto-updates index + log
wiki_lint()                  — report orphan / stale / missing-from-index pages
```

### compile_brain

Compiles OpenBrain (persistent memory + tasks) into a readable Markdown wiki graph for Obsidian/Grimoire.

---

## Binary Analysis (runner)

### binary_analyze

```
Parameters:
  path: string  — Binary to analyze (file, readelf, objdump, nm, strings)
```

### decompile

Decompile with Ghidra (objdump fallback). `GHIDRA_HOME` is passed to the tool runner.

```
Parameters:
  path: string  — Binary to decompile
```

---

## Browser & Sandboxed `computer_use` Tools

Agent can automate browser interactions for verification (Puppeteer). If Puppeteer's bundled Chrome is missing, Vibe uses a system Chrome/Chromium (`PUPPETEER_EXECUTABLE_PATH`, `CHROME_PATH`, then the usual install paths).

### browser_navigate

Open a URL or local file.

```
Parameters:
  url: string  — URL or file:// path
```

### browser_screenshot

Capture page screenshot.

```
Returns:
  Base64-encoded PNG image
```

### browser_inspect

Get full DOM/HTML.

```
Returns:
  Page HTML content
```

### browser_click & browser_type

Interact with page elements.

```
Parameters:
  selector: string  — CSS selector
  value?: string    — For type: text to enter
```

### computer_use (Sandboxed Visual Automation)

Defined in `src/main/orchestrator/tools/computer-use.ts`. Provides coordinate-based visual browser interaction strictly locked to a **1280×800 headless Puppeteer viewport** (never controls the host desktop). Gated by `DESTRUCTIVE_TOOLS` approval, SSRF URL validation, and an explicit Settings toggle.

---

## Security Tools

### attack_path_generate

Generate attack graph from scan data.

```
Parameters:
  rawData: string  — nmap/nessus output or scan data

Returns:
  Structured JSON attack graph
```

### exploit_guidance_get

Get CVE-specific exploit guidance.

```
Parameters:
  vulnerability: string  — CVE ID or vulnerability description

Returns:
  Runbook with:
  - Reproduction steps
  - Metasploit modules
  - Manual commands
  - Remediation
```

### athena_ingest

Ingest security knowledge from external sources.

```
Parameters:
  sourceId: string  — Source identifier (hacktricks, payloadallthethings, lolbas)

Returns:
  Number of fragments ingested
```

---

## Agent & Harness Tools

### delegate

Delegate a task to a specialist agent (orchestrators only).

```
Parameters:
  agent_id: string  — Target agent ID
  task: string      — Task description
```

Sub-agents follow the parent run's approval setting: with approval on, their risky calls show the same card.

### task_complete

Ends the run with a summary (`summary: string`).

### tool_search

Deferred tool discovery (`tools/tool-search.ts`). Keeps prompt token overhead small by loading full schemas for secondary tools only when the model searches for them.

### update_task_list

Reports the agent's task list to the task drawer, ticket import and session tracking. It exists because with native tool calling (llama.cpp `--jinja`, cloud APIs) a model often answers with tool calls and **no** reply text, so a `<task_list>` block in text never arrives.

```
Parameters:
  tasks: string  — The FULL list, one task per line:
                   "- [ ] pending", "- [>] in progress", "- [x] done"
                   (a <task_list> block, a JSON array, or an array of
                   {content, status} objects are accepted too)
```

- Offered by Pi, Pi-Legacy and OpenMythos to every agent that has tools (not compaction, title or looker); the native AgentLoop does not offer it.
- Parsed with the same parser as `<task_list>` text, so task IDs match; a call takes precedence over text in the same reply.
- Never shows an approval card (it only updates the display).

---

## Security Model

Every engine (`PiAgentLoop`, `MythosAgentLoop`, `LegacyAgentLoop`) runs calls through the unified **`ToolExecutionPipeline`** (`tool-pipeline.ts`) and **`harness-middleware.ts`**, enforcing non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`):

1. **Plan Mode & Lifecycle Hooks** (`harness-middleware.ts`, `hooks-engine.ts`): blocks write/execute tools in read-only Plan Mode and executes `PreToolUse` / `PostToolUse` hooks (workspace `.vibe/hooks.json` is SHA-256 quarantined until approved).
2. **Exfiltration screen & MCP Quarantine** (`security/mcp-defense.ts`): arguments that look like a secret (private key, API key, JWT, GitHub/Slack token, large base64 blob) show a warning card. Only *Allow once* is offered, Auto-approve does not release it, and with no window it is blocked. Modified MCP server configs are SHA-256 quarantined.
3. **Folder access**: a file tool aimed outside the working directory, `/tmp` and granted folders shows a folder card (read or write). Hard-blocked locations get no card.
4. **Tool approval** by mode (Settings ▸ Permissions): *Ask for risky tools* (default `DESTRUCTIVE_TOOLS`, including `computer_use`), *Ask for every tool*, or *Auto-approve*. Saved and this-run rules skip the card.
5. **Parallel Execution**: `StreamingToolExecutor` starts read-only tool calls in parallel as soon as they stream in, while serializing mutating calls.

### Path Jail (`tools/path-jail.ts`) & `ConfigTrustGuard`

A file tool may use a path when it is inside:
- the working directory;
- the system temp folder (`/tmp`, `os.tmpdir()`), real path checked so a symlink in `/tmp` cannot lead outside;
- a folder the user granted (folder card or saved rule) — read grants do not allow writes, and the real path must be inside the grant too.

`ConfigTrustGuard` (`src/main/security/config-trust.ts`) enforces `0600`/`0700` user-owned permissions and symlink containment on Vibe config files. **Path Jail Override** (chat checkbox / Scope drawer) turns the jail off for non-blocked paths. Hard-blocked locations stay blocked.

### Hard-blocked locations

Refused for every tool, never offered on a card, not unlockable by any setting: **whole `~/.vibe`**, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, `/etc/gshadow`, `/etc/passwd`, `/etc/sudoers`, `/etc/ssh/` (reads and writes).

### Approval cards and saved rules

The run **waits** for the answer (Pi, Pi-Legacy, OpenMythos: no timeout; Stop withdraws the card). Buttons: **Deny**, **Allow once**, **Allow for this run**, **Always allow**, with a choice of what to keep:

| Rule | Matches |
|------|---------|
| Command prefix (e.g. `npm test`) | `bash` commands starting with it **and** with no `;`, `&&`, `|`, `>`, `<`, backticks or `$( )` |
| Folder (write) | `write_file`/`edit_file` inside the folder; also grants path-jail access |
| Tool | every call of that tool |

Saved rules live in `~/.vibe/permissions.json` (mode 600) and are listed/revoked in Settings ▸ Permissions. The chat's **Auto-approve tools** box can be switched on mid-run; it approves waiting tool cards (not folder or data-leak cards). The native AgentLoop (sub-agents, Legacy engine) shows Approve/Deny only, keeps its 60 s auto-deny, and honours saved rules.

### Tool runner (service account) & Ephemeral Sandbox

When the installer has created it, `bash`, the file tools, the git tools, `binary_analyze` and `decompile` run in the **vibe-tool-runner** service as the `vibe-agent` system account. Paired with the **Ephemeral Sandbox** (`sandbox.ts`: `bwrap` / Podman / Docker), it isolates `bash`, `tutor:run-tests`, lifecycle hooks, and Code Auditor verification gates. Vibe still makes every decision above and checks the path jail; the service + sandbox add the operating-system boundary: the agent can only touch folders shared with the `vibe` group (`vibe-agent-grant <folder>`), `/tmp`, and its own home. See [Configuration › Tool runner](Configuration.md#tool-runner-service-account).

Modes (Settings ▸ Permissions ▸ Tool runner):

| Mode | Service installed | Not installed |
|------|-------------------|---------------|
| Automatic (default) | always used; tools refused if unreachable | tools run as you |
| Always | always used; refused if unreachable | tools refused |
| Off | tools run as you | tools run as you |

### Output Spilling & Truncation

Tool outputs exceeding **30 KB** automatically spill to disk under `/tmp/vibe-outputs` (`tools/output-spiller.ts`), returning a concise preview plus the file path so the agent can inspect slices without blowing the context window. Remaining outputs are also capped against available context.

---

## See Also

- [Agent System](Agent-System.md) — Agent permissions and tool access
- [Security Features](Security-Features.md) — Security tools and trust boundaries in detail
- [Configuration](Configuration.md) — Permissions, tool runner and provider settings

---

*Last updated: December 2026*
