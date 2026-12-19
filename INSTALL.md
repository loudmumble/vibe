# Vibe — Installation Guide

Complete installation instructions for development, production builds, and packaged releases.

---

## Quick Start (One Command)

Install Git and Node.js with npm, then run the same command on Linux, macOS and native Windows. On Windows, Command Prompt works even when PowerShell blocks npm.ps1.

```sh
git clone https://github.com/loudmumble/vibe.git
cd vibe
npm run setup
```

Node detects the host. Linux and WSL use the existing distro installer. macOS and Windows build the Electron desktop from the lockfile, replacing the checkout’s node_modules. Close Vibe before rebuilding. No release certificate or administrator account is needed for the native desktop build. Run **`npm start`** in the checkout to launch it.

| Host | Prerequisites and direct entry point |
| --- | --- |
| macOS | Native Node.js 24 recommended (minimum 22.12), Python 3 and Xcode Command Line Tools (`xcode-select --install`). Direct command `./install.sh`. |
| Windows | Node.js 24 recommended (minimum 22.12) and Windows PowerShell. For native compilation install Python 3 and Visual Studio 2022 Build Tools with Desktop development with C++ and the Windows SDK. Direct command `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` applies only to that process. |
| Linux / WSL | Use Linux Node.js 20–22 and Bash. Direct command `./install.sh` can bootstrap Node. See below for system changes. |

Use `npm run setup -- --help` for platform options. `npm run setup:minimal` selects Linux core dependencies and the same desktop build on macOS and Windows. Other Linux flags do not apply on native desktop installs.

The integrated terminal uses node-pty. The separate Rust mux is optional for the desktop. On macOS with Rust and Cargo installed, run `npm run build:mux` for the Unix socket backend. Native Windows setup skips that backend.

### Optional local dictation

