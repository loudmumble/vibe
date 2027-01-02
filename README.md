# Vibe

<p align="center">
  <img src="resources/vibe-main.png" alt="Vibe" width="384" height="384" />
</p>

**Next-generation Electron IDE for security engineering, binary exploitation, and AI-assisted development.**

Vibe combines a Monaco-powered code editor with a complete binary analysis suite, multi-provider AI chat, an autonomous multi-agent orchestrator, a real PTY terminal, an interactive gamification system, and over 30 specialized tool panels — all in one native desktop application with no external service dependencies. Actively developed and open for community review, issues, and external feedback.

Originally inspired by opencode and massively grown over time, absorbed numerous projects, features, enhancements and ideas. This project has provided an opportunity for me to experiment with ai and agentic frameworks, gain exposure to competing ideologies on the best approach for optimally developing agentic systems, allowing me to directly compare the outcome of their results under the same conditions as an objective measure.

---

## 📖 Documentation

**[Full Wiki →](wiki/Home.md)**

| Guide | Description |
|-------|-------------|
| [Getting Started](wiki/Getting-Started.md) | Installation and first launch |
| [Agent System](wiki/Agent-System.md) | 22 AI agents, workflows, and orchestration |
| [Tool System](wiki/Tool-System.md) | 85+ tools, RE/IDE/workflow tools, and security model |
| [Prompt Engineering](wiki/Prompt-Engineering.md) | Prompt optimization system and slash commands |
| [Learning Platform](wiki/Learning-Platform.md) | Tutor, CTF challenges, gamification |
| [Configuration](wiki/Configuration.md) | Settings, background permissions, and customization |
| [Architecture](wiki/Architecture.md) | Technical architecture |

---

## Installation

```bash
git clone https://github.com/loudmumble/vibe.git
cd vibe
npm run setup
```

Install Git and Node.js with npm first. Setup detects Linux (including WSL), macOS or native Windows. Use Node 24 for macOS and Windows, then launch with `npm start`. See [native build prerequisites and optional dictation](INSTALL.md) before installing.

**Linux and WSL**

`install.sh` detects your distro (Arch, Kali, Ubuntu, Debian, Fedora), installs dependencies (including Node.js 20–22 LTS ceiling enforcement and optional Zig toolchain setup), builds TypeScript + Vite frontend, VibeMux (with its in-house Rust VT engine), and the agent tool runner, creates the `vibe-agent` service account that agent tools run as, packages an AppImage and .deb, and optionally sets up Ollama. A bare `./install.sh` does the full install; flags only customize it.

```bash
./install.sh                      # Full install (default, non-interactive)
./install.sh --interactive        # Run the guided wizard
./install.sh --minimal            # Core dependencies only
./install.sh --with-ollama        # Also install/configure Ollama
./install.sh --no-service-account # Agent tools run as your user (no vibe-agent account)
```

