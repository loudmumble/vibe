# Vibe Wiki

**The Complete Guide to Vibe — Local-First AI Coding IDE**

---

## What is Vibe?

Vibe is a fully-featured desktop IDE for security engineering and AI-assisted development. It combines:

- **Monaco-powered code editor** (same engine as VS Code) with AI ghost-text, Ctrl+K AI edit, real LSP, quick-open, in-editor git, format-on-save, and single-row File Explorer toolbar with **Link Folder**
- **Multi-provider cloud + local AI** (Anthropic, OpenAI Chat + `/v1/responses` & Codex models, Google Gemini, OpenRouter, Ollama, llama.cpp) with prompt caching (`cache_control`), live USD cost/cache-savings meter, live StatusBar read/write **`tok/s` throughput meter**, spend caps, 50%-off Batch API, native multimodal attachments (PDF/Audio/Video), and Provider-Native Grounded Web Search + Citation Pills
- **22 autonomous AI agents** with unified cross-engine harness middleware (`PiAgentLoop`, `MythosAgentLoop`, `LegacyAgentLoop` + CLI bridges), consistent gold tool-call blocks & green results, **500-step default** (`0` = unlimited), inline `Esc`-`Esc` prompt rewind, resumable sub-agents (`resume_subagent`), self-healing MCP + interactive elicitation, prompt-cache clock & idle compaction, ordered provider failover with cooldowns, managed background process tools (`process_*`), systemd OOM-scoped `bash`, lifecycle hooks, deferred `tool_search`, `StreamingToolExecutor`, cache-aware compaction, `mtime` staleness guard, >30 KB output spilling, hierarchical project rules, read-only Plan Mode, session forking, multi-language post-edit LSP/CLI diagnostics, live secret redaction, tool-output sanitization, unattended shipping guards, and sandboxed visual `computer_use`
- **Unified Workflows Panel & Slash-Command Palette** — tabbed **SpecKit**, **ICM Architect** (with interactive Graph Viewer), and **Engineering Workflows** (`/vplan`, `/grilling`, `/domain-modeling`, `/handoff`, fresh-agent `/review`, gated side-branch `/land`, plus 12 bundled skills)
- **Background Activity Monitor & Opt-In Background LLM Controls** — live footer visibility (`BG: idle` / active badge) with Stop / Retry / Stop All and `stopping` / `stop_failed` states; `Auto Meta-Harness Optimization` and `LLM Memory Extraction` are strictly **opt-in (off by default)**
- **Cross-Model Autonomous Code Auditor & 15-Fixture Eval Suite** — distinct Auditor model, strictly read-only structured findings, Author `FIX`/`OVERRIDE`/`DEFER` loop, `vibe-agent` Verification Gate, and Branch/GitHub PR review with Markdown export
- **Workspace Workflows** — Worktree A/B Arena, zero-commit git checkpoints, and Remote SSH workspaces
- **Persistent memory** across sessions (OpenBrain with vector recall + MCP server + opt-in user-only verbatim LLM extraction, Karpathy LLM-wiki, Graphify code graph)
- **Binary Workbench, Exploitation Toolkit & Direct RE/IDE Tools** (`targetStore` + sandboxed GDB, decompiler, ROP builder, shellcode, heap visualizer, plus direct orchestrator tools `callgraph_analyze`, `hex_inspect`, `rop_gadgets`, `heap_analyze`, `gdb_run`, `autoresearch_*`, `mojodojo_*`, `library_*`, `benchmark_*`)
- **VibeMux** — Rust/Ratatui terminal multiplexer powered by an **in-house Rust VT engine** (replacing `libghostty-vt`), with live **OSC `7501`/`7577`** agent status & session telemetry and agent pane spawning
- **Benchmark system** for model evaluation (with forced secret redaction on JSONL export)
- **Interactive learning platform** with 155+ lessons across 10 languages & **Gamification** (XP, achievements, skill trees, quests)
- **Meta-harness self-improvement** (IRIS paper implementation — user-controlled via UI; opt-in passive runs)


---

## Quick Navigation

