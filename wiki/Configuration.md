# Configuration

Complete guide to configuring Vibe for optimal performance.

---

## Overview

Vibe stores configuration in `~/.vibe_config.json` with settings for AI providers, editor preferences, and security tools.

---

## AI Provider Configuration

### Provider Settings

Configure in Settings → Providers or `~/.vibe_config.json`:

```json
{
  "anthropicApiKey": "sk-ant-...",
  "openaiApiKey": "sk-...",
  "googleApiKey": "AIza...",
  "openrouterApiKey": "sk-or-...",
  "ollamaUrl": "http://localhost:11434",
  "defaultProvider": "ollama",
  "defaultModel": "codellama"
}
```

### Ollama (Local)

**Auto-detected** at `http://localhost:11434` on startup.

| Setting | Description | Default |
|---------|-------------|---------|
| Endpoint | Ollama API endpoint — IP, `host:port`, domain or full URL | `http://localhost:11434` |
| Auto-detect | Probe for available models | true |

#### Endpoint

Set it in **Settings → Models → Ollama Endpoint** (**Test** checks without saving; **Apply** saves,
enables Ollama and reloads its models) or in **Settings → Provider → Ollama → Endpoint URL**.

| Input | Resolved to |
|-------|-------------|
| `127.0.0.1:11434` | `http://127.0.0.1:11434` |
| `0.0.0.0:11434` | `http://0.0.0.0:11434` |
| `192.168.1.20` / `ollama.lan` | `http://192.168.1.20:11434` / `http://ollama.lan:11434` |
| `https://ollama.example.com` | `https://ollama.example.com` |
| `http://gpu-box:8000/ollama/api/` | `http://gpu-box:8000/ollama` |
| *(empty)* | the default below |

- No scheme → `http://`. No port → `11434`, unless a scheme was typed (an `https://` proxy keeps port 443).
- A trailing `/` or `/api` is dropped; only `http` and `https` are accepted; invalid input is rejected with an error and not saved.
- `0.0.0.0` works as a connect address on Linux; prefer `127.0.0.1` elsewhere.

**Resolution order** (first one that is set and valid wins):

1. `providers.ollama.baseUrl` in `~/.vibe/provider_settings.json` (what the Settings fields write)
2. `ollamaUrl` in `~/.vibe_config.json` (legacy)
3. `OLLAMA_HOST` environment variable (scheme optional, e.g. `0.0.0.0:11434`)
4. `http://localhost:11434`

All four go through the same normaliser (`normalizeOllamaEndpoint` in
`src/main/orchestrator/providers/types.ts`), so a scheme-less value behaves the same wherever it comes from.

The endpoint check times out after 5 s and model discovery after 10 s, so an unreachable host is
reported as unreachable instead of hanging. Vibe does not re-probe by itself: if Ollama starts after
Vibe, click **Apply** again. The embedding service (semantic search) reads the endpoint at startup.

**VRAM for context sizing** comes from the machine that runs the models: `nvidia-smi` when the
endpoint is local, otherwise what the Ollama host reports in `/api/ps` (bytes of loaded models on its
GPU). A remote server is never sized by this machine's GPU; with nothing loaded yet the VRAM limit is
skipped rather than guessed.

**Model capability detection:**
- Calls Ollama `/api/show` with the `model` field (the older `name` field is also sent for old servers)
- Uses the `capabilities` list the server returns (`tools`, `thinking`, `vision`) when present; older
  servers that omit it fall back to the model-family and chat-template heuristics
- Auto-enables localModelMode when Ollama is default

**Custom GGUF models:** registering a model from a local `.gguf` file (IPC `orchestrator:add-custom-model`;
there is no button for it in the UI yet) uses Ollama's blob-based create flow: the file is hashed
(SHA-256), uploaded to `/api/blobs/sha256:<digest>` if the server does not already have it, then created
with `/api/create` and `files: { "<name>.gguf": "sha256:<digest>" }`. Because the file is uploaded rather
than referenced by path, this also works when the endpoint is another machine. The old `modelfile`
request field is no longer used.

