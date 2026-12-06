# integrations

vibe-mux works without any hook or plugin setup.

out of the box, it detects supported agents automatically by combining foreground process detection with screen heuristics. that is enough to give you workspace awareness with zero configuration.

when an agent exposes hooks or plugins, the more robust path is to forward semantic state to vibe-mux over the local socket api. the built-in integrations in this document do exactly that.

if you want to inspect the exact files vibe-mux installs, they are versioned in this repo:

- [pi extension](./src/integration/assets/pi/vibe-mux-agent-state.ts)
- [claude code hook](./src/integration/assets/claude/vibe-mux-agent-state.sh)
- [codex hook](./src/integration/assets/codex/vibe-mux-agent-state.sh)
- [opencode plugin](./src/integration/assets/opencode/vibe-mux-agent-state.js)

## how vibe-mux uses integrations

vibe-mux uses a hybrid model:

- **process detection** owns pane identity, liveness, and "the process is gone"
- **agent integrations** report semantic state like `working`, `blocked`, and `idle` over the local socket api when the tool exposes those events
- **screen heuristics** remain the fallback for gaps, unsupported tools, or incomplete hook surfaces

that means hooks/plugins do **not** become the source of truth for pane ownership. they enrich state reporting; they do not replace process detection.

## install commands

```bash
vibe-mux integration install pi
vibe-mux integration install claude
vibe-mux integration install codex
vibe-mux integration install opencode
```

## uninstall commands

```bash
vibe-mux integration uninstall pi
vibe-mux integration uninstall claude
vibe-mux integration uninstall codex
vibe-mux integration uninstall opencode
```

## pi

install:

```bash
vibe-mux integration install pi
```

this writes the bundled pi extension to:

```text
~/.pi/agent/extensions/vibe-mux-agent-state.ts
```

if `PI_CODING_AGENT_DIR` is set, vibe-mux uses that agent directory instead and writes to:

```text
$PI_CODING_AGENT_DIR/extensions/vibe-mux-agent-state.ts
```

`~` is expanded in `PI_CODING_AGENT_DIR`.

pi is the cleanest integration. it already has an authoritative hook model, so vibe-mux can get direct state reports over the socket api without guessing as much from the terminal.

bundled source: [`src/integration/assets/pi/vibe-mux-agent-state.ts`](./src/integration/assets/pi/vibe-mux-agent-state.ts)

uninstall:

```bash
vibe-mux integration uninstall pi
```

this removes the same extension path vibe-mux would install, using `PI_CODING_AGENT_DIR` when it is set.

## claude code

install:

```bash
vibe-mux integration install claude
```

this:

- writes the hook script to `~/.claude/hooks/vibe-mux-agent-state.sh`
- updates `~/.claude/settings.json`

if `CLAUDE_CONFIG_DIR` is set, vibe-mux uses that directory instead, for example `$CLAUDE_CONFIG_DIR/hooks/vibe-mux-agent-state.sh` and `$CLAUDE_CONFIG_DIR/settings.json`. `~` is expanded in `CLAUDE_CONFIG_DIR`.

bundled source: [`src/integration/assets/claude/vibe-mux-agent-state.sh`](./src/integration/assets/claude/vibe-mux-agent-state.sh)

current hook mapping:

- `UserPromptSubmit` → `working`
- `PreToolUse` → `working`
- `PermissionRequest` → `blocked`
- `PostToolUse` → `working`
- `PostToolUseFailure` → `working`
- `SubagentStop` → `working`
- `Stop` → `idle`
- `SessionEnd` → `release`

notes:

- claude code hooks also run inside subagents. vibe-mux treats subagent `working` and `blocked` reports as real pane state.
- subagent stop/release events are converted to `working` by the bundled hook script so a completed subagent does not make the parent claude pane look idle.
- `PostToolUse` and `PostToolUseFailure` move the pane back to `working` after a permissioned tool call resolves.
- some non-claude tools, including grok cli, may load claude settings or plugins. vibe-mux ignores conflicting known-agent hook labels once native foreground-process detection identifies a different known agent.

uninstall:

```bash
vibe-mux integration uninstall claude
```

this removes the same hook path and settings entries vibe-mux would install, using `CLAUDE_CONFIG_DIR` when it is set.

## codex

install:

```bash
vibe-mux integration install codex
```

this:

