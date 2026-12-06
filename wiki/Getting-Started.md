# Getting Started with Vibe

Complete guide to installing and configuring Vibe for first use.

---

## Installation

### Quick Install (Recommended)

```bash
git clone https://github.com/loudmumble/vibe.git
cd vibe
./install.sh
```

`install.sh` automatically:
1. Detects your Linux distribution
2. Installs system dependencies
3. Installs Node.js if missing
4. Runs `npm install`
5. Builds the renderer, main process and the agent tool runner
6. Creates the `vibe-agent` service account that agent shell/file/git tools run as (needs `sudo`; see [Configuration › Tool runner](Configuration.md#tool-runner-service-account))
7. Packages the app, and optionally sets up Ollama for local AI

### Setup Modes

| Command | Description |
|---------|-------------|
| `./install.sh` | Full install, non-interactive (default) |
| `./install.sh --interactive` | Wizard with prompts |
| `./install.sh --minimal` | Core dependencies only |
| `./install.sh --with-ollama` | Also install/configure Ollama |
| `./install.sh --no-service-account` | Skip the `vibe-agent` account (agent tools run as your user) |

After installing the service account, **log out and back in once**, then share each project folder
with the agent: `vibe-agent-grant /path/to/project`.

### Manual Installation

#### Debian / Ubuntu / Kali

```bash
# 1. Install prerequisites
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs git build-essential python3 python3-dev

# 2. Clone and install
git clone https://github.com/loudmumble/vibe.git
cd vibe
npm install

# 3. Build
npm run build

# 4. Run
npm run dev
```

#### Arch / Manjaro / EndeavourOS

```bash
# 1. Install prerequisites
sudo pacman -S --needed nodejs npm git base-devel python3

# 2. Clone and install
git clone https://github.com/loudmumble/vibe.git
cd vibe
npm install

# 3. Build
npm run build

# 4. Run
npm run dev
```

### ClaudeCode Tab (Optional)

If you want to use the ClaudeCode agent tab:

```bash
npm install -g @anthropic-ai/claude-code
claude auth login
```

---

## First Launch

### Starting Vibe

**Development mode** (with hot-reload):
```bash
npm run dev
```

**Production mode** (after building):
```bash
npm run build
npm run package  # Creates AppImage/deb in release/
```

### First-Run Setup

On first launch, Vibe guides you through:

1. **AI Provider Configuration**
   - Enter API keys for Anthropic, OpenAI, etc.
   - Configure the Ollama endpoint (auto-detected at `http://localhost:11434`; any IP, `host:port`, domain or URL can be set later in Settings → Models)

2. **Model Selection**
   - Choose default model for agents
   - Set up local model preferences

3. **Workspace Setup**
   - Open a project folder
   - Configure editor preferences

---

## AI Provider Configuration

### Option 1: Ollama (Local Models - Recommended for Privacy)

1. Install Ollama:
   ```bash
   curl -fsSL https://ollama.ai/install.sh | sh
   ```

2. Pull a model:
   ```bash
   ollama pull qwen3-coder    # Good for coding (7B)
   ollama pull codellama      # Alternative coding model
   ollama pull llama3.1       # General purpose
   ```

3. Vibe auto-detects Ollama at `http://localhost:11434`

4. Ollama somewhere else? Open **Settings → Models → Ollama Endpoint**, type the address
   (for example `192.168.1.20:11434` or `https://ollama.example.com`) and click **Apply**.
   See [Configuration](Configuration.md#ollama-local) for the accepted formats.

### Option 2: Cloud Providers

Enter API keys in Settings → Providers:

| Provider | Key Location |
|----------|--------------|
| Anthropic | https://console.anthropic.com |
| OpenAI | https://platform.openai.com |
| Google | https://aistudio.google.com |
| OpenRouter | https://openrouter.ai |

---

## Initial Configuration

### Agent Model Assignment

Configure models per agent in Settings → Models:

| Agent | Recommended Model | Use Case |
|-------|-------------------|----------|
| Sisyphus (Orchestrator) | Claude Sonnet / Opus | Complex orchestration |
| Build | Claude Sonnet / qwen3-coder | Coding tasks |
| Plan | Claude Sonnet | Analysis only |
| Security | Claude Sonnet | Security research |
| Tutor | qwen3-coder (local) | Teaching assistance |

### Local Model Optimization

For local models, configure in Scope & Optimization:

- **Context Budget**: 4096-8196 for 7B models, 16384+ for larger
- **Temperature**: 0.1-0.3 for coding tasks
- **Max Tokens**: 4096-8196 for responses

---

## Verification

After installation, verify everything works:

```bash
# Type-check
npx tsc --noEmit

# Build
npm run build

# Run dev
npm run dev
```

---

## Troubleshooting

### Build Fails

```bash
# Clear node_modules and reinstall
rm -rf node_modules package-lock.json
npm install
npm run build
```

### Ollama Not Detected

1. Ensure Ollama is running: `ollama serve`
2. Open Settings → Models → Ollama Endpoint and click **Test** — the message under the field says why it failed
3. Test manually: `curl http://localhost:11434/api/tags`
4. If Ollama started after Vibe, click **Apply** to re-probe

### Window Freezes Shortly After Launch

Older builds froze when the **⚡ HW** tab was open, and reopened that tab on every launch. Update to a
current build; if you cannot, reset the saved tab with `rm -rf ~/.config/vibe/"Local Storage"/leveldb`.

### TypeScript Errors

```bash
# Check for type errors
npx tsc --noEmit
```

---

## Next Steps

- [Agent System](Agent-System.md) — Learn about AI agents
- [Prompt Engineering](Prompt-Engineering.md) — Write better prompts
- [Configuration](Configuration.md) — Advanced settings

---

*Last updated: November 2026*
