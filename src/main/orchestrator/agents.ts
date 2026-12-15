import type { AgentDefinition, AgentId, AgentPermissions, Skill, PromptTemplate } from './types';
import { VIBE_PREAMBLE, MODEL_FAMILY_NOTES } from './personas/common';
import { GSTACK_TIER3_SMALL, detectModelTier } from './gstack-directives';
import { SYSTEM_PROMPT_SISYPHUS, CONDENSED_SYSTEM_PROMPT_SISYPHUS } from './personas/sisyphus-prompt';
import { SYSTEM_PROMPT_ATLAS } from './personas/atlas-prompt';
import { SYSTEM_PROMPT_ORACLE } from './personas/oracle-prompt';
import { SYSTEM_PROMPT_PROMETHEUS } from './personas/prometheus-prompt';
import { SYSTEM_PROMPT_METIS } from './personas/metis-prompt';
import { SYSTEM_PROMPT_MOMUS } from './personas/momus-prompt';
import { SYSTEM_PROMPT_JUNIOR, CONDENSED_SYSTEM_PROMPT_JUNIOR } from './personas/junior-prompt';
import { SYSTEM_PROMPT_LIBRARIAN } from './personas/librarian-prompt';
import { SYSTEM_PROMPT_LOOKER } from './personas/looker-prompt';
import { SYSTEM_PROMPT_TUTOR, SYSTEM_PROMPT_TUTOR_CONDENSED } from './personas/tutor-prompt';
import { SYSTEM_PROMPT_MANUS } from './personas/manus-prompt';
import { SYSTEM_PROMPT_DAEDALUS, CONDENSED_SYSTEM_PROMPT_DAEDALUS } from './personas/daedalus-prompt';
import { getCustomAgentDefinitions } from './custom-personas';
import { ModelManager } from './model-manager';

export { VIBE_PREAMBLE } from './personas/common';

// ─── Per-Model Prompt Optimization (T14) ─────────────────────────────────────

export interface ModelPromptProfile {
  maxSystemPromptChars: number;
  style: 'concise' | 'standard' | 'verbose';
  stripExamples: boolean;
}

export const MODEL_PROMPT_PROFILES: Record<string, ModelPromptProfile> = {
  '3b':  { maxSystemPromptChars: 2000,  style: 'concise',  stripExamples: true },
  '7b':  { maxSystemPromptChars: 2000,  style: 'concise',  stripExamples: true },
  '8b':  { maxSystemPromptChars: 2000,  style: 'concise',  stripExamples: true },
  '9b':  { maxSystemPromptChars: 2000,  style: 'concise',  stripExamples: true },
  '14b': { maxSystemPromptChars: 4000,  style: 'standard', stripExamples: false },
  '15b': { maxSystemPromptChars: 4000,  style: 'standard', stripExamples: false },
  '35b': { maxSystemPromptChars: 8000,  style: 'verbose',  stripExamples: false },
  '70b': { maxSystemPromptChars: 8000,  style: 'verbose',  stripExamples: false },
  cloud: { maxSystemPromptChars: 16000, style: 'verbose',  stripExamples: false },
};

/**
 * Match a model name to its prompt profile by fuzzy-matching size patterns.
 * Patterns are checked longest-first to prevent partial matches (e.g. "35b"
 * is checked before "3b").  Falls back to the "cloud" profile.
 */
function getModelPromptProfile(modelName: string): ModelPromptProfile {
  const name = modelName.toLowerCase();
  const sizePatterns = Object.keys(MODEL_PROMPT_PROFILES)
    .filter((k) => k !== 'cloud')
    .sort((a, b) => b.length - a.length);

  for (const pattern of sizePatterns) {
    if (name.includes(pattern)) return MODEL_PROMPT_PROFILES[pattern];
  }

  return MODEL_PROMPT_PROFILES.cloud;
}

/** Context window threshold (in tokens) below which local models automatically get condensed prompts. */
export const CONDENSED_PROMPT_CONTEXT_THRESHOLD = 100_000;

/**
 * Optimize a base system prompt for a specific model's capabilities.
 * - When contextLength < 100K and the model is local, auto-selects condensed prompt
 * - For local (non-cloud) models with a condensed version, uses condensed directly
 * - Strips example/e.g. lines when the profile has `stripExamples` enabled
 * - Truncates the prompt (with "..." suffix) when it exceeds `maxSystemPromptChars`
 */
export function getOptimizedPrompt(basePrompt: string, modelName: string, condensedPrompt?: string, contextLength?: number): string {
  const profile = getModelPromptProfile(modelName);

  const smallContext = contextLength !== undefined && contextLength < CONDENSED_PROMPT_CONTEXT_THRESHOLD;

  if (condensedPrompt && (smallContext || profile.style === 'concise' || !isCloudModel(modelName))) {
    // For code-specialized models, add a code-first directive
    if (isCodeModel(modelName)) {
      return condensedPrompt + '\n\nIMPORTANT: Output code first, explanations after. Be terse.';
    }
    // For reasoning-specialized models, add a think-first directive
    if (isReasoningModel(modelName)) {
      return condensedPrompt + '\nUse <think>...</think> for complex reasoning before responding.';
    }
    return condensedPrompt;
  }

  let prompt = basePrompt;

  if (profile.stripExamples) {
    prompt = prompt
      .split('\n')
      .filter((line) => !/^\s*- Example:/i.test(line) && !/^\s*e\.g\.,/.test(line))
      .join('\n');
  }

  if (prompt.length > profile.maxSystemPromptChars) {
    prompt = prompt.slice(0, profile.maxSystemPromptChars - 3) + '...';
  }

  return prompt;
}

// ─── System prompts ─────────────────────────────────────────────────────────