- writes the hook script to `~/.codex/vibe-mux-agent-state.sh`
- updates `~/.codex/hooks.json`
- ensures `hooks = true` under `[features]` in `~/.codex/config.toml`
- migrates the deprecated top-level `[features] codex_hooks = true` setting to `hooks = true`

if `CODEX_HOME` is set, vibe-mux uses that directory instead, for example `$CODEX_HOME/vibe-mux-agent-state.sh`, `$CODEX_HOME/hooks.json`, and `$CODEX_HOME/config.toml`. `~` is expanded in `CODEX_HOME`.

bundled source: [`src/integration/assets/codex/vibe-mux-agent-state.sh`](./src/integration/assets/codex/vibe-mux-agent-state.sh)

current hook mapping:

- `SessionStart` → `idle`
- `UserPromptSubmit` → `working`
- `PreToolUse` → `working`
- `Stop` → `idle`

notes:

- codex does **not** currently expose a permission-specific hook like claude or opencode, so `blocked` still depends on vibe-mux's normal heuristics.
- codex currently renders hook lifecycle messages in its own tui, for example `Running SessionStart hook` and `SessionStart hook (completed)`.
- that noise is an upstream codex limitation, not a vibe-mux-specific issue.
- codex has a `suppressOutput` field in its hook output schema, but it is currently not effective for suppressing those tui lifecycle lines.

uninstall:

```bash
vibe-mux integration uninstall codex
```

this:

- removes the same hook path vibe-mux would install, using `CODEX_HOME` when it is set
- removes vibe-mux-owned hook entries from the matching `hooks.json`
- intentionally leaves the matching `config.toml` alone

that last point is deliberate: vibe-mux does **not** try to guess whether `hooks = true` is still needed for some other codex hook setup.

## opencode

install:

```bash
vibe-mux integration install opencode
```

this writes the bundled plugin to:

```text
~/.config/opencode/plugins/vibe-mux-agent-state.js
```

bundled source: [`src/integration/assets/opencode/vibe-mux-agent-state.js`](./src/integration/assets/opencode/vibe-mux-agent-state.js)

current plugin mapping:

- `permission.asked` → `blocked`
- `permission.replied: once|always` → `working`
- `permission.replied: reject` → `idle`
- `question.asked` → `blocked`
- `question.replied` → `working`
- `question.rejected` → `idle`
- `session.status: busy|retry` → `working`
- `session.status: idle` → `idle`
- `session.idle` → `idle`

notes:

- opencode has the richest event surface of the currently supported integrations.
- vibe-mux intentionally does **not** guess that `session.deleted` means process exit. process detection still owns liveness and pane identity.

uninstall:

```bash
vibe-mux integration uninstall opencode
```

this removes:

```text
~/.config/opencode/plugins/vibe-mux-agent-state.js
```

## grok cli

vibe-mux does not currently install a grok hook or plugin.

grok is heuristic-only in vibe-mux. vibe-mux detects `grok` and `grok-build` from the foreground process and uses screen heuristics for `working`, `blocked`, and `idle` states.

grok cli may load claude settings or plugins as a compatibility feature, including hooks from `~/.claude/settings.json`. if that causes the claude vibe-mux hook to run in a grok pane, vibe-mux ignores the conflicting `claude` hook label once native foreground-process detection identifies the pane as `grok`.

## amp

vibe-mux does not currently install an Amp plugin.

Amp's public plugin API exposes lifecycle and tool-call hooks, but not passive permission/request-blocked events. A VibeMux Amp plugin that only reports `idle` and `working` would take hook authority for the pane and mask VibeMux's existing screen heuristics for Amp `blocked` states. Until Amp exposes permission state as an observable plugin event, Amp remains heuristic-only in VibeMux.

## known limitations

- these integrations only activate inside vibe-mux-managed panes.
- if an agent has an incomplete hook surface, vibe-mux falls back to process detection and screen heuristics rather than inventing lease or ttl behavior.
- codex currently shows hook lifecycle chatter in its own tui until upstream adds a real silent mode.

## troubleshooting

if an install command succeeds but you do not see improved state reporting:

1. make sure you launched the agent inside a vibe-mux pane
2. restart the agent session so it picks up the new hook/plugin config
3. verify the expected config file was written to the path above
4. remember that unsupported transitions still fall back to vibe-mux's built-in heuristics
