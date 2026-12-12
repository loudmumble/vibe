# Architecture

Technical architecture of Vibe's multi-agent system.

---

## System Overview

Vibe is an Electron application with a multi-process architecture:

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Electron App                                 │
├─────────────────────────────────────────────────────────────────────┤
│  Main Process (Node.js)          │  Renderer Process (Browser)      │
│  ─────────────────────────────   │  ────────────────────────────    │
│  • Agent Loop                    │  • React UI                      │
│  • Tool Registry                 │  • Monaco Editor                 │
│  • Provider Clients              │  • Zustand State                 │
│  • Session Manager               │  • IPC Bridge                    │
│  • Model Manager                 │  • xterm.js Terminal             │
└─────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
                          ┌─────────────────┐
                          │  Ollama / APIs  │
                          └─────────────────┘
```

---

## Directory Structure

```
vibe/
├── src/
│   ├── main/                          # Electron main process
│   │   ├── index.ts                   # App entry, BrowserWindow
│   │   ├── ipc.ts                     # IPC registration entry
│   │   ├── ipc/                       # Modularized IPC handlers (ai, binary, files, mcp, system, terminal, tutor, workspace-ext, shared, index)
│   │   ├── security/
│   │   │   └── config-trust.ts        # ConfigTrustGuard (0600/0700 user-owned checks, symlink containment)
│   │   ├── preload.ts                 # Context bridge
│   │   ├── orchestrator/              # Agent system
│   │   │   ├── ipc/                   # Modularized orchestrator IPC (auditor-ipc, permissions-hooks-ipc, parallel-sessions-ipc)
│   │   │   ├── agent-loop.ts          # LegacyAgentLoop (delegate sub-agent runner)
│   │   │   ├── pi/pi-agent-loop.ts    # PiAgentLoop (default engine)
│   │   │   ├── mythos/                # MythosAgentLoop (Prelude→Recurrence→Coda)
│   │   │   ├── tool-pipeline.ts       # Unified ToolExecutionPipeline
│   │   │   ├── harness-middleware.ts  # Cross-engine middleware (hooks, tool_search, mtime guard, >30 KB spilling, Plan Mode)
│   │   │   ├── hooks-engine.ts        # PreToolUse/PostToolUse/PreCompact hooks + SHA-256 quarantine
│   │   │   ├── streaming-tool-executor.ts # Early read-only parallel tool execution
│   │   │   ├── background-activity.ts # Live background agent/LLM registry (running/stopping/stop_failed + Stop/Retry)
│   │   │   ├── secret-redactor.ts     # Streaming-safe live secret redaction (streams, tool args/outputs, exports)
│   │   │   ├── tool-sanitize.ts       # Unicode prompt-injection tool-output sanitizer
│   │   │   ├── unattended-guard.ts    # Unattended shipping / protected-branch shell command guard
│   │   │   ├── iteration-limits.ts    # Iteration limit resolver (0 = unlimited, default 500)
│   │   │   ├── throughput.ts          # Live model read/write tokens/sec telemetry
│   │   │   ├── slash-expander.ts      # Unified /command & bundled skill expander + bundled-skills-loader.ts
│   │   │   ├── fresh-review-runner.ts # Isolated fresh-agent /review runner
│   │   │   ├── compaction.ts          # Cache-aware compaction & atomic tool-pair grouping
│   │   │   ├── project-rules.ts       # Hierarchical project rules (CLAUDE.md, AGENTS.md, .vibe/rules/*.md)
│   │   │   ├── auto-auditor.ts        # Cross-model Autonomous Code Auditor + verify-gate.ts
│   │   │   ├── sandbox.ts             # Ephemeral Sandbox (bwrap / Podman / Docker)
│   │   │   ├── arena-manager.ts       # Worktree A/B Arena + checkpoint-manager.ts
│   │   │   ├── pricing-table.ts       # Live USD cost/cache-savings meter & spend cap + batch-runner.ts
│   │   │   ├── agents.ts              # 22 agent definitions
│   │   │   ├── session-manager.ts     # Session persistence, compaction, forking
│   │   │   ├── model-manager.ts       # Multi-provider routing
│   │   │   ├── memory-store.ts        # OpenBrain persistent memory + memory-extractor.ts (opt-in user-only verbatim provenance)
│   │   │   ├── tool-registry.ts       # Built-in tools with security & whole-~/.vibe hard-block
│   │   │   ├── permissions.ts         # authorizeToolCall: data-leak screen, folder access, approval
│   │   │   ├── permission-store.ts    # saved rules, ask mode, risky tools (~/.vibe/permissions.json)
│   │   │   ├── approval-gate.ts       # approval cards: strict turn-pausing barrier, live auto-approve
│   │   │   ├── tool-runner-client.ts  # sends shell/file/git/binary tools (and unattended flag) to vibe-agent
│   │   │   ├── image-parts.ts         # pasted-image & multimodal helpers (fixed-cost size estimates)
│   │   │   ├── providers/             # Ollama, llama.cpp, Anthropic, OpenAI (+ /v1/responses), Google, OpenRouter
│   │   │   ├── security/              # mcp-defense.ts (exfiltration screen + SHA-256 quarantine), offensive engines
│   │   │   └── tools/                 # path-jail, post-edit-diagnostics, reverse-engineering, ide-engines, workflow-tools, icm-tools, skill-resources, code-intelligence, computer-use, output-spiller, …
│   │   └── tool-runner/               # vibe-tool-runner service (runs as vibe-agent)
│   │       ├── runner.ts              # socket server; bundled by scripts/build-tool-runner.mjs
│   │       └── protocol.ts            # app ↔ service protocol (with unattended flag propagation)
│   │
│   ├── mux/                           # VibeMux Rust TUI (Ratatui + in-house Rust VT engine)
│   └── renderer/                      # React frontend
│       ├── App.tsx                    # Root component
│       ├── components/                # UI panels (30+)
│       │   ├── Agent/                 # OrchestratorPanel, BackgroundActivityMonitor, SlashCommandPalette
│       │   ├── Workflows/             # Unified WorkflowsPanel (SpecKit, ICM Architect, Engineering Workflows) + IcmGraphModal
│       │   ├── Exploitation/          # ROP/shellcode/format-string/exploit-gen panels
│       │   ├── Binary/                # Binary Workbench (synced via targetStore)
│       │   └── ...
│       ├── stores/                    # Zustand state
│       │   ├── aiStore.ts             # AI provider state
│       │   ├── orchestratorStore.ts   # Agent state
│       │   ├── targetStore.ts         # Binary Workbench target & sandboxed GDB sync
│       │   └── ...
│       └── data/                      # Course data
└── resources/skills/                  # 12 bundled workflow skills (icm-architect, vplan, grilling, domain-modeling, …)
```

*(Removed stale unreferenced modules: `dual-provider-router.ts`, `judge-engine.ts`, `pi-subagent-spawner.ts`, `prompt-feedback-document.ts`, `subagent-loop.ts`, `storeMiddleware.ts`, `typedEvents.ts`.)*

---

## Agent Loop & Unified Harness Middleware

All three agent engines — **`PiAgentLoop`** (default), **`MythosAgentLoop`**, and **`LegacyAgentLoop`** (delegate sub-agent runner) — share the unified **`ToolExecutionPipeline`** (`tool-pipeline.ts`) and cross-engine **`harness-middleware.ts`**:

- **Deterministic Lifecycle Hooks** (`hooks-engine.ts`): `PreToolUse`, `PostToolUse`, and `PreCompact` hooks (workspace `.vibe/hooks.json` is SHA-256 quarantined until approved).
- **Deferred `tool_search` & `StreamingToolExecutor`**: secondary tool schemas load on demand, while read-only tool calls begin executing in parallel as soon as they stream in (rechecking approval eligibility after each serial barrier).
- **Runtime Safety & Reliability Guards**: per-session `mtime` staleness guard (`tools/file-state-tracker.ts`), multi-language post-edit LSP/CLI diagnostics (`tools/post-edit-diagnostics.ts`), Unicode tool-output sanitization (`tool-sanitize.ts`), streaming-safe live secret redaction (`secret-redactor.ts`), unattended shipping guardrails (`unattended-guard.ts`), recent-window doom-loop detection, and >30 KB secret-redacted output disk spilling to `/tmp/vibe-outputs` (`tools/output-spiller.ts`).
- **Background Activity Registry & Opt-In LLM Gating** (`background-activity.ts`, `memory-extractor.ts`): tracks every non-foreground task with `running` / `stopping` / `stop_failed` lifecycle states and Stop/Retry hooks; keeps `passiveOptimizationEnabled` and `llmMemoryExtractionEnabled` off by default under `orchestrator:set-background-preferences`.
- **Iteration Budgets & Throughput Telemetry**: `iteration-limits.ts` defaults primary agents to **500** steps with **`0` = unlimited**; `throughput.ts` computes live read/write `tok/s` displayed next to the StatusBar context meter.
- **Project Rules, Slash Expansion & Plan Mode**: hierarchical rules loaded from `CLAUDE.md`, `AGENTS.md`, and `.vibe/rules/*.md` (`project-rules.ts`), unified `/` expansion (`slash-expander.ts`), harness-enforced read-only **Plan Mode**, and session forking.

### Execution Flow

```
┌───────────────────┐
│   Receive Task    │
└────────┬──────────┘
         │
         ▼
┌───────────────────┐
│  Build System     │ ← Inject project rules, memory, CLI tools
│  Prompt           │
└────────┬──────────┘
         │
         ▼
┌───────────────────┐
│  Call LLM         │ ← Stream response (prompt caching / multimodal / secret redaction)
│  (Provider API)   │
└────────┬──────────┘
         │
         ▼
┌───────────────────┐     ┌──────────────────┐
│  Parse Response   │────▶│ Tool Calls?      │──┐
└────────┬──────────┘     └──────────────────┘  │
         │ No                                   │ Yes
         ▼                                      ▼
┌───────────────────┐              ┌────────────────────────┐
│  Check            │              │ ToolExecutionPipeline  │
│  Completion       │              │ (Hooks, Auth, Parallel)│
└────────┬──────────┘              └────────┬───────────────┘
         │                                  │
         │ If complete                       │
         ▼                                  │
┌───────────────────┐                        │
│  Return Result    │◀───────────────────────┘
└───────────────────┘         Loop back
```

### Context Compaction (3-Way + Cache-Aware)

`compaction.ts` supports **Harness (`deterministic`)**, **Hybrid (`hybrid`, default)**, and **Model (`model`, via `compact_context`)** compaction modes with **atomic tool-pair grouping** (never splitting a tool call from its result), nudge filtering, and `PreCompact` hooks:

1. **Layer 1 — Observation Masking & Selective Truncation**: hides older tool outputs while keeping recent turns intact.
2. **Layer 2 — LLM Summarization**: runs the dedicated compaction agent to produce a structured summary (Primary Request, Key Concepts, Files & Code, Errors & Fixes, Pending Tasks, Next Step).

---

## Tool Registry & Unified Pipeline

Central registry for all agent tools (`tool-registry.ts`) executed through `ToolExecutionPipeline` (`tool-pipeline.ts`).

### Tool Definition

```typescript
interface ToolDefinition {
  id: string;                    // Unique identifier
  description: string;           // What it does
  parameters: ToolParameter[];   // Input schema
  execute: (args, context) => ToolResult;
  confirmBeforeUse?: boolean;    // Require approval
}
```

### Security Layers

1. **Permission Filtering & Plan Mode** — Tools filtered by agent permissions and harness-enforced read-only Plan Mode
2. **Authorization & Approval Barrier** (`permissions.ts`, `approval-gate.ts`) — data-leak screen, bare-root `/` block, folder-access card, strict turn-pausing approval by mode and saved rules
3. **Path Jail & `ConfigTrustGuard`** — working directory, `/tmp`, or granted folders (real paths checked); `0600`/`0700` user-owned config checks and symlink containment
4. **Hard-blocked locations** — **whole `~/.vibe`**, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, … for reads and writes
5. **Command Blocklist, Unattended Guard & Quarantine** — destructive patterns, GitHub containment (except explicitly approved side-branch `/land`), unattended shipping guard (`unattended-guard.ts`), and SHA-256 quarantine for MCP servers and workspace `.vibe/hooks.json` under non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`)
6. **Tool runner & Ephemeral Sandbox** — shell/file/git/binary tools run as `vibe-agent`, backed by `bwrap` / Podman / Docker for `bash`, `gdb_run`, `tutor:run-tests`, hooks, and verification gates

`registerBuiltins()` wraps the runner tools with `viaToolRunner()`, so every engine's `tool.execute` goes through the service when it is in use.

### Output Spilling & Truncation

Large outputs exceeding **30 KB** automatically spill to `/tmp/vibe-outputs` (`tools/output-spiller.ts`, secret-redacted before writing) with a preview and path reference, and remaining outputs are capped against available context.

---

## Model Manager

Multi-provider model routing and assignment.

### Provider Architecture

```
┌─────────────────────────────────────────────────────┐
│                   Model Manager                     │
├─────────────────────────────────────────────────────┤
│  • GPU detection (nvidia-smi)                       │
│  • Model capability probing                         │
│  • Tier-based assignment                            │
│  • Single/Multi-GPU routing                         │
└─────────────────────────────────────────────────────┘
         │
         ├──▶ Ollama Provider (local)
         ├──▶ Anthropic Provider
         ├──▶ OpenAI Provider
         ├──▶ Google Provider
         └──▶ OpenRouter Provider
```

### Tier Routing

| Tier | Agents | Default Model Type |
|------|--------|-------------------|
| Tier 1 | Orchestrators | Opus-class |
| Tier 2 | Engineers | Sonnet-class |
| Tier 3 | Utility | Haiku-class |

### GPU Detection

```typescript
// On startup
const gpuCount = detectGpus(); // nvidia-smi

if (gpuCount >= 2) {
  // Multi-GPU: different models on different GPUs
  enableConcurrentModels();
} else {
  // Single-GPU: one model at a time
  enableSingleGpuSafety();
}
```

---

## Session Management

### Session Storage

SQLite database at `~/.vibe/sessions.db`:

```
sessions
├── id (TEXT PRIMARY KEY)
├── agent_id (TEXT)
├── created_at (INTEGER)
├── updated_at (INTEGER)
├── title (TEXT)
├── cwd (TEXT)
└── status (TEXT)

messages
├── id (INTEGER PRIMARY KEY)
├── session_id (TEXT) → FK
├── role (TEXT)
├── content (TEXT)
├── thinking (TEXT)          ← Model reasoning
├── timestamp (INTEGER)
├── tool_calls (TEXT)
└── tool_call_id (TEXT)
```

### Session Flow

1. **New Session** — Create session record
2. **Add Messages** — User/assistant messages
3. **Tool Calls** — Logged with arguments and results
4. **Compaction** — Context summarized when needed
5. **Fork** — Create new session from entry point
6. **Undo** — Revert to previous state

---

## IPC Architecture

IPC handlers are modularized by domain under `src/main/ipc/` (`ai.ts`, `binary.ts`, `files.ts`, `mcp.ts`, `system.ts`, `terminal.ts`, `tutor.ts`, `workspace-ext.ts`, `shared.ts`, `index.ts`) and `src/main/orchestrator/ipc/` (`auditor-ipc.ts`, `permissions-hooks-ipc.ts`, `parallel-sessions-ipc.ts`).

### Channel Map (Key Channels)

| Channel | Direction | Purpose |
|---------|-----------|---------|
| `orchestrator:prompt` | R→M | Send message to agent (unified `/` slash expansion + iteration limits) |
| `orchestrator:state` | R←M | Get agent state |
| `orchestrator:stream` | M→R | Agent response streaming (secret-redacted) |
| `orchestrator:background-activities-*` | R↔M | List, stop, stop-all, and subscribe (`orchestrator:background-activities`) to live background tasks |
| `orchestrator:set-background-preferences` | R→M | Authoritative writer for opt-in `passiveOptimizationEnabled` & `llmMemoryExtractionEnabled` |
| `orchestrator:set-secret-redaction` | R→M | Toggle live secret redaction (`secretRedactionEnabled`) |
| `orchestrator:set-fallback-providers` / `check-fallbacks` | R↔M | Configure ordered provider failover chain & inspect cooldown/health status |
| `orchestrator:get-cache-clock` / `set-idle-compact` | R↔M | Prompt-cache warmth clock & opt-in idle cold-cache compaction delay |
| `orchestrator:list-subagents` | R←M | List persisted/resumable sub-agent runs (`subagent-store.ts`) |
| `mcp:elicitation-response` | R→M | Answer interactive MCP Elicitation input requests from self-healing MCP servers |
| `file:read` / `file:write` | R↔M | File operations |
| `shell:execute` | R→M | Command execution |
| `ai:chat-ollama-stream` | R→M | Ollama streaming |
| `config:get` / `config:save` | R↔M | Configuration |
| `orchestrator:approval_response` | R→M | Answer to an approval card (`approved`, `scope`: once/run/always, `optionId`) |
| `permissions:get` / `permissions:set-*` | R↔M | Settings ▸ Permissions (mode, risky tools, rules, tool runner) |
| `auditor:*` | R↔M | Cross-Model Autonomous Code Auditor (review, disposition loop, Branch/PR export) |

### Streaming Pattern

```typescript
// Main process
ipcMain.handle('orchestrator:prompt', async (event, message) => {
  const stream = agentLoop.run(message);
  for await (const chunk of stream) {
    event.sender.send('orchestrator:stream', chunk);
  }
});

// Renderer
window.electronAPI.onOrchestratorStream((event) => {
  setStreamingText(prev => prev + event.content);
});
```

---

## State Management

### Zustand Stores

| Store | Purpose |
|-------|---------|
| `aiStore` | Provider/model selection, local mode |
| `orchestratorStore` | Agent state, sessions, messages |
| `targetStore` | Binary Workbench active target & sandboxed GDB sync |
| `editorStore` | Editor settings |
| `gameStore` | XP, achievements, quests |
| `tutorStore` | Lesson progress |

### Persistence

- **Zustand + localStorage** — UI state
- **SQLite** — Session data
- **JSON files** — Config, stats

---

## Context Management

### Token Estimation

Pasted images are counted at a fixed ~1,200 tokens each (`image-parts.ts`), not by base64 length.

Per-family character rates:
- Qwen: chars / 1.5
- Mistral: chars / 2.5
- Llama: chars / 3
- Default: chars / 3

### Budget Management

```
┌─────────────────────────────────────────────────────┐
│                Context Budget (8192)                │
├─────────────────────────────────────────────────────┤
│  System Prompt (1024)                               │
│  ─────────────────────────────────────────────────  │
│  Conversation History (variable)                    │
│  ─────────────────────────────────────────────────  │
│  Tool Outputs (variable)                            │
│  ─────────────────────────────────────────────────  │
│  Reserved Output (4096)                             │
└─────────────────────────────────────────────────────┘
```

When approaching limit:
1. **Layer 1** — Observation masking (hide tool outputs)
2. **Layer 2** — LLM summarization (full compaction with atomic tool-pair grouping)

---

## Cross-Model Autonomous Code Auditor & Eval Suite

- **`auto-auditor.ts` + `verify-gate.ts` + `ipc/auditor-ipc.ts`**: pairs an Author model with a distinct, strictly read-only Auditor model that emits structured findings. The Author responds via `FIX`, justified `OVERRIDE`, or `DEFER`, followed by a deterministic Verification Gate routed through `vibe-agent` / Ephemeral Sandbox.
- **Branch & PR Review**: supports auditing `main...HEAD` diffs and GitHub PRs (`#N`) with Markdown export.
- **15-Fixture Eval Suite**: `npm run eval:auditor -- --offline` and `npm run eval:auditor -- --live --author <p/m> --auditor <p/m>`.

---

## Local Model Optimizations

### Prompt Condensation

All non-utility agents have condensed prompts (~150-500 chars):
- Full prompt for cloud models
- Condensed prompt for ALL local models
- Size-based optimization profiles

### Tool Call Reliability

For Ollama models:
- Temperature capped at 0.3 for tool calls
- Structured JSON schema for tool calls
- Repeated token loop detection
- Response validation

### gstack Tier 3

For models < 14B parameters:
- 10 golden rules auto-injected
- Enhanced instruction following
- Better tool call formatting

---

## Security Architecture

### Trust Boundaries & Precedence

Non-invertible precedence is enforced across all layers: `System > Hard-Blocked > User ~/.vibe/* > Workspace`.

- **`ConfigTrustGuard`** (`src/main/security/config-trust.ts`): enforces `0600`/`0700` user-owned permissions and symlink containment on Vibe config files.
- **Whole-`~/.vibe` Hard-Block** (`tool-registry.ts`): `~/.vibe`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, … are hard-blocked for every tool (even with Path Jail Override).
- **SHA-256 Quarantine**: external MCP servers (`security/mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) are quarantined on hash change until explicitly approved.

### Permission Model

Three layers of access control:

1. **Permissions** (capability flags)
2. **Tools** array (which tools available)
3. **BlockedTools** (explicit deny list)

### Approval Gate

Pi, Pi-Legacy and OpenMythos call `authorizeToolCall()` before every tool:

```
Plan Mode / PreToolUse hooks → data-leak screen (MCPDefense) → folder access (path jail + grants) → approval
  approval needed = mode is "ask for everything"
                 || tool is in the risky list (default: bash, write_file, edit_file,
                    git_stage, git_commit, email_send, calendar_create, calendar_delete, computer_use)
                 || agent.permissions.requireConfirmation includes it
  … unless Auto-approve is on, or a saved / this-run rule matches
```

The run waits for the answer; Stop withdraws the card. See
[Tool System › Security Model](Tool-System.md#security-model).

### MCP Defense

Screens tool-call arguments for private keys, API keys/tokens and large base64 blobs, and enforces SHA-256 quarantine on MCP server configs. Pi engines hold
the call behind a warning card (Allow once only); the native AgentLoop blocks it.

### Tool Runner & Ephemeral Sandbox

```
Vibe (you) ──decides──▶ viaToolRunner() ──Unix socket──▶ vibe-tool-runner (vibe-agent:vibe)
                         /run/vibe-agent/runner.sock        + Ephemeral Sandbox (bwrap / Podman / Docker)
```

One request per connection; closing the connection cancels the call (Stop). Isolates `bash`, `tutor:run-tests`, lifecycle hooks, and Code Auditor verification gates. Modes: automatic
(default — used whenever installed, refuse if unreachable), always, off.

---

## Performance Optimizations

### Parallel Execution

- `StreamingToolExecutor` starts read-only tool calls in parallel as they stream in
- Explore/librarian agents run in background
- Multi-GPU enables concurrent agent execution

### Caching

- **Prompt caching (`cache_control`)** — live USD cost/cache-savings meter, spend cap, and 50%-off Batch API
- **read_file cache** — Prevents re-reading same files (with per-session `mtime` staleness guard)
- **Model capability cache** — Ollama probe results cached (`/api/show` `capabilities`, with family/template heuristics as fallback for older servers)
- **CLI tool cache** — uv tools cached with TTL

### Context Budget Awareness

- Deferred `tool_search` keeps secondary tool schemas out of the base prompt
- Tool descriptions trimmed when budget tight
- System prompt size adapted to model capability
- Supplementary blocks dropped when over budget

---

## UI Navigation — Switching Between Engines, Agents, and Panels

Vibe has **two levels** of navigation for the agent system. Both always work. Neither replaces the other.

### Top Tab Bar (AgentPanel) — Full Panel Switching

The primary nav bar across the top of the Agent panel:

```
Orchestrator | Classic | Pi.dev | OpenMythos | ClaudeCode | ClaudeCode-Direct | QwenCode | HermesAgent | Mux | HW | Insights
```

Each tab switches to a **completely different panel component**:

| Tab | Component | What it is |
|-----|-----------|------------|
| Orchestrator | `OrchestratorPanel` | Full orchestrator with Pi engine (default) |
| Classic | `ClassicAgentPanel` | Standalone AI chat, no agent loop |
| Pi.dev | `OrchestratorPanel` with `defaultEngine="pi"` | Orchestrator locked to Pi engine |
| OpenMythos | `OrchestratorPanel` with `defaultEngine="mythos"` | Orchestrator with Mythos (Prelude→Recurrence→Coda) |
| ClaudeCode | `OrchestratorPanel` with `defaultEngine="claude_code"` | Orchestrator with native Claude Code agent |
| ClaudeCode-Direct | `ClaudeCodePanel` | Direct CLI bridge to `claude-code` binary |
| QwenCode | `QwenCodePanel` | Standalone QwenCode panel (own UI) |
| HermesAgent | `HermesAgentPanel` | Standalone Hermes panel (own UI) |
| Mux | `TUIOrchestratorLayout` | VibeMux terminal multiplexer |

**Key point**: QwenCode, HermesAgent, and ClaudeCode-Direct have their **own separate UIs**. They are NOT the OrchestratorPanel — they're independent panels with their own design, state, and interaction model.

### Unified Agent Dropdown (Inside Orchestrator) — Quick Switching

When you're in the OrchestratorPanel (any engine tab), the header dropdown lets you quickly switch:
- **Agent** (grouped by framework: Native, OMO, Manus, Custom) — also switches the engine automatically
- **Engine** (Pi.dev, OpenMythos, ClaudeCode, QwenCode, HermesAgent, LegacyAgentLoop) — just switches the engine, keeps current agent

### Agent → Engine Mapping

When you select an agent, the engine switches automatically:

| Agent | Auto-switches engine to |
|-------|------------------------|
| Sisyphus, Atlas, etc. (OMO) | `pi` |
| Build, Plan, Security, etc. (Native) | `pi` |
| ClaudeCode (Native) | `claude_code` |
| QwenCode (Native) | `qwen_code` |
| Manus (Manus) | `pi` |
| Custom Personas | `pi` (default) |

### Scope Drawer

The ⚙ Scope button (right side of header) opens a side drawer with:
- Model selector and configuration
- Context budget and max tokens
- Ralph Loop / Ultrawork / gstack toggles
- Dual Model and GPU routing settings
- Max iterations input (default 500; `0` = unlimited)

This is where toggles live now — not in the header row.

---

## See Also

- [Agent System](Agent-System.md) — Agent details
- [Tool System](Tool-System.md) — Tool reference
- [Configuration](Configuration.md) — Settings

---

*Last updated: December 2026*
