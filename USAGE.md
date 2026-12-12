# Vibe — Usage Guide

Complete reference for every panel, feature, and workflow in Vibe.

---

## Table of Contents

1. [Interface Overview](#interface-overview)
2. [Code Editor](#code-editor)
3. [File System Sidebar](#file-system-sidebar)
4. [Multi-Terminal](#multi-terminal)
5. [AI Chat Panel](#ai-chat-panel)
6. [AI Agent Panel](#ai-agent-panel)
7. [Prompt Optimization System](#prompt-optimization-system)
   - [Thinking Content Display](#thinking-content-display)
   - [Inline Prompt Suggestions](#inline-prompt-suggestions)
   - [Quick Templates](#quick-templates)
   - [Prompt Feedback Panel](#prompt-feedback-panel)
   - [Session Quality Score](#session-quality-score)
   - [Debug Mode](#debug-mode)
8. [Training Data Export](#training-data-export)
9. [Decompiler](#decompiler)
10. [Hex Viewer](#hex-viewer)
11. [Call Graph Viewer](#call-graph-viewer)
12. [Heap Visualizer](#heap-visualizer)
13. [GDB Debugger Panel](#gdb-debugger-panel-binary-workbench)
14. [Exploitation Toolkit](#exploitation-toolkit)
    - [ROP Chain Builder](#rop-chain-builder)
    - [Format String Helper](#format-string-helper)
    - [Shellcode Launcher](#shellcode-launcher)
    - [Memory Viewer](#memory-viewer)
    - [Cyclic Pattern Generator](#cyclic-pattern-generator)
15. [CTF Tools Panel](#ctf-tools-panel)
16. [JWT Decoder](#jwt-decoder)
17. [SQL Injection Helper](#sql-injection-helper)
18. [Process Manager](#process-manager)
19. [Network Analyzer](#network-analyzer)
20. [Git Panel](#git-panel)
21. [Global Search](#global-search)
22. [CTF Challenge System](#ctf-challenge-system)
23. [Skill Tree](#skill-tree)
24. [Gamification & XP System](#gamification--xp-system)
25. [Settings Panel](#settings-panel)
26. [Command Palette](#command-palette)
27. [Keyboard Shortcuts](#keyboard-shortcuts)

---

## Interface Overview

Vibe uses a three-column layout:

```
[Sidebar] | [Editor + Bottom Panels] | [Right Panels]
```

- **Sidebar** (left, resizable): File tree for the open project
- **Editor** (center): Monaco editor with tabs; bottom panels appear below
- **Right Panel** (right, resizable): AI, security tools, gamification

**Bottom panel tabs** (click any to open, × to close):
`⌨️ Terminal` `🔍 Decompiler` `💥 Exploit` `🐞 GDB` `🔢 Hex` `⛓️ ROP` `📝 FmtStr` `💉 Shellcode` `🧠 Memory` `🏗️ Heap` `📊 CallGraph`

**Right panel tabs**:
`🤖 Agent` `💬 Chat AI` `🌳 Skills` `🏆 Challenges` `⎷ Git` `🔎 Search` `📊 CTF` `⚙️ Proc` `🌐 Net` `💉 SQLi` `🎫 JWT` `⚙️ Config`

The **layout mode toggle** lives in the tool navigation bar. The window **× close button** is always visible in the title bar.

All panels use a **keep-alive** strategy: once a panel is first opened it stays mounted in the DOM and retains its state when you switch tabs. Collapsed panels are fully hidden (overflow hidden + display none) so they don't contribute blank space to the layout.
---

## Code Editor

The editor uses the full Monaco engine (same as VS Code).

### Opening Files

| Method | Action |
|--------|--------|
| Sidebar click | Opens file in a new tab |
| `Ctrl+O` | Native file picker |
| `File > Open File` | Native file picker |
| `File > Open Folder` | Opens folder in sidebar |
| Command Palette | `Ctrl+Shift+P` → "Open File" |

### Tab Management

- Click a tab to switch to it
- Click × on a tab to close it
- Modified files show `•` before the name
- `Ctrl+S` saves the active file to disk (clears modified indicator)
- `Ctrl+Shift+S` saves as (file picker)

### AI Autocomplete

- `Ctrl+Shift+Space` toggles inline AI autocomplete
- When active, a ghost-text suggestion appears as you type
- Press `Tab` to accept, `Esc` to dismiss
- The configured AI provider generates the completion using the current file context

### Language Detection

Monaco automatically detects language from the file extension. Syntax highlighting and basic IntelliSense work out of the box for all common languages.

---

## File System Sidebar

The sidebar shows a file tree for the currently open folder with a single-row toolbar:

`Link Folder | ← (Back) | ↑ (Up) | New File | Open Directory`

- **Link Folder**: toggles two-way sync between the File Explorer folder and the active orchestrator session's working directory (`cwd`)
- **Open folder**: `Ctrl+Shift+O`, the toolbar **Open Directory** button, or `File > Open Folder`
- Click any file in the tree to open it directly in the editor
- Directories expand/collapse on click and show file sizes
- Binary files (`.elf`, `.exe`, `.bin`, `.so`, `.dll`) can be opened with the decompiler via `Binary > Open Binary` (`Ctrl+Shift+D`) or by using the menu

---

## Multi-Terminal

Click `⌨️ Terminal` in the bottom bar to open the terminal panel.

- A real PTY using `node-pty` + `xterm.js` with 256-color support
- Opens in the project root directory (or home if no project is open)
- Full terminal emulation: arrow keys, tab completion, job control, resize
- Multiple terminals: click `+` to add a new terminal tab, × to close
- `Ctrl+K` clears the active terminal
- **VibeMux** (`Mux` tab in the Agent panel) provides a Rust/Ratatui terminal multiplexer backed by an in-house Rust VT engine (replacing `libghostty-vt`) for split terminal/orchestrator panes

The terminal runs your system's default shell (`$SHELL`, or `bash` as fallback).

---

## AI Chat Panel

Click `💬 Chat AI` in the right panel.

### Starting a Conversation

1. Type your message in the input box at the bottom
2. Press `Enter` to send (`Shift+Enter` for newline)
3. The AI response streams in real-time

### Provider Selection

Use the provider/model dropdowns at the top of the panel:

| Provider | Available When |
|----------|---------------|
| Ollama | Ollama reachable at the configured endpoint (default `http://localhost:11434`; see [Ollama Endpoint](#ollama-endpoint)) |
| llama.cpp | `llama-server` reachable (supports API key, `--jinja` native tools, `--mmproj` vision) |
| Anthropic (Claude) | API key saved in Settings (supports `cache_control` prompt caching, PDF attachments, Batch API) |
| OpenAI | API key saved in Settings (Chat + `/v1/responses` & Codex models, Batch API) |
| Google Gemini | API key saved in Settings (supports PDF/Audio/Video attachments, grounded web search) |
| OpenRouter | API key saved in Settings |

**Frontier Provider Features:**
- **Prompt Caching & Cost Controls** — `cache_control` prompt caching with a live USD cost & cache-savings meter, configurable spend cap, and a 50%-off Batch API runner for offline/bulk jobs.
- **Native Multimodal Attachments** — attach PDFs (Claude / Gemini), Audio & Video (Gemini), and pasted screenshots directly to prompts.
- **Provider-Native Grounded Web Search** — grounded citations render as **Citation Pills** with one-click **Save to Library**.

### Code Blocks

Responses containing code are syntax-highlighted. A "Copy" button on each code block copies it to the clipboard.

### Multiple Sessions

Each session is independent. The panel maintains session history for the current app session. Sessions are not persisted between app restarts.

### Exporting Training Data

Any conversation in the AI Chat panel can be exported as JSONL for model fine-tuning. See [Training Data Export](#training-data-export).

---

## AI Agent Panel

Click `🤖 Agent` in the right panel. The Agent is the default panel on startup.

The Agent is an autonomous AI loop with access to real tools. Across **Pi.dev**, **OpenMythos**, and **Legacy** engines, active command/tool execution calls render in consistent **gold/amber** blocks and completed tool responses/reads render in **green** blocks.

| Tool Group | Description |
|------------|-------------|
| Read/write files | Read and write files via the path-jailed tool pipeline (`read_file`, `write_file`, `edit_file`, `list_dir`, `glob`) |
| Run shell & background processes | Execute commands (`bash`, OOM-scoped via `systemd-run --user --scope` when available, routed through `vibe-agent` / Ephemeral Sandbox) plus managed background process tools (`process_start`, `process_output`, `process_input`, `process_stop`, `process_list`) |
| Search code | Grep across directories with file pattern filter (`search_code`, `semantic_search`), plus deferred `tool_search` |
| Code Intelligence & Post-Edit Diagnostics | Read-only `get_diagnostics`, `find_references`, `go_to_definition`, plus automatic multi-language post-edit LSP/CLI diagnostics (`post-edit-diagnostics.ts`) showing only newly introduced errors |
| Binary & Direct Reverse Engineering | `binary_analyze`, `decompile`, plus direct RE tools: `callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, and sandboxed `gdb_run` |
| IDE Engine Tools | Direct tools for **AutoResearch** (`autoresearch_*`), **MojoDojo** (`mojodojo_*`), **The Library** (`library_list`/`search`/`read`/`add_*`, read & raw-source ingest only), and **Benchmark** (`benchmark_*`). **Meta-Harness** is intentionally kept user-only via the UI |
| Workflows, Delegation & Bundled Skills | `delegate`, `resume_subagent`, `run_fresh_review` (isolated `/review`), `write_handoff_doc` (`/handoff`), `land_side_branch_pr` (gated `/land`), `icm_install_tools`, `icm_validate`, and workspace-bound `read_skill_resource` |
| Browser & Visual Automation | Headless Puppeteer (`browser_*`) and sandboxed visual `computer_use` (1280×800 viewport) |
| Attack Path AI & Security | `attack_path_generate`, `exploit_guidance_get`, `athena_ingest`, `atlas_matrix_get`, `probe_payload_select`, `evasion_mutate` |

### Agent Harness & Workspace Workflows

All three agent engines (`PiAgentLoop`, `MythosAgentLoop`, `LegacyAgentLoop`) share the unified `harness-middleware.ts` runtime:
- **Iteration Step Budget (`0` = Unlimited, Default `500`)** — primary coding/orchestrator agents default to **500** steps (`iteration-limits.ts`). Enter `0` in the Orchestrator or TUI step-limit field to run with **unlimited** steps, or enter any positive integer ceiling. Leaving the override cleared follows the selected agent's default.
- **StatusBar Model Read/Write `tok/s` Throughput** — the bottom StatusBar displays live prompt-processing (read) and token-generation (write) speeds in `tok/s` right next to the context meter.
- **Inline `Esc`-`Esc` Prompt Rewind** — press `Esc` twice in the Orchestrator input to step backward/forward (`←`/`→`) through prior user prompts and press `Enter` (`Fork & Edit`) to fork the session at that turn with the prompt restored for editing.
- **Resumable Sub-Agents & Self-Healing MCP** — delegated sub-agent runs persist in `subagent-store.ts` and can be continued via `resume_subagent`; MCP servers auto-reconnect on disconnect and render interactive **MCP Elicitation** cards when a server requests structured user input.
- **Prompt-Cache Clock & Provider Failover** — tracks cache warmth (`orchestrator:get-cache-clock`), supports opt-in idle cold-cache compaction (`orchestrator:set-idle-compact`), and automatically fails over across configured `fallbackProviders` on 429/auth/transient errors.
- **VibeMux OSC `7501` / `7577` Telemetry** — Vibe CLI emits `OSC 7501` (agent state badges) and `OSC 7577` (resumable session metadata) parsed natively by `vibe-mux`.
- **Plan Mode (Read-Only)** — toggle harness-enforced read-only exploration before allowing edits.
- **Session Forking & Zero-Commit Checkpoints** — fork a session from any turn or snapshot/restore workspace state without creating git commits.
- **Worktree A/B Arena** — run competing models/prompts side-by-side in isolated git worktrees and compare diffs.
- **Remote SSH Workspaces** — connect the editor and agent workflows to remote hosts over SSH.
- **Hierarchical Project Rules** — automatically loads `CLAUDE.md`, `AGENTS.md`, and `.vibe/rules/*.md` into agent context.
- **Lifecycle Hooks** — deterministic `PreToolUse`, `PostToolUse`, and `PreCompact` hooks (workspace `.vibe/hooks.json` is SHA-256 quarantined until approved).
- **Runtime Safety & Reliability Guards** — `StreamingToolExecutor` early parallel read-only execution, per-session `mtime` staleness guard before edits, recent-window doom-loop detection (avoids over-correcting legitimate verification re-reads), Unicode prompt-injection sanitization (`tool-sanitize.ts`), streaming-safe **live secret redaction** (`secret-redactor.ts`), cache-aware compaction with atomic tool-pair grouping, and automatic >30 KB output spilling to `/tmp/vibe-outputs`.

### Unified Workflows Panel & Slash-Command Palette

The tabbed **Workflows** panel (replacing the standalone SpecKit panel) brings three workflow suites together, and every command is also accessible directly from the Orchestrator prompt box via the live **`/` Slash-Command Palette**:

1. **SpecKit** — six-step spec-driven workflow (`/speckit.constitution`, `/speckit.specify`, `/speckit.clarify`, `/speckit.plan`, `/speckit.tasks`, `/speckit.implement`) with ticket task import.
2. **ICM Architect** — structured knowledge/context-map scaffolding and validation (`/icm.build`, `/icm.restructure`, `/icm.walk-test`, `/icm.check-links`, `/icm.viz`, `/icm.index`, `/icm.check-quotes`, `/icm-architect`), plus an interactive **ICM Graph Viewer** modal (`IcmGraphModal`) that opens workspace-validated source files on click.
3. **Engineering Workflows** — 11 bundled engineering skills (`/vplan`, `/grilling`, `/grill-with-docs`, `/domain-modeling`, `/codebase-design`, `/improve-codebase-architecture`, `/feedback-triage`, `/handoff`, `/show-me`, `/upstream-pr`, `/wait-what`) plus `/simplify`, `/rebase`, `/releasenotes`, isolated fresh-agent **`/review`** (`run_fresh_review`), and side-branch PR publishing **`/land`** (`land_side_branch_pr`, which keeps `main`/`master` blocked, scans full outgoing commit history + merge commits for secrets, and requires explicit interactive approval displaying every push remote URL).

### Background Activity Monitor & Opt-In Background LLM Permissions

The Orchestrator footer includes a live **Background Activity Monitor** (`BG: idle` when quiet, pulsing amber badge when active, red warning badge if a stop hook failed):

- **Full Backend Visibility & Stop Controls** — shows every active background LLM/agent task (`meta-harness`, `passive-optimizer`, `memory-extraction`, `autoresearch`, `benchmark`, `parallel-session`) with elapsed time, provider/model detail, per-task **■ Stop** (or **↻ Retry** on failure), and **■ Stop All**. Entries stay visible in `stopping…` until the owning backend task confirms termination.
- **Opt-In Background LLM Toggles (Both Off by Default)**:
  - **Auto Meta-Harness Optimization** (`passiveOptimizationEnabled`) — off by default; when enabled, allows background Meta-Harness evaluations after 10+ traces.
  - **LLM Memory Extraction** (`llmMemoryExtractionEnabled`) — off by default (fast local heuristic extraction still runs with zero generative LLM calls). When enabled, sends **only your unquoted message** (excluding assistant output, fenced code blocks, blockquotes, and long quoted passages) to your tier-routed provider (which may differ from the foreground chat model, including cloud providers if configured), disallows standing `instruction` entries, and saves only verbatim quotes verified against your message.

### Browser & Sandboxed `computer_use` Tools

When the agent needs to verify web content or interact with a UI, it can use:

- `browser_navigate`: Opens a URL or a local file (`file://`).
- `browser_screenshot`: Captures a base64 PNG of the current page.
- `browser_inspect`: Dumps the full DOM/HTML for structural analysis.
- `browser_click` & `browser_type`: Interacts with forms and buttons.
- `computer_use`: Sandboxed visual interaction locked to a **1280×800 headless Puppeteer viewport**, gated by `DESTRUCTIVE_TOOLS`, SSRF checks, and an explicit Settings toggle.

### Browser Verification Toggle

A **"Verify with Browser"** checkbox is available in the Agent input area.

- When enabled, Vibe automatically instructs the agent to use browser tools to verify its own output after completing a task (e.g., checking if a generated HTML page renders correctly).
- This is useful for front-end development, ensuring accessibility, or verifying complex web-based exploits.

### Cross-Model Autonomous Code Auditor

Vibe includes an in-app **Cross-Model Code Auditor** (`auto-auditor.ts`, `verify-gate.ts`) to catch bugs and regressions using an independent model:
1. Pick a distinct **Auditor model** (separate from the Author model) in the Auditor panel.
2. The Auditor performs a strictly **read-only** review and emits structured findings.
3. The Author enters a disposition loop: **`FIX`**, justified **`OVERRIDE`**, or **`DEFER`**.
4. A deterministic **Verification Gate** (routed through `vibe-agent` / Ephemeral Sandbox) validates the final state.
5. Supports **Branch Review** (`main...HEAD`) and **GitHub PR Review** (`#N`) with one-click **Markdown export**.
6. Benchmark pairings from the CLI with the 15-fixture eval suite: `npm run eval:auditor -- --offline` or `npm run eval:auditor -- --live --author <provider/model> --auditor <provider/model>`.

### Security Autonomous Execution

The Security Agent can autonomously drive offensive-security and reverse-engineering tooling through its agent tools:

- **attack_path_generate**: transforms raw `nmap` or `nessus` output into a structured **attack graph** (JSON), surfacing host relationships and potential exploit paths.
- **exploit_guidance_get**: when a vulnerability is identified, fetches a detailed runbook containing reproduction steps, relevant Metasploit modules, and manual shell commands.
- **Direct RE tools**: `callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, and sandboxed `gdb_run`.

### Approvals, Permissions & Trust Boundaries

**Approval cards.** When the agent wants to run a risky tool (by default `bash`, `write_file`,
`edit_file`, `git_stage`, `git_commit`, `email_send`, `calendar_create`, `calendar_delete`, `computer_use`), the run
**strictly pauses and waits** for your answer across every engine (including queued turns waiting for GPU permits):

| Button | Effect |
|--------|--------|
| **Deny** | The tool is not run; the agent is told not to retry it |
| **Allow once** | Runs this call only |
| **Allow for this run** | Keeps the rule chosen in the dropdown until the run ends |
| **Always allow** | Saves the rule (review/revoke it in Settings ▸ Permissions) |

The dropdown offers, depending on the call: shell commands starting with a prefix (e.g. `npm test` —
never matches a command with `;`, `&&`, `|`, redirects or `$( )`), writing files in that folder, or
any call of the tool. **Stop** withdraws the card. Sub-agents run by the native loop show a simpler
Approve/Deny card that auto-denies after 60 s.

**Auto-approve tools** (checkbox under the input) skips standard risky-tool cards. It takes effect immediately, even for
a running agent, and approves a card that is already open — but it **never** waives data-leak cards, folder-access cards, or explicit `/land` remote push approvals.

**Folder access & Hard-Blocks.** File tools work in the project folder and `/tmp`. Bare root paths (`/`) are blocked from silent access. A path elsewhere shows a
*Folder Access Requested* card (read or write); allowing it for the run or always grants that folder.
The entire `~/.vibe` directory, plus `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, and similar sensitive paths are **hard-blocked** for every tool (even with Path Jail Override). **ConfigTrustGuard** also verifies `0600`/`0700` user-owned permissions and symlink containment on Vibe config files. **Path Jail Override**
(checkbox next to Auto-approve) lifts the folder restriction for non-blocked paths.

**Live Secret Redaction, MCP Defense & SHA-256 Quarantine.** `secret-redactor.ts` masks registered API keys, OAuth tokens, `Authorization` headers, and secret assignments across streaming text/thinking deltas, tool args/outputs, approval previews, spilled files, and JSONL training exports. If a tool call's arguments look like a secret (private key, API key or token, large
base64 blob), a *Possible Data Leak* card shows what was found and offers only *Allow once*.
Auto-approve does not skip it. External MCP servers (`mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) are **SHA-256 quarantined** on change and follow non-invertible precedence: `System > Hard-Blocked > User ~/.vibe/* > Workspace`.

**Settings ▸ Permissions** — choose *Ask for risky tools* / *Ask for every tool* / *Auto-approve*,
edit which tools count as risky, revoke saved rules, and pick where tools run (below).

**Task list.** The agent's plan appears in the task drawer from a `<task_list>` block in its reply or
from the `update_task_list` tool (used by models that call tools without writing text); the tasks are
also synced to the Ticket Tracker.

**Images & Attachments.** Paste a screenshot (`Ctrl+V`) or attach PDFs / Audio / Video into the input.
The model must support the modality: Ollama vision models, cloud models (Claude/Gemini for PDF; Gemini for Audio/Video), or a llama.cpp server started with
`--mmproj`. A llama.cpp server without vision tells the model the image couldn't be shown.

### Using the Agent

1. Describe your task in plain English (or type `/` to open the Slash-Command Palette)
2. Press Enter or click Send
3. The agent plans, executes tools, observes results, and reports back
4. Follow-up messages continue the same conversation thread

### Custom Personas

You can create custom agent personas in the Settings panel. A few things to know:

- Custom persona IDs are automatically prefixed with `custom-` to avoid conflicts with built-in agent names (e.g., a persona named "Sisyphus" gets the ID `custom-Sisyphus`)
- New custom personas default to **500** max iterations (set `0` for unlimited)
- Custom personas receive proper model assignments and appear in the orchestrator state like any built-in agent
- You can name a custom persona after any built-in agent without overwriting it

### Example Prompts

```
Find all functions in main.c that call gets() and tell me if any are exploitable.
```

```
Analyze the binary ./challenges/baby_pwn and tell me the offset to rip.
```

```
/review
```

```
/vplan Add streaming CSV export to the benchmark panel
```

**Where tools run.** With the service account installed (`./install.sh` does this), shell, file, git, and
binary tools run as the `vibe-agent` system user, backed by the **Ephemeral Sandbox** (`bwrap` / Podman / Docker) for `bash`, `gdb_run`, `tutor:run-tests`, lifecycle hooks, and Code Auditor verification gates. The operating system limits them to folders you
share with `vibe-agent-grant /path/to/project`, plus `/tmp` — not the rest of your home folder, and
not your SSH keys or tokens. Files the agent creates stay editable by you. Without the service (or
with Settings ▸ Permissions ▸ Tool runner set to *Off*) tools run as your user, limited only by
Vibe's own checks above. If the service is installed but unreachable, tools are refused rather than
run as you — usually fixed by logging out and back in once after installing.

### Project-Bound Sessions & Parallel Slots

- **File Browser ↔ Session Sync:** Use the **Link Folder** button in the File Explorer toolbar to bind the active session's working directory (`cwd`) and inject a `<workspace_context>` block (project path, git branch, top-level entries) into the system prompt. Switching sessions in the **Session Switcher** (grouped by project) syncs the File Browser back to that project.
- **Parallel Multi-Session Slots:** Run up to 4 concurrent sessions in `ParallelSessionsBar`, each with its own project directory badge and optional detached git worktree isolation. Closing a slot recycles its slot number to the lowest available slot (`Slot 1..4`).
- **Unified Composer Toolbar:** `Attach PDF / Media`, `Checkpoints`, `Worktree A/B Arena`, `Web Search`, `Plan Mode`, `Fork`, `Auto-Audit`, and `Audit Diff` share a single compact horizontal row right above the prompt box.

### 3-Way Compaction Mode

Choose how context compaction is managed from either the **Context Monitor** (Orchestrator drawer) or **Settings → Models**:

- **Harness (`deterministic`):** Deterministic Layer 1 observation masking and round-atomic clamping only (zero extra LLM calls).
- **Hybrid (`hybrid`, default):** Deterministic Layer 1 first, with automatic Layer 2 LLM summarization fallback at threshold.
- **Model (`model`):** Exposes the `compact_context` tool (allowed in Plan Mode as well) so the model decides *when* and *what* to compact; the harness stays hands-off until the ≥90% overflow safety guard.

---

## Prompt Optimization System

Vibe includes an intelligent prompt feedback system that helps you write better prompts and get better results from AI agents.

### Thinking Content Display

When using models that support reasoning (Claude with thinking, Qwen, etc.), the agent's thought process is shown as collapsible blocks:

- Click **▶ 🧠 thinking** to expand and see how the model reasoned
- The thinking content is collapsed by default to keep the UI clean
- All thinking content is preserved in session history for review

### Inline Prompt Suggestions

As you type in the chat input, Vibe analyzes your prompt in real-time and shows a quality indicator:

| Indicator Color | Meaning |
|-----------------|---------|
| 🟢 Green (75-100) | Well-structured prompt |
| 🟡 Yellow (50-74) | Could be improved |
| 🔴 Red (0-49) | Vague or missing context |

The indicator appears below the input box and shows:
- Quality score (0-100)
- First suggestion for improvement (if any)

**Tips for better prompts:**
- Be specific about what you want
- Include relevant context (file paths, error messages, what you tried)
- State the expected outcome
- Break complex tasks into smaller steps

### Quick Templates

Click the **📋 Templates** button next to the send button to access pre-built prompt templates:

| Template | Best For |
|----------|----------|
| Generate Function | Writing new functions with tests |
| Debug Error | Troubleshooting errors with context |
| Code Review | Reviewing code for bugs/security |
| Refactor | Improving existing code |
| Explain Code | Understanding unfamiliar code |
| Plan Implementation | Architecting new features |

Clicking a template inserts it into the chat input with placeholders like `[language]`, `[paste error]`, etc. — just replace them with your specifics.

### Prompt Feedback Panel

For deeper analysis beyond the inline indicator, click the **✍️ Feedback** tab in the Agent panel. It has three sub-tabs:

- **Analyze** — pick a target framework (Orchestrator, ClaudeCode, QwenCode, HermesAgent, Classic), paste or type a prompt, and click **Analyze Prompt**. You get a quality-score breakdown (specificity, context, structure, actionable) plus an optimized rewrite you can copy.
- **Guide** — generate a prompt-optimization guide for a framework and download it as a markdown file.
- **History** — revisit previously analyzed prompts.

It is backed by `src/main/orchestrator/prompt-feedback-engine.ts` (analysis) and the `orchestrator:prompt-feedback-guide` IPC handler (guide generation).

### Session Quality Score

A badge near the chat input shows your aggregate prompt quality:

| Badge | Meaning |
|-------|---------|
| `↑ 82` | Improving (recent prompts better than earlier) |
| `→ 75` | Stable quality |
| `↓ 60` | Declining (consider using templates) |

This score is calculated from your prompt history and updates as you analyze more prompts.

### Debug Mode

Enable debug mode to troubleshoot agent behavior:

1. In the Orchestrator panel, find the **Debug Mode** toggle (⚫/🟢)
2. When enabled, the agent logs:
   - Task list detection events
   - Stream events with request IDs
   - Parsing strategies and results
   - Iteration counts and hashes

**Exporting Debug Logs:**

1. With debug mode enabled, click **Export** next to the Clear button
2. A `.txt` file downloads with timestamped logs
3. Share this file when reporting issues

---

## Athena Knowledge Base

Click `🧠 Athena` (integrated under AI section) to manage the engine's security knowledge.

Athena is a background ingestor that scrapes and classifies data from top security wikis:

| Source | Description |
|--------|-------------|
| **HackTricks** | Comprehensive pentesting and cloud exploitation wiki |
| **PayloadsAllTheThings** | Vast collection of web and binary payloads |
| **LOLBAS** | Living Off The Land binaries and scripts |

- **Autonomous Ingestion**: Athena pulls recent updates from GitHub wikis and parses them into structured "Fragments" (code snippets, commands, payloads).
- **RAG Integration**: These fragments are indexed into the Orchestrator's semantic memory, allowing the Security Agent to suggest techniques used by real-world threat actors.

---

## Training Data Export

Any AI Chat or Agent session can be exported as JSONL for use as fine-tuning data in tools like MojoDojo.

### From AI Chat Panel

1. Complete a conversation in the AI Chat panel
2. Click the **Export Training Data** button (appears when there are at least 2 messages)
3. A save dialog appears with a default filename like `vibe-training-1709561234000.jsonl`
4. Each user/assistant exchange is saved as one JSONL line in ShareGPT format:

```json
{"conversations": [{"from": "human", "value": "..."}, {"from": "gpt", "value": "..."}]}
```

### Format

The export produces a valid JSONL file where each line is a complete JSON object. This format is directly compatible with:
- MojoDojo `specialize sft` training pipeline
- HuggingFace `datasets` library
- Axolotl, LLaMA-Factory, and other fine-tuning frameworks

### Batch Export

The `export-training-data` IPC channel also supports writing arbitrary JSONL content to disk. Use the Agent to generate and batch-export conversations programmatically.

---

## Decompiler

Click `🔍 Decompiler` in the bottom tabs.

### Loading a Binary

- Use `Binary > Open Binary` from the menu (`Ctrl+Shift+D`)
- Or drag a binary file path into the Decompiler panel
- Alternatively, open from the File sidebar (binaries open in the decompiler automatically)

### Analysis Methods

| Method | When Used | Output |
|--------|-----------|--------|
| Ghidra headless | Ghidra home is configured and `analyzeHeadless` exists | C pseudocode for up to 50 functions |
| objdump fallback | Ghidra not configured or unavailable | Raw x86-64 disassembly |

Both modes also include:
- ELF/PE header info (`readelf -h`)
- String extraction (`strings | head -100`)

### Ghidra Integration Details

When Ghidra is configured:

1. A project directory is created at `~/.vibe_ghidra/`
2. A Python post-analysis script (`vibe_decompile.py`) is written and executed via `analyzeHeadless`
3. The script decompiles up to 50 functions using the DecompInterface API
4. Output is written to `~/.vibe_ghidra/decompiled.txt` and displayed in the panel

Each analysis creates/overwrites the same project (`vibe_project`) with `-overwrite` to avoid accumulating stale data.

---

## Hex Viewer

Click `🔢 Hex` in the bottom tabs.

- Enter or paste a file path in the path input, then click "Load"
- Displays a hex dump of the file in classic `xxd`-style format (hex bytes + ASCII sidecar)
- Navigate with the scrollbar
- Copy any section by selecting text in the panel

---

## Call Graph Viewer

Click `📊 CallGraph` in the bottom tabs.

- Enter a binary path and click "Analyze"
- `objdump -d` is run on the binary and the output is parsed to extract function definitions and `call`/`callq` instructions
- The result is an interactive graph showing which functions call which
- Nodes are sized proportionally to function size (line count)
- Up to 150 functions are displayed (PLT stubs are filtered out)
- Click a node to highlight it and see its callees

---

## Heap Visualizer

Click `🏗️ Heap` in the bottom tabs.

- Enter a process PID and click "Analyze"
- Reads `/proc/PID/maps` to find the heap region
- Reads up to 64 KB of heap memory from `/proc/PID/mem` and displays as hex dump
- Shows: heap start/end addresses, total size, and the raw hex dump

**Note**: Reading `/proc/PID/mem` requires either root access or that the target process is owned by the same user. The panel shows a permission message if the read fails.

---

## GDB Debugger Panel (Binary Workbench)

Click `🐞 GDB` in the bottom tabs.

- Integrated into the **Binary Workbench** (`targetStore`), keeping the active target binary synced across the Decompiler, Hex Viewer, Call Graph, Heap Visualizer, and GDB
- Runs a **sandboxed GDB** PTY session (or GDB+PWNDBG if installed)
- Type GDB commands directly in the panel
- `run`, `break`, `info registers`, `x/20xg $rsp` — all standard GDB commands work
- PWNDBG commands (`vis_heap_chunks`, `cyclic`, `rop`, etc.) work if PWNDBG is installed
- GDB exits cleanly when you type `quit`; the panel shows "GDB session ended"

### Tips

```gdb
# Open a binary
file ./baby_pwn

# Set a breakpoint at main
break main

# Run with arguments
run AAAA

# Examine the stack
x/20xg $rsp

# Check if stack canary is present
info proc all
```

---

## Exploitation Toolkit

Click `💥 Exploit` in the bottom tabs to open the Exploitation panel, which contains multiple sub-tools.

### Cyclic Pattern Generator

Generates a de Bruijn sequence to find overflow offsets.

**Generate**:
1. Enter length (e.g., `200`)
2. Click "Generate" — uses pwntools `cyclic()` if available, JS fallback otherwise
3. Copy the pattern and send it as input to the vulnerable program

**Find Offset**:
1. When the program crashes, the value in `$rip`/`$eip`/`$rsp` is the cyclic subsequence
2. Paste that value into the "Find Offset" field and click "Find"
3. Uses pwntools `cyclic_find()` or JS string search
4. The exact byte offset to the return address is reported

### ROP Chain Builder

Finds and assembles ROP gadgets from a binary.

1. Enter the binary path and click "Find Gadgets" (runs `ROPgadget --binary <path>`)
2. Gadgets appear in the list with addresses
3. Click gadgets to add them to the chain
4. Edit the chain to insert data (addresses, values)
5. Click "Copy Chain" to get the pwntools-ready `flat()` payload

**Requires**: `ROPgadget` installed (`pip3 install ROPgadget`)

### Format String Helper

Builds format string exploits.

1. Enter the number of bytes to the format string on the stack (the offset — find with `%p.%p.%p...`)
2. Enter a target address to read or write
3. Choose mode: **Read** (`%s` at offset) or **Write** (`%n` writes)
4. The panel generates the exploit string with correct padding and offset
5. Copy and send as input to the vulnerable `printf(buf)` call

### Shellcode Launcher

Manages shellcode for binary exploitation practice.

1. Paste raw shellcode bytes (hex or escaped format)
2. Click "Encode" to produce the bytes in different formats (hex string, C array, pwntools `asm()`)
3. Click "Copy" to grab the formatted shellcode for your exploit script

### Memory Viewer

Reads and displays process memory regions.

1. Enter a PID (or use the auto-detected process list)
2. Select a memory region from the list (populated from `/proc/PID/maps`)
3. Click "Read" to hex-dump up to 4 KB from that region
4. Useful for examining heap, stack, and mapped library regions at runtime

---

## CTF Tools Panel

Click `🎮 CTF` in the right panel.

A collection of encoding, decoding, and crypto utilities for CTF challenges:

| Tool | Description |
|------|-------------|
| Base64 Encode/Decode | Standard base64 with padding handling |
| ROT13 | Caesar-13 rotation |
| Hex Encode/Decode | ASCII ↔ hex string |
| URL Encode/Decode | `encodeURIComponent` / `decodeURIComponent` |
| HTML Encode/Decode | HTML entity encoding |
| MD5 / SHA-1 / SHA-256 / SHA-512 | Hash any input (client-side, no server) |
| Caesar Cipher | Brute-force all 26 shifts with known-prefix filter |
| XOR Decoder | Single-byte XOR with key finder |
| Frequency Analysis | Letter frequency table for classical cipher cracking |

All operations run 100% client-side. No data leaves the application.

---

## JWT Decoder

Click `🎫 JWT` in the right panel.

1. Paste a JWT token into the input box
2. Click "Decode"
3. Header and payload are displayed as formatted JSON
4. Timestamp fields (`iat`, `exp`, `nbf`, `auth_time`) are converted to human-readable UTC
5. If `exp` is in the past, the panel shows "EXPIRED (N minutes ago)"
6. Algorithm and signature info are shown in the "Signature Info" section

**Note**: Vibe does not verify JWT signatures — only the payload is decoded and displayed.

---

## SQL Injection Helper

Click `💉 SQLi` in the right panel.

Provides a curated payload library for common SQL injection scenarios:

| Category | Examples |
|----------|---------|
| Authentication Bypass | `' OR '1'='1`, `admin'--`, `' OR 1=1--` |
| UNION-based | `' UNION SELECT NULL,NULL--`, `' UNION SELECT 1,table_name FROM information_schema.tables--` |
| Blind Boolean | `' AND 1=1--`, `' AND SUBSTRING(username,1,1)='a'--` |
| Time-based | `' AND SLEEP(5)--`, `'; WAITFOR DELAY '0:0:5'--` |
| Error-based | `' AND EXTRACTVALUE(1,CONCAT(0x7e,(SELECT version())))--` |
| Out-of-band | `'; EXEC master..xp_cmdshell('nslookup ...')--` |

Click any payload to copy it. A text field at the top lets you generate custom payloads with your target table/column names.

---

## Process Manager

Click `⚙️ Proc` in the right panel.

- Lists all running processes from `/proc`
- Shows: PID, process name, CPU/memory usage (if available)
- Click a process to get its PID for use in the Heap Visualizer or Memory Viewer
- Filter bar for searching by name
- Refreshes automatically every 5 seconds

---

## Network Analyzer

Click `🌐 Net` in the right panel.

A notes-style tool for tracking ports and services during an engagement:

- Add host entries with IP, hostname, and open ports
- Common service lookup: enter a port number to get the standard service name
- Notes field for each host entry
- Export all notes as JSON

---

## Git Panel

Click `⎇ Git` in the right panel.

Requires an open project folder that is a Git repository.

| Feature | Description |
|---------|-------------|
| Status | Shows modified, staged, and untracked files |
| Diff | View unstaged (`git diff`) or staged (`git diff --staged`) changes with color coding |
| Log | Last 30 commits with hash, message, and branch decorations |
| Stage | Select files and click "Stage Selected" (`git add`) |
| Commit | Enter a commit message and click "Commit" |
| Branches | Lists all local and remote branches |
| Checkout | Click any branch to switch to it |

All Git operations run via `execSync` in the main process against the open project path.

---

## Global Search

Click `🔎 Search` in the right panel.

1. Set the search root (auto-populated from the open project folder)
2. Enter a regex or plain text query
3. Optionally set a file pattern filter (`*.c`, `*.py`, `*.js`)
4. Click "Search"
5. Results show file path and matching line with line number
6. Click a result to open the file in the editor at that line

Under the hood uses `grep -rn` via `execSync`.

---

## CTF Challenge System

Click `🏆 Challenges` in the right panel.

### Challenge Library

15 built-in challenges across 5 categories (a sixth filter, `misc`, exists in the UI but currently has no challenges):

**PWN (Binary Exploitation)**
| Challenge | Difficulty | Concept |
|-----------|-----------|---------|
| Baby PWN | Beginner | Stack buffer overflow, ret2win |
| Format Leak | Beginner | Format string read (`%p`/`%s`) |
| Use After Free | Intermediate | Heap UAF, vtable corruption |
| ROP Chain | Intermediate | ROP with libc leak, `system("/bin/sh")` |
| printf Betrayal | Intermediate | Format string stack read |

**Crypto**
| Challenge | Difficulty | Concept |
|-----------|-----------|---------|
| Caesar Cipher | Beginner | ROT-N, known-plaintext brute force |
| XOR Basics | Beginner | Single-byte XOR key recovery |
| Textbook RSA | Intermediate | Small exponent attack, cube root |

**Web**
| Challenge | Difficulty | Concept |
|-----------|-----------|---------|
| SQLi Login | Beginner | Classic authentication bypass |

**Reverse Engineering**
| Challenge | Difficulty | Concept |
|-----------|-----------|---------|
| Reverse XOR | Beginner | Key recovery from XOR-encrypted binary |
| Self-Aware Binary | Advanced | Anti-debug bypass (ptrace, LD_PRELOAD) |

**Forensics**
| Challenge | Difficulty | Concept |
|-----------|-----------|---------|
| Hidden in Plain Sight | Beginner | LSB steganography, Pillow/PIL |
| Traffic Analysis | Intermediate | PCAP analysis, base64 exfiltration in URIs |
| Access Log Hunter | Beginner | Apache log analysis, URL decoding |
| Volatile Evidence | Advanced | Memory forensics with Volatility3 |

### Working a Challenge

1. Click a challenge to open it
2. Read the description and backstory
3. Each challenge includes attached files (source, Makefile, solve template)
4. Click any file to open it in the editor
5. Use the 3-level hint system if stuck (hints reveal progressively more)
6. When you find the flag, enter it in the "Submit Flag" field
7. Correct flags award XP and unlock skill tree nodes
8. "Solve Notes" at the bottom provides a full walkthrough

### Files in Each Challenge

- **Source file** (`.c`, `.py`, `.s`, etc.) — the vulnerable program
- **Makefile** — compile with the correct flags (RELRO, PIE, stack canary settings matter)
- **solve_template.py** — a skeleton exploit script using pwntools

---

## Skill Tree

Click `🌳 Skills` in the right panel.

The skill tree visualizes your progress across security domains. Each node represents a specific skill:

**PWN Domain**
- Stack Overflow → Stack Canary Bypass → ROP Chains → Heap Basics → Heap Advanced → Kernel Exploits

**Reverse Engineering Domain**
- Static Analysis → Dynamic Analysis → Anti-Debug Bypass → Obfuscation Analysis

**Crypto Domain**
- Classical Ciphers → XOR Cryptanalysis → RSA Attacks → Hash Cracking

**Web Domain**
- SQL Injection → XSS → SSRF → Auth Bypass

**Forensics Domain**
- Steganography → Network Forensics → Log Analysis → Memory Forensics

### Unlocking Skills

Nodes unlock automatically when you:
- Solve the corresponding CTF challenge
- Complete relevant actions (opening binaries, running GDB, etc.)
- Reach XP thresholds

Locked nodes are shown dimmed with a lock icon. Unlocked nodes are highlighted. The currently active skill path is color-coded.

---

## Gamification & XP System

XP is awarded for actions across the app:

| Action | XP |
|--------|----|
| Solving a CTF challenge | 100–500 (challenge-specific) |
| Opening a file | 5 |
| Running a command in the terminal | 10 |
| Analyzing a binary | 25 |
| Completing a Git commit | 15 |
| Exporting training data | 50 |

**Levels**: XP thresholds increase with each level. The current level and XP bar are shown in the status bar at the bottom of the window.

**Achievements**: Milestone achievements pop up as overlay notifications (e.g., "First Binary Analyzed", "10 Challenges Solved", "Level 5 Reached").

Stats are persisted to `~/.vibe_stats.json` across app restarts.

---

## Security Agent Tools (CLI/agent-driven)

The offensive-security capabilities are **agent tools**, not a GUI dashboard. Ask the Security Agent (or any agent with execute permission) to invoke them through the orchestrator; they are defined in `src/main/orchestrator/tools/security.ts`. See the [Security Features](wiki/Security-Features.md#security-agent-tools) wiki page for full details. The six tools:

- **attack_path_generate** — turn raw `nmap`/`nessus` output into a structured JSON attack graph.
- **exploit_guidance_get** — generate a CVE-specific runbook (repro steps, Metasploit modules, manual commands, remediation).
- **atlas_matrix_get** — retrieve the MITRE ATLAS matrix of AI-specific adversarial techniques.
- **probe_payload_select** — select from 186 AI-specific red-team payloads across 11 categories (filter by category/severity/target model).
- **evasion_mutate** — recommend technique mutations to bypass detected defenses (EDR, AMSI, etc.).
- **athena_ingest** — ingest security knowledge from a GitHub repo, wiki, or local directory into the knowledge base.

---

## Settings Panel

Click `⚙️ Config` in the right panel.

| Setting | Description |
|---------|-------------|
| Anthropic API Key | Your `sk-ant-...` key; stored in `~/.vibe_config.json` |
| OpenAI API Key | Your `sk-...` key |
| Ollama Endpoint | IP, `host:port`, domain or full URL. Default: `http://localhost:11434`. See [Ollama Endpoint](#ollama-endpoint) |
| Ghidra Home | Path to Ghidra installation (e.g., `/opt/ghidra`) |
| Theme | UI color theme (default: Catppuccin Mocha) |
| Default Provider | `ollama`, `anthropic`, or `openai` |
| Default Model | Default model name for the selected provider |

Click **Save Settings** at the bottom of any Settings tab after making changes. API keys are masked in the UI (displayed as `***`) and sealed at rest.

### Ollama Endpoint

Vibe can talk to Ollama on this machine, another machine on your network, or behind a reverse proxy.
There are two places to set the endpoint; both write the same setting.

| Where | How |
|-------|-----|
| **Settings → Models → Ollama Endpoint** (top of the tab) | Type the endpoint, then **Test** (checks it without saving) or **Apply** / `Enter` (saves it, enables Ollama and reloads its models). The line under the field shows `Connected to … — N model(s)` or why the endpoint could not be reached. |
| **Settings → Provider → Ollama → Endpoint URL** | Type the endpoint and click **Save** with the rest of the provider settings. |

Accepted input:

| You type | Vibe uses |
|----------|-----------|
| `127.0.0.1:11434` | `http://127.0.0.1:11434` |
| `0.0.0.0:11434` | `http://0.0.0.0:11434` |
| `192.168.1.20` | `http://192.168.1.20:11434` |
| `ollama.lan` | `http://ollama.lan:11434` |
| `https://ollama.example.com` | `https://ollama.example.com` |
| `http://gpu-box:8000/ollama/` | `http://gpu-box:8000/ollama` |
| *(empty)* | the default endpoint |

Rules: no scheme means `http://`; no port means `11434` unless you typed a scheme; a trailing `/` or `/api` is dropped. Anything that is not a valid host is rejected with a message instead of being saved.

Notes:

- `0.0.0.0` is a listen address. Connecting to it works on Linux, but `127.0.0.1` is the portable choice.
- To reach Ollama on another machine, that machine must listen on the network (`OLLAMA_HOST=0.0.0.0 ollama serve`).
- The `OLLAMA_HOST` environment variable is used as the default when no endpoint has been saved, and may be written without a scheme.
- Semantic search (embeddings) picks up a changed endpoint the next time Vibe starts.
- The model status indicator at the top of the agent panel follows the **Default Provider**. If it shows "No model" while Ollama has a model loaded, set Default Provider to Ollama in the same Models tab.

---

## Command Palette

`Ctrl+Shift+P` opens the Command Palette.

Search for:
- Panel names to switch to them (`terminal`, `decompiler`, `heap`, etc.)
- File operations (`new file`, `open file`, `open folder`)
- Binary operations (`open binary`)
- AI operations (`toggle ai`, `toggle autocomplete`)

Use arrow keys to navigate, `Enter` to execute, `Esc` to dismiss.

---

## Keyboard Shortcuts

### Global

| Shortcut | Action |
|----------|--------|
| `Ctrl+Shift+P` | Command Palette |
| `Ctrl+Shift+G` | Toggle AI Panel |
| `Ctrl+Shift+Space` | Toggle AI Autocomplete |
| `Ctrl+Shift+D` | Open Binary (Decompiler) |
| `Ctrl+\`` | New Terminal |
| `Ctrl+K` | Clear Terminal |

### File

| Shortcut | Action |
|----------|--------|
| `Ctrl+N` | New File |
| `Ctrl+O` | Open File |
| `Ctrl+Shift+O` | Open Folder |
| `Ctrl+S` | Save |
| `Ctrl+Shift+S` | Save As |
| `Alt+F4` | Exit |

### Editor (Monaco)

| Shortcut | Action |
|----------|--------|
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+X` / `Ctrl+C` / `Ctrl+V` | Cut / Copy / Paste |
| `Ctrl+A` | Select All |
| `Ctrl+/` | Toggle Comment |
| `Ctrl+D` | Select Next Occurrence |
| `Ctrl+F` | Find |
| `Ctrl+H` | Find & Replace |
| `Alt+↑/↓` | Move line up/down |
| `Ctrl+Space` | Trigger IntelliSense suggestions |

### View

| Shortcut | Action |
|----------|--------|
| `Ctrl+Shift+I` | Toggle DevTools |
| `F5` | Reload renderer |
| `F11` | Toggle fullscreen |
| `Ctrl+-` / `Ctrl+=` | Zoom out / in |
| `Ctrl+0` | Reset zoom |

---

## Workflow Examples

### Exploit a Stack Buffer Overflow

1. Open the binary source in the Editor (`Ctrl+O`)
2. Compile in Terminal: `gcc -o vuln vuln.c -no-pie -fno-stack-protector`
3. Generate a cyclic pattern (Exploit panel → Cyclic, length 200)
4. Run in Terminal: `./vuln` and paste the pattern
5. Note the value in `$rip` when it crashes (run under GDB panel)
6. Find offset: paste the crash value into "Find Offset"
7. Open Decompiler, analyze the binary to find `win()` address
8. Write and run your exploit in Terminal using the `solve_template.py`

### Analyze a CTF Forensics Challenge

1. Open `🏆 Challenges` → select "Hidden in Plain Sight"
2. Read description: LSB steganography in PNG
3. Open `extract_lsb.py` in the editor to understand the approach
4. Run `create_challenge.py` in Terminal to generate `hidden.png`
5. Run `extract_lsb.py hidden.png` in Terminal
6. Submit the flag `CGX{l5b_st3g0_m4st3r}` in the challenge panel

### Debug a Binary with PWNDBG

1. Open GDB panel (`🐞 GDB`)
2. `file ./baby_pwn`
3. `break main`
4. `run`
5. `disassemble vuln` — see the call to `gets`
6. `info proc all` — confirm no PIE, no stack canary
7. `pattern create 100` (PWNDBG) or use Exploit panel cyclic
8. `run` with the pattern input
9. `pattern search $rsp` to find the offset

### Work on a CTF with AI Assistance

1. Open a challenge: `🏆 Challenges` → "ROP Chain"
2. Open `rop_chain.c` in the editor
3. Switch to `💬 Chat AI` panel
4. Ask: "Explain how to exploit this binary and write me a pwntools solve script"
5. The AI reads the current file and writes the exploit
6. Copy the exploit to the editor and run it in Terminal
7. Export the conversation as training data for future fine-tuning
