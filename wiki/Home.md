# Vibe Wiki

**The Complete Guide to Vibe — Local-First AI Coding IDE**

---

## What is Vibe?

Vibe is a fully-featured desktop IDE for security engineering and AI-assisted development. It combines:

- **Monaco-powered code editor** (same engine as VS Code) with AI ghost-text, Ctrl+K AI edit, real LSP, quick-open, in-editor git, and format-on-save
- **Multi-provider cloud + local AI** (Anthropic, OpenAI Chat + `/v1/responses` & Codex models, Google Gemini, OpenRouter, Ollama, llama.cpp) with prompt caching (`cache_control`), live USD cost/cache-savings meter, spend caps, 50%-off Batch API, native multimodal attachments (PDF/Audio/Video), and Provider-Native Grounded Web Search + Citation Pills
- **22 autonomous AI agents** with unified cross-engine harness middleware (`PiAgentLoop`, `MythosAgentLoop`, `LegacyAgentLoop` + CLI bridges): lifecycle hooks, deferred `tool_search`, `StreamingToolExecutor`, cache-aware compaction, `mtime` staleness guard, >30 KB output spilling, hierarchical project rules, read-only Plan Mode, session forking, TypeScript Compiler Diagnostics, and sandboxed visual `computer_use`
- **Cross-Model Autonomous Code Auditor & 15-Fixture Eval Suite** — distinct Auditor model, strictly read-only structured findings, Author `FIX`/`OVERRIDE`/`DEFER` loop, `vibe-agent` Verification Gate, and Branch/GitHub PR review with Markdown export
- **Workspace Workflows** — Worktree A/B Arena, zero-commit git checkpoints, and Remote SSH workspaces
- **Persistent memory** across sessions (OpenBrain with vector recall + MCP server, Karpathy LLM-wiki, Graphify code graph)
- **Binary Workbench & Exploitation Toolkit** (`targetStore` + sandboxed GDB, decompiler, ROP builder, shellcode, heap visualizer)
- **VibeMux** — terminal multiplexer with agent pane spawning
- **Benchmark system** for model evaluation & **SpecKit** spec-driven development workflow
- **Interactive learning platform** with 155+ lessons across 10 languages & **Gamification** (XP, achievements, skill trees, quests)
- **Meta-harness self-improvement** (IRIS paper implementation)


---

## Quick Navigation