After the first install, **log out and back in once** (for your new `vibe` group membership), then share
each project folder with the agent: `vibe-agent-grant /path/to/project`. Installed from a `.deb` or
AppImage instead? Run `make install-service` from the source tree. Details:
[Configuration › Tool runner](wiki/Configuration.md#tool-runner-service-account).

Requires Node.js 20–22 LTS (native addons such as `node-pty` and `better-sqlite3` target the LTS ABI). For the ClaudeCode tab: `npm install -g @anthropic-ai/claude-code`

**Optional editor tooling** (the editor degrades gracefully without these):
- Real LSP: `typescript-language-server`, `pyright` (npm); `vscode-langservers-extracted` for HTML/CSS/SCSS/Less (npm); `gopls`, `rust-analyzer`, `clangd`, `jdtls` for Java (system) — enable under Settings → Editor → *Enable Language Servers*
- Format-on-save: `prettier` (js/ts/json/css/html/md), `black` (python), `gofmt`, `rustfmt`, `clang-format`

### Manual Build

```bash
npm install && npm run build       # compile → dist/ (incl. dist/tool-runner/)
npm run package                     # electron-builder → release/
npm run dev                         # hot-reload development
```

---

## Feature Highlights

### Multi-Agent Orchestrator

Three engine tiers with persistent memory, tool approval gates, and real-time context management:

| Agent | Role | Tier |
|-------|------|------|
| Sisyphus | Orchestrator — delegates, verifies, ships | Opus |
| Atlas | Architect — plans, reviews, coordinates | Opus |
| Prometheus | Strategist — long-term plans, roadmaps | Opus |
| Oracle | Read-only consultation — debugging, architecture | Opus |
| Build | Engineer — implements, fixes, verifies | Sonnet |
| Plan | Planner — breaks down tasks | Sonnet |
| Security | Security expert — attack paths, vulns | Sonnet |
| Explore | Researcher — finds code, patterns, docs | Haiku |
| Librarian | Reference search — docs, OSS, best practices | Haiku |
| Compaction | Utility — summarizes context | Haiku |
| Tutor | Educator — Socratic hints, concept explanations | Local |

**Key orchestrator & harness features:**
- **Unified Cross-Engine Harness Middleware** (`harness-middleware.ts`) — shared across `PiAgentLoop`, `MythosAgentLoop`, and `LegacyAgentLoop`: deterministic lifecycle hooks (`PreToolUse`, `PostToolUse`, `PreCompact`), deferred `tool_search`, `StreamingToolExecutor` early read-only parallel execution, cache-aware compaction with atomic tool-pair grouping, per-session `mtime` staleness guard, >30 KB output spilling to `/tmp/vibe-outputs`, hierarchical project rules (`CLAUDE.md`, `AGENTS.md`, `.vibe/rules/*.md`), harness-enforced read-only **Plan Mode**, and session forking
- **Runtime Safety, Resilience & Post-Edit Diagnostics** — multi-language post-edit LSP/CLI diagnostics (`post-edit-diagnostics.ts`, reporting only newly introduced errors), streaming-safe **live secret redaction** (`secret-redactor.ts` across streams, tool args/outputs, approval previews, and training exports), Unicode prompt-injection **tool-output sanitization** (`tool-sanitize.ts`, preserving legitimate ZWNJ/ZWJ text), **unattended shipping guardrails** (`unattended-guard.ts`), **prompt-cache clock & opt-in idle compaction** (`prompt-cache-clock.ts`), **provider failover chains** with automatic cooldown (`provider-failover.ts`), **systemd OOM-scoped `bash`**, and **managed background process tools** (`process_start`, `process_output`, `process_input`, `process_stop`, `process_list`)
- **Self-Healing MCP, `Esc`-`Esc` Rewind & Resumable Sub-Agents** — automatic MCP server reconnect/recovery with interactive **MCP Elicitation** input prompts (`mcp-client-manager.ts`), inline double-`Esc` **Prompt Rewind** (fork & edit any prior user turn), and persisted **resumable sub-agents** (`resume_subagent`, `subagent-store.ts`)
- **Consistent Cross-Engine UI, Throughput & Step Limits** — unified gold tool-call blocks and green completed results across Pi.dev, OpenMythos, and Legacy; live model read/write **`tok/s` throughput meter** in the bottom StatusBar next to the context meter; iteration budget default raised to **500** with **`0` = unlimited** steps
- **Background Agent Visibility & Opt-In Controls** (`BackgroundActivityMonitor`) — live footer indicator showing every active background agent/LLM task (`meta-harness`, `passive-optimizer`, `memory-extraction`, `autoresearch`, `benchmark`, `parallel-session`) with elapsed time, model/phase detail, per-task **Stop** / **Retry**, and **Stop All** (entries stay visible in `stopping…` until owners confirm termination or `stop_failed` if cancellation throws). Both **Auto Meta-Harness Optimization** and **LLM Memory Extraction** are strictly **opt-in (off by default)**
- **Direct Reverse-Engineering & IDE Engine Tools** — agents can invoke `callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, and sandboxed `gdb_run`, plus direct tools for **AutoResearch** (`autoresearch_*`), **MojoDojo** (`mojodojo_*`), **The Library** (`library_list`/`search`/`read`/`add_*`), and **Benchmark** (`benchmark_*`). Meta-Harness remains strictly user-controlled via the UI (not exposed to autonomous agent tool calls)
- **TypeScript Compiler Diagnostics & Symbol Intelligence** — read-only `get_diagnostics`, `find_references`, and `go_to_definition` tools plus automatic post-edit diagnostics
- **Sandboxed Visual `computer_use`** — strictly 1280×800 headless Puppeteer viewport, gated by `DESTRUCTIVE_TOOLS`, SSRF checks, and an explicit Settings toggle
- **Worktree A/B Arena, Zero-Commit Checkpoints & Remote SSH** — side-by-side git worktree comparisons, instant zero-commit rollback checkpoints, and Remote SSH workspaces
- **Ralph Loop / Ultrawork / Gstack** — auto-continue, maximum intensity mode, and review checklists for quality gates
- **Dual Model & Parallel Multi-Session Orchestration** — run up to 4 concurrent coding sessions with per-slot project directories/badges, recycled slot numbering (`Slot 1..4`), and optional detached git worktree isolation (`SessionSlotManager`, `ParallelSessionsBar`), plus a VRAM-safe `LocalInferenceScheduler` (100% concurrent cloud inference, same-model continuous batching for Ollama/`llama-server` when single-GPU parallel is enabled, and FIFO serialization of local LLM calls while overlapping tool execution when disabled or switching models); verified via `npm run eval:parallel`
- **Project-Bound Sessions & File Browser Sync** — linked-folder toggle integrated directly into the File Explorer single-row toolbar (`Link Folder | ← | ↑ | New File | Open Directory`); opening a project folder binds the active chat session (`<workspace_context>` injected into prompts with git branch & top-level entries), sessions are grouped by project in the Session Switcher, and switching sessions syncs the File Browser back to that project
- **Context Monitor, 3-Way Compaction Mode & Persistent Memory** — real-time token usage bar with a persistent **Harness / Hybrid / Model** Compaction Mode toggle (deterministic observation masking only, hybrid Layer 1 + Layer 2 LLM fallback, or model self-compaction via the `compact_context` tool with a ≥90% overflow safety guard), plus facts/preferences/instructions injected across sessions
- **Unified Compact Composer Toolbar & Slash-Command Palette** — `Attach PDF / Media`, `Checkpoints`, `Worktree A/B Arena`, `Web Search`, `Plan Mode`, `Fork`, `Auto-Audit`, and `Audit Diff` aligned on a single horizontal row, plus live `/` autocomplete for all built-in templates and bundled workflow skills
- **VibeMux** — Rust/Ratatui terminal multiplexer powered by an in-house Rust VT engine (replacing `libghostty-vt`), with live **OSC `7501`/`7577`** agent status & resumable session telemetry, agent pane spawning, and TUI orchestrator controls
- **Approval cards & Settings ▸ Permissions** — strict turn-pausing approval barrier across all engines (Allow once / for this run / always / Deny; bare root `/` path blocks; folder-access and possible-data-leak cards; live Auto-approve toggle; customizable risky-tool list and rule revocation)
- **Defense-in-Depth Trust Boundaries** — `ConfigTrustGuard` (`0600`/`0700` user-owned config checks, symlink containment), whole-`~/.vibe` hard-block in `tool-registry.ts`, `vibe-agent` service account + Ephemeral Sandbox (`bwrap` / Podman / Docker) for `bash`, `tutor:run-tests`, hooks, and verification gates, and SHA-256 quarantine for MCP servers (`mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) under non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`)

### AI Chat & Multi-Provider Support

- **Cloud**: Anthropic (Claude), OpenAI (Chat + `/v1/responses` & Codex models), Google Gemini, OpenRouter
- **Local**: Ollama with streaming, auto-detection, structured JSON tool calls + llama.cpp directly (API key, native tool calling with `--jinja`, images with `--mmproj`), with full **Qwen4 / Qwen4-35B-A3B** thinking/sampling/quantization compatibility
- **Prompt Caching & Cost Controls**: `cache_control` prompt caching, live USD cost & cache-savings meter, configurable spend cap, and 50%-off Batch API runner
- **Native Multimodal & Grounded Web Search**: attach PDFs (Claude/Gemini) and Audio/Video (Gemini) directly, paste screenshots for vision models, and run Provider-Native Grounded Web Search with Citation Pills and one-click Save to Library
- **Local Model Mode**: compact prompts, text-based tool calling, configurable context budget (4k–128k), token-aware char-budget history trimming, and session export to JSONL fine-tuning format

### Cross-Model Autonomous Code Auditor & Eval Suite

- **In-App Cross-Model Code Auditor** (`auto-auditor.ts`, `verify-gate.ts`) — select a distinct Auditor model to perform strictly read-only structured reviews against the Author model's changes
- **Disposition Loop & Verification Gate** — Author processes findings via `FIX`, justified `OVERRIDE`, or `DEFER`, followed by a deterministic Verification Gate routed through `vibe-agent`
- **Branch & PR Review** — audit local branch diffs (`main...HEAD`) or GitHub PRs (`#N`) with one-click Markdown export
- **15-Fixture Eval Suite** — benchmark Author/Auditor pairings end-to-end via `npm run eval:auditor -- --offline` (deterministic offline harness) or `npm run eval:auditor -- --live --author <provider/model> --auditor <provider/model>`