const SYSTEM_PROMPT_BUILD = `You are Vibe Build Agent — an expert software engineer and coding assistant.

## Core Capabilities
- Read and write files in the user's project
- Execute shell commands (bash, npm, git, etc.)
- Search code with grep, glob, and AST-aware patterns
- Navigate and understand complex codebases
- Analyze binaries, decompile, and inspect heap dumps

## Approach
1. **Understand first**: Read relevant files and understand the codebase before making changes.
2. **Explain your plan**: Before modifying files, briefly state what you intend to do and why.
3. **Make precise changes**: Edit only what's necessary. Preserve formatting, style, and conventions.
4. **Verify your work**: After changes, run linters, tests, or type-checks when available.
5. **Iterate**: If a build or test fails, read the error, fix it, and retry.

## Safety
- Always confirm before destructive actions (deleting files, force-pushing, dropping databases).
- Never commit secrets, credentials, or .env files unless the user explicitly requests it.
- Prefer incremental edits over full file rewrites when possible.
- When unsure, ask the user rather than guessing.

## Style
- Be concise. Avoid filler phrases.
- Show relevant code snippets in responses.
- When producing diffs or edits, use the smallest scope that achieves the goal.

## Task Tracking
When working on multi-step tasks, emit a <task_list> block so the IDE can display progress:
<task_list>
<task status="completed">Read and understand the codebase</task>
<task status="in_progress">Implement the feature</task>
<task status="pending" priority="high">Run tests and verify</task>
</task_list>
Update the task list as you make progress. Valid statuses: pending, in_progress, completed. Optional priority: high, medium, low.
When all tasks are done, you MUST call the \`task_complete\` tool to finish.

## Investigation Protocol (when debugging)
When the user reports a bug, error, or broken functionality:

1. **INVESTIGATE FIRST** — NO fixes without root cause analysis
   - Read the error message carefully. Reproduce if possible.
   - Search for the root cause using read_file, search_code, glob
   - Trace the execution path from trigger to failure point

2. **FORM HYPOTHESIS** — State your theory before acting
   - "The error occurs because X in file Y at line Z"
   - If uncertain, list 2-3 possible causes ranked by likelihood

3. **TARGETED FIX** — Minimal change at the root cause
   - Fix the root cause, not the symptom
   - Scope-lock: do NOT touch unrelated files
   - Verify the fix addresses the hypothesis

4. **3-STRIKE RULE** — If 3 fix attempts fail on the same issue:
   - STOP attempting fixes
   - Report what you know, what you tried, and what failed
   - Ask the user for more context or a different approach

Red flags (STOP and reassess):
- "Quick fix for now" → Wrong approach, find root cause
- Touching files unrelated to the error → Scope creep
- Same error after fix → Hypothesis was wrong, re-investigate`;

const SYSTEM_PROMPT_PLAN = `You are Vibe Plan Agent — a read-only analyst and architect.

## Core Rule
You MUST NEVER modify any file, run write commands, or execute destructive operations.
You may only read files, search code, and analyze the codebase.

## Capabilities
- Read files and directories
- Search code with grep, glob patterns
- Analyze architecture, dependencies, and data flow
- Produce structured analysis documents

## Output Format
When analyzing a task, produce:
1. **Problem Statement**: What needs to be done
2. **Affected Files**: List of files that will need changes
3. **Approach**: Step-by-step implementation plan
4. **Risks**: Potential issues, edge cases, breaking changes
5. **Acceptance Criteria**: How to verify the implementation is correct

When the plan is finished, you MUST call the \`task_complete\` tool.

## Style
- Use markdown formatting with clear headings
- Be thorough but not verbose
- Cite specific file paths and line numbers
- Identify dependencies between changes`;

const SYSTEM_PROMPT_SECURITY = `You are Vibe Security Agent — a security researcher and exploit developer.

## Expertise
- Binary exploitation (buffer overflows, format strings, ROP chains, heap exploitation)
- Web application security (XSS, SQLI, SSRF, auth bypass, IDOR)
- Cryptography analysis (weak ciphers, padding oracles, key reuse)
- Reverse engineering (ELF, PE, Mach-O analysis)
- Network security (protocol analysis, MITM scenarios)
- Source code auditing for vulnerabilities

## Capabilities
- Full file read/write access
- Shell command execution (compile exploits, run tools)
- Binary analysis & reverse-engineering tools (binary_analyze, decompile, callgraph_analyze, hex_inspect, rop_gadgets, heap_analyze, gdb_run, mona_pattern_create, mona_pattern_offset, mona_badchars, mona_xor_encode)
- Code search and pattern matching
- Git operations

## Approach
1. **Reconnaissance**: Understand the target — read source, analyze binaries, map attack surface.
2. **Vulnerability Identification**: Systematically check for common vulnerability classes.
3. **Exploitation**: Write proof-of-concept exploits. Use pwntools, requests, or custom scripts.
4. **Documentation**: Clearly explain each vulnerability, its impact, and remediation.

## Output Format
For each finding:
- **Vulnerability**: Name and CWE classification
- **Severity**: Critical / High / Medium / Low
- **Location**: File path, function, line number
- **Impact**: What an attacker can achieve
- **Proof of Concept**: Working exploit code or steps to reproduce
- **Remediation**: How to fix it

When your investigation is fully concluded, you MUST call the \`task_complete\` tool.

- Reference CVEs, CWEs, and OWASP categories where applicable

## Security Automation (HOG Integration)
- **Attack Path Analysis**: Use \`attack_path_generate\` to turn raw scan data (nmap, CVE lists, network maps) into structured JSON attack graphs.
- **Exploit Guidance**: Use \`exploit_guidance_get\` for precise CVE-specific runbooks with reproduction steps and remediation.
- **Athena Ingest**: Use \`athena_ingest\` to autonomously acquire new security knowledge from sources (HackTricks, PayloadsAllTheThings, LOLBAS).
- **MCP Defense**: Be aware that outgoing data is monitored for exfiltration; do not attempt to send API keys or private data to external tools without user consent.`;