Install [whisper.cpp](https://github.com/ggml-org/whisper.cpp#quick-start) for your machine. Copy [ggml-base.en.bin](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin) to `.cache/vibe/whisper-models/` under your home directory. Create missing folders first.

- **macOS arm64 or x64** — install `whisper-cpp` with Homebrew or put `whisper-cli` in `~/.local/bin/`.
- **Linux arm64 or x64** — place executable `whisper-cli` in `~/.local/bin/`, `/usr/local/bin/` or `/usr/bin/`.
- **Windows x64** — copy `whisper-cli.exe` and its required DLLs into `%USERPROFILE%\.local\bin`. The model belongs in `%USERPROFILE%\.cache\vibe\whisper-models`.

Restart Vibe, open Orchestrator and choose Dictate. Allow microphone access, speak and stop. Check that the draft remains editable until you press Send.

## Linux and WSL setup

`./install.sh` auto-detects your distro and does the full install non-interactively: system dependencies,
Node.js 20–22 LTS verification (auto-downgrading incompatible Node 24+ runtimes where native addons fail
to compile), Zig toolchain check, `vibe-mux` native Rust TUI build (powered by Vibe's in-house Rust VT
engine), TypeScript/Vite/runner build, the [agent service account](#agent-service-account) (asks for `sudo`),
and AppImage/`.deb` packaging. Ollama is skipped unless you pass `--with-ollama`.

**Entry points:**

```bash
./install.sh                       # or: make install              — full install (default)
./install.sh --interactive         # or: make install-interactive  — wizard with prompts
./install.sh --with-ollama         # or: make install-ollama       — also Ollama + models
./install.sh --minimal             # or: make install-minimal      — core dependencies only
./install.sh --no-service-account  #     agent tools run as your user
```

**After the first install, log out and back in once** so your account's new `vibe` group membership
applies, then share your project folders with the agent (`vibe-agent-grant /path/to/project`).

After setup, launch with:

```bash
npm run dev         # Development mode (hot reload)
npm start           # Production mode
npm run package     # Build AppImage + .deb
```

---

## System Requirements

### Minimum
| Component | Requirement |
|-----------|------------|
| OS | Ubuntu 20.04+, Arch Linux, Fedora 36+, Debian 11+, Kali Rolling |
| CPU | x86-64, 4+ cores |
| RAM | 8 GB |
| Storage | 2 GB free (node_modules + Electron runtime) |
| Node.js | 20.x LTS or 22.x LTS (**do not use v24+** — native addons like `node-pty` and `better-sqlite3` target the LTS ABI) |
| npm | 10.x (bundled with Node.js 20–22 LTS) |
| Display | X11 or Wayland (Electron requirement) |

### Recommended (for full binary analysis & workflow features)
| Component | Recommendation |
|-----------|---------------|
| OS | Arch Linux or Ubuntu 22.04+ |
| RAM | 16 GB+ |
| GPU | Any (optional; used only if you run local AI models via Ollama / llama.cpp) |
| `objdump` | GNU Binutils (for disassembly fallback & `callgraph_analyze`) |
| `readelf` | GNU Binutils |
| `strings` | GNU Binutils |
| `file` | file-roller package |
| Ghidra | 11.x (optional; enables full decompilation) |
| Python 3 + pwntools | For cyclic pattern, GDB integration, and ICM Architect validation/graph scripts |
| GDB / PWNDBG | For the interactive debugger panel & `gdb_run` tool |
| `bwrap` / Podman / Docker | For Ephemeral Sandbox isolation of `bash`, `gdb_run`, hooks, and verification gates |
| Ollama / llama.cpp | For local AI inference |

---

## Step 1 — Install Node.js

### Arch Linux
```bash
sudo pacman -S nodejs-lts-jod npm
```

### Ubuntu / Debian
```bash
# Use NodeSource for Node 22 LTS (or 20 LTS)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### Verify
```bash
node --version   # Should print v20.x.x or v22.x.x
npm --version    # Should print 10.x.x or higher
```

---

## Step 2 — Install System Dependencies

These tools are used by the binary analysis IPC handlers. The app falls back gracefully when they are absent, but full functionality requires them all.

### Arch Linux
```bash
sudo pacman -S base-devel binutils gdb python python-pip
```

### Ubuntu / Debian
```bash
sudo apt-get update
sudo apt-get install -y build-essential binutils gdb python3 python3-pip \
    libssl-dev libffi-dev python3-dev
```

### node-pty Native Build Dependencies

`node-pty` is a native Node addon that compiles during `npm install`. It requires a C++ toolchain:

```bash
# Ubuntu / Debian
sudo apt-get install -y python3 make g++ libc6-dev

# Arch Linux
sudo pacman -S base-devel
```

---

## Step 3 — Clone and Install

```bash
git clone https://github.com/loudmumble/vibe.git
cd vibe
npm install
```

> **Note**: `npm install` will compile `node-pty` and `better-sqlite3` from source. This takes 1–3 minutes depending on your CPU. If compilation fails, ensure `python3`, `make`, and `g++` are installed (Step 2) and that you are running Node.js 20 or 22 LTS.

### If `node-pty` fails to build

```bash
# Electron-specific node headers (required for native modules)
npm install --save-dev @electron/rebuild
npx electron-rebuild -f -w node-pty
```

---

## Step 4 — Run in Development Mode

Development mode runs the Vite dev server (hot reload for the renderer) and the TypeScript compiler for the main process simultaneously.

```bash
npm run dev
```

This will:
1. Start Vite on `http://localhost:5173` (renderer hot reload)
2. Compile `src/main/*.ts` to `dist/main/`
3. Launch Electron pointing at `http://localhost:5173`

The DevTools are automatically opened in development mode.

---

## Step 5 — Build for Production

```bash
npm run build
```

This compiles:
- Renderer: `vite build` → `dist/renderer/`
- Main process: `tsc -p tsconfig.main.json` → `dist/main/`
- CLI: `tsc -p tsconfig.cli.json` → `dist/cli/`
- Agent tool runner: `node scripts/build-tool-runner.mjs` → `dist/tool-runner/vibe-tool-runner.js` (+ `setup-tool-runner.sh`); also `npm run build:runner`

To build the optional **VibeMux** native Rust TUI (with its in-house Rust VT engine, requiring no `libghostty-vt` dependency):

```bash
cargo build --release --manifest-path src/mux/Cargo.toml
```

After building, run the production build:

```bash
npm start
# or
npx electron .
```

---

## Step 6 — Package as Distributable

Creates a standalone `.AppImage` and `.deb` package (Linux):

```bash
npm run package
```

Output is in the `release/` directory (filenames carry the version from `package.json`):
- `release/Vibe-*.AppImage` — portable, runs anywhere
- `release/vibe_*_amd64.deb` — Debian/Ubuntu installer

### Install the .deb
```bash
sudo dpkg -i release/vibe_*_amd64.deb
```

### Run the AppImage
```bash
chmod +x release/Vibe-*.AppImage
./release/Vibe-*.AppImage
```

The `.deb` and AppImage don't create the agent service account — run `make install-service` from the
source tree (see below).

---

## Agent service account

Vibe runs the agent's shell, file, git, and binary tools (`bash`, `read_file`, `write_file`, `edit_file`,
`list_dir`, `glob`, `search_code`, `git_*`, `binary_analyze`, `decompile`, and runner-enforced RE/ICM
operations) as a separate system user, `vibe-agent`, through the **vibe-tool-runner** systemd service.
The operating system then limits them to folders you share with the `vibe` group and `/tmp`. Vibe's own
approvals, path jail, and unattended-guard checks still apply (with unattended mode propagated over the
runner protocol). Requires Linux with systemd.

`install.sh` sets this up (step *Agent service account*). To do it by hand, or after installing from a
package:

```bash
npm run build:runner      # builds dist/tool-runner/vibe-tool-runner.js
make install-service      # = sudo bash scripts/setup-tool-runner.sh --runner dist/tool-runner/vibe-tool-runner.js --user "$USER"
```

What the setup creates (re-running it is safe and updates the runner):

| Item | Details |
|------|---------|
| Group `vibe` | You are added to it — **log out and back in** for that to apply |
| User `vibe-agent` | System account, no login shell, home `/var/lib/vibe-agent`, primary group `vibe`; git `safe.directory=*` and your git name/email |
| `/usr/local/lib/vibe-agent/vibe-tool-runner.js` | The runner, run by a system Node (or the installed Vibe's Electron in Node mode) |
| `/etc/systemd/system/vibe-tool-runner.service` | `User=vibe-agent`, `Group=vibe`, `UMask=0002`, `NoNewPrivileges`, `ProtectSystem=full`, kernel/cgroup protections, `PrivateDevices` |
| `/run/vibe-agent/runner.sock` | Socket, group `vibe`, mode 660 — only you and the service can use it |
| `/etc/vibe/tool-runner.json` | Tells Vibe the service is installed |
| `/usr/local/bin/vibe-agent-grant` | Share folders with the agent |

Share a project folder (uses ACLs; needs the `acl` package, which the installer adds):

```bash
vibe-agent-grant ~/Projects/myapp              # read + write
vibe-agent-grant --read-only ~/Projects/docs   # read only
vibe-agent-grant --revoke ~/Projects/myapp     # take it back
```

The folder keeps its owner; new files inside inherit the grant; parent folders get traverse-only
access. Files the agent creates belong to `vibe-agent:vibe` and stay editable by you.

`vibe-agent` has none of your credentials. Git commits work; pushes need credentials given to that
account. Check the service with `systemctl status vibe-tool-runner` and `journalctl -u vibe-tool-runner`.
Choose whether Vibe uses it in **Settings ▸ Permissions ▸ Tool runner** (*Automatic* by default).

Remove the service with `make uninstall-service` (the account and group are kept because they own
files the agent created; delete them with `sudo userdel vibe-agent && sudo groupdel vibe`).

---

## Optional: AI Provider Setup

Vibe works out-of-the-box with Ollama (no API keys required). For cloud providers:

### Ollama (Local — Recommended)

```bash
# Install Ollama
curl -fsSL https://ollama.com/install.sh | sh

# Start the Ollama server
ollama serve

# Pull a model (examples)
ollama pull codellama          # 7B code model (~3.8 GB)
ollama pull llama3.2           # Meta Llama 3.2 3B (~2 GB)
ollama pull qwen2.5-coder:7b   # Qwen 2.5 Coder 7B (~4.7 GB)
ollama pull deepseek-r1:7b     # DeepSeek R1 reasoning (~4.7 GB)
```

Vibe auto-detects Ollama at `http://localhost:11434` on startup. A green "connected" indicator appears in the AI panel.

To use a different address — another port, another machine, or a reverse proxy — open
**Settings → Models → Ollama Endpoint**, type it, and click **Apply** (or **Test** to check it first).
An IP, `host:port`, a domain, or a full URL all work: `127.0.0.1:11434`, `0.0.0.0:11434`, `192.168.1.20`, `ollama.lan`, `https://ollama.example.com`.
If `OLLAMA_HOST` is set in the environment Vibe starts from, it is used as the default.

### llama.cpp (llama-server)

1. Start `llama-server` with `--jinja` (native tool calling) and, for a protected server, `--api-key <key>`;
   add `--mmproj <projector.gguf>` for a vision model. Presets: Models Panel → llama-server Presets.
2. In Vibe: **Settings → Provider → llama.cpp**, enter the server URL (default `http://localhost:11435`)
   and the API key, then Save.
3. Vibe reads the context size, tool support and vision support from the server's `/props`.

### Anthropic Claude

1. Get an API key at https://console.anthropic.com/
2. Open Vibe → right panel → ⚙️ Config tab
3. Enter your key in the "Anthropic API Key" field → Save
4. Switch provider to "anthropic" and select a model (e.g., `claude-opus-4-5`)

### OpenAI

1. Get an API key at https://platform.openai.com/api-keys
2. Open Vibe → ⚙️ Config tab
3. Enter your key in the "OpenAI API Key" field → Save
4. Switch provider to "openai" and select a model (e.g., `gpt-4o`)

---

## Optional: Ghidra Setup (Full Decompilation)

Without Ghidra, Vibe falls back to `objdump`/`readelf` for binary analysis. With Ghidra, you get full C pseudocode decompilation.

### Install Ghidra

```bash
# Download from https://ghidra-sre.org/ or use your package manager
# Arch AUR:
yay -S ghidra

# Manual install:
# Download ghidra_11.x_PUBLIC.zip from https://github.com/NationalSecurityAgency/ghidra/releases
unzip ghidra_11.x_PUBLIC.zip -d /opt/
sudo ln -s /opt/ghidra_11.x_PUBLIC /opt/ghidra
```

### Install Java (required by Ghidra)

```bash
# Arch
sudo pacman -S jdk-openjdk

# Ubuntu
sudo apt-get install -y openjdk-21-jdk
```

### Configure in Vibe

1. Open Vibe → ⚙️ Config tab
2. Set "Ghidra Home" to `/opt/ghidra` (or wherever you installed it)
3. Click Save
4. Open a binary in the Decompiler panel — it will now use Ghidra headless

The Ghidra integration runs `analyzeHeadless` and executes a post-analysis Python script that decompiles up to 50 functions and writes them to `~/.vibe_ghidra/decompiled.txt`.

---

## Optional: pwntools Setup

pwntools is used by the cyclic pattern generator and is assumed available for the GDB panel.

```bash
# Ubuntu / Debian
pip3 install pwntools

# Arch Linux
pip3 install pwntools --break-system-packages
# or via pipx:
pipx install pwntools
```

Verify:
```bash
python3 -c "from pwn import cyclic; print(cyclic(16))"
# Should print: b'aaaabaaacaaadaaa'
```

If pwntools is not installed, the cyclic pattern generator falls back to a pure-JavaScript de Bruijn implementation.

---

## Optional: GDB / PWNDBG

The GDB panel opens a real GDB session in a PTY. Any GDB installation works, but PWNDBG is recommended for exploit development.

```bash
# Install GDB
sudo apt-get install -y gdb      # Ubuntu
sudo pacman -S gdb               # Arch

# Install PWNDBG (optional but recommended)
git clone https://github.com/pwndbg/pwndbg
cd pwndbg
./install.sh
```

---

## Optional: ROPgadget (for ROP Chain Builder)

```bash
pip3 install ROPgadget
```

---

## Verifying the Installation

1. Launch Vibe: `npm run dev` (dev) or `npm start` (production)
2. The app window should open at 1600×900 (minimum 1200×700)
3. The right panel should show the Agent tab by default
4. Open the ⌨️ Terminal tab (bottom) — a bash/zsh shell should appear
5. Open ⚙️ Config and verify your providers/paths are saved
6. Open 🏆 Challenges — the challenge library should list 14 challenges

---

## Troubleshooting

### App won't start: "cannot find module dist/main/index.js"

The TypeScript main process hasn't been compiled yet:

```bash
npx tsc -p tsconfig.main.json
npm start
```

Or use dev mode: `npm run dev` (compiles automatically).

---

### node-pty fails: "could not open PTY"

1. Check that `/dev/ptmx` exists and is world-accessible
2. On some distros, add your user to the `tty` group:

   ```bash
   sudo usermod -aG tty $USER
   # Log out and back in
   ```

3. If running in a container, ensure the container has a TTY device:
   
   ```bash
   ls /dev/pts/
   ```

---

### Ollama not detected

1. Make sure Ollama is running: `ollama serve`
2. Open **Settings → Models → Ollama Endpoint** and click **Test**. The message under the field gives the reason (for example `ECONNREFUSED` when nothing is listening there).
3. Test manually: `curl http://localhost:11434/api/tags` (use your own endpoint if it is not the default)
4. If Ollama is on another port or machine, type that endpoint (`host:port`, a domain, or a full URL) and click **Apply**
5. If Ollama was started after Vibe, click **Apply** again (or refresh the model list) — Vibe does not re-probe on its own

---

### Vibe freezes a few seconds after launch

Builds before the fix to the **⚡ HW** (Hardware Optimization) tab had a refresh loop in that tab that
made the whole window unresponsive, and because Vibe reopens the last agent tab, it froze on every
launch afterwards.

1. Update to a build that includes the fix (rebuild with `./install.sh` or `npm run package`).
2. If you are stuck on an older build, reset the saved tab so Vibe opens on Orchestrator again
   (Linux path shown; this only clears UI preferences such as panel sizes):
   ```bash
   rm -rf ~/.config/vibe/"Local Storage"/leveldb
   ```

---

### Ghidra decompilation returns "Ghidra unavailable"

1. Verify `support/analyzeHeadless` exists:
   ```bash
   ls /opt/ghidra/support/analyzeHeadless
   ```
2. Ensure Java is installed and on PATH:
   ```bash
   java --version
   ```
3. Check the Ghidra Home setting in ⚙️ Config
4. Look at `~/.vibe_ghidra/ghidra.log` for errors after a failed analysis

---

### "SUID sandbox helper binary was found, but is not configured correctly"

This is a common Electron/AppImage warning on some Linux distros. Safe to ignore or fix with:

```bash
# For AppImage only:
./Vibe.AppImage --no-sandbox
```

Or permanently:
```bash
echo 'kernel.unprivileged_userns_clone=1' | sudo tee /etc/sysctl.d/99-userns.conf
sudo sysctl --system
```

---

### "error while loading shared libraries: libssl.so"

```bash
sudo apt-get install -y libssl-dev libffi-dev
# or
sudo pacman -S openssl
```

---

### Agent tools refused: "could not reach" the vibe-agent tool runner

- *permission denied on /run/vibe-agent/runner.sock* — your session predates the `vibe` group
  membership: log out and back in (or reboot).
- *the service is not running* — `sudo systemctl start vibe-tool-runner`; see
  `journalctl -u vibe-tool-runner -n 50`.
- To run tools as yourself instead: Settings ▸ Permissions ▸ Tool runner → *Off*.

### Agent says it has no access to the working directory

The folder isn't shared with the agent: `vibe-agent-grant /path/to/project`.

### TypeScript compile errors on `npm run dev`

The project requires TypeScript 5.5+:

```bash
npx tsc --version
# Should print Version 5.5.x or higher
npm install   # re-installs to match package.json
```

---

## File Locations

| File | Purpose |
|------|---------|
| `~/.vibe_config.json` | API keys, provider, model, paths (mode 0600) |
| `~/.vibe_stats.json` | Gamification stats (XP, unlocked skills) |
| `~/.vibe_ghidra/` | Ghidra project directory for headless analysis |
| `~/.vibe_ghidra/decompiled.txt` | Latest Ghidra decompilation output |
| `~/.vibe_ghidra/ghidra.log` | Ghidra headless run log |
| `~/Library/Logs/vibe/` | Electron log (macOS) |
| `~/.config/vibe/logs/` | Electron log (Linux) |
| `~/.vibe/provider_settings.json` | Providers (API keys sealed), auto-approve, path-jail override |
| `~/.vibe/permissions.json` | Approval mode, risky tools, saved rules, tool-runner mode (mode 0600) |
| `<working directory>/.vibe/tickets/tickets.json` | Ticket tracker store (the folder Vibe started in; `~/.vibe/tickets/` if that can't be written) |
| `/etc/vibe/tool-runner.json`, `/usr/local/lib/vibe-agent/` | Agent service account (see above) |

---

## Uninstalling

```bash
# Remove config and stats
rm -f ~/.vibe_config.json ~/.vibe_stats.json
rm -rf ~/.vibe_ghidra/

# Remove the project
rm -rf /path/to/vibe

# If installed via .deb
sudo dpkg -r vibe

# Agent service account (from the source tree), then optionally the account itself
make uninstall-service
sudo userdel vibe-agent && sudo groupdel vibe
```