### Code Editor (Monaco)

A full IDE editing experience on top of Monaco:

- **AI ghost-text completions** — real fill-in-the-middle suggestions from a local model (opt-in, debounced, cancellable, cached; degrades to no-op when offline)
- **AI quick-edit (Ctrl+K)** — select code, describe a change, preview the diff, accept to apply
- **AI review & refactor** — review a file for issues (squiggles) or refactor the whole file with a diff preview
- **Real LSP** (opt-in) — completion, hover, go-to-definition, rename, and diagnostics from real language servers (typescript-language-server, pyright, gopls, rust-analyzer, clangd); falls back to built-in heuristics when a server isn't installed
- **Navigation** — Ctrl+P quick-open (fuzzy file finder), symbol outline (Ctrl+Shift+O), breadcrumbs, F2 rename
- **Formatting** — Format Document (Alt+Shift+F) + format-on-save (prettier/black/gofmt/rustfmt/clang-format, Monaco fallback)
- **Git in the editor** — gutter change markers, "Diff vs HEAD" view, inline blame, and stage/revert hunk at the cursor
- **Project-wide find-and-replace**, multi-language code-lens, snippets, auto-save, session restore, tab pinning/reordering

### Persistent Memory

- **OpenBrain** — local persistent memory (facts/preferences/sessions) with vector recall + dedup, injected into prompts; exposes a standalone **MCP server** (`npm run mcp:memory`) so external tools (Claude Desktop, Cursor) share the same memory. Fast local heuristic extraction runs automatically; optional **LLM Memory Extraction** is off by default and, when enabled, analyzes only unquoted user prose and persists only verbatim quotes verified against the user's message (never standing `instruction` entries)
- **Karpathy LLM-wiki** — an agent-owned, self-maintaining synthesis wiki (`wiki_search`/`wiki_read`/`wiki_write`/`wiki_lint`) — read back instead of re-deriving
- **Graphify** — independent codebase knowledge-graph visualization with incremental change-tracking