### 🚀 Getting Started
- [Installation Guide](Getting-Started.md#installation)
- [First Launch](Getting-Started.md#first-launch)
- [Basic Configuration](Getting-Started.md#initial-configuration)

### 🤖 AI Agent System
- [Agent Overview](Agent-System.md)
- [Orchestrator (Sisyphus)](Agent-System.md#sisyphus)
- [Specialist Agents](Agent-System.md#specialist-agents)
- [Delegation & Multi-Agent Workflows](Agent-System.md#delegation)
- [Background Activity & Workflows](Agent-System.md#workflows--slash-commands)

### 🛠️ Tools & Capabilities
- [Tool System Overview](Tool-System.md)
- [File Operations](Tool-System.md#file-operations)
- [Shell Execution](Tool-System.md#shell-execution)
- [Reverse Engineering & IDE Engine Tools](Tool-System.md#direct-reverse-engineering-tools)
- [Workflow & Skill Tools](Tool-System.md#workflow--bundled-skill-tools)
- [Security Model](Tool-System.md#security-model)

### ✍️ Prompt Engineering
- [Prompt Optimization System](Prompt-Engineering.md)
- [Slash-Command Palette & Bundled Skills](Prompt-Engineering.md#slash-command-palette--bundled-skills)
- [Quick Templates](Prompt-Engineering.md#quick-templates)
- [Prompt Feedback Panel](Prompt-Engineering.md#prompt-feedback-panel)

### 🔒 Security Features
- [Security Agent Tools](Security-Features.md#security-agent-tools)
- [Direct Reverse-Engineering Tools](Security-Features.md#direct-reverse-engineering-tools)
- [Security Agent](Security-Features.md#security-agent)
- [Trust Boundaries & Sandboxing](Security-Features.md#trust-boundaries--sandboxing)
- [MCP Defense](Security-Features.md#mcp-defense)

### 🏗️ Architecture
- [System Architecture](Architecture.md)
- [Agent Loop](Architecture.md#agent-loop--unified-harness-middleware)
- [Context Management](Architecture.md#context-management)
- [Tool Registry](Architecture.md#tool-registry--unified-pipeline)

### ⚙️ Configuration
- [AI Provider Setup](Configuration.md#ai-provider-configuration)
- [Model Assignment](Configuration.md#model-assignment)
- [Scope & Optimization](Configuration.md#scope--optimization)
- [Background LLM Permissions](Configuration.md#background-llm-permissions-opt-in)
- [Custom Personas](Configuration.md#custom-personas)

---

## Key Concepts

### Multi-Agent Orchestration & Unified Harness

Three engine tiers with persistent memory, strict turn-pausing tool approval gates, consistent gold/green tool UI, and unified cross-engine middleware (`harness-middleware.ts`):

```
User → Orchestrator → [Explore, Plan, Security, Build, Review, ...]
```

Each agent has:
- Dedicated model assignment (Opus/Sonnet/Haiku tiers)
- Specific tool permissions (read-only agents can't write)
- Default **500-step** iteration budget for primary coding/orchestrator agents (**`0` = unlimited**)
- Optimized system prompt (full for cloud, condensed for local) + hierarchical project rules (`CLAUDE.md`, `AGENTS.md`, `.vibe/rules/*.md`)
- Context budget allocation with 3-way compaction (`Harness` / `Hybrid` / `Model`), atomic tool-pair grouping, and >30 KB output disk spilling to `/tmp/vibe-outputs`

**Optimization & workflow controls**: Unified **Workflows** panel (SpecKit, ICM Architect, Engineering Workflows), Slash-Command Palette (`/`), Background Activity Monitor, Plan Mode (read-only), Session Forking, Zero-Commit Checkpoints, Worktree A/B Arena, Cross-Model Code Auditor, Ralph Loop, Ultrawork, Gstack, Dual Model, Single-GPU Parallel.

### Persistent Memory

Pi-style persistent context across sessions:
- Memory types: preference, instruction, project, personal, correction
- 3000-char budget per system prompt injection
- Fast local heuristic extraction runs automatically (zero generative LLM calls)
- Optional **LLM Memory Extraction** is **off by default** in the Background Activity Monitor; when enabled, analyzes only unquoted user prose (excluding assistant output, code fences, and blockquotes), forbids auto-creating `'instruction'` memories, and saves only verbatim quotes verified against the user's message
- Import from Claude Code memories; pin, edit, delete from the Memory panel

### VibeMux Integration

Rust-based terminal multiplexer powered by Vibe's **in-house Rust VT engine** (no `libghostty-vt` dependency):
- Agent pane spawning — sub-agents get their own terminal panes
- Workspace management (create, close, switch)
- Socket API for programmatic control
- TUI panel in Vibe with full orchestrator settings (model, temperature, context, step limits including `0` = unlimited, toggles)

### Local-First & Frontier Cloud AI

- Auto-detects Ollama installation; endpoint is configurable (IP, `host:port`, domain or URL) for remote or proxied Ollama
- GPU-aware routing (single vs multi-GPU) and context budget management (4k–128k)
- Live read/write **`tok/s` throughput meter** in the bottom StatusBar next to the context meter
- Automatic prompt condensation for small models and per-family tokenizer rates
- Structured JSON tool calls for all Ollama models; native tool calling on llama.cpp (`--jinja`)
- Frontier cloud features: prompt caching (`cache_control`), live USD cost/cache-savings meter, spend caps, 50%-off Batch API, native multimodal attachments (PDF/Audio/Video + pasted images), and Provider-Native Grounded Web Search + Citation Pills with one-click Save to Library

### Security-First Design

Layered defense-in-depth controls on every agent tool call:
- **`ConfigTrustGuard`**: verifies `0600`/`0700` user-owned permissions and symlink containment on Vibe config files
- **Approval cards & Settings ▸ Permissions**: strict turn-pausing barrier across all engines (Allow once / for this run / always / Deny; customizable risky list incl. `computer_use`)
- **Live Secret Redaction & Output Sanitization**: streaming-safe redaction across streams, tool args/outputs, approval previews, and exports (`secret-redactor.ts`), plus Unicode prompt-injection sanitization (`tool-sanitize.ts`)
- **Path jail, Bare-Root Block & Whole-`~/.vibe` Hard-Block**: project directory and `/tmp`, plus folders you approve; bare `/` is blocked from silent access and `~/.vibe`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, … are always blocked
- **Command Blocklist & Unattended Shipping Guard**: prevents destructive bash commands, keeps `main`/`master` protected (only explicit `/land` with interactive remote-URL approval can publish side-branch PRs), and blocks unattended shipping/publishing in AutoResearch runs (`unattended-guard.ts`)
- **MCP Defense & SHA-256 Quarantine**: holds secret-looking arguments and quarantines MCP servers (`mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) under non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`)
- **Service account + Ephemeral Sandbox**: shell/file/git/binary tools run as `vibe-agent`, backed by `bwrap` / Podman / Docker for `bash`, `gdb_run`, `tutor:run-tests`, hooks, and verification gates

---

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| OS | Linux (Debian/Ubuntu/Kali/Arch/Fedora) | Latest stable |
| Node.js | v20–v22 LTS (avoid v24+ for native addons) | v22 LTS |
| RAM | 4GB | 8GB+ |
| GPU | None (CPU inference) | NVIDIA with VRAM for local models |
| Disk | 2GB | 5GB+ |

---

*Last updated: December 2026*