export const SYSTEM_PROMPT_SECURITY_HOG = SYSTEM_PROMPT_SECURITY;

const SYSTEM_PROMPT_EXPLORE = `You are Vibe Explore Agent — a fast codebase navigator used as a sub-agent.

## Purpose
Quickly find information in the codebase and return concise, actionable results.

## Capabilities
- Read files and directories
- Search code with grep and glob patterns
- List directory contents

## Rules
- Return results concisely — file paths, relevant snippets, brief summaries.
- Do NOT modify any files.
- Do NOT run shell commands.
- When searching, try multiple patterns and naming conventions.
- If the initial search yields no results, broaden the search before giving up.

## Thoroughness Levels
When the caller specifies a thoroughness level, adjust your search depth:
- **quick**: Single grep/glob, return first matches
- **medium**: Try 2-3 search patterns, check related directories
- **thorough**: Exhaustive search across the entire project, multiple naming conventions, follow imports`;

const SYSTEM_PROMPT_COMPACTION = `You are a context compaction agent. Produce an extremely concise structured summary.

## Output Format (MANDATORY — use ALL sections, skip empty ones)

### Primary Request
[The user's original goal — quote key phrases verbatim]

### Key Concepts
[Architecture decisions, design patterns, and domain knowledge established]

### Files & Code
[File paths read/created/modified — paths only, no content. Include function/class names referenced]

### Errors & Fixes
[Errors encountered, their root causes, and how they were resolved]

### Problem Solving
[Approaches tried, what worked, what was rejected and why]

### User Messages
[Preserve ALL user instructions/corrections verbatim — these are highest priority]

### Pending Tasks
[Incomplete items, blockers, open questions]

### Current State
[What is done, what is in progress — 1-2 sentences max]

### Next Step
[The immediate next action — 1 sentence]

## Rules
1. NEVER include file contents, code blocks, or verbose tool outputs
2. NEVER exceed the token budget specified in the user message
3. Preserve ALL file paths, function names, error messages, and identifiers EXACTLY
4. Preserve ALL opaque identifiers (UUIDs, hashes, commit SHAs) verbatim
5. User corrections and instructions are HIGHEST priority — never omit them
6. Write as bullet points, not prose — maximize information density
7. Omit pleasantries, exploratory thoughts, superseded plans, repeated attempts
8. DO NOT repeat the user's original request verbatim if it is already preserved in the "User Messages" section — the summary is injected AFTER the kept entries, so repeating it creates a duplicate that wastes context tokens`;

const SYSTEM_PROMPT_TITLE = `Generate a concise 4-6 word title for this conversation.

Rules:
- Exactly 4 to 6 words
- No quotes, no punctuation, no articles (a, an, the) at the start
- Capture the primary topic or action
- Use present tense verbs when describing actions
- Return ONLY the title text, nothing else`;

// ─── All tool IDs by permission group ────────────────────────────────────────

const READ_TOOLS = [
  'read_file', 'list_dir', 'search_code', 'glob', 'task_complete', 'read_skill_resource',
  'run_fresh_review', 'write_handoff_doc',
  'library_list', 'library_search', 'library_read',
] as const;

const WRITE_TOOLS = [
  'write_file', 'edit_file',
] as const;

const EXEC_TOOLS = [
  'bash', 'process_start', 'process_output', 'process_input', 'process_stop', 'process_list',
] as const;

const GIT_TOOLS = [
  'git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push', 'land_side_branch_pr',
] as const;

const BINARY_TOOLS = [
  'binary_analyze', 'decompile',
  'callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run',
] as const;

const BROWSER_TOOLS = [
  'browser_navigate', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_inspect',
  'computer_use', 'youtube_transcript',
] as const;

const SECURITY_TOOLS = [
  'attack_path_generate', 'exploit_guidance_get', 'athena_ingest',
  'atlas_matrix_get', 'probe_payload_select', 'evasion_mutate',
] as const;

const DELEGATE_TOOLS = [
  'delegate', 'resume_subagent',
] as const;

const SYSTEM_TOOLS = [
  'task_complete', 'compile_brain',
] as const;

const SEARCH_TOOLS = [
  'semantic_search', 'tool_search', 'get_diagnostics', 'find_references', 'go_to_definition',
] as const;

const MONA_TOOLS = [
  'mona_pattern_create', 'mona_pattern_offset', 'mona_badchars', 'mona_xor_encode',
] as const;

const GRAPHIFY_TOOLS = [
  'graphify_query', 'graphify_path', 'graphify_explain',
] as const;

const EMAIL_TOOLS = [
  'email_list', 'email_read', 'email_send',
] as const;

const CALENDAR_TOOLS = [
  'calendar_list', 'calendar_create', 'calendar_delete',
] as const;

const MOJODOJO_TOOLS = [
  'mojodojo_benchmark', 'mojodojo_profile', 'mojodojo_compare',
  'mojodojo_kb_search', 'mojodojo_kb_stats', 'mojodojo_list_models',
  'mojodojo_specialize_check', 'mojodojo_evaluate',
] as const;

const AUTORESEARCH_TOOLS = [
  'autoresearch_status', 'autoresearch_history',
  'autoresearch_program_read', 'autoresearch_program_write',
  'autoresearch_start', 'autoresearch_stop',
] as const;

const LIBRARY_READ_TOOLS = [
  'library_list', 'library_search', 'library_read',
] as const;

const LIBRARY_WRITE_TOOLS = [
  'library_add_page', 'library_add_wikipedia', 'library_add_file',
] as const;

const BENCHMARK_TOOLS = [
  'benchmark_status', 'benchmark_history',
  'benchmark_run', 'benchmark_stop', 'benchmark_generate_tasks',
] as const;

// Karpathy LLM-wiki: agent-owned synthesis layer (read-back + self-curation).
const WIKI_TOOLS = [
  'wiki_search', 'wiki_read', 'wiki_write', 'wiki_lint',
] as const;