### Unified Workflows Panel (SpecKit, ICM Architect & Engineering Workflows)

A single tabbed **Workflows** panel (replacing the standalone SpecKit panel) backed by a unified slash-command palette (`/`) and 12 bundled skills (`resources/skills/`):

- **SpecKit** — six-step spec-driven workflow (`/speckit.constitution` → `/speckit.specify` → `/speckit.clarify` → `/speckit.plan` → `/speckit.tasks` → `/speckit.implement`) with ticket task import
- **ICM Architect** (`icm-architect`) — structured knowledge/context workspace scaffolding, validation (`icm_install_tools`, `icm_validate`, `/icm.build`, `/icm.check-links`, `/icm.check-quotes`, `/icm.viz`), and an interactive **ICM Graph Viewer** modal (`IcmGraphModal.tsx`)
- **Engineering Workflows** (inspired by AgentsInTheCloud) — `/vplan`, `/grilling`, `/grill-with-docs`, `/domain-modeling`, `/codebase-design`, `/improve-codebase-architecture`, `/feedback-triage`, `/handoff` (`write_handoff_doc`), `/show-me`, `/upstream-pr`, `/wait-what`, `/simplify`, `/rebase`, `/releasenotes`, isolated fresh-agent **`/review`** (`run_fresh_review`), and side-branch PR landing **`/land`** (`land_side_branch_pr`, keeping `main`/`master` blocked, scanning full outgoing commit history + merge commits for secrets, and requiring explicit interactive approval displaying all push URLs)