### 🚀 Getting Started
- [Installation Guide](Getting-Started.md#installation)
- [First Launch](Getting-Started.md#first-launch)
- [Basic Configuration](Getting-Started.md#configuration)

### 🤖 AI Agent System
- [Agent Overview](Agent-System.md)
- [Orchestrator (Sisyphus)](Agent-System.md#orchestrator-sisyphus)
- [Specialist Agents](Agent-System.md#specialist-agents)
- [Delegation & Multi-Agent Workflows](Agent-System.md#delegation)

### 🛠️ Tools & Capabilities
- [Tool System Overview](Tool-System.md)
- [File Operations](Tool-System.md#file-operations)
- [Shell Execution](Tool-System.md#shell-execution)
- [Code Search](Tool-System.md#code-search)
- [Security Model](Tool-System.md#security-model)

### ✍️ Prompt Engineering
- [Prompt Optimization System](Prompt-Engineering.md)
- [Quick Templates](Prompt-Engineering.md#quick-templates)
- [Prompt Feedback Panel](Prompt-Engineering.md#prompt-feedback-panel)

### 🔒 Security Features
- [Security Agent Tools](Security-Features.md#security-agent-tools)
- [Security Agent](Security-Features.md#security-agent)
- [Trust Boundaries & Sandboxing](Security-Features.md#trust-boundaries--sandboxing)
- [MCP Defense](Security-Features.md#mcp-defense)

### 🏗️ Architecture
- [System Architecture](Architecture.md)
- [Agent Loop](Architecture.md#agent-loop)
- [Context Management](Architecture.md#context-management)
- [Tool Registry](Architecture.md#tool-registry)

### ⚙️ Configuration
- [AI Provider Setup](Configuration.md#ai-providers)
- [Model Assignment](Configuration.md#model-assignment)
- [Scope & Optimization](Configuration.md#scope--optimization)
- [Custom Personas](Configuration.md#custom-personas)

---

## Key Concepts

### Multi-Agent Orchestration & Unified Harness

Three engine tiers with persistent memory, tool approval gates, and unified cross-engine middleware (`harness-middleware.ts`):

```
User → Orchestrator → [Explore, Plan, Security, Build, Review, ...]
```

Each agent has:
- Dedicated model assignment (Opus/Sonnet/Haiku tiers)
- Specific tool permissions (read-only agents can't write)
- Optimized system prompt (full for cloud, condensed for local) + hierarchical project rules (`CLAUDE.md`, `AGENTS.md`, `.vibe/rules/*.md`)
- Context budget allocation with cache-aware compaction (atomic tool-pair grouping) and >30 KB output disk spilling to `/tmp/vibe-outputs`

**Optimization & workflow controls**: Plan Mode (read-only), Session Forking, Zero-Commit Checkpoints, Worktree A/B Arena, Cross-Model Code Auditor, Ralph Loop, Ultrawork, Gstack, Dual Model, Single-GPU Parallel.

### Persistent Memory

Pi-style persistent context across sessions:
- Memory types: preference, instruction, project, personal, correction
- 3000-char budget per system prompt injection
- All three agent engines (Core, Pi, Mythos) read and write memories
- Import from Claude Code memories
- Pin, edit, delete from the Memory panel

### VibeMux Integration

Rust-based terminal multiplexer with:
- Agent pane spawning — sub-agents get their own terminal panes
- Workspace management (create, close, switch)
- Socket API for programmatic control
- TUI panel in Vibe with full orchestrator settings (model, temperature, context, toggles)

### Local-First & Frontier Cloud AI

- Auto-detects Ollama installation; endpoint is configurable (IP, `host:port`, domain or URL) for remote or proxied Ollama
- GPU-aware routing (single vs multi-GPU) and context budget management (4k–128k)
- Automatic prompt condensation for small models and per-family tokenizer rates
- Structured JSON tool calls for all Ollama models; native tool calling on llama.cpp (`--jinja`)
- Frontier cloud features: prompt caching (`cache_control`), live USD cost/cache-savings meter, spend caps, 50%-off Batch API, native multimodal attachments (PDF/Audio/Video + pasted images), and Provider-Native Grounded Web Search + Citation Pills with one-click Save to Library

### Security-First Design

Layered defense-in-depth controls on every agent tool call:
- **`ConfigTrustGuard`**: verifies `0600`/`0700` user-owned permissions and symlink containment on Vibe config files
- **Approval cards & Settings ▸ Permissions**: Allow once / for this run / always (saved rules), deny; customizable risky list (incl. `computer_use`)
- **Path jail & Whole-`~/.vibe` Hard-Block**: project directory and `/tmp`, plus folders you approve; `~/.vibe`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, … are always blocked
- **Command blocklist**: Prevents destructive bash commands and pushes to GitHub
- **MCP Defense & SHA-256 Quarantine**: Holds secret-looking arguments and quarantines MCP servers (`mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) under non-invertible precedence (`System > Hard-Blocked > User ~/.vibe/* > Workspace`)
- **Service account + Ephemeral Sandbox**: shell/file/git tools run as `vibe-agent`, backed by `bwrap` / Podman / Docker for `bash`, `tutor:run-tests`, hooks, and verification gates

---

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| OS | Linux (Debian/Ubuntu/Arch/Fedora) | Latest stable |
| Node.js | v20+ | v22+ |
| RAM | 4GB | 8GB+ |
| GPU | None (CPU inference) | NVIDIA with VRAM for local models |
| Disk | 2GB | 5GB+ |

---

*Last updated: December 2026*