### llama.cpp Server

For optimized llama-server startup commands, see **[llama-server Optimization](llama-server-Optimization.md)**.

Quick access: Models Panel → llama-server Presets → View

| Setting | Description | Default |
|---------|-------------|---------|
| URL | llama-server endpoint (IP, `host:port` or URL; normalised like the Ollama endpoint) | `http://localhost:11435` |
| API key | For a server started with `--api-key`; sent as `Authorization: Bearer …` and stored sealed in `provider_settings.json` | *(empty)* |

What Vibe reads from the server's `/props`:

| Field | Used for |
|-------|----------|
| `default_generation_settings.n_ctx` | the context window (authoritative over any configured value) |
| `chat_template_caps.supports_tools` | **native tool calling**: tools are sent as OpenAI `tools` and come back as structured `tool_calls` (needs `--jinja`). A server that refuses them is remembered and gets the tools described in the prompt instead |
| `modalities.vision` | whether pasted **images** are sent (needs a vision projector, `--mmproj`). Without it the model gets a note saying an image was attached but cannot be shown, so it can tell you |

A 401/403 is reported as a wrong or missing API key. A llama-server serves only the model it was
started with (no hot-swap), so tier routing across models needs separate server instances.

### Orchestrator dictation

Choose **Dictate** in the Orchestrator composer, speak, then choose **Stop mic**. Vibe adds the
transcript to the editable draft. Review it before choosing **Send**.