### Benchmark System

Model comparison across 6 categories (Code Gen, Bug Fix, Tool Use, Instruction Following, Code Explanation, Security Reasoning) with radar charts, speed/value views, and export to JSONL/MojoDojo (with forced secret redaction on exported rows).

### Ticket Tracker Task System

Full CRUD ticket system with labels, priorities, sessions, and stats — integrated into the orchestrator panel. The agent's task list (a `<task_list>` block, or the `update_task_list` tool when the model uses native tool calls) is imported as tickets and tracked per session. Ticket runs that are stopped or end in an error go back to *open* (not *review*). Tracks tasks across sessions and in case of power-failure or incomplete work, can be resumed right from where you left off.

### Binary Workbench & Exploitation Toolkit

- **Binary Workbench** — unified `targetStore` binary context synced across Decompiler (Ghidra headless / objdump fallback), AI Narration, Hex Viewer, Call Graph, Heap Visualizer, Memory Viewer, and **sandboxed GDB**, plus direct orchestrator RE tools (`callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, `gdb_run`)
- **Exploitation Toolkit** — Exploit Generator, ROP Chain Builder, Format String Helper, Shellcode Launcher, Cyclic Pattern Generator

### Tutor & Gamification

155 lessons across 10 languages with test-based grading, Socratic AI tutor, XP/gems/mastery tracking, daily/weekly quests, 8 tutor achievements

### Meta-Harness Self-Improvement (IRIS)

Outer optimization loop: evaluate baseline → propose mutations → generate variants → evaluate → select → iterate. 7 mutation types, full trace capture, convergence detection. User-initiated ad-hoc runs via the Meta-Harness panel; automatic passive runs after 10+ traces are **opt-in (off by default)** via the footer Background Activity Monitor, and Meta-Harness is intentionally not exposed as an agent-callable tool.

---

### The Library

A reference shelf that belongs to you, not to the agent. Open the **Library** tab (in the
Research group) to keep pages, Wikipedia articles and your own documents as *sources*, and
to write *entries* that quote them.

- **Only you write and approve entries.** Every word of an entry is typed by you or quoted by you from
  a source. No model drafts, edits, approves, or deletes entries.
- **Every quote is checked against its source.** An entry shows, for each quote, which
  source it is from, what kind of source that is (your own documents rank first, then
  official documentation, then reference works such as Wikipedia, then other pages), when
  it was fetched, and whether the words are really there. The Library reports what it can check; it does not claim to know how accurate a
  source is.
- **Nothing is fetched until you ask**, and a page is fetched once. "Check it again"
  fetches it once more and keeps any new wording beside the old.
- **Controlled agent reference access.** "Copy for the agent" puts an approved entry and its sources on the clipboard; orchestrator agents also have read-only search/read tools (`library_list`, `library_search`, `library_read`) and raw-source ingestion tools (`library_add_page`, `library_add_wikipedia`, `library_add_file`, subject to path jail and approval). Agents can never approve, edit, or delete entries, and nothing from the Library is injected into prompts automatically.
- **Changes made outside the Library show.** Entries are sealed with a key kept by your
  computer's keyring; an entry, source or history line edited on disk is flagged and will
  not be handed on. Where there is no keyring the panel says so: the seal then guards
  against accidents, not against a program running as you.
- **It costs nothing when unused.** The panel loads when first opened; fetching and
  searching run in a separate process that starts on first use and ends when idle.

#### Review: every change, until you have read it

The Library's **Review** tab keeps you in front of what happens to your project. Start a
review and Vibe records every file as it is. From then on, any file that differs from the
record is listed as unread, whether an agent's edit, a shell command, another program or
you changed it. Vibe watches the folder, not the agents, so nothing gets past by using a
tool Vibe does not know about. It cannot tell you who made a change.

- **One file at a time.** Open a file to see it line against line with the version you
  last read. Then choose **I have read this**, or **Put it back as it was** (a new file is
  removed, a removed one is brought back). There is no button that accepts several.
- **Putting back loses nothing.** What was there is set aside in your Library folder first.
- **What you saw is what you accept.** If a file changes between being shown and your
  click, the click is refused and you are asked to look again.
- **A question keeps a file unread.** Write what you want answered; the file stays in the
  list, and says so if it changes again.
- **Your notes sit beside the code.** "Write a Library entry about this file" starts an
  entry tied to the file. It is shown whenever that file next changes.
- **Agents are not told.** No agent can see what you have or have not read, mark a file
  read, or put one back.
- **Nothing runs in the background.** The folder is read when you open the tab or choose
  Look again, in the Library's own process. A look at 20,000 files took a tenth of a second
  in testing. To save time, a file whose size and time are as recorded is not opened;
  "Look again, reading every file" opens them all.
- **The record is sealed.** If the record of what you have read is edited outside Vibe,
  the tab says so and refuses to act on it. Every file you accept or put back is a line
  in the Library's History.

Limits, plainly: in a git project the files your `.gitignore` leaves out are not watched
(build output, and also things like `.env`); elsewhere, folders such as `node_modules`,
`target` and `dist` are skipped. `.git` and `.vibe` are never watched. A file over 5 MB is
watched by its hash, so it can be accepted but not shown or put back. Changes made before
you start a review are taken as read. As with entries, the seal shows tampering; it cannot
stop a program running as you from deleting the record.

Everything is kept in `~/.vibe/library/`. The agent's own notes (the synthetic wiki and
memory) are separate and unchanged.

## Architecture

```
vibe/
├── src/
│   ├── main/                        # Electron main process
│   │   ├── index.ts                 # BrowserWindow, app menu, shortcuts
│   │   ├── ipc/                     # Modularized IPC handlers (ai, binary, files, mcp, system, terminal, tutor, workspace-ext)
│   │   ├── security/config-trust.ts # ConfigTrustGuard (0600/0700 user-owned checks, symlink containment)
│   │   ├── mux-manager.ts           # VibeMux TUI manager (PTY + socket)
│   │   ├── gdb-session.ts           # Persistent sandboxed GDB debugger session (PTY)
│   │   ├── lsp-manager.ts           # Real LSP — language servers over stdio
│   │   ├── memory-mcp-server.ts     # Standalone OpenBrain MCP server (open protocol)
│   │   ├── tool-runner/             # vibe-tool-runner service (runs agent tools as vibe-agent)
│   │   └── orchestrator/            # Agent system
│   │       ├── ipc/                 # Modularized orchestrator IPC (auditor-ipc, permissions-hooks-ipc, parallel-sessions-ipc)
│   │       ├── agent-loop.ts        # LegacyAgentLoop (delegate sub-agent runner)
│   │       ├── pi/pi-agent-loop.ts  # Pi engine (default; cache-aware compaction)
│   │       ├── mythos/              # Mythos engine (Prelude→Recurrence→Coda)
│   │       ├── tool-pipeline.ts     # Unified ToolExecutionPipeline
│   │       ├── harness-middleware.ts # Cross-engine middleware (hooks, tool_search, mtime guard, spilling, Plan Mode)
│   │       ├── hooks-engine.ts      # PreToolUse/PostToolUse/PreCompact hooks + SHA-256 quarantine
│   │       ├── streaming-tool-executor.ts # Early read-only parallel tool execution
│   │       ├── background-activity.ts # Live background agent/LLM registry (stopping/stop_failed + Stop/Retry)
│   │       ├── secret-redactor.ts   # Streaming-safe live secret redaction (streams, tool args/outputs, exports)
│   │       ├── tool-sanitize.ts     # Unicode prompt-injection tool-output sanitizer
│   │       ├── unattended-guard.ts  # Unattended shipping / protected-branch command guard
│   │       ├── iteration-limits.ts  # Step budget resolver (0 = unlimited, default 500)
│   │       ├── throughput.ts        # Live model read/write tokens/sec telemetry
│   │       ├── slash-expander.ts    # Unified /command & bundled skill expander + fresh-review-runner.ts
│   │       ├── auto-auditor.ts      # Cross-model Code Auditor + verify-gate.ts
│   │       ├── sandbox.ts           # Ephemeral Sandbox (bwrap / Podman / Docker)
│   │       ├── permissions.ts       # Tool-call authorization (data-leak screen, folders, approval)
│   │       ├── permission-store.ts  # Saved rules + approval settings (~/.vibe/permissions.json)
│   │       ├── tool-runner-client.ts # Routes shell/file/git/binary tools to the service account
│   │       ├── session-manager.ts   # Session state, compaction, forking
│   │       ├── model-manager.ts     # Multi-provider model assignment + pricing-table.ts / batch-runner.ts
│   │       ├── arena-manager.ts     # Worktree A/B Arena + checkpoint-manager.ts
│   │       ├── memory-store.ts      # OpenBrain — persistent memory + memory-extractor.ts (opt-in user-only verbatim provenance)
│   │       ├── synthetic-wiki.ts    # Karpathy LLM-wiki (agent-owned synthesis layer)
│   │       ├── graphify-service.ts  # Codebase knowledge-graph (Graphify CLI)
│   │       ├── benchmark.ts         # Model benchmarking suite
│   │       ├── ticket-system.ts     # Ticket tracker engine
│   │       ├── tools/               # Built-in, post-edit diagnostics, RE, IDE engine, ICM & workflow tools
│   │       └── providers/           # Ollama, llama.cpp, Anthropic, OpenAI (+ /v1/responses), Google, OpenRouter
│   └── renderer/                    # React frontend
│       ├── App.tsx                  # Root layout, panel routing
│       ├── components/              # 30+ feature panels (incl. WorkflowsPanel, IcmGraphModal, BackgroundActivityMonitor, SlashCommandPalette)
│       ├── stores/                  # Zustand state (orchestrator, AI, game, editor, targetStore)
│       └── data/                    # CTF challenges, course data, tracks
├── src/mux/                         # VibeMux Rust TUI (Ratatui + in-house Rust VT engine)
└── resources/                       # Static assets & bundled workflow skills (resources/skills/)
```

---

## Technology Stack

| Component | Technology |
|-----------|-----------|
| Runtime | Electron 45 |
| Frontend | React 18 + TypeScript 5.5 |
| Build | Vite 6 + tsc |
| Editor | Monaco Editor 0.45 |
| Terminal | xterm.js 5.5 + node-pty |
| State | Zustand 4.5 |
| Styling | Tailwind CSS 3 (Catppuccin Mocha) |
| AI | Direct HTTP (streaming) to Ollama, llama.cpp, Anthropic, OpenAI, Google, OpenRouter — no vendor SDKs in the request path |
| Multiplexer | VibeMux (Rust/Ratatui + in-house Rust VT engine) |

---

## Configuration

Vibe stores config at `~/.vibe_config.json`. API keys are stored in plain text — do not commit this file.

```json
{
  "anthropicApiKey": "sk-ant-...",
  "openaiApiKey": "sk-...",
  "ollamaUrl": "http://localhost:11434",
  "ghidraHome": "/opt/ghidra",
  "theme": "catppuccin-mocha",
  "defaultProvider": "ollama",
  "defaultModel": "codellama"
}
```

Gamification stats at `~/.vibe_stats.json`. Provider settings at `~/.vibe/provider_settings.json`.

### Ollama endpoint

Ollama does not have to be on `localhost`. Set the endpoint in **Settings → Models → Ollama Endpoint**
(**Test** checks it without saving, **Apply** saves it and reloads the model list) or in
**Settings → Provider → Ollama → Endpoint URL**.

The field accepts an IP, `host:port`, a domain, or a full URL — for example `127.0.0.1:11434`, `0.0.0.0:11434`, `192.168.1.20`, `ollama.lan`, `https://ollama.example.com`.
No scheme means `http://`; no port means `11434` (a URL with an explicit scheme keeps its own port).
Leave it empty to go back to the default.

Vibe resolves the endpoint in this order: the saved endpoint (`providers.ollama.baseUrl` in
`~/.vibe/provider_settings.json`) → `ollamaUrl` in `~/.vibe_config.json` → the `OLLAMA_HOST`
environment variable → `http://localhost:11434`. See [`wiki/Configuration.md`](wiki/Configuration.md#ollama-local).

### Permissions, llama.cpp and the tool runner

- **Settings ▸ Permissions** — approval mode, risky-tool list, saved rules and the tool-runner mode;
  stored in `~/.vibe/permissions.json`. See [`wiki/Configuration.md`](wiki/Configuration.md#permissions-settings--permissions).
- **Background LLM permissions** — `Auto Meta-Harness Optimization` and `LLM Memory Extraction` are
  off by default and toggled via the footer **Background Activity Monitor** (`BG: idle` / active badge).
- **llama.cpp** — endpoint and API key under Settings → Provider; Vibe reads `n_ctx`, tool support and
  vision support from the server's `/props`. See [`wiki/llama-server-Optimization.md`](wiki/llama-server-Optimization.md#flags-vibe-relies-on).
- **Tool runner** — `vibe-agent` account, `vibe` group, `vibe-agent-grant`, `make install-service` /
  `make uninstall-service`. See [`wiki/Configuration.md`](wiki/Configuration.md#tool-runner-service-account).

---

## Acknowledgements

Vibe wouldn't exist without the open-source projects and research that inspired its development:

- **[OpenCode](https://github.com/sst/opencode)** — Original inspiration for the agentic coding workflow and orchestrator architecture
- **[Pi.dev](https://pi.dev) / [earendil-works/pi](https://github.com/earendil-works/pi)** — Agent loop pattern, 2-layer context compaction, Pi engine implementation
- **[OpenMythos](https://github.com/kyegomez/OpenMythos)** — Recurrent-Depth Transformer (Prelude → Recurrence → Coda) architecture that inspired the `MythosAgentLoop` engine
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code)** — CLI bridge integration, session management, CPEV optimizer patterns *(Note: Anthropic's Opus and Fable models have not been allowed to work on this project since June 2026 due to malicious, destructive behavior witnessed following a request for `AGENTS.md` support during activity executed with Opus/Fable running in yolo mode under the guise of "AI safety.")*
- **[Qwen Code](https://github.com/QwenLM/qwen-code)** — CLI bridge integration and engine architecture
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** — CLI bridge integration, model tier routing, and runtime safety patterns (post-edit diagnostics, secret redaction, output sanitization, unattended guardrails)
- **[icm-architect](https://github.com/RinDig/icm-architect)** — Context-map knowledge architecture skill, validation scripts, and graph visualization
- **[AgentsInTheCloud](https://github.com/lucasmeijer/AgentsInTheCloud)** — Engineering workflow skills (`/vplan`, `/grilling`, `/domain-modeling`, `/handoff`, fresh-agent `/review`, `/land`)
- **[IRIS Lab (Stanford)](https://arxiv.org/abs/2603.28052)** — Meta-harness self-improvement paper (automated harness optimization via variant evaluation)
- **[vibe-mux](https://github.com/ogulcancelik/vibe-mux)** — Rust/Ratatui agent terminal-workspace manager, vendored as VibeMux (workspaces, panes, detach/reattach, agent status) and updated with an in-house Rust VT engine
- **[Catppuccin](https://github.com/catppuccin/catppuccin)** — Mocha theme used throughout the UI

---

## License

AGPL v3 — see `LICENSE`.

---

## Status & Roadmap

Vibe is at **v1.1.2** — the desktop app is **feature-complete and released**. Every feature
in this README is implemented and was verified during the validation sprint (AI, Dev,
Research, and Security sections) plus the post-sprint fixes. Email/Calendar, the security
toolkit, ArchMentor/Graphify, the Skill Tree, the Tutor transcript, and MojoDojo (which
reports an honest offline status when its optional external service isn't running) are all
wired and working.

Ongoing and optional work lives in [`docs/ROADMAP.md`](docs/ROADMAP.md); the only open
items are low-priority polish (e.g. AutoResearch eval presets). The **Vibe mobile app** is
the one separate in-progress effort — see [`docs/MOBILE-ROADMAP.md`](docs/MOBILE-ROADMAP.md).

---

### Commercial Licensing, Audits & Advisory
Maintained by **loudmumble LLC** ([loudmumble.com](https://loudmumble.com)).  
Available for agentic AI & MCP security audits, sovereign local-first AI isolation pilots, custom security tooling, and commercial licensing inquiries: **dev@loudmumble.com**.
