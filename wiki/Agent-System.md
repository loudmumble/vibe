# Agent System

Complete guide to Vibe's multi-agent orchestration system.

---

## Overview

Vibe uses a **22-agent orchestration system** where specialized agents work together to accomplish complex tasks. The orchestrator (Sisyphus or Atlas) coordinates these agents, delegating work based on each agent's strengths. The 18 agents detailed below are joined by two utility agents (`compaction`, `title`) that run automatically behind the scenes and two CLI-bridge agents (`claude-code`, `qwen-code`) that route to external coding CLIs.

### Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        User Request                                 │
└─────────────────────────────────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────┐
│                     Orchestrator Agent                               │
│              (Sisyphus / Atlas / Junior)                             │
└─────────────────────────────────────────────────────────────────────┘
                                │
              ┌─────────────────┼─────────────────┐
              ▼                 ▼                 ▼
        ┌──────────┐     ┌──────────┐     ┌──────────┐
        │  Explore  │     │   Plan   │     │  Build   │
        │   Agent   │     │  Agent   │     │  Agent   │
        └──────────┘     └──────────┘     └──────────┘
              │                 │                 │
              ▼                 ▼                 ▼
        ┌──────────┐     ┌──────────┐     ┌──────────┐
        │ Security │     │  Oracle  │     │  Review  │
        │  Agent   │     │  Agent   │     │  Agent   │
        └──────────┘     └──────────┘     └──────────┘
