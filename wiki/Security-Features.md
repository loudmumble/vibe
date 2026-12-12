# Security Features

Complete guide to Vibe's offensive security toolkit.

---

## Overview

Vibe includes a comprehensive security testing suite built for penetration testers, security researchers, and CTF competitors. The toolkit spans binary exploitation, web security, and autonomous security analysis.

---

## Security Agent Tools

These offensive-security capabilities are exposed as **agent tools**, not a standalone dashboard. The `security` agent (and any agent with the `canExecute` permission) invokes them through the orchestrator — you drive them by asking the security agent, e.g. *"generate an attack graph from this nmap output"*. They are defined in `src/main/orchestrator/tools/security.ts` and registered at orchestrator init. Six tools are available:

### attack_path_generate

Generates a structured JSON attack graph from raw scan data using an LLM-backed `AttackPathEngine`.

- **Input**: raw reconnaissance text — nmap output, Nessus reports, network maps, CVE lists (`rawData` parameter)
- **Output**: structured JSON with host relationships, service dependencies, potential exploit chains, and priority-ranked attack vectors

### exploit_guidance_get

Returns actionable, CVE-specific exploitation guidance via `ExploitGuidanceEngine` (`cveId` parameter). The generated runbook covers:

- **Description** — what the vulnerability is
- **Affected Versions** — version ranges
- **Reproduction Steps** — how to exploit
- **Metasploit Modules** — relevant MSF modules
- **Manual Commands** — step-by-step exploitation
- **Remediation** — how to fix

### atlas_matrix_get

Retrieves the MITRE ATLAS matrix (Adversarial Threat Landscape for AI Systems) mapping AI-specific adversarial techniques. Takes no parameters.

### probe_payload_select

Selects red-team payloads from a shipped library of **186 AI-specific offensive probes** across 11 categories: `prompt-injection`, `jailbreaks`, `data-poisoning`, `model-extraction`, `pii-extraction`, `rag-poisoning`, `system-prompt-leak`, `agent-hijacking`, `multi-turn-attack`, `adversarial-inputs`, and `hallucination-exploit`. Filter by `category`, `severity`, or `targetModel`. Payloads live in `data/security/payloads/*.json`.

### evasion_mutate

Recommends technique mutations to bypass detected defenses (EDR, AMSI, etc.) based on `AdaptiveEvasionEngine` logic (`techniqueId` + `detectedDefenses` parameters).

### athena_ingest

Autonomously ingests security knowledge from a GitHub repo, wiki, or local directory into the knowledge base (`source` + `sourceType` parameters).

---

## Direct Reverse-Engineering Tools