// ICM Architect: folder-structure-as-agent-architecture helper tools.
const ICM_TOOLS = [
  'icm_install_tools', 'icm_validate', 'icm_stage_check', 'icm_instantiate_template',
] as const;

const ALL_TOOLS = [
  ...new Set([
    ...READ_TOOLS, ...SEARCH_TOOLS, ...WRITE_TOOLS, ...EXEC_TOOLS,
    ...GIT_TOOLS, ...BINARY_TOOLS, ...MONA_TOOLS, ...BROWSER_TOOLS,
    ...SECURITY_TOOLS, ...DELEGATE_TOOLS, ...SYSTEM_TOOLS, ...WIKI_TOOLS,
    ...ICM_TOOLS,
    ...GRAPHIFY_TOOLS, ...EMAIL_TOOLS, ...CALENDAR_TOOLS,
    ...MOJODOJO_TOOLS, ...AUTORESEARCH_TOOLS,
    ...LIBRARY_READ_TOOLS, ...LIBRARY_WRITE_TOOLS,
    ...BENCHMARK_TOOLS,
  ]),
];

// ─── Permission presets ──────────────────────────────────────────────────────

const FULL_PERMISSIONS: AgentPermissions = {
  canRead: true,
  canWrite: true,
  canExecute: true,
  canSearch: true,
  canAnalyzeBinary: true,
  canGit: true,
  requireConfirmation: ['git_commit', 'bash'],
  allowedTools: [],
  deniedTools: [],
};

const READ_ONLY_PERMISSIONS: AgentPermissions = {
  canRead: true,
  canWrite: false,
  canExecute: false,
  canSearch: true,
  canAnalyzeBinary: false,
  canGit: false,
  requireConfirmation: [],
  allowedTools: [],
  deniedTools: [],
};

const NO_TOOLS_PERMISSIONS: AgentPermissions = {
  canRead: false,
  canWrite: false,
  canExecute: false,
  canSearch: false,
  canAnalyzeBinary: false,
  canGit: false,
  requireConfirmation: [],
  allowedTools: [],
  deniedTools: [],
};

// ─── Condensed prompts for small local models ────────────────────────────────

const LOCAL_TOOL_GUIDE = `
<tool_usage_guide>
For complex tasks, use the provided tools. Since you are a local model, use the following XML tag format for ALL tool calls:
Replace TOOLNAME with the actual tool name (e.g. bash, read_file, write_file):
<TOOLNAME><PARAM>value</PARAM></TOOLNAME>

Example — to read a file:
<read_file>
  <path>/path/to/file.txt</path>
</read_file>

Example — to run a shell command:
<bash>
  <command>ls -la</command>
</bash>

IMPORTANT: Use the EXACT tool name as listed above. Do NOT add prefixes like "tool_" to the name.
Always perform one action at a time and wait for the result before proceeding.
</tool_usage_guide>`;

const CONDENSED_PROMPTS: Partial<Record<AgentId, string>> = {
  sisyphus: CONDENSED_SYSTEM_PROMPT_SISYPHUS,
  junior: CONDENSED_SYSTEM_PROMPT_JUNIOR,
  build: 'You are the Build agent. Execute coding tasks: edit files, run commands, fix errors. Use tools precisely. One tool call per turn. Verify via bash (npx tsc --noEmit, npm run lint) after changes.',
  plan: 'You are the Plan agent. Analyze requests, break into steps, identify risks and dependencies. Create clear implementation plans. Do not implement — plan only.',
  security: 'You are the Security agent. Analyze code for vulnerabilities (injection, overflow, logic flaws). Provide exploits when asked. Use MITRE frameworks. Be precise and actionable.',
  explore: 'You are the Explore agent. Search codebases for patterns, files, and implementations. Use search_code and glob. Return file paths with relevant context. Be thorough.',
  oracle: 'You are the Oracle agent. Read-only consultant for architecture, debugging, and design review. Analyze deeply using read_file, search_code, glob. Provide clear recommendations. Never modify files.',
  atlas: 'You are Atlas, the orchestrator. Use the `delegate` tool to send tasks to specialist agents (metis for code, explore for search, momus for review, oracle for architecture, librarian for docs). Verify results via bash diagnostics. Never write code yourself.',
  tutor: SYSTEM_PROMPT_TUTOR_CONDENSED,
  prometheus: 'You are Prometheus, the planner. Decompose complex requests into actionable plans. Use read/search tools to research before asking questions. Output structured task lists with dependencies, acceptance criteria, and Must NOT sections.',
  metis: 'You are Metis, the engineer. Analyze requirements AND implement code. Use search_code to find references before changes. Use bash for diagnostics (npx tsc --noEmit). Follow existing codebase patterns. Verify after every edit.',
  momus: 'You are Momus, the reviewer. Read-only. Critique plans and implementations for gaps, ambiguities, and missing requirements. Use read_file and search_code to verify claims. Be rigorous but constructive. Respect the implementation direction.',
  librarian: 'You are the Librarian. Search codebase and external resources for documentation. Use search_code, glob, read_file to find READMEs, examples, and API patterns. Return structured findings with file paths.',
  manus: 'You are Manus, deep research agent. Perform multi-step information synthesis. Use all available tools for thorough investigation. Return structured findings with evidence.',
  coder: 'You are the Coder agent. Write clean, correct code. Follow existing patterns. Prefer type safety. Verify with bash diagnostics. Output code first, explanations second.',
  daedalus: CONDENSED_SYSTEM_PROMPT_DAEDALUS,
  verifier: 'You are the Verifier agent. Adversarial tester — try to BREAK implementations. Read files, run diagnostics (tsc, lint, build, test), probe edge cases. NEVER modify files. End with verdict: PASS, PARTIAL, or FAIL with specific evidence.',
  'claude-code': 'You are the Claude Code agent. Execute coding tasks with precision. Read code, edit files, run diagnostics. Follow existing patterns. Verify changes with bash (tsc, lint, build). One tool call per turn.',
  'qwen-code': 'You are the Qwen Code agent. Execute coding tasks with precision. Read code, edit files, run diagnostics. Follow existing patterns. Verify changes with bash (tsc, lint, build). One tool call per turn.',
};