Transcription runs locally with whisper.cpp. On macOS, Vibe finds Homebrew's `whisper-cli`.
The English model file `ggml-base.en.bin` goes in `~/.cache/vibe/whisper-models/`. See the
[whisper.cpp setup instructions](https://github.com/ggml-org/whisper.cpp#quick-start) for the model.
Allow microphone access when macOS asks. Each recording stops after 30 seconds.

### Anthropic (Claude)

| Setting | Description |
|---------|-------------|
| API Key | From https://console.anthropic.com |
| Default Model | claude-sonnet-4-20250514 |

### OpenAI

| Setting | Description |
|---------|-------------|
| API Key | From https://platform.openai.com |
| Default Model | gpt-4o |

### Google

| Setting | Description |
|---------|-------------|
| API Key | From https://aistudio.google.com |
| Default Model | gemini-2.5-pro |

### OpenRouter

| Setting | Description |
|---------|-------------|
| API Key | From https://openrouter.ai |
| Default Model | anthropic/claude-sonnet-4-20250514 |

---

## Model Assignment

### Per-Agent Model Override

Settings → Models → Click agent to override.

**Tier System:**

| Tier | Agents | Use |
|------|--------|-----|
| Tier 1 | Sisyphus, Atlas, Prometheus, Oracle | Complex orchestration |
| Tier 2 | Build, Plan, Security, Metis, Momus | Engineering tasks |
| Tier 3 | Explore, Compaction, Title, Librarian | Utility tasks |
| Local | Tutor | Teaching assistance |

### Dual Model Mode

Enable in Scope & Optimization drawer:

```
┌─────────────────────────────────────────┐
│  Tier 1 (Planning)    │  Tier 2 (Code)  │
│  Claude Opus          │  Claude Sonnet  │
│  Complex reasoning    │  Fast execution │
└─────────────────────────────────────────┘
```

- Heavy tasks (planning, review) → Tier 1 model
- Light tasks (coding, editing) → Tier 2 model
- Automatic routing based on task type

---

## GPU Configuration

### Single GPU

On single-GPU systems:
- One model loaded at a time
- Tier routing uses same model
- Single-GPU parallel can be enabled

### Multi-GPU (2+)

On multi-GPU systems:
- Different models on different GPUs
- Concurrent agent execution
- Automatic GPU assignment

### KV Cache Configuration

Server-level Ollama setting (requires restart):

```bash
# Recommended for 8GB+ VRAM
OLLAMA_KV_CACHE_TYPE=f16 OLLAMA_FLASH_ATTENTION=1 ollama serve

# For limited VRAM
OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_FLASH_ATTENTION=1 ollama serve
```

Valid cache types: `f16`, `q8_0`, `q4_0`

---

## Scope & Optimization

### Context Budget

Tokens allocated for conversation context:

| Model Size | Recommended | Max |
|------------|-------------|-----|
| 3B-7B | 4096-8192 | 8192 |
| 8B-14B | 8192-16384 | 16384 |
| 15B-34B | 16384-32768 | 32768 |
| 35B+ / Cloud | 32768-128000 | 128000 |

### Temperature

Controls response randomness:

| Value | Use Case |
|-------|----------|
| 0.0-0.3 | Code generation, factual tasks |
| 0.4-0.6 | General conversation, explanations |
| 0.7-1.0 | Creative tasks, brainstorming |

### Optimization Toggles

| Toggle | Description |
|--------|-------------|
| Ralph Loop | Auto-continue until task complete |
| Ultrawork | Maximum intensity mode |
| gstack | Review checklists for small models |
| Auto Git Commit | Commit on agent completion |
| Browser Verify | Agent verifies output in browser |

---

## Custom Personas

### Creating a Persona

Settings → Personas → Add Persona:

| Field | Description |
|-------|-------------|
| Name | Display name |
| Description | What the agent does |
| System Prompt | Agent instructions |
| Color | UI indicator |
| Model | Default model |
| Temperature | 0.0-1.0 |
| Thinking Budget | 0 to disable |
| Max Iterations | Task limit (default **500**; set **`0`** for unlimited) |

### Persona ID Rules

- Auto-prefixed with `custom-`
- Example: "Sisyphus" → `custom-Sisyphus`
- Doesn't overwrite built-in agents

---

## Editor Settings

### Preferences (Settings → Editor)

| Setting | Description | Default |
|---------|-------------|---------|
| Font Size | Editor font size | 14 |
| Tab Size | Spaces per tab | 2 |
| Word Wrap | Enable word wrap | true |
| Minimap | Show minimap | true |
| Line Numbers | Show line numbers | true |
| Sticky Scroll | Pin the enclosing scope header | true |
| Indent Guides | Show indentation guides | true |
| Render Whitespace | none / boundary / all | none |
| Format on Save | Run the formatter before saving | false |
| Auto Save | off / afterDelay / onFocusChange | off |

Sessions are restored on launch (previously-open files are reopened from disk). Tabs can be pinned and drag-reordered. The File Explorer toolbar includes a **Link Folder** button (`Link Folder | ← | ↑ | New File | Open Directory`) to toggle two-way sync between the File Browser folder and the active orchestrator session's working directory.

### Snippets

Add custom snippets under Settings → Editor → Snippets (prefix, label, body, optional language). They appear in autocomplete when you type the prefix.

### AI Autocomplete (ghost text)

Enable under Settings → Editor → *Enable AI Autocomplete*. Real fill-in-the-middle completions from a local model (debounced, cancellable, cached):
- Accept with `Tab`, dismiss with `Esc`
- Degrades to no-op when no local model is reachable

### Language Servers (LSP)

Enable under Settings → Editor → *Enable Language Servers*. Spawns real language servers for completion, hover, go-to-definition, rename, and diagnostics (also reused by revision-tracked post-edit diagnostics when warm). Requires the server installed on PATH:

| Language | Server |
|----------|--------|
| TypeScript / JavaScript | `typescript-language-server --stdio` |
| Python | `pyright-langserver --stdio` |
| Go | `gopls` |
| Rust | `rust-analyzer` |
| C / C++ | `clangd` |

Falls back to the built-in heuristic providers when a server isn't available.

### Editor keyboard shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+P` | Quick-open (fuzzy file finder) |
| `Ctrl+Shift+O` | Go to symbol |
| `Ctrl+Shift+F` | Format document |
| `Ctrl+K` | AI edit selection |
| `F2` | Rename symbol |

Right-click for: AI review/refactor, Git stage/revert hunk. The breadcrumb bar toggles Blame and "Diff vs HEAD".

---

## Security Settings

### Permissions (Settings ▸ Permissions)

| Setting | Values | Default |
|---------|--------|---------|
| Approval mode | *Ask for risky tools* · *Ask for every tool* · *Auto-approve* | Ask for risky tools |
| Risky tools | any tools; *Restore default* | `bash`, `write_file`, `edit_file`, `git_stage`, `git_commit`, `email_send`, `calendar_create`, `calendar_delete`, `computer_use`, `gdb_run`, `heap_analyze`, `process_start`, `process_input`, `process_stop`, `land_side_branch_pr` |
| Saved rules | list with *Revoke* / *Revoke all* | none |
| Tool runner | *Automatic* · *Always* · *Off* | Automatic |
| Live Secret Redaction | on / off (`secretRedactionEnabled` via `orchestrator:set-secret-redaction`) | On |
| Provider Failover Chain | ordered `{ provider, model }[]` (`fallbackProviders` via `orchestrator:set-fallback-providers`) | none |
| Idle Cold-Cache Compaction | seconds (`idleCompactAfterSeconds`, `0` = disabled, min `30`s) | `0` (disabled) |

*Auto-approve* is the same switch as the chat's **Auto-approve tools** checkbox (it can be flipped
while an agent is running). Folder-access cards, possible-data-leak cards, and explicit `/land` push
remote-URL confirmations are shown in every mode and are never waived by Auto-approve.

