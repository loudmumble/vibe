# Vibe Roadmap

## v1.1.2 (Current)

### Security, Runtime Safety & Trust Boundaries
- [x] `ConfigTrustGuard` (`src/main/security/config-trust.ts`): `0600`/`0700` user-owned config permission checks and symlink containment
- [x] Whole-`~/.vibe` directory hard-blocked in `tool-registry.ts` (even with Path Jail Override), plus bare root `/` path blocking and strict turn-pausing approval barriers across all engines
- [x] `vibe-agent` service account + **Ephemeral Sandbox** (`bwrap` / Podman / Docker) isolating `bash`, `gdb_run`, `tutor:run-tests`, lifecycle hooks, and verification gates
- [x] SHA-256 quarantine for MCP servers (`mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`), enforcing non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`)
- [x] **Hermes Parity Phase 1 — Runtime Safety** (PR #13): multi-language post-edit LSP/CLI diagnostics (`post-edit-diagnostics.ts`), Unicode prompt-injection tool-output sanitizer (`tool-sanitize.ts`), streaming-safe live secret redaction (`secret-redactor.ts`), and unattended shipping guardrails (`unattended-guard.ts`, propagated through Tool Runner)
- [x] **Hermes Parity Phase 2 — Resilience & Managed Processes** (PR #14): prompt-cache clock & opt-in idle compaction (`prompt-cache-clock.ts`), managed background process tools (`process_start`, `process_output`, `process_input`, `process_stop`, `process_list`), systemd OOM-scoped `bash`, and ordered provider failover chains with cooldowns (`provider-failover.ts`)
- [x] **Hermes Parity Phase 3 — Self-Healing MCP, Rewind, Sub-Agents & Mux Telemetry** (PR #15): automatic MCP reconnect + interactive MCP Elicitation card, inline `Esc`-`Esc` prompt rewind (fork & edit prior turns), persisted resumable sub-agents (`resume_subagent`, `subagent-store.ts`), and VibeMux/CLI `OSC 7501` / `OSC 7577` status & session telemetry

### Background Agent Visibility & Opt-In Controls
- [x] **Live Background Activity Monitor** (PR #17): `background-activity.ts` registry + footer `BackgroundActivityMonitor` displaying active `meta-harness`, `passive-optimizer`, `memory-extraction`, `autoresearch`, `benchmark`, and `parallel-session` tasks with elapsed time, Stop / Retry, Stop All, and `stopping` / `stop_failed` lifecycle states
- [x] **Opt-In Background LLM Gating**: `passiveOptimizationEnabled` (Auto Meta-Harness Optimization) and `llmMemoryExtractionEnabled` (LLM Memory Extraction) default to `false`, managed exclusively by `orchestrator:set-background-preferences` with checked disk persistence and rollback
- [x] **User-Only Verbatim Memory Provenance**: opt-in LLM memory extraction excludes assistant output, code fences, blockquotes, and standing `instruction` types, persisting only verbatim quotes verified against unquoted user prose with per-entry abort commit boundaries

### Unified Workflows Panel & Bundled Skills
- [x] **Unified `Workflows` Panel** (PR #16): replaces standalone SpecKit panel with tabbed **SpecKit**, **ICM Architect** (workspace scaffold, validation, and interactive `IcmGraphModal`), and **Engineering Workflows**
- [x] **Slash-Command Palette & 12 Bundled Skills**: live `/` autocomplete (`SlashCommandPalette.tsx`, `slash-expander.ts`, `bundled-skills-loader.ts`) for SpecKit, ICM (`/icm.*`), and Engineering Workflows (`/vplan`, `/grilling`, `/grill-with-docs`, `/domain-modeling`, `/codebase-design`, `/improve-codebase-architecture`, `/feedback-triage`, `/handoff`, `/show-me`, `/upstream-pr`, `/wait-what`, `/simplify`, `/rebase`, `/releasenotes`)
- [x] **Fresh-Agent `/review` & Side-Branch `/land`**: isolated reviewer runs (`fresh-review-runner.ts` / `run_fresh_review`) and gated side-branch PR publishing (`land_side_branch_pr` with `main`/`master` protection, full-history + merge-commit secret scan, and per-remote interactive approval)

### Frontier Model, Tools & Cross-Engine Harness Capabilities
- [x] Multi-provider cloud + local routing: Anthropic, OpenAI (Chat + `/v1/responses` & Codex models), Google Gemini, OpenRouter, Ollama, llama.cpp (including full **Qwen4 / Qwen4-35B-A3B** thinking/sampling/quantization compatibility)
- [x] Prompt caching (`cache_control`) + live USD cost / cache-savings meter + configurable spend cap + 50%-off Batch API (`pricing-table.ts`, `batch-runner.ts`)
- [x] Native multimodal attachments (PDF for Claude/Gemini, Audio/Video for Gemini) and Provider-Native Grounded Web Search + Citation Pills with one-click Save to Library
- [x] **Direct Reverse-Engineering & IDE Engine Tools** (PRs #9–#10): `callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, `gdb_run`, plus `autoresearch_*`, `mojodojo_*`, `library_*` (read/search/raw-source ingest), and `benchmark_*` (Meta-Harness intentionally kept user-only)
- [x] **Unlimited Iteration Steps & 500 Default** (PR #12): `0` means unlimited steps, finite step ceiling lifted, default raised to `500`
- [x] **Doom-Loop & Bash Write Hardening** (PRs #6, #8): shell redirection/inline-write mutation detection, recent-window doom-loop scoping (prevents false positives on verification re-reads), and nudge filtering during compaction
- [x] Sandboxed visual `computer_use` (strictly 1280×800 headless Puppeteer viewport, gated by `DESTRUCTIVE_TOOLS`, SSRF checks, and Settings toggle)
- [x] Unified cross-engine `harness-middleware.ts` across `PiAgentLoop`, `MythosAgentLoop`, and `LegacyAgentLoop`: `<workspace_context>` injection, deterministic lifecycle hooks (`PreToolUse`, `PostToolUse`, `PreCompact`), deferred `tool_search`, `StreamingToolExecutor` early read-only parallel execution, cache-aware compaction & atomic tool-pair grouping, per-session `mtime` staleness guard, >30 KB output disk spilling to `/tmp/vibe-outputs`, hierarchical project rules (`CLAUDE.md`, `AGENTS.md`, `.vibe/rules/*.md`), harness-enforced read-only Plan Mode, and session forking
- [x] **3-Way Compaction Mode Toggle** (`Harness` / `Hybrid` / `Model`) with session-scoped `compact_context` self-compaction tool, ≥90% overflow safety guard, and persistent controls in both Context Monitor and Settings → Models
- [x] **Project-Bound Sessions & Parallel Multi-Session Slots** — two-way File Browser ↔ session `cwd` sync (with linked-folder button in the File Explorer toolbar, PR #4), project-grouped Session Switcher, per-slot project directory picker/badges/filtering, recycled slot numbers (`Slot 1..N`), crash-safe persisted worktree cleanup, and `LocalInferenceScheduler`
- [x] Read-only TypeScript Compiler Diagnostics & Symbol Intelligence (`get_diagnostics`, `find_references`, `go_to_definition`) + multi-language post-edit diagnostics
- [x] Worktree A/B Arena (`arena-manager.ts`), zero-commit git checkpoints (`checkpoint-manager.ts`), Remote SSH workspaces, and Binary Workbench (`targetStore` + sandboxed GDB)

### Cross-Model Autonomous Code Auditor & Eval Suite
- [x] In-app Cross-Model Code Auditor (`auto-auditor.ts`, `verify-gate.ts`) with distinct Auditor model selection, strictly read-only structured findings, Author `FIX` / justified `OVERRIDE` / `DEFER` disposition loop, and deterministic Verification Gate routed through `vibe-agent`
- [x] Branch (`main...HEAD`) & GitHub PR (`#N`) review mode with Markdown export
- [x] End-to-end 15-fixture Eval Suite (`npm run eval:auditor -- --offline` and `--live --author <p/m> --auditor <p/m>`)

### UI, Terminal, Architecture & Cleanup
- [x] **In-house Rust VT Engine** (PR #2): replaced `libghostty-vt` in `vibe-mux`, resolved 70 E2E audit deviations, restored Stop button abort, and hardened `install.sh` Node.js LTS / Zig setup
- [x] **StatusBar Throughput & Cross-Engine Visual Consistency** (PRs #7, #11): live model read/write `tok/s` throughput meter next to the context meter, and consistent gold tool-call blocks with green results across Pi.dev, OpenMythos, and Legacy
- [x] Unified compact composer toolbar (`Attach PDF / Media`, `Checkpoints`, `Worktree A/B Arena`, `Web Search`, `Plan Mode`, `Fork`, `Auto-Audit`, `Audit Diff` on one horizontal plane), **Save Settings** footer on every Settings tab, and lowercase `vibe v1.1.2` titlebar branding
- [x] Modularized IPC handlers (`src/main/ipc/` and `src/main/orchestrator/ipc/`) and unified `ToolExecutionPipeline` (`tool-pipeline.ts`)
- [x] Removed unfinished Jurk language code/config/docs, stale root symlink, eval outputs, and vendored `src/mux` website bloat

### Backends: Ollama host VRAM, llama.cpp
- [x] Ollama context sizing uses the inference host's VRAM (`/api/ps`) for remote endpoints, not this machine's GPU
- [x] llama.cpp: API key (`--api-key`) with clear 401/403 messages; endpoint normalisation; `n_ctx` from `/props`
- [x] llama.cpp: native tool calling when `/props` reports template tool support (`--jinja`), prompt-described tools as fallback
- [x] Tool schemas: Vibe's `string[]` converted to JSON Schema arrays in every engine (llama.cpp rejected it with HTTP 500)
- [x] Tolerant parser for drifted `<function=NAME>` text tool calls
- [x] Images pasted into the Orchestrator reach the model in every engine; llama.cpp sends them when `/props` reports vision (`--mmproj`), otherwise tells the model; images count as a fixed token cost

### Approvals & permissions
- [x] The run waits for the approval answer in Pi, Pi-Legacy and OpenMythos (Pi used to continue at once; the others denied without asking)
- [x] Stop works mid-response and while a card is open; queued messages return to the input instead of auto-sending
- [x] Auto-approve can be toggled while an agent runs (and approves an open card)
- [x] Approval card: Allow once / for this run / Always (command prefix, folder, or tool) / Deny; saved rules in `~/.vibe/permissions.json`
- [x] Folder-access cards for paths outside cwd and `/tmp`; `/tmp` allowed by default; credential locations blocked for writes too
- [x] Settings ▸ Permissions: approval mode, risky-tool list, saved rules, tool-runner mode
- [x] MCPDefense screening in Pi, Pi-Legacy and OpenMythos (warning card); private-key pattern fixed for RSA/OpenSSH/EC keys
- [x] `bash` runs in its own process group: Stop and timeouts end the whole command

### Agent service account
- [x] `vibe-tool-runner` service: shell/file/git tools run as `vibe-agent`; OS permissions limit them to folders shared with the `vibe` group (`vibe-agent-grant`)
- [x] Created by `install.sh` (`--no-service-account` to skip); `make install-service` / `make uninstall-service`
- [x] `.deb` post-install helper (`scripts/deb-after-install.sh`) for desktop database refresh and optional tool status guidance (service account creation stays opt-in via `install.sh` / `make install-service`)

### Task list & tickets
- [x] `update_task_list` tool so models using native tool calls (no reply text) still report their task list
- [x] Stopped/failed ticket runs return the ticket to *open* instead of *review*
- [x] Session task records no longer duplicate on every task-list update
- [x] Re-open the ticket store when the working directory changes (`resetTicketSystem(resolvedCwd)` on `orchestrator:set-cwd`)

### Ollama connectivity & startup freeze
- [x] Fixed app-wide freeze caused by the ⚡ HW tab: `HardwareOptimizationPanel` passed a new inline `onRefreshHealth` callback on every render, re-triggering `ProviderConfigPanel`'s refresh effect in an unbounded loop (IPC calls + `nvidia-smi` spawns). It now passes the stable `fetchStats` callback
- [x] Ollama Endpoint field in Settings → Models with **Test** and **Apply**; accepts IP, `host:port`, domain or full URL
- [x] Endpoint normalisation shared by every code path (`normalizeOllamaEndpoint`); scheme-less `OLLAMA_HOST` values (e.g. `0.0.0.0:11434`) no longer produce an invalid URL
- [x] `/api/show` requests send `model` (plus legacy `name`); model discovery reads the server's `capabilities` list
- [x] Custom GGUF import uses the blob upload + `files` create flow instead of the removed `modelfile` field; works against remote endpoints
- [x] Timeouts on the Ollama check (5 s) and model discovery (10 s)
- [x] Re-probe Ollama automatically when it starts after Vibe (`OllamaAutoReprober` in `src/main/orchestrator/ollama-reprobe.ts` with bounded exponential backoff, zero polling when disabled or connected)
- [x] Apply a changed endpoint to the embedding service without a restart (`getEmbeddingService()?.setOllamaUrl(...)` on provider update & best-fit apply)

## v1.0.0

Released. Full-featured AI-powered Electron IDE with:
- Multi-provider AI (Ollama, Anthropic, OpenAI, Google, OpenRouter)
- 22-agent orchestrator with per-agent model assignment
- 53 tools (44 general-purpose + 6 security + 3 MojoDojo benchmark) with security hardening (execFileSync, path jail, sensitive-path blocklist)
- Binary exploitation toolkit (ROP, format strings, shellcode, heap visualizer, decompiler)
- CTF challenge system with gamification (XP, achievements, skill tree, daily quests)
- Monaco editor, multi-terminal, command palette
- Walkthrough onboarding, toast notifications, error boundaries
- Linux (AppImage, deb), macOS (dmg, zip), Windows (nsis) builds
- Multi-resolution platform icons (icns, ico, png 16-1024px)

---

## v1.0.1 (2026-03-29)

### Model Settings Sprint
- [x] All scope drawer settings persist to disk (dual model, ralph loop, ultrawork, gstack, tier models)
- [x] Init state hydration — all settings sent to renderer on startup, survive page reloads
- [x] Tier model selectors show all available models from all providers (not just running Ollama)
- [x] KV cache fixed — removed non-existent TurboQuant types, UI shows env-var commands, Flash Attention warning
- [x] "Apply & Restart Ollama" button for KV cache / Flash Attention configuration
- [x] Temperature and maxTokens wired to orchestrator agents (were dead settings)
- [x] showToolSteps UI toggle added to orchestrator toolbar
- [x] Probe apply uses cached results (was re-running entire probe)
- [x] GPU-aware dual-model routing — multi-GPU detection skips consolidation

### E2E Persona Verification
- [x] AIPanel: temperature/maxTokens now passed to provider API calls
- [x] DeepResearchPanel (Manus): proper store integration, abort button, streaming text, message filtering
- [x] Classic Agent: API key moved to main process (security fix), respects maxTokens
- [x] Message queuing when orchestrator is busy (pendingMessages was dead code)

### Tutor Platform
- [x] Sandboxed code execution with test-based grading (Python, JS, Go, TS, Rust, C, C++, Bash)
- [x] Monaco editor replaces textarea for code challenges
- [x] 155 lessons across 10 languages (Python, JS, Go, TypeScript, Rust, C, C++, SQL, Bash, Assembly)
- [x] Fundamentals-first curriculum per language (3-4 modules, 4-5 lessons each)
- [x] Expanded tutor agent prompt — concept explanations, error diagnosis, alternative approaches
- [x] 8 tutor-specific achievements, 4 daily/weekly quests
- [x] Lesson progress tracking (time, attempts, hints, history)

### Bug Fixes
- [x] Token estimation consistency (JSON.stringify vs content.length)
- [x] Compaction masking estimation consistency
- [x] Empty-response retry now forces compaction (was dead code)
- [x] did-navigate clears runLock/activeRequestAbort (was permanently blocking prompts)
- [x] set-cwd wires sessionDb to new SessionManager (was silent persistence loss)
- [x] Anthropic provider: isRateLimit field in error catch
- [x] OpenAI provider: removed dead no-op isAbort spread

---

## v1.1.0

### Theme & Appearance
- [x] Theme switcher — Catppuccin Mocha, Macchiato, Frappe, and Latte (light) (`src/renderer/utils/theme.ts` + Settings → Editor)
- [x] System preference detection (`prefers-color-scheme`) for automatic light/dark
- [x] Accent color customization with strict hex sanitization (`sanitizeAccentColor`)

### macOS Platform Polish (requires macOS build host)
- [ ] Native traffic light window controls (red/yellow/green) on macOS
- [ ] Proper full-screen macOS behavior
- [ ] Cmd-H (hide), Cmd-Q (quit) native shortcuts
- [ ] Native macOS menu bar integration

### Sidebar Enhancements
- [x] Keyboard navigation (arrow keys to traverse, Enter to open/navigate, Escape to clear)
- [x] Right-click context menu (copy path, open in terminal, rename, delete with confirmation)
- [x] Search/filter within sidebar file tree
- [x] Recent files section
- [x] Drag-and-drop file opening

### Settings Expansion
- [ ] Keybinding customization UI (view all shortcuts, rebind keys)
- [x] Font family selector for editor
- [x] Zoom level control (80%–130% UI zoom with reset)
- [x] Ollama "Test Connection" button — **Test** next to the Ollama Endpoint field in Settings → Models (shipped)
- [x] Language server / linting — real LSP integration (typescript-language-server, pyright, gopls, rust-analyzer, clangd) with completion/hover/definition/rename/diagnostics (shipped)

### Command Palette
- [x] Recent commands section (persisted across sessions)
- [x] Tool availability checking (displays detected/missing badges for `gdb`, `ghidra`, `r2` via `tools:detect`)

### Error Handling & Diagnostics
- [x] Enhanced error boundary with actionable recovery steps and deterministic error codes (`VIBE-UI-*`)
- [x] Crash reporting to persistent secret-redacted, rotated, symlink-safe log file (`~/.vibe/crash.log` via `src/main/security/crash-reporter.ts`)
- [x] "Copy error details" button for bug reports

---

## v1.1.1

### Shipped
- [x] Credential-enforced GitHub-push gate so agents cannot leak to public GitHub
- [x] Sub-agent max-iterations bleed-over fixed (`parentRequestId` guard in orchestratorStore)
- [x] Tool-output cap measured against *remaining* context, not total (prevents llama.cpp KV eviction)
- [x] SkillTree per-category mastery now computed from XP-driven skill unlocks (was permanently 0%)
- [x] Tutor rich tool-call transcript persisted per lesson (survives lesson switch / reopen)
- [x] ArchMentor graph build surfaces real success/failure (was masking failures as success) + in-app "Install Graphify" button

### Resolved since the status report (verified in code)
- [x] VibeMux packaging — `vibe-mux` bundled via electron-builder `extraResources` (package.json),
  and `getBinaryPath()` resolves the packaged binary at `process.resourcesPath` first (commit `2ea15d2`).
  Caveat: the release pipeline must compile the Rust binary before `electron-builder` runs (glob is graceful if absent).
- [x] AutoResearch — real Karpathy propose→eval→commit loop (`f664e0b`), abortable + git hygiene (`0630fbb`),
  panel redesign (`274b811`), UX clarity (`82a9bb0`), and curated quick eval presets (`src/main/orchestrator/autoresearch-presets.ts`).
- [x] Chat AI "fetch failed" — root cause addressed: the panel now reads the canonical model list from
  `orchestrator:models` instead of a hardcoded/empty list that produced invalid requests (`e55bff4`).

---

## v1.2.0

### Auto-Update
- [ ] Electron-updater integration with update notification UI
- [ ] Changelog display on update

### Code Signing
- [ ] macOS notarization (Apple Developer certificate)
- [ ] Windows Authenticode signing
- [ ] Linux AppImage signature

### Advanced Editor
- [x] Bracket pair colorization (shipped)
- [x] Indent guide styles (shipped — toggle in Settings → Editor)
- [x] AI ghost text completions — real fill-in-the-middle from a local model (shipped; replaced the empty-stub provider)
- [x] Quick-open (Ctrl+P), symbol outline/breadcrumbs, F2 rename, format-on-save, in-editor git (diff/gutter/blame/hunk staging), Ctrl+K AI edit, AI review/refactor, project find-and-replace (all shipped)

### Distribution
- [ ] RPM target for Fedora/RHEL
- [ ] Snap / Flatpak targets
- [ ] Homebrew cask formula