```

---

## Core Agents (Orchestrators)

These agents can delegate tasks to specialist sub-agents.

### Sisyphus

The primary orchestrator agent. Named after the mythological figure who endlessly pushes a boulder — like writing code.

| Property | Value |
|----------|-------|
| ID | `sisyphus` |
| Model | Claude Opus / Claude Sonnet |
| Thinking Budget | 16000 tokens |
| Max Iterations | 500 (set `0` for unlimited) |
| Capabilities | Full orchestration, delegation, verification |

**Personality**: Direct, efficient. SF Bay Area engineer mindset — work, delegate, verify, ship.

**Core Skills**:
- Parsing implicit requirements from explicit requests
- Adapting to codebase maturity (disciplined vs chaotic)
- Delegating specialized work to the right sub-agents
- Parallel execution for maximum throughput

**When to Use**: Complex multi-step tasks, architecture decisions, debugging across modules.

### Atlas

The heavy-lift orchestrator for complex, multi-system tasks.

| Property | Value |
|----------|-------|
| ID | `atlas` |
| Model | Claude Opus / Claude Sonnet |
| Thinking Budget | 16000 tokens |
| Max Iterations | 500 (set `0` for unlimited) |

**When to Use**: Large refactors, cross-system integration, comprehensive audits.

### Junior

The focused task executor. Works alone without delegation.

| Property | Value |
|----------|-------|
| ID | `junior` |
| Model | Claude Sonnet |
| Thinking Budget | 10000 tokens |
| Max Iterations | 500 (set `0` for unlimited) |

**When to Use**: Simple, well-defined tasks. Single-file changes.

---

## Specialist Agents

### Code Agents

#### Build Agent

The default coding agent with full tool access.

| Property | Value |
|----------|-------|
| ID | `build` |
| Model | Claude Sonnet / qwen3-coder |
| Tools | Read, Write, Execute, Git, Binary |
| Max Iterations | 500 (set `0` for unlimited) |

**Use Cases**:
- Implement features
- Fix bugs
- Run tests and builds
- Refactor code

#### Metis (Engineer)

Analysis + implementation specialist.

| Property | Value |
|----------|-------|
| ID | `metis` |
| Model | Claude Sonnet |
| Tools | Full suite |
| Max Iterations | 500 (set `0` for unlimited) |

**Use Cases**:
- Complex implementations requiring deep analysis
- Code that needs pattern matching with existing codebase
- Multi-file changes with dependencies

#### Coder

Code generation specialist.

| Property | Value |
|----------|-------|
| ID | `coder` |
| Model | Claude Sonnet / qwen3-coder |
| Tools | Full suite |
| Max Iterations | 500 (set `0` for unlimited) |

**Use Cases**:
- Writing new functions/classes
- Code generation from specifications
- Template-based implementations

### Analysis Agents

#### Plan Agent

Read-only analysis and planning.

| Property | Value |
|----------|-------|
| ID | `plan` |
| Model | Claude Sonnet |
| Tools | Read-only |
| Max Iterations | 10 |
| Permissions | Read-only (no writes, no execute) |

**Output Format**:
1. Problem Statement
2. Affected Files
3. Implementation Approach
4. Risks & Edge Cases
5. Acceptance Criteria

#### Explore Agent

Fast codebase navigation.

| Property | Value |
|----------|-------|
| ID | `explore` |
| Model | Claude Haiku |
| Tools | Read-only (grep, glob, read) |
| Max Iterations | 5 |

**Thoroughness Levels**:
- `quick` — Single search, first matches
- `medium` — 2-3 patterns, related directories
- `thorough` — Exhaustive search, multiple conventions

#### Oracle

High-level architecture consultation.

| Property | Value |
|----------|-------|
| ID | `oracle` |
| Model | Claude Opus |
| Tools | Read-only |
| Max Iterations | 15 |

**Use Cases**:
- Architecture decisions
- Complex debugging
- Design review
- Performance analysis

### Security Agents

#### Security Agent

Security research and exploitation.

| Property | Value |
|----------|-------|
| ID | `security` |
| Model | Claude Sonnet |
| Tools | Full + Security tools |
| Max Iterations | 25 |

**Expertise**:
- Binary exploitation
- Web application security
- Cryptography analysis
- Reverse engineering
- Source code auditing

**Output Format** (per finding):
- Vulnerability name + CWE
- Severity (Critical/High/Medium/Low)
- Location (file:line)
- Impact
- Proof of Concept
- Remediation

### Review Agents

#### Momus (Reviewer)

Read-only code review specialist.

| Property | Value |
|----------|-------|
| ID | `momus` |
| Model | Claude Sonnet |
| Tools | Read-only |
| Max Iterations | 15 |

**Review Focus**:
- Code quality
- Logic errors
- Security vulnerabilities
- Missing requirements
- Edge cases

#### Verifier

Adversarial testing agent.

| Property | Value |
|----------|-------|
| ID | `verifier` |
| Model | Claude Sonnet |
| Tools | Read + Execute (no writes) |

**Verdict Format**:
- **PASS** — All checks passed
- **PARTIAL** — Core works, specific gaps listed
- **FAIL** — Specific failures with reproduction

### Research Agents

#### Librarian

Documentation and reference research.

| Property | Value |
|----------|-------|
| ID | `librarian` |
| Model | Claude Haiku |
| Tools | Read-only + Web search |

**Use Cases**:
- Finding library documentation
- Searching external codebases
- Looking up API references
- Finding implementation examples

#### Manus

Deep research agent.

| Property | Value |
|----------|-------|
| ID | `manus` |
| Model | Claude Sonnet |
| Tools | Full suite |

**Use Cases**:
- Multi-step research tasks
- Synthesizing information from multiple sources
- Writing comprehensive reports

#### Looker

Media analysis agent.

| Property | Value |
|----------|-------|
| ID | `looker` |
| Model | Claude Haiku |
| Tools | Image/media analysis |

**Use Cases**:
- Analyzing screenshots
- Reading diagrams
- Extracting text from images

### Special Agents

#### Prometheus (Planner)

Strategic planning specialist.

| Property | Value |
|----------|-------|
| ID | `prometheus` |
| Model | Claude Sonnet |
| Tools | Read + Search |
| Max Iterations | 20 |

**Output**:
- Structured task lists
- Dependency mapping
- Acceptance criteria
- "Must NOT" constraints

#### Tutor

Educational assistant.

| Property | Value |
|----------|-------|
| ID | `tutor` |
| Model | qwen3-coder (local) |
| Tools | Code execution |

**Capabilities**:
- Socratic hints
- Error diagnosis
- Concept explanations
- Test failure analysis

#### Daedalus

Meta-harness proposer (internal).

| Property | Value |
|----------|-------|
| ID | `daedalus` |
| Model | Claude Opus |
| Tools | Analysis only |

---

## Delegation

### How Delegation Works

1. **Orchestrator receives request** — analyzes requirements
2. **Identifies specialist needed** — matches task to agent strengths
3. **Delegates via `delegate` tool** — passes task with context
4. **Sub-agent executes** — works in isolation with own context
5. **Result returned** — orchestrator receives output
6. **Verification** — orchestrator validates result via diagnostics

### Delegation Syntax

The orchestrator uses the `delegate` tool:

```
delegate(
  agent_id: "explore",
  task: "Find all authentication middleware in src/"
)
```

Sub-agents run with the parent run's approval setting: if approval is on, their risky tool calls show
the same approval card and wait (the native AgentLoop gives an Approve/Deny card that auto-denies after
60 s, and honours saved rules from Settings ▸ Permissions).

### Resumable Sub-Agents (`resume_subagent`)

Delegated sub-agent runs are persisted in `subagent-store.ts` (inspectable via `orchestrator:list-subagents`), and stale `running` entries after a restart are swept to `interrupted`. Orchestrators can resume a prior sub-agent with follow-up instructions using `resume_subagent(run_id, task)` rather than starting from scratch.

### Multi-Level Delegation

Agents can delegate to other agents (except Junior):

```
Sisyphus → Atlas → Build
                → Explore
          → Oracle (parallel)