Stored in `~/.vibe/permissions.json` (mode 600):

```json
{
  "version": 1,
  "askMode": "risky",
  "riskyTools": ["bash", "write_file"],
  "runnerMode": "auto",
  "rules": [
    { "id": "…", "kind": "command", "tool": "bash", "prefix": "npm test", "createdAt": 0 },
    { "id": "…", "kind": "path", "root": "/home/me/data", "access": "write", "createdAt": 0 },
    { "id": "…", "kind": "tool", "tool": "git_commit", "createdAt": 0 }
  ]
}
```

`riskyTools` and `runnerMode` are omitted while at their defaults. The auto-approve switch itself is
`autoApprove` in `provider_settings.json`. See [Tool System › Security Model](Tool-System.md#security-model)
for how rules match.

### Background LLM Permissions (Opt-In)

Both background LLM automation settings default to **`false`** (off) and live in the Orchestrator footer **Background Activity Monitor** (`BG: idle` / active badge), governed exclusively by the dedicated `orchestrator:set-background-preferences` IPC handler (with checked disk persistence and rollback on write failure, so unrelated `ProviderSettings` saves cannot silently re-enable opt-outs):

| Setting | Default | Behavior |
|---------|---------|----------|
| **Auto Meta-Harness Optimization** (`passiveOptimizationEnabled`) | `false` | When off, no passive Meta-Harness evals run automatically after 10+ traces. |
| **LLM Memory Extraction** (`llmMemoryExtractionEnabled`) | `false` | When off, zero generative LLM calls run for memory extraction (fast local heuristics still run). When on, sends only your unquoted message (excluding assistant output, code fences, and blockquotes) to the tier-routed provider and saves only verbatim quotes verified against your message (never `'instruction'` entries). |

### Path Jail and Path Jail Override

File tools may use the working directory, the temp folder (`/tmp`) and folders you granted (through a
folder card or a saved rule). Bare root paths (`/`) are blocked from silent access. **Path Jail Override** (chat checkbox, or Scope drawer → Security)
lifts the folder restriction for non-blocked paths; it is stored as `pathJailOverride` in `provider_settings.json`.

These locations are blocked for every tool and cannot be unlocked by any setting, the override
included: **whole `~/.vibe`**, `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, `/etc/gshadow`, `/etc/passwd`,
`/etc/sudoers`, `/etc/ssh/`.

### Tool runner (service account)

Shell, file, git, and binary tools (`binary_analyze`, `decompile`, and runner-enforced RE/ICM operations) can run as a separate system
account, so the **operating system** limits what they touch, not only Vibe's checks.

| Part | Where |
|------|-------|
| Account | `vibe-agent` (system user, no login shell, home `/var/lib/vibe-agent`) |
| Shared group | `vibe` — you and `vibe-agent`; folders shared with it are what agent tools may use |
| Service | `vibe-tool-runner.service` (systemd, `User=vibe-agent`, `Group=vibe`, `UMask=0002`, `NoNewPrivileges`, `ProtectSystem=full`, …) |
| Runner | `/usr/local/lib/vibe-agent/vibe-tool-runner.js` |
| Socket | `/run/vibe-agent/runner.sock` (group `vibe`, mode 660) |
| Marker | `/etc/vibe/tool-runner.json` — its presence tells Vibe the service is installed |
| Helper | `vibe-agent-grant <folder>` · `--read-only <folder>` · `--revoke <folder>` |

`./install.sh` creates all of this (skip with `--no-service-account`); `make install-service` re-runs it,
`make uninstall-service` removes the service (the account and group are kept). See
[INSTALL › Agent service account](../INSTALL.md#agent-service-account).

Good to know:
- **Log out and back in once** after installing so your new `vibe` group membership applies; until then
  tools are refused with a message saying so.
- **Share project folders** with `vibe-agent-grant` (ACLs — the folder keeps its owner; new files
  inherit the grant; parent folders get traverse-only access). An unshared working directory gets a
  clear "no access … run vibe-agent-grant" reply instead of a run.
- Files the agent creates belong to `vibe-agent:vibe` and are group-writable, so you can edit them.
- `vibe-agent` has none of your credentials (SSH keys, tokens). It gets `safe.directory=*` and your git
  name/email, so commits work; pushes need credentials given to that account.
- The service's log: `journalctl -u vibe-tool-runner`.

### Images

Images pasted into the Orchestrator chat go to the model with every engine. Providers that send them:
Ollama, Anthropic, OpenAI, OpenRouter, Google and llama.cpp (with `--mmproj`). Each image counts as
about 1,200 tokens in context-size estimates rather than its base64 length.

---

## Gamification Settings

Stats stored at `~/.vibe_stats.json`:

```json
{
  "xp": 1500,
  "level": 8,
  "achievements": [...],
  "completedLessons": [...],
  "gems": 42,
  "streaks": {
    "daily": 5,
    "weekly": 2
  }
}
```

---

## Session Database

Sessions stored in SQLite at `~/.vibe/sessions.db`:

**Tables:**
- `sessions` — Session metadata
- `messages` — Conversation history (with thinking content)
- `tool_history` — Tool call log
- `memories` — Persistent agent memory

---

## Configuration File Reference

Full `~/.vibe_config.json` schema:

```json
{
  "anthropicApiKey": "string",
  "openaiApiKey": "string",
  "googleApiKey": "string",
  "openrouterApiKey": "string",
  "ollamaUrl": "string",
  "defaultProvider": "ollama|anthropic|openai|google|openrouter",
  "defaultModel": "string",
  "ghidraHome": "string",
  "theme": "catppuccin-mocha",
  "editorFontSize": 14,
  "editorTabSize": 2,
  "editorWordWrap": false,
  "editorMinimap": true,
  "autoSave": false
}
```

---

## See Also

- [Getting Started](Getting-Started.md) — Initial setup
- [Agent System](Agent-System.md) — Agent configuration

---

*Last updated: December 2026*
