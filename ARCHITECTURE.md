# Vibe Architecture

Vibe is an Electron + React AI coding assistant and security orchestration platform,
optimized for local LLM usage (Ollama / llama.cpp) with smart context management, plus
cloud providers (Anthropic, OpenAI, OpenRouter, Google).

> For the feature list and UI map, see `README.md`. For step-by-step usage, see `USAGE.md`.

## Core Components

### 1. Electron main process (`src/main/`)
- `index.ts` — app entry; modularized IPC handlers under `src/main/ipc/` (`ai.ts`, `binary.ts`, `files.ts`, `mcp.ts`, `system.ts`, `terminal.ts`, `tutor.ts`, `workspace-ext.ts`, `shared.ts`, `index.ts`) and `src/main/orchestrator/ipc/` (`auditor-ipc.ts`, `permissions-hooks-ipc.ts`, `parallel-sessions-ipc.ts`).
- `security/config-trust.ts` — `ConfigTrustGuard`: enforces `0600`/`0700` user-owned permissions and symlink containment on Vibe configuration files.
- `orchestrator/` — the multi-agent engine:
  - Agent definitions, `model-manager.ts` (local-first + cloud routing), `session-manager.ts` (project-bound sessions with two-way File Browser `cwd` sync, session forking), and `compaction.ts` + `tools/compact-context.ts` (3-way **Harness / Hybrid / Model** Compaction Mode, cache-aware micro-compaction, atomic tool-pair grouping, and ≥90% overflow safety guard).
  - Provider adapters (`providers/`: Ollama, llama.cpp with Qwen4 support, Anthropic, OpenAI Chat + `/v1/responses` & Codex models, Google Gemini, OpenRouter) supporting prompt caching (`cache_control`), live USD cost/savings metering & spend caps (`pricing-table.ts`), 50%-off Batch API (`batch-runner.ts`), native multimodal attachments (PDF for Claude/Gemini; Audio/Video for Gemini), and provider-native grounded web search.
  - **Unified `ToolExecutionPipeline` (`tool-pipeline.ts`)** & **cross-engine `harness-middleware.ts`** — shared across **PiAgentLoop** (default), **MythosAgentLoop**, and **LegacyAgentLoop** (delegate sub-agent runner). Provides `<workspace_context>` injection, `<self_compaction>` prompts in Model compaction mode, deterministic lifecycle hooks (`hooks-engine.ts`: `PreToolUse`, `PostToolUse`, `PreCompact`), deferred `tool_search`, `StreamingToolExecutor` early read-only parallel execution, per-session `mtime` staleness guard (`tools/file-state-tracker.ts`), >30 KB output disk spilling to `/tmp/vibe-outputs` (`tools/output-spiller.ts`), hierarchical project rules (`project-rules.ts`: `AGENTS.md`, `.vibe/rules/*.md`), and harness-enforced read-only Plan Mode.
  - **Code Intelligence & Visual Automation** — read-only TypeScript Compiler Diagnostics & Symbol Intelligence (`tools/code-intelligence.ts`: `get_diagnostics`, `find_references`, `go_to_definition`) with post-edit `[Auto-Diagnostics]`, plus sandboxed visual `computer_use` (`tools/computer-use.ts`: 1280×800 headless Puppeteer viewport, gated by `DESTRUCTIVE_TOOLS`, SSRF checks, and Settings toggle).
  - **Cross-Model Autonomous Code Auditor** (`auto-auditor.ts`, `verify-gate.ts`) — distinct Auditor model selection, strictly read-only structured findings, Author `FIX` / justified `OVERRIDE` / `DEFER` disposition loop, deterministic `vibe-agent` Verification Gate, Branch (`main...HEAD`) & GitHub PR (`#N`) review with Markdown export, and a 15-fixture Eval Suite (`npm run eval:auditor`).
  - **Workspace Workflows** — Parallel Multi-Session Slots (`session-slot-manager.ts` with recycled slot numbering `Slot 1..N`, per-slot project directories, and crash-safe worktree persistence), Worktree A/B Arena (`arena-manager.ts`), zero-commit git checkpoints (`checkpoint-manager.ts`), and Remote SSH workspaces.
- Engines are intentionally separate: **PiAgentLoop** is the default; Mythos and the Legacy AgentLoop are alternates.
- **Security & Trust Boundaries**:
  - Whole-`~/.vibe` hard-block in `tool-registry.ts` (alongside `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, etc.).
  - `permissions.ts` (`authorizeToolCall`: data-leak screen → folder access → approval), `permission-store.ts` (`~/.vibe/permissions.json`), `approval-gate.ts`, and `tools/path-jail.ts` (cwd, `/tmp`, granted folders).
  - SHA-256 quarantine for MCP servers (`security/mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`), enforcing non-invertible precedence: `System > Hard-Blocked > User ~/.vibe/* > Workspace`.

### 1a. Tool runner & Ephemeral Sandbox (`src/main/tool-runner/`, `src/main/orchestrator/sandbox.ts`)
A small Node service, `vibe-tool-runner`, runs the agent's shell, file, and git tools as the `vibe-agent` system account (systemd unit created by `scripts/setup-tool-runner.sh`, called from `install.sh`). The app keeps every decision and sends allowed calls over a Unix socket (`/run/vibe-agent/runner.sock`, group `vibe`); the service adds the OS permission boundary. Combined with the **Ephemeral Sandbox** (`bwrap` / Podman / Docker), it isolates `bash`, `tutor:run-tests`, lifecycle hooks, and Code Auditor verification gates. `orchestrator/tool-runner-client.ts` wraps the built-in tools (`viaToolRunner`) so every engine routes through it. Bundled to one file by `scripts/build-tool-runner.mjs` (`npm run build:runner`) and shipped as an `extraResources` folder.

### 2. Renderer (`src/renderer/`)
React + TypeScript UI with Zustand stores (`orchestratorStore`, `aiStore`, `gameStore`, `editorStore`, `tutorStore`, `targetStore`, …). Panels for orchestration, Code Auditor, Worktree A/B Arena, the Monaco editor, security tooling, the Binary Workbench, CTF/tutor platforms, benchmarking, and the knowledge-graph (ArchMentor).

### 3. Integrated security & RE tooling
Binary analysis, reverse engineering, and exploitation helpers surfaced as agent tools (`orchestrator/tools/security.ts`) and the Binary Workbench (`targetStore` + sandboxed GDB, ROP builder, shellcode, format strings, heap visualizer, decompiler).

### 4. VibeMux (`src/mux/`)
A Rust terminal multiplexer integrated over a Unix-socket JSON-RPC API for split terminal/orchestrator panes. Bundled into release builds via electron-builder `extraResources`.

### 5. Vibe Mobile (`mobile/`)
A React Native / Expo companion app for remote fleet monitoring and kill-switch interaction over a unified transport bridge (work in progress).

## Design Goals
- **Local-first, frontier-ready**: full functionality with local LLMs; first-class cloud provider features (prompt caching, Batch API, multimodal, grounded search) when configured.
- **Small-context aware**: budget-driven trimming, observation masking, >30 KB output disk spilling, and per-result output caps so 3B–8B models stay coherent.
- **Defense in depth**: OS service-account isolation, ephemeral sandboxing, SHA-256 quarantine, and non-invertible trust boundaries.
- **Intelligence as the interaction layer**, not an add-on.