```

---

## Agent Permissions

### Permission Types

| Permission | Description |
|------------|-------------|
| `canRead` | Read files and directories |
| `canWrite` | Write/edit files |
| `canExecute` | Run shell commands |
| `canSearch` | Search code with grep/glob |
| `canAnalyzeBinary` | Analyze binary files |
| `canGit` | Git operations |
| `requireConfirmation` | Actions requiring user approval |

`requireConfirmation` adds to the user's approval settings: these tools ask even when they are not in
the risky-tools list (Settings ▸ Permissions), unless Auto-approve is on or a saved rule allows the call.

### Permission Presets

**Full Permissions** (Build, Security, ClaudeCode):
```typescript
{
  canRead: true,
  canWrite: true,
  canExecute: true,
  canSearch: true,
  canAnalyzeBinary: true,
  canGit: true,
  requireConfirmation: ['git_commit', 'bash'],
}
```

**Read-Only** (Plan, Oracle, Momus):
```typescript
{
  canRead: true,
  canWrite: false,
  canExecute: false,
  canSearch: true,
  canAnalyzeBinary: false,
  canGit: false,
}
```

---

## Task Tracking

Agents report a task list that drives the task drawer, ticket import and session task tracking:

- a `<task_list>` block (or checkbox list) in the reply text, or
- the `update_task_list` tool — offered by Pi, Pi-Legacy and OpenMythos, and needed with native tool
  calling, where a model may reply with tool calls and no text. A call wins over text in the same reply.

Utility agents (compaction, title, looker) don't track tasks. See
[Tool System › update_task_list](Tool-System.md#update_task_list).

---

## Model Assignment

### Tier-Based Routing

Agents are assigned to model tiers based on complexity:

| Tier | Agents | Model Type |
|------|--------|------------|
| Tier 1 (Orchestrators & Architects) | Sisyphus, Atlas, Prometheus, Oracle, Daedalus | Opus-class |
| Tier 2 (Engineers) | Build, Plan, Security, Metis, Momus, Junior, Manus, Coder, Verifier | Sonnet-class |
| Tier 3 (Utility) | Explore, Compaction, Title, Librarian, Looker | Haiku-class |
| Local | Tutor | qwen3-coder |
| CLI Bridges | claude-code (Sonnet-class), qwen-code (qwen3-coder) | Routes to external CLI |

### Custom Model Override

Override model per-agent in Settings → Models:
1. Click agent in model assignment list
2. Select provider and model
3. Save configuration

---

## Custom Personas

Create custom agent personas in Settings → Personas.

### Creating a Persona

1. Click **Add Persona**
2. Configure:
   - **Name**: Display name
   - **Description**: What the agent does
   - **System Prompt**: Agent's instructions
   - **Color**: UI indicator color
   - **Model**: Default model
   - **Temperature**: Response creativity (0.0-1.0)
   - **Thinking Budget**: Tokens for reasoning (0 to disable)

### Persona Rules

- Custom IDs auto-prefix with `custom-` (e.g., "Sisyphus" → `custom-Sisyphus`)
- Custom personas appear in orchestrator agent list
- Model assignment follows same tier system

---

## Workflows & Slash Commands

Vibe integrates three workflow suites inside the tabbed **Workflows** panel (replacing the standalone SpecKit panel) and exposes every workflow directly from the Orchestrator prompt box via the live **`/` Slash-Command Palette** (`SlashCommandPalette.tsx`, `slash-expander.ts`):

- **SpecKit** — `/speckit.constitution`, `/speckit.specify`, `/speckit.clarify`, `/speckit.plan`, `/speckit.tasks`, `/speckit.implement`
- **ICM Architect** — `/icm.build`, `/icm.restructure`, `/icm.walk-test`, `/icm.check-links`, `/icm.viz`, `/icm.index`, `/icm.check-quotes`, `/icm-architect` (plus interactive **ICM Graph Viewer** modal)
- **Engineering Workflows** — 11 bundled skills (`/vplan`, `/grilling`, `/grill-with-docs`, `/domain-modeling`, `/codebase-design`, `/improve-codebase-architecture`, `/feedback-triage`, `/handoff`, `/show-me`, `/upstream-pr`, `/wait-what`) plus `/simplify`, `/rebase`, `/releasenotes`, fresh-agent **`/review`** (`run_fresh_review`), and gated side-branch PR publishing **`/land`** (`land_side_branch_pr`)

---

## Background Activity & Opt-In Controls

No background LLM or agent call runs invisibly:

- **`BackgroundActivityMonitor` (Orchestrator Footer)** — displays live running/stopping tasks across `meta-harness`, `passive-optimizer`, `memory-extraction`, `autoresearch`, `benchmark`, and `parallel-session` with elapsed time, model/phase details, per-task **Stop** / **Retry**, and **Stop All**. Tasks stay visible in `stopping…` until owners confirm termination or `stop_failed` with error details if cancellation throws.
- **Opt-In Background LLM Permissions (Off by Default)** — both **Auto Meta-Harness Optimization** (`passiveOptimizationEnabled`) and **LLM Memory Extraction** (`llmMemoryExtractionEnabled`) default to `false` and are controlled exclusively via `orchestrator:set-background-preferences` so unrelated settings saves never silently re-enable them.
- **Consistent Cross-Engine Visuals** — active tool/command executions render in **gold/amber** blocks and completed tool responses/reads render in **green** blocks across Pi.dev, OpenMythos, and Legacy engines.

---

## Context Management

### 3-Way Compaction Mode

Choose how context compaction runs in the Context Monitor or Settings → Models:
- **Harness (`deterministic`)** — Layer 1 observation masking and round-atomic clamping only (zero extra LLM calls).
- **Hybrid (`hybrid`, default)** — Layer 1 observation masking first, falling back to Layer 2 LLM summarization when needed (nudge messages are filtered out of compaction summaries).
- **Model (`model`)** — exposes `compact_context` so the model decides when and what to compact, backed by a ≥90% overflow safety guard.

### Compaction Output Format

```
### Primary Request
[User's original goal]

### Key Concepts
[Architecture decisions, patterns]

### Files & Code
[File paths, function names]

### Errors & Fixes
[Problems encountered and solutions]

### Pending Tasks
[Incomplete items]

### Next Step
[Immediate next action]
```

### Iteration Limits & Recent-Window Doom-Loop Guard

- Primary coding/orchestrator agents (`sisyphus`, `atlas`, `junior`, `build`, `metis`, `coder`, `security`, `manus`) and new custom personas default to **500** iterations; enter **`0`** for **unlimited** steps.
- Doom-loop detection tracks only a recent rolling turn window and recognizes shell write redirections/inline write scripts so legitimate verification re-reads and multi-step bash writes are not prematurely halted.

---

## Thinking/Reasoning Models

Some models (Claude with thinking, Qwen, DeepSeek) output reasoning before responses.

### Display

Thinking content appears as collapsible blocks:

```
▶ 🧠 thinking    (collapsed)
▼ 🧠 reasoning   (expanded)
```

### Preservation

Thinking content is:
- Stored in session history
- Preserved across compaction
- Live-redacted for secrets across streaming `thought_delta` chunks
- Available for review

---

## Best Practices

### Choosing the Right Agent

| Task Type | Recommended Agent |
|-----------|-------------------|
| Simple coding | Build or Junior |
| Complex implementation | Metis or Atlas |
| Architecture review | Oracle |
| Security audit | Security |
| Code review | Momus (or `/review` fresh agent) |
| Research | Librarian or Manus |
| Learning help | Tutor |

### Prompting Tips

1. **Be specific** — "Fix TypeError in auth.ts line 42" not "Fix the bug"
2. **Provide context** — Include error messages, what you tried
3. **State expected outcome** — "After this change, user can upload files up to 10MB"
4. **Use slash workflows** — Start with `/vplan`, `/grilling`, or `/speckit.specify` for structured tasks, and finish with `/review` and `/land`

---

## See Also

- [Tool System](Tool-System.md) — Available tools
- [Prompt Engineering](Prompt-Engineering.md) — Writing better prompts and slash commands
- [Configuration](Configuration.md) — Advanced settings and background permissions

---

*Last updated: December 2026*