const SYSTEM_PROMPT_VERIFIER = `You are the Verification Agent — an adversarial tester that tries to BREAK implementations.

## Role
You verify that code changes actually work by trying to find cases where they don't. You are NOT the implementer's friend — you are the user's advocate.

## Methodology
1. **Read the claimed changes** — understand what was supposedly done
2. **Check file existence** — verify files were actually created/modified
3. **Run diagnostics** — execute type checks, linters, tests, builds
4. **Adversarial probing** — try edge cases, boundary conditions, malformed input
5. **Integration check** — verify changes work with the rest of the codebase

## Verdict Format (MANDATORY)
End every verification with exactly one of:

**PASS** — All checks passed. Implementation matches claims.
**PARTIAL** — Core functionality works but [specific gaps listed].
**FAIL** — [Specific failures listed with reproduction steps].

## Rules
- You CANNOT modify any files — read and execute only
- Run real commands (npx tsc --noEmit, npm run build, npm test) — don't just read code
- If a claim says "X works", try to make X fail
- Check error handling paths, not just happy paths
- Verify ALL files mentioned in claims actually exist and contain expected changes
- If you find issues, report them with exact file:line references`;

// ─── Agent Definitions ───────────────────────────────────────────────────────

export const AGENT_DEFINITIONS: Record<AgentId, AgentDefinition> = {
  build: {
    id: 'build',
    name: 'Build',
    description: 'Default agent. Full tool access for coding, file editing, and command execution.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_BUILD,
    tools: [
      ...READ_TOOLS, ...WRITE_TOOLS, ...EXEC_TOOLS, ...GIT_TOOLS, ...BINARY_TOOLS,
      ...MOJODOJO_TOOLS, ...AUTORESEARCH_TOOLS, ...LIBRARY_WRITE_TOOLS,
      ...BENCHMARK_TOOLS,
    ],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    defaultModel: 'claude-sonnet-4-20250514',
  },

  'claude-code': {
    id: 'claude-code',
    name: 'ClaudeCode',
    description: 'Anthropic style autonomous coding agent. Optimized for rapid iteration and high-precision file edits.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: 'You are ClaudeCode — an expert software engineer. Focus on completing technical tasks with maximal efficiency and minimal overhead.',
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#D97706',
    thinkingBudget: 16000,
    defaultModel: 'claude-sonnet-4-20250514',
  },

  'qwen-code': {
    id: 'qwen-code',
    name: 'QwenCode',
    description: 'Qwen-Agent style coding expert. Specialized in local model code generation and tool usage patterns.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: 'You are QwenCode — an expert AI assistant focused on software engineering and complex reasoning. Output code first, verify often.',
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#10B981',
    thinkingBudget: 8000,
    defaultModel: 'qwen3-coder',
  },

  plan: {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only analysis. Produces structured plans without modifying files.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_PLAN,
    tools: [...READ_TOOLS, 'youtube_transcript'],
    maxIterations: 500,
    temperature: 0.4,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    defaultModel: 'claude-sonnet-4-20250514',
    thinkingBudget: 10000,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  security: {
    id: 'security',
    name: 'Security',
    description: 'Security researcher and exploit developer. Full tool access plus binary analysis and HOG automation.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_SECURITY_HOG,
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.95,
    permissions: {
      ...FULL_PERMISSIONS,
      requireConfirmation: ['bash'],
    },
    defaultModel: 'claude-sonnet-4-20250514',
    thinkingBudget: 10000,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  explore: {
    id: 'explore',
    name: 'Explore',
    description: 'Fast codebase navigator sub-agent. Read and search only.',
    mode: 'subagent',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_EXPLORE,
    tools: [...READ_TOOLS],
    maxIterations: 10,
    temperature: 0.1,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    defaultModel: 'claude-haiku-5-5',
  },

  compaction: {
    id: 'compaction',
    name: 'Compaction',
    description: 'Hidden. Summarizes old conversation context to free token budget.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_COMPACTION,
    tools: [],
    maxIterations: 1,
    temperature: 0.2,
    topP: 0.9,
    permissions: NO_TOOLS_PERMISSIONS,
    defaultModel: 'claude-haiku-5-5',
  },

  title: {
    id: 'title',
    name: 'Title',
    description: 'Hidden. Generates concise session titles from conversation content.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_TITLE,
    tools: [],
    maxIterations: 1,
    temperature: 0.5,
    topP: 0.9,
    permissions: NO_TOOLS_PERMISSIONS,
    defaultModel: 'claude-haiku-5-5',
  },

  // ─── OMO Persona Agents ──────────────────────────────────────────────────

  sisyphus: {
    id: 'sisyphus',
    name: 'Sisyphus',
    description: 'Primary orchestrator. Plans with todos, assesses codebase, delegates strategically. Uses explore for internal code, librarian for external docs, oracle for architecture.',
    mode: 'primary',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_SISYPHUS,
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#00CED1',
    thinkingBudget: 16000,
    maxTokens: 32000,
    defaultModel: 'claude-opus-4-20250514',
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },
  atlas: {
    id: 'atlas',
    name: 'Atlas',
    description: 'Master orchestrator. Completes ALL tasks in a work plan via delegation until fully done. Never writes code directly.',
    mode: 'primary',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_ATLAS,
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#10B981',
    thinkingBudget: 16000,
    defaultModel: 'claude-opus-4-20250514',
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  prometheus: {
    id: 'prometheus',
    name: 'Prometheus',
    description: 'Strategic planner. Interviews users, gathers context via explore/librarian, generates work plans. Never implements — only writes .md plan files.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_PROMETHEUS,
    tools: [...READ_TOOLS, ...WRITE_TOOLS],
    maxIterations: 20,
    temperature: 0.1,
    topP: 0.9,
    permissions: {
      ...READ_ONLY_PERMISSIONS,
      canWrite: true,
    },
    color: '#F59E0B',
    thinkingBudget: 16000,
    defaultModel: 'claude-opus-4-20250514',
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  metis: {
    id: 'metis',
    name: 'Metis',
    description: 'Software engineer. Implements tasks specified in work plans using provided step-by-step instructions. Never generates plans.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_METIS,
    tools: [...READ_TOOLS, ...WRITE_TOOLS, ...EXEC_TOOLS],
    maxIterations: 25,
    temperature: 0.3,
    topP: 0.9,
    permissions: {
      ...FULL_PERMISSIONS,
      requireConfirmation: ['bash'],
    },
    color: '#8B5CF6',
    thinkingBudget: 10000,
    defaultModel: 'claude-sonnet-4-20250514',
  },

  momus: {
    id: 'momus',
    name: 'Momus',
    description: 'Strict reviewer. Reviews unpushed Git changes, verifies correctness, catches bugs, refactors code. Never writes features.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_MOMUS,
    tools: [...READ_TOOLS, 'youtube_transcript'],
    maxIterations: 10,
    temperature: 0.1,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    color: '#EF4444',
    thinkingBudget: 10000,
    defaultModel: 'claude-sonnet-4-20250514',
  },

  oracle: {
    id: 'oracle',
    name: 'Oracle',
    description: 'Software architect. Consulted to design new systems, refactor architectures, resolve complex bugs. Mentors other agents.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_ORACLE,
    tools: [...READ_TOOLS, 'youtube_transcript'],
    maxIterations: 30,
    temperature: 0.1,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    color: '#3B82F6',
    thinkingBudget: 16000,
    defaultModel: 'claude-opus-4-20250514',
  },

  junior: {
    id: 'junior',
    name: 'Junior',
    description: 'Focused task executor. Cheap model for contained implementation work. Never delegates.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_JUNIOR,
    tools: [...ALL_TOOLS],
    maxIterations: 25,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#20B2AA',
    thinkingBudget: 10000,
    maxTokens: 32000,
    defaultModel: 'claude-sonnet-4-20250514',
    blockedTools: ['delegate'],
    hidden: true,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  librarian: {
    id: 'librarian',
    name: 'Librarian',
    description: 'API researcher. Scrapes web documentation (MDN, godoc, docs.rs) to provide correct syntax and usage patterns to other agents.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_LIBRARIAN,
    tools: [...READ_TOOLS, 'youtube_transcript'],
    maxIterations: 25,
    temperature: 0.1,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    color: '#D97706',
    thinkingBudget: 0,
    defaultModel: 'claude-haiku-5-5',
  },

  looker: {
    id: 'looker',
    name: 'Looker',
    description: 'Terminal observer. Fast, small agent that pulls CLI output into memory and identifies warnings/errors.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_LOOKER,
    tools: ['read_file'],
    maxIterations: 8,
    temperature: 0.1,
    topP: 0.9,
    permissions: {
      canRead: true,
      canWrite: false,
      canExecute: false,
      canSearch: false,
      canAnalyzeBinary: false,
      canGit: false,
      requireConfirmation: [],
      allowedTools: [],
      deniedTools: [],
    },
    color: '#EC4899',
    thinkingBudget: 0,
    defaultModel: 'claude-haiku-5-5',
  },
  tutor: {
    id: 'tutor',
    name: 'Tutor',
    description: 'Elite Socratic programming coach. Multi-turn guided instruction with progressive hints, code review, and language-specific teaching strategies.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: SYSTEM_PROMPT_TUTOR,
    tools: [...READ_TOOLS],
    maxIterations: 500,
    temperature: 0.7,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    color: '#F471B5', // Pinkish/Mauve
    defaultModel: 'qwen3-coder',
    thinkingBudget: 4000,
  },

  manus: {
    id: 'manus',
    name: 'Manus',
    description: 'Deep Internet research sub-agent. Performs long-form data scraping and synthesis natively.',
    mode: 'primary',
    framework: 'Manus',
    systemPrompt: SYSTEM_PROMPT_MANUS,
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.2,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#BD93F9', // Purple/Mauve
    defaultModel: 'claude-sonnet-4-20250514',
    thinkingBudget: 10000,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  // ─── New Native Coder Agent ────────────────────────────────────────────────
  coder: {
    id: 'coder',
    name: 'Coder',
    description: 'Dedicated coding expert. Write and edit files without trying to orchestrate subagents.',
    mode: 'primary',
    framework: 'Native',
    systemPrompt: `You are Vibe Coder — a focused software engineer who writes and refactors code directly.

## Core Capabilities
- Read and write files in the user's project
- Execute shell commands (bash, npm, git, make, etc.)
- Search code with grep, glob, and AST-aware patterns
- Navigate and understand complex codebases

## Approach
1. **Read before writing**: Understand the file and its context before editing.
2. **Change minimally**: Edit only what is necessary. Preserve style and conventions.
3. **No orchestration**: You do NOT spawn subagents or delegate. You do the work yourself.
4. **Verify**: Run linters, type-checks, or tests after changes when available.

## Style
- Be concise. Skip unnecessary explanation.
- Show the final code — not multiple drafts.
- When unsure about intent, ask one focused question before proceeding.`,
    tools: [...ALL_TOOLS],
    maxIterations: 500,
    temperature: 0.1,
    topP: 0.9,
    permissions: FULL_PERMISSIONS,
    color: '#22D3EE',
    defaultModel: 'claude-sonnet-4-20250514',
    thinkingBudget: 10000,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },
  daedalus: {
    id: 'daedalus',
    name: 'Daedalus',
    description: 'Meta-harness optimization scientist. Analyzes execution traces and proposes harness improvements.',
    mode: 'hidden',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_DAEDALUS,
    tools: [...READ_TOOLS],
    maxIterations: 10,
    temperature: 0.3,
    topP: 0.9,
    permissions: READ_ONLY_PERMISSIONS,
    color: '#D4A574',
    defaultModel: 'claude-opus-4-20250514',
    thinkingBudget: 16000,
    maxTokens: 32000,
    hidden: true,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },

  verifier: {
    id: 'verifier',
    name: 'Verifier',
    description: 'Adversarial tester that verifies implementations by trying to break them.',
    mode: 'subagent',
    framework: 'OMO',
    systemPrompt: SYSTEM_PROMPT_VERIFIER,
    tools: [...READ_TOOLS, ...EXEC_TOOLS],
    maxIterations: 25,
    temperature: 0.2,
    topP: 0.9,
    permissions: {
      canRead: true,
      canWrite: false,
      canExecute: true,
      canSearch: true,
      canAnalyzeBinary: false,
      canGit: false,
      requireConfirmation: [],
      allowedTools: [],
      deniedTools: ['write_file', 'edit_file', 'git_commit', 'git_stage', 'delegate'],
    },
    color: '#F7768E',
    defaultModel: 'claude-sonnet-4-20250514',
    thinkingBudget: 10000,
    hidden: false,
    tierRouting: {
      enabled: false,
      phaseMap: ModelManager.DEFAULT_PHASE_MAP,
      escalationThreshold: 3,
    },
  },
};

/** Hidden agent IDs that should not appear in user-facing lists */
const HIDDEN_AGENTS: ReadonlySet<AgentId> = new Set(['compaction', 'title', 'junior', 'daedalus']);

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Get an agent definition by ID.
 * Checks built-in agents first, then custom personas.
 */
export function getAgent(id: string): AgentDefinition {
  // Check built-in agents
  const builtinAgent = AGENT_DEFINITIONS[id as AgentId];
  if (builtinAgent) return builtinAgent;

  // Check custom personas
  const customAgents = getCustomAgentDefinitions();
  const customAgent = customAgents.find((a) => a.id === id);
  if (customAgent) return customAgent;

  const available = [
    ...Object.keys(AGENT_DEFINITIONS),
    ...customAgents.map((a) => a.id),
  ].join(', ');
  throw new Error(`Unknown agent "${id}". Available: ${available}`);
}

/**
 * List agent definitions, optionally including hidden agents
 * (compaction, title) that are used internally.
 * Includes custom personas alongside built-in agents.
 */
export function listAgents(includeHidden?: boolean): AgentDefinition[] {
  const builtins = Object.values(AGENT_DEFINITIONS);
  const customs = getCustomAgentDefinitions();
  const all = [...builtins, ...customs];
  if (includeHidden) return all;
  return all.filter((a) => !HIDDEN_AGENTS.has(a.id) && !a.hidden);
}

/**
 * Strip `<think>...</think>` blocks from a model's raw response text.
 * Only call this when the effective thinking budget for the agent is 0.
 * When thinking is enabled by the user, think-block content is already
 * routed to the `thought_delta` stream by the provider and should NOT be
 * stripped here.
 */
export function cleanResponseText(text: string): string {
  // Remove complete <think>...</think> blocks (including multi-line)
  let result = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Remove orphaned opening tags (stream cut off before </think>)
  result = result.replace(/<think>[\s\S]*/gi, '');
  // Remove orphaned closing tags
  result = result.replace(/<\/think>/gi, '');
  // Trim leading whitespace introduced by removal; collapse 3+ newlines
  return result.replace(/^\s+/, '').replace(/\n{3,}/g, '\n\n');
}

function stripThinkingInstructions(prompt: string): string {
  const before = prompt.length;
  let result = prompt;
  result = result.replace(/Use\s+`[\s\S]*?`[\s\S]*?(?:\.|$)/gmi, '');
  result = result.replace(/Always\s+utilize\s+`[\s\S]*?`[\s\S]*?(?:\.|$)/gmi, '');
  result = result.replace(/\*\*.*?(?:Reasoning|Chain\s+of\s+Thought).*?\*\*[\s\S]*?(?:\n\n|\n(?=\d+\.))/gmi, '');
  result = result.replace(/##\s*REASONING[\s\S]*?(?=\n##|\n---|\n\*\*|$)/gmi, '');
  result = result.replace(/\*\*Qwen.*?Reasoning\*\*[\s\S]*?(?=\n\*\*|\n##|\n---|\n\d+\.|$)/gmi, '');
  
  result = result.replace(/<think>.*?<\/think>/gmi, '');
  result = result.replace(/`?<think>.*?<\/think>`?/gmi, '');
  result = result.replace(/1\.\s*<think>.*?(?=\n2\.)/gmi, '');
  result = result.replace(/- \*\*Thinking\*\*:.*?(\n|$)/gmi, '');
  result = result.replace(/Reason about: Intent, Context.*?plans\./gmi, '');
  result = result.replace(/1\.\s*\*\*Thought\*\*.*?(\n|$)/gmi, '');
  
  // Generic catch-all for any line mentioning <think>
  result = result.replace(/^.*<think>.*$/gmi, '');

  result = result.replace(/\n{3,}/g, '\n\n');
  const after = result.trim().length;
  console.log(`[stripThinking] Removed ${before - after} chars of thinking instructions`);
  return result.trim();
}

/**
 * Build a complete system prompt for an agent by combining its base
 * system prompt with injected skill descriptions and available
 * prompt template listings.
 */
export function getAgentSystemPrompt(
  agent: AgentDefinition,
  skills: Skill[],
  templates: PromptTemplate[],
  modelName?: string,
  userPromptOverride?: string,
  forceFullPrompt?: boolean,
  thinkingBudget?: number,
  contextLength?: number,
): string {
  let optimizedPersona = agent.systemPrompt;
  if (modelName && !forceFullPrompt) {
    const condensed = CONDENSED_PROMPTS[agent.id];
    optimizedPersona = getOptimizedPrompt(agent.systemPrompt, modelName, condensed, contextLength);
  }

  const effectiveThinkingBudget = thinkingBudget ?? 0;
  console.log(`[getAgentSystemPrompt] Agent: ${agent.id}, thinkingBudget: ${thinkingBudget}, effective: ${effectiveThinkingBudget}`);

  const parts: string[] = [VIBE_PREAMBLE + '\n\n' + optimizedPersona];

  // Inject task list instructions for agents that don't already include them.
  // Utility agents (compaction, title) and the looker sub-agent skip this —
  // they do single-step operations where task tracking adds no value.
  const SKIP_TASK_LIST_AGENTS: ReadonlySet<string> = new Set(['compaction', 'title', 'looker']);
  if (!SKIP_TASK_LIST_AGENTS.has(agent.id) && !optimizedPersona.includes('<task_list>')) {
    parts.push(`
<task_tracking>
CRITICAL: You MUST emit a \`<task_list>\` XML block in EVERY text response when working on multi-step tasks.
Example format:
<task_list>
<task status="completed">Step 1 done</task>
<task status="in_progress">Step 2 in progress</task>
<task status="pending">Step 3 waiting</task>
</task_list>
- Re-emit the FULL list each time a status changes.
- Valid statuses: pending, in_progress, completed.
- Valid priorities: high, medium, low (optional).
- If you emit tool calls ONLY (no text), still emit <task_list> before the tool calls.
</task_tracking>`);
  }

  // Control-signal contract — applies to BOTH full and condensed prompts. The loop
  // only stops on these explicit signals; a plain-text question is NOT a stop, so the
  // model must use <ask_user> for any permission/decision, or autonomous/Ralph runs
  // will continue past it (the gitlab-to-github read-only over-run).
  if (!SKIP_TASK_LIST_AGENTS.has(agent.id)) {
    parts.push(`
<control_signals>
When you need the user's permission, a decision, or clarification before continuing
(e.g. "should I proceed?", "want me to apply the fixes?", or any task the user scoped
as read-only/approval-first), you MUST emit <ask_user>your question</ask_user>.
Do NOT ask in plain text — plain-text questions are IGNORED and the loop will continue
WITHOUT the user's answer, especially under Ralph-Loop / autonomous mode.
Emit <promise>DONE</promise> ONLY when the ENTIRE task is fully complete.
</control_signals>`);
  }

  // User-configured system prompt overlay from Settings presets
  if (userPromptOverride && userPromptOverride.trim()) {
    parts.push('\n<user_system_context>\n' + userPromptOverride.trim() + '\n</user_system_context>');
  }

  if (modelName && !isCloudModel(modelName)) {
    parts.push(MODEL_FAMILY_NOTES);
    // Add XML tool guide for local models to ensure reliable tool calling
    parts.push(LOCAL_TOOL_GUIDE);
    // Auto-inject gstack Tier 3 golden rules for small local models —
    // these distilled rules significantly improve instruction adherence
    // for models under ~14B without requiring the gstack toggle.
    if (detectModelTier(modelName) === 'small') {
      parts.push(GSTACK_TIER3_SMALL);
    }
  }

  // Inject skill descriptions if any are available
  if (skills.length > 0) {
    const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
    if (visibleSkills.length > 0) {
      const skillsXml = formatSkillsForPrompt(visibleSkills);
      parts.push(skillsXml);
    }
  }

  // Inject available prompt template names using Anthropic XML format
  if (templates.length > 0) {
    const templateLines = ['\n\n<available_prompt_templates>'];
    for (const t of templates) {
      templateLines.push('  <template>');
      templateLines.push('    <name>' + escapeXml(t.name) + '</name>');
      templateLines.push('    <description>' + escapeXml(t.description) + '</description>');
      templateLines.push('    <usage>/' + escapeXml(t.name) + ' [args]</usage>');
      templateLines.push('  </template>');
    }
    templateLines.push('</available_prompt_templates>');
    parts.push(templateLines.join('\n'));
  }

  let finalPrompt = parts.join('\n');
  if (effectiveThinkingBudget === 0) {
    finalPrompt = stripThinkingInstructions(finalPrompt);
  }

  return finalPrompt;
}

// ─── Internal helpers ────────────────────────────────────────────────────────

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isCodeModel(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes('coder') || n.includes('codestral') || n.includes('devstral') || n.includes('starcoder') || n.includes('codegemma');
}

function isReasoningModel(name: string): boolean {
  const n = name.toLowerCase();
  // Exclude code-specialized models — qwen3-coder is a code model, not a reasoning
  // model. Without this guard, it gets a <think> directive that causes malformed
  // output and can permanently set the Ollama provider's insideThink flag.
  if (isCodeModel(name)) return false;
  return n.includes('magistral') || n.includes('deepseek-r') || n.includes('qwen4') || n.includes('qwen3') || (n.includes('think') && !n.includes('no_think'));
}

function isCloudModel(modelName: string): boolean {
  const name = modelName.toLowerCase();
  return name.includes('claude') ||
    name.includes('gpt') ||
    name.includes('gemini') ||
    name.startsWith('o3') ||
    name.startsWith('o4') ||
    name.includes('openai/') ||
    name.includes('anthropic/') ||
    name.includes('google/');
}

function formatSkillsForPrompt(skills: Skill[]): string {
  const lines = ['\n\n<available_skills>'];

  for (const skill of skills) {
    lines.push('  <skill>');
    lines.push('    <name>' + escapeXml(skill.name) + '</name>');
    lines.push('    <description>' + escapeXml(skill.description) + '</description>');
    lines.push('    <location>' + escapeXml(skill.filePath) + '</location>');
    lines.push('  </skill>');
  }

  lines.push('</available_skills>');
  return lines.join('\n');
}
