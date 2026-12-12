# Prompt Engineering

Guide to writing effective prompts and using Vibe's prompt optimization system.

---

## Overview

Vibe includes an intelligent prompt feedback system that analyzes your prompts in real-time and suggests improvements. This system helps you get better results from AI agents.

---

## Inline Prompt Suggestions

As you type in the chat input, Vibe analyzes your prompt and displays a quality indicator.

### Quality Indicator

| Color | Score | Meaning |
|-------|-------|---------|
| 🟢 Green | 75-100 | Well-structured prompt |
| 🟡 Yellow | 50-74 | Could be improved |
| 🔴 Red | 0-49 | Vague or missing context |

### What Gets Analyzed

The system evaluates:
- **Specificity** — How precise is the request?
- **Context** — Is sufficient background provided?
- **Structure** — Is the prompt well-organized?
- **Actionable** — Can the agent act without guessing?

---

## Slash-Command Palette & Bundled Skills

Type `/` at the start of the Orchestrator prompt box to open the live **Slash-Command Palette** (`SlashCommandPalette.tsx`), which expands identically across all engines and the CLI via `slash-expander.ts` (ordinary Unix file paths such as `/etc/hosts` are never treated as slash commands):

| Group | Commands |
|-------|----------|
| **SpecKit** | `/speckit.constitution`, `/speckit.specify`, `/speckit.clarify`, `/speckit.plan`, `/speckit.tasks`, `/speckit.implement` |
| **ICM Architect** | `/icm-architect`, `/icm.build`, `/icm.restructure`, `/icm.walk-test`, `/icm.check-links`, `/icm.viz`, `/icm.index`, `/icm.check-quotes` |
| **Engineering Workflows** | `/vplan`, `/grilling`, `/grill-with-docs`, `/domain-modeling`, `/codebase-design`, `/improve-codebase-architecture`, `/feedback-triage`, `/handoff`, `/show-me`, `/upstream-pr`, `/wait-what`, `/review`, `/simplify`, `/land`, `/rebase`, `/releasenotes` |

Bundled workflow skills live in `resources/skills/` and load companion templates/references on demand via the workspace-bound `read_skill_resource` tool.

---

## Quick Templates

Click **📋 Templates** next to the send button to access pre-built prompt templates.

### Available Templates

#### Generate Function

```
Write a [language] function that [does X].
Include error handling, input validation, and unit tests.
Follow [project] coding style.
```

**Best for:** Writing new functions with proper structure.

#### Debug Error

```
I'm getting this error:
```
[paste error]
```

In [file:line].
I've tried [things you tried].
The expected behavior is [what should happen].
Help me debug this.
```

**Best for:** Troubleshooting errors with full context.

#### Code Review

```
Review the following code for:
1. Bugs and edge cases
2. Security vulnerabilities
3. Performance issues
4. Code style and readability

```
[paste code]
```
```

**Best for:** Getting comprehensive code feedback.

#### Refactor

```
Refactor [file/function] to [goal].
Constraints:
- Keep the same public API
- Follow [patterns]
- Add tests for changed behavior
```

**Best for:** Improving existing code safely.

#### Explain Code

```
Explain what this code does, step by step:

```
[paste code]
```

Focus on the algorithm/approach, not syntax.
```

**Best for:** Understanding unfamiliar code.

#### Plan Implementation

```
I need to implement [feature].
Current codebase uses [technologies/patterns].
Plan the implementation with:
1. File changes needed
2. Data flow
3. Edge cases
4. Testing strategy
```

**Best for:** Architecting new features.

---

## Prompt Feedback Panel

Beyond the inline indicator, the **✍️ Feedback** tab in the Agent panel provides full analysis via three sub-tabs:

- **Analyze** — select a target framework, paste a prompt, and click **Analyze Prompt** to see a quality-score breakdown (specificity, context, structure, actionable) and an optimized rewrite.
- **Guide** — generate and download a prompt-optimization guide (markdown) for a chosen framework.
- **History** — revisit previously analyzed prompts.

Backed by `src/main/orchestrator/prompt-feedback-engine.ts` and the `orchestrator:prompt-feedback-guide` IPC handler.

## Session Quality Score

A badge near the chat input shows aggregate prompt quality.

| Badge | Meaning |
|-------|---------|
| `↑ 82` | Improving trend |
| `→ 75` | Stable quality |
| `↓ 60` | Declining trend |

Calculated from prompt history (minimum 3 prompts).

---

## Framework-Specific Tips

### Orchestrator

```
Tips:
- Use <task_list> XML blocks for multi-step tasks
- Include @file to inject current file context
- Specify agent (sisyphus, atlas, junior) for specialized behavior
- Break complex tasks into 3-7 atomic steps

Common Mistakes:
- Vague requests without success criteria
- Not providing file context
- Trying to do too much in one prompt
```

### ClaudeCode

```
Tips:
- Reference files by relative path
- Use --approval-mode for workflow control
- Include CLAUDE.md for persistent instructions
- Describe patterns for multi-file changes

Common Mistakes:
- Overly verbose prompts
- Not specifying expected outcomes
- Ignoring existing conventions
```

### QwenCode (Local Models)

```
Tips:
- Keep prompts under 2000 characters for 7B models
- Use structured formats (lists, tables)
- Be explicit about output format
- Include all context in single prompt (limited memory)

Common Mistakes:
- Assuming conversation memory
- Complex multi-turn reasoning
- Too much context for model size
```

---

## Writing Effective Prompts

### The SPEC Framework

| Letter | Meaning | Question |
|--------|---------|----------|
| **S** | Specific | What exactly do you want? |
| **P** | Purpose | Why do you need this? |
| **E** | Examples | Can you show what you expect? |
| **C** | Constraints | What limitations apply? |

### Good vs Bad Prompts

**❌ Bad:**
```
Fix this code
```

**✅ Good:**
```
Fix the TypeError on line 42 in src/auth/login.ts where we access
user.name but user is null. Add null checking and return a 401
response if the user doesn't exist.
```

**❌ Bad:**
```
Write a function
```

**✅ Good:**
```
Write a TypeScript function called `validateEmail` that:
- Takes a string email parameter
- Returns boolean for validity
- Uses RFC 5322 compliant regex
- Includes unit tests
- Follows our existing validation patterns in src/utils/
```

### Complex Task Pattern

```
I need to implement [feature].

## Context
- File: [where changes go]
- Tech stack: [languages/frameworks]
- Existing patterns: [what to follow]

## Requirements
1. [Specific requirement]
2. [Specific requirement]
3. [Specific requirement]

## Constraints
- [Limitation]
- [Must follow]

## Acceptance Criteria
- [ ] [Testable criterion]
- [ ] [Testable criterion]
```

---

## Common Weaknesses & Fixes

| Weakness | Example | Fix |
|----------|---------|-----|
| Vague action | "Fix this" | "Fix TypeError in auth.ts:42" |
| Missing context | "Why doesn't this work?" | "Getting error X after trying Y" |
| No outcome | "Change the code" | "Change X so Y happens" |
| Too broad | "Improve security" | "Add input validation to these endpoints" |

---

## See Also

- [Agent System](Agent-System.md) — Understanding agents
- [Getting Started](Getting-Started.md) — Initial setup

---

*Last updated: December 2026*