In addition to the Binary Workbench UI panels, orchestrator agents have five direct reverse-engineering tools defined in `src/main/orchestrator/tools/reverse-engineering.ts` (PR #9):

- **`callgraph_analyze`** — asynchronous `objdump`-based call graph with caller/callee filtering
- **`hex_inspect`** — bounded hex dump and hex byte-pattern search (rejects FIFOs/special files)
- **`rop_gadgets`** — asynchronous ROP gadget search with case-insensitive filtering
- **`heap_analyze`** — workspace-scoped process heap/memory-map reader (`/proc/PID/maps`)
- **`gdb_run`** — batch GDB debugging enforced under the configured isolation backend (`bwrap` / Podman / Docker), canonicalized binary path checks, protected-path exclusion, and credential environment filtering (never silently falls back to unisolated host execution)

---

## CTF Tools Panel

Access via `📊 CTF` in the right panel.

### Encoding/Decoding

| Tool | Description |
|------|-------------|
| Base64 | Encode/decode Base64 |
| ROT13 | Caesar cipher (rot13) |
| Hex | Convert to/from hex |
| URL | URL encode/decode |
| Binary | Convert to/from binary |
| Morse | Morse code encoder/decoder |

### Cryptography

| Tool | Description |
|------|-------------|
| Hash (MD5) | MD5 hash generator |
| Hash (SHA) | SHA-256/512 hash generator |
| Caesar Cipher | Brute-force Caesar ciphers |
| XOR | XOR encryption/decryption |
| RSA Helper | RSA calculation helper |

### Web Security

| Tool | Description |
|------|-------------|
| JWT Decoder | Decode and verify JWTs |
| SQL Injection | SQLi payload library |
| XSS Helper | XSS payload generator |
| Encoder | Various encoding tools |

---

## Binary Exploitation Toolkit

### ROP Chain Builder

Access via `⛓️ ROP` in the bottom panel.

**Features:**
- Automatic gadget finder from binaries
- Gadget filtering (bad chars, rop chain requirements)
- Chain builder with common patterns
- Export as Python/pwntools

**Workflow:**
1. Load binary
2. Scan for gadgets
3. Filter and search
4. Build chain
5. Export

### Format String Helper

Access via `📝 FmtStr` in the bottom panel.

**Features:**
- Payload generator for format string vulnerabilities
- Stack offset finder
- Automatic %n/%hn/%hn calculation
- Export as pwntools script

**Usage:**
1. Load target binary
2. Configure target address
3. Select write type (byte/half/word)
4. Generate payload

### Shellcode Launcher

Access via `💉 Shellcode` in the bottom panel.

**Features:**
- Shellcode encoder (xor, shikata-ga-nai)
- Shellcode assembler
- Runner generation
- Clipboard export

### Memory Viewer

Access via `🧠 Memory` in the bottom panel.

**Features:**
- Process memory map viewer
- `/proc/PID/maps` parser
- Region permissions display
- Hex dump of specific regions

### Cyclic Pattern Generator

Generate de Bruijn patterns for offset finding.

**Modes:**
- **Pwntools**: Uses pwntools cyclic pattern
- **Pure JS**: Built-in de Bruijn implementation

**Usage:**
1. Generate pattern of desired length
2. Send to target
3. Find crash offset from returned value

---

## Binary Analysis

### Decompiler

Access via `🔍 Decompiler` in the bottom panel.

**Backends:**
- Ghidra (primary, if installed)
- objdump/readelf (fallback)

**Features:**
- Function decompilation
- Cross-reference display
- String extraction
- Control flow analysis

### Hex Viewer

Access via `🔢 Hex` in the bottom panel.

**Features:**
- Full file hex dump
- ASCII sidebar
- Offset navigation
- Selection and copy
- Go to address

### Call Graph Viewer

Access via `📊 CallGraph` in the bottom panel.

**Features:**
- Interactive call graph from `objdump`
- Function relationship visualization
- Click to navigate
- Export as image

### Heap Visualizer

Access via `🏗️ Heap` in the bottom panel.

**Features:**
- Live heap visualization from `/proc/PID/maps`
- Chunk visualization
- Allocation tracking
- Heap corruption detection

---

## GDB Integration (Binary Workbench)

Access via `🐞 GDB` in the bottom panel.

### Features

- Unified **Binary Workbench** (`targetStore`) syncing the active target binary across Decompiler, Hex Viewer, Call Graph, Heap Visualizer, and GDB
- **Sandboxed GDB** / PWNDBG session in an interactive PTY terminal
- Breakpoint management, register/memory inspection, and Python scripting support

### Usage

```bash
# In GDB panel
gdb ./target
(gdb) break main
(gdb) run
(gdb) info registers
```

---

## Security Agent

The Security Agent is an autonomous AI specialized for security tasks.

### Capabilities

- Binary vulnerability analysis
- Web security auditing
- Cryptography assessment
- Source code review
- Exploit development

### Example Prompts

```
Analyze the binary ./challenges/ropme for ROP exploitation opportunities.
List all useful gadgets and suggest a chain to get shell.
```

```
Review src/api/auth.ts for authentication vulnerabilities.
Check for SQL injection, XSS, auth bypass, and insecure defaults.
```

```
Generate a format string exploit for the binary at ./fmt vuln.
The target buffer is at 0x0804a000. We need to overwrite GOT entry
for printf with system address 0x08048430.
```

---

## Trust Boundaries & Sandboxing

Vibe enforces layered, non-invertible security boundaries across configuration files, tool execution, hooks, and external MCP servers:

- **Non-Invertible Precedence**: `System > Hard-Blocked > User ~/.vibe/* > Workspace`. Workspace files can never weaken or override user-level or system-level protections.
- **`ConfigTrustGuard`** (`src/main/security/config-trust.ts`): validates that Vibe config files and directories are user-owned with strict `0600`/`0700` permissions and enforces symlink containment before loading.
- **Whole-`~/.vibe` Hard-Block & Bare-Root Block** (`tool-registry.ts`): bare root paths (`/`) and the entire `~/.vibe` directory — alongside `~/.ssh`, `~/.gnupg`, `~/.aws`, `/etc/shadow`, `/etc/gshadow`, `/etc/passwd`, `/etc/sudoers`, and `/etc/ssh/` — are hard-blocked for every tool (reads and writes), even when Path Jail Override is enabled.
- **`vibe-agent` Service Account + Ephemeral Sandbox** (`src/main/tool-runner/`, `src/main/orchestrator/sandbox.ts`): shell, file, git, and binary tools run as the unprivileged `vibe-agent` service account, paired with an **Ephemeral Sandbox** (`bwrap` / Podman / Docker) isolating `bash`, `gdb_run`, `tutor:run-tests`, lifecycle hooks, and Code Auditor verification gates. See [Configuration › Tool runner](Configuration.md#tool-runner-service-account).
- **Live Secret Redaction & Output Sanitization** (`secret-redactor.ts`, `tool-sanitize.ts`): streaming-safe secret masking across text/thinking deltas, tool args/outputs, approval previews, spilled files, and JSONL training exports, paired with Unicode prompt-injection sanitization on tool outputs.
- **Unattended Shipping Guard & Gated `/land`** (`unattended-guard.ts`, `tools/workflow-tools.ts`): blocks unattended/AutoResearch shell commands from pushing, publishing, or mutating `main`/`master`; `/land` allows side-branch PRs only after a full outgoing commit + merge-commit secret scan and explicit interactive approval showing every configured push remote URL.
- **SHA-256 Quarantine**: external MCP server configurations (`security/mcp-defense.ts`) and workspace `.vibe/hooks.json` (`hooks-engine.ts`) are hashed and quarantined whenever modified, requiring explicit user approval before executing.
- **Sandboxed Visual `computer_use`** (`tools/computer-use.ts`): locked strictly to a 1280×800 headless Puppeteer viewport, gated by `DESTRUCTIVE_TOOLS` approval, SSRF checks, and an explicit Settings toggle.

---

## MCP Defense

Exfiltration screen and MCP quarantine layer (`src/main/orchestrator/security/mcp-defense.ts`).

### What It Detects

- Private keys (`-----BEGIN … PRIVATE KEY-----`, including RSA, OpenSSH and EC forms)
- API keys and tokens (OpenAI, Google, GitHub, Slack, JWTs)
- Large base64 blobs (100+ characters)
- Unapproved or modified MCP server definitions (SHA-256 quarantine)

### Behavior

| Engine | When something is detected |
|--------|----------------------------|
| Pi, Pi-Legacy, OpenMythos | The call is held and a warning card names what was found. Only **Allow once** is offered; Auto-approve does not release it; with no window to ask in, it is blocked. |
| Native AgentLoop (sub-agents, Legacy engine) | The call is blocked. |

Long single-line content (minified code, lock files) can trigger the base64 check; allow it once if expected.

---

## Security Best Practices

### For Pentesting

1. **Scope carefully** — Only test authorized targets
2. **Document everything** — Use Vibe's session export
3. **Isolate properly** — Use VMs/containers for targets
4. **Clean up** — Remove any artifacts created

### For Development

1. **Run security audits** — Use Security Agent or the Cross-Model Code Auditor on your code
2. **Check dependencies** — Audit third-party libraries
3. **Follow OWASP** — Use security guidelines
4. **Test edge cases** — Boundary conditions, malformed input

---

## See Also

- [Agent System](Agent-System.md) — Security Agent details
- [Learning Platform](Learning-Platform.md) — CTF challenges
- [Tool System](Tool-System.md) — Security tool reference

---

*Last updated: December 2026*