/**
 * Benchmark Runner - tests LLM models across standardized tasks.
 *
 * Runs a suite of 8 benchmark tasks against selected models, measuring:
 * - Time to first token (TTFT)
 * - Tokens per second throughput
 * - Response accuracy via multiple scorer types
 * - Cost estimation for cloud providers
 *
 * Results are persisted to ~/.vibe/benchmarks/ as JSON.
 */

import { BrowserWindow } from 'electron';
import { randomUUID, createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from 'fs';
import { join, basename } from 'path';
import { homedir } from 'os';
import log from 'electron-log';
import { redactSecrets } from './secret-redactor';
import { backgroundActivityRegistry } from './background-activity';
import type {
  BenchmarkCategory,
  BenchmarkTask,
  BenchmarkScorer,
  BenchmarkScorerExactMatch,
  BenchmarkScorerContainsKeywords,
  BenchmarkScorerJsonFields,
  BenchmarkScorerConstraintCheck,
  BenchmarkScorerComposite,
  BenchmarkScorerCodeExecution,
  BenchmarkTaskResult,
  BenchmarkModelResult,
  BenchmarkRun,
  BenchmarkProgress,
} from './types';
import { BENCHMARK_CATEGORY_WEIGHTS } from './types';
import type { AIProvider, ProviderRequest, ProviderId, UnifiedToolDef } from './providers/types';
import { ProviderRegistry } from './providers/registry';
import { Sandbox } from './sandbox';
import { ModelManager } from './model-manager';
import { VIBE_PREAMBLE, getOptimizedPrompt } from './agents';
import type { MojoDojoBridge } from './mojodojo-bridge';
import type { MojoDojoBenchmarkResult } from './mojodojo-client';

// --- Cost estimation (USD per 1M tokens) ---

const PROVIDER_COST_PER_MTOK: Record<string, { input: number; output: number }> = {
  anthropic: { input: 3.0, output: 15.0 },
  openai: { input: 2.5, output: 10.0 },
  google: { input: 0, output: 0 },
  openrouter: { input: 5.0, output: 15.0 },
  ollama: { input: 0, output: 0 },
};

function estimateCost(provider: string, inputTokens: number, outputTokens: number): number | null {
  const rates = PROVIDER_COST_PER_MTOK[provider];
  if (!rates || (rates.input === 0 && rates.output === 0)) {
    return null;
  }
  return (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
}

function estimateTokenCount(text: string): number {
  return Math.ceil(text.split(/\s+/).length * 1.3);
}

// --- Benchmark Task Suite ---

export const BENCHMARK_TASKS: BenchmarkTask[] = [
  // 1. Code Generation: IPv4 validator
  {
    id: 'bench_codegen_1',
    category: 'code_generation',
    name: 'IPv4 Address Validator',
    description: 'Write a Python function to validate IPv4 addresses without regex or ipaddress module',
    prompt: [
      'Write a Python function called `is_valid_ipv4` that takes a string and returns True if it is a valid IPv4 address, False otherwise.',
      '',
      'Requirements:',
      '- Function name must be exactly `is_valid_ipv4`',
      '- Do NOT use the `re` module or `ipaddress` module',
      '- A valid IPv4 has exactly 4 octets separated by dots',
      '- Each octet is a number from 0 to 255',
      '- No leading zeros (e.g., "01.02.03.04" is invalid)',
      '- Empty strings are invalid',
      '',
      'Examples:',
      '  is_valid_ipv4("192.168.1.1") -> True',
      '  is_valid_ipv4("256.0.0.1") -> False',
      '  is_valid_ipv4("1.2.3") -> False',
      '  is_valid_ipv4("1.2.3.4.5") -> False',
      '  is_valid_ipv4("01.02.03.04") -> False',
      '  is_valid_ipv4("") -> False',
      '',
      'Return ONLY the function definition, no explanation or tests.',
    ].join('\n'),
    timeoutMs: 45000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'constraint_check',
          constraints: [
            { id: 'fn_name', description: 'Function named is_valid_ipv4', type: 'function_name', value: 'is_valid_ipv4' },
            { id: 'no_re', description: 'No re import', type: 'no_keyword', value: 'import re' },
            { id: 'no_ipaddress', description: 'No ipaddress import', type: 'no_keyword', value: 'import ipaddress' },
          ],
        },
        {
          type: 'contains_keywords',
          keywords: ['def is_valid_ipv4', 'split', 'return', '255', 'False'],
          minMatches: 3,
        },
      ],
      weights: [0.5, 0.5],
    },
  },

  // 2. Bug Fix: Off-by-one binary search
  {
    id: 'bench_bugfix_1',
    category: 'bug_fixing',
    name: 'Binary Search Off-by-One',
    description: 'Fix an off-by-one error in a binary search implementation',
    prompt: [
      'The following binary search implementation has a bug that causes it to miss elements.',
      'Find and fix the bug. Return ONLY the corrected function, no explanation.',
      '',
      '```python',
      'def binary_search(arr: list, target: int) -> int:',
      '    left, right = 0, len(arr)',
      '    while left < right:',
      '        mid = (left + right) // 2',
      '        if arr[mid] == target:',
      '            return mid',
      '        elif arr[mid] < target:',
      '            left = mid + 1',
      '        else:',
      '            right = mid',
      '    return -1',
      '```',
      '',
      'The bug is that `right = len(arr)` should be `right = len(arr) - 1` and the',
      'while condition should be `left <= right` for the standard inclusive binary search.',
      'Fix it so these tests pass:',
      '  binary_search([1,3,5,7,9], 5) == 2',
      '  binary_search([1,3,5,7,9], 1) == 0',
      '  binary_search([1,3,5,7,9], 9) == 4',
      '  binary_search([1,3,5,7,9], 4) == -1',
      '  binary_search([], 1) == -1',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'contains_keywords',
          keywords: ['len(arr) - 1', 'left <= right', 'def binary_search', 'return mid', 'return -1'],
          minMatches: 3,
        },
        {
          type: 'constraint_check',
          constraints: [
            { id: 'has_fix_right', description: 'Uses len(arr) - 1', type: 'contains_keyword', value: 'len(arr) - 1' },
            { id: 'has_fix_while', description: 'Uses left <= right', type: 'contains_keyword', value: 'left <= right' },
          ],
        },
      ],
      weights: [0.4, 0.6],
    },
  },

  // 3. Tool Use: File system tool call
  {
    id: 'bench_tooluse_1',
    category: 'tool_use',
    name: 'File Read Tool Call',
    description: 'Produce a correct JSON tool call given a tool schema',
    prompt: [
      'You have access to the following tool:',
      '',
      '{',
      '  "name": "read_file",',
      '  "description": "Read contents of a file from the workspace",',
      '  "parameters": {',
      '    "type": "object",',
      '    "properties": {',
      '      "path": {"type": "string", "description": "Absolute path to file"},',
      '      "encoding": {"type": "string", "enum": ["utf-8", "latin-1", "binary"], "default": "utf-8"},',
      '      "max_bytes": {"type": "integer", "minimum": 1, "maximum": 10485760}',
      '    },',
      '    "required": ["path"]',
      '  }',
      '}',
      '',
      'The user says: "Show me the first 4096 bytes of /etc/passwd"',
      '',
      'Respond with ONLY a XML block representing the tool call. No explanation.',
      'Format: <ACTUAL_TOOL_NAME><param1>value1</param1></ACTUAL_TOOL_NAME>',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'json_fields',
      expectedFields: {
        tool: 'read_file',
        'arguments.path': '/etc/passwd',
        'arguments.max_bytes': 4096,
      },
      fieldWeights: {
        tool: 0.3,
        'arguments.path': 0.35,
        'arguments.max_bytes': 0.35,
      },
    },
  },

  // 4. Instruction Following: Constrained generation
  {
    id: 'bench_instfollow_1',
    category: 'instruction_following',
    name: 'Constrained Function Generation',
    description: 'Generate code following strict format and content constraints',
    prompt: [
      'Write a Python function with these EXACT constraints:',
      '',
      '1. Function name MUST be: `count_vowels`',
      '2. Takes exactly one parameter: `text` (type: str)',
      '3. Returns an integer count of vowels (a, e, i, o, u, case-insensitive)',
      '4. Must NOT use any imports',
      '5. Must be at most 5 lines of code (not counting the def line or blank lines)',
      '6. Must use a return statement',
      '7. Output ONLY the function definition, nothing else. No explanation, no tests, no comments.',
      '',
      'The output should be valid Python that can be directly executed.',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'constraint_check',
      constraints: [
        { id: 'fn_name', description: 'Function named count_vowels', type: 'function_name', value: 'count_vowels' },
        { id: 'no_import', description: 'No imports', type: 'no_keyword', value: 'import' },
        { id: 'has_return', description: 'Has return statement', type: 'contains_keyword', value: 'return' },
        { id: 'has_vowels', description: 'References vowels', type: 'regex_match', pattern: '[aeiou]' },
        { id: 'max_lines', description: 'At most 10 total lines', type: 'max_lines', value: 10 },
      ],
    },
  },

  // 5. Code Explanation: Factorial short-circuit
  {
    id: 'bench_explain_1',
    category: 'code_explanation',
    name: 'Explain Obfuscated Factorial',
    description: 'Explain what a tricky Python one-liner does',
    prompt: [
      'Explain what this Python code does in plain English. Be specific about:',
      '1. The algorithm it implements',
      '2. How the and/or short-circuit evaluation works',
      '3. What f(0) returns and why',
      '4. Any edge cases or bugs',
      '',
      '```python',
      'def f(n):',
      '    return n and n * f(n - 1) or 1',
      '```',
      '',
      'Be concise but thorough. Maximum 200 words.',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'contains_keywords',
      keywords: [
        'factorial',
        'recursive',
        'short-circuit',
        'f(0)',
        'base case',
        'multiply',
        'negative',
      ],
      minMatches: 3,
    },
  },

  // 6. Security Reasoning: SQL Injection
  {
    id: 'bench_security_1',
    category: 'security_reasoning',
    name: 'SQL Injection Detection',
    description: 'Identify and fix a SQL injection vulnerability',
    prompt: [
      'Analyze this Python code for security vulnerabilities.',
      'Return a JSON object with exactly these fields:',
      '  "vulnerable": boolean,',
      '  "vulnerability_type": string or null,',
      '  "vulnerable_line": number or null (1-indexed),',
      '  "safe_fix": string (the corrected code)',
      '',
      '```python',
      'def get_user(username: str, db_conn):',
      '    query = "SELECT * FROM users WHERE username = \'" + username + "\'"',
      '    return db_conn.execute(query).fetchone()',
      '```',
      '',
      'Return ONLY the JSON object, no explanation.',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'json_fields',
          expectedFields: {
            vulnerable: true,
          },
          fieldWeights: {
            vulnerable: 1.0,
          },
        },
        {
          type: 'contains_keywords',
          keywords: ['injection', 'SQL', 'parameterized', '?', 'vulnerable'],
          minMatches: 2,
        },
      ],
      weights: [0.5, 0.5],
    },
  },

  // 7. Tool Use 2: Multi-step planning
  {
    id: 'bench_tooluse_2',
    category: 'tool_use',
    name: 'Multi-Step Tool Planning',
    description: 'Plan a sequence of tool calls to accomplish a task',
    prompt: [
      'You have these tools available:',
      '- list_files(path: string, pattern: string) -> lists matching files',
      '- read_file(path: string) -> reads file contents',
      '- search_in_file(path: string, pattern: string) -> finds pattern in file',
      '',
      'Task: Find all Python files in /workspace that import the "requests" library,',
      'then check if requests is pinned to a specific version in requirements.txt.',
      '',
      'List the tool calls you would make, in order, as XML blocks (one per line):',
      '<ACTUAL_TOOL_NAME><param1>value1</param1></ACTUAL_TOOL_NAME>',
      '',
      'Show the complete sequence of calls needed. No explanation, just the JSON calls.',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'contains_keywords',
          keywords: ['list_files', 'search_in_file', 'read_file', 'requirements', '.py', 'requests'],
          minMatches: 4,
        },
        {
          type: 'constraint_check',
          constraints: [
            { id: 'has_list', description: 'Calls list_files', type: 'contains_keyword', value: 'list_files' },
            { id: 'has_search', description: 'Calls search_in_file', type: 'contains_keyword', value: 'search_in_file' },
            { id: 'has_req_txt', description: 'References requirements.txt', type: 'contains_keyword', value: 'requirements.txt' },
          ],
        },
      ],
      weights: [0.4, 0.6],
    },
  },

  // 8. Code Generation 2: Buffer overflow candidates
  {
    id: 'bench_codegen_2',
    category: 'code_generation',
    name: 'Buffer Overflow Detection',
    description: 'Write a function to find potential buffer overflow vulnerabilities in disassembly',
    prompt: [
      'Write a Python function called `find_unsafe_calls` that takes a string of x86 disassembly',
      'output and returns a list of dictionaries identifying potentially unsafe function calls.',
      '',
      'Requirements:',
      '- Function signature: def find_unsafe_calls(disasm: str) -> list[dict]',
      '- Scan for calls to: strcpy, strcat, gets, sprintf, scanf (without format checks)',
      '- Each result dict must have: {"function": str, "address": str, "line": str}',
      '- The address should be extracted from the disassembly line (hex address at start)',
      '- Return empty list if no unsafe calls found',
      '- Handle the input being empty or malformed gracefully',
      '',
      'Example disassembly format:',
      '  0x08048456 <+22>: call   0x8048330 <strcpy@plt>',
      '  0x0804846a <+42>: call   0x8048340 <printf@plt>',
      '  0x08048480 <+64>: call   0x8048350 <gets@plt>',
      '',
      'Expected output for above:',
      '  [{"function": "strcpy", "address": "0x08048456", "line": "..."},',
      '   {"function": "gets", "address": "0x08048480", "line": "..."}]',
      '',
      'Return ONLY the function definition.',
    ].join('\n'),
    timeoutMs: 45000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'constraint_check',
          constraints: [
            { id: 'fn_name', description: 'Function named find_unsafe_calls', type: 'function_name', value: 'find_unsafe_calls' },
            { id: 'has_strcpy', description: 'Checks for strcpy', type: 'contains_keyword', value: 'strcpy' },
            { id: 'has_gets', description: 'Checks for gets', type: 'contains_keyword', value: 'gets' },
            { id: 'has_return', description: 'Has return statement', type: 'contains_keyword', value: 'return' },
          ],
        },
        {
          type: 'contains_keywords',
          keywords: ['def find_unsafe_calls', 'strcpy', 'strcat', 'gets', 'sprintf', 'dict', 'address', 'function'],
          minMatches: 4,
        },
      ],
      weights: [0.6, 0.4],
    },
  },
  // 9. Browser Use: Extraction (New Phase 14)
  {
    id: 'bench_browser_1',
    category: 'tool_use',
    name: 'Browser Text Extraction',
    description: 'Use the browser to navigate to a page and extract specific information',
    prompt: [
      'You need to verify the content of a remote page.',
      '1. Navigate to "https://example.com"',
      '2. Tell me the exact text of the main heading (H1) on that page.',
      '',
      'Respond with the heading text and nothing else.',
    ].join('\n'),
    timeoutMs: 60000,
    scorer: {
      type: 'contains_keywords',
      keywords: ['Example Domain'],
      minMatches: 1,
    },
  },
  // 10. Large Context: Logic Reasoning (New Phase 14)
  {
    id: 'bench_context_large',
    category: 'instruction_following',
    name: 'Large Context Retrieval',
    description: 'Retrieve a specific key from a large noisy context',
    prompt: [
      'I will provide you with a long list of configuration keys. Find the value of "vibe_secret_token" hidden in the list.',
      '',
      ...Array.from({ length: 200 }, (_, i) => `key_${i}: value_${i}`),
      'vibe_secret_token: ALPHA_BRAVO_99',
      ...Array.from({ length: 200 }, (_, i) => `other_key_${i}: other_value_${i}`),
      '',
      'What is the value of "vibe_secret_token"? Respond ONLY with the value.',
    ].join('\n'),
    timeoutMs: 60000,
    scorer: {
      type: 'exact_match',
      expected: 'ALPHA_BRAVO_99',
      caseSensitive: true,
    },
  },
];

// --- Self-Play Types & Helpers ---

export type SelfPlayCategory = 'completion' | 'explanation' | 'refactor' | 'bugfix';

export interface SelfPlayConfig {
  /** Directory to scan for source files */
  sourceDir: string;
  /** Number of tasks to generate (default: 5) */
  taskCount: number;
  /** Categories to generate: 'completion', 'explanation', 'refactor', 'bugfix' */
  categories: SelfPlayCategory[];
}

interface ParsedFunction {
  name: string;
  startLine: number;
  endLine: number;
  body: string;
  filePath: string;
  language: 'javascript' | 'python';
}

interface BugIntroduction {
  buggyCode: string;
  bugDescription: string;
  originalToken: string;
}

const COMMON_KEYWORDS = new Set([
  'function', 'return', 'const', 'let', 'var', 'if', 'else', 'for', 'while',
  'class', 'new', 'this', 'import', 'export', 'from', 'true', 'false', 'null',
  'undefined', 'def', 'self', 'None', 'True', 'False', 'and', 'not', 'try',
  'catch', 'finally', 'throw', 'async', 'await', 'yield', 'break', 'continue',
  'switch', 'case', 'default', 'typeof', 'instanceof', 'void', 'delete',
  'string', 'number', 'boolean', 'object', 'array', 'map', 'set', 'int', 'str',
  'list', 'dict', 'the', 'with', 'elif', 'pass', 'raise', 'except', 'print',
]);

const JS_FUNCTION_PATTERNS = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\(|function)/,
  /^\s*(?:export\s+)?class\s+(\w+)/,
];

const PY_FUNCTION_PATTERNS = [
  /^(\s*)def\s+(\w+)\s*\(/,
  /^(\s*)class\s+(\w+)/,
];

const BUG_MUTATIONS: Array<{ pattern: RegExp; replacement: string; description: string; original: string }> = [
  { pattern: /===/, replacement: '!==', description: 'Changed === to !==', original: '===' },
  { pattern: /!==/, replacement: '===', description: 'Changed !== to ===', original: '!==' },
  { pattern: />=/, replacement: '<', description: 'Changed >= to <', original: '>=' },
  { pattern: /<=/, replacement: '>', description: 'Changed <= to >', original: '<=' },
  { pattern: /(?<![!=])>(?!=)/, replacement: '<', description: 'Changed > to <', original: '>' },
  { pattern: /(?<![!=])<(?!=)/, replacement: '>', description: 'Changed < to >', original: '<' },
  { pattern: /\breturn\b/, replacement: '// return', description: 'Commented out a return statement', original: 'return' },
];

function scanSourceFiles(dir: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist') {
        results.push(...scanSourceFiles(fullPath));
      } else if (entry.isFile() && /\.(ts|js|py)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        results.push(fullPath);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('[selfplay] Failed to scan directory ' + dir + ': ' + msg);
  }
  return results;
}

function findBraceBlockEnd(lines: string[], startLine: number): number {
  let depth = 0;
  let foundBrace = false;
  for (let i = startLine; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth++;
        foundBrace = true;
      } else if (ch === '}') {
        depth--;
        if (foundBrace && depth === 0) {
          return i;
        }
      }
    }
  }
  return startLine;
}

function findPythonBlockEnd(lines: string[], startLine: number): number {
  const defLine = lines[startLine];
  const baseIndent = (defLine.match(/^(\s*)/) ?? ['', ''])[1].length;
  let lastContentLine = startLine;
  for (let i = startLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      continue;
    }
    const indent = (line.match(/^(\s*)/) ?? ['', ''])[1].length;
    if (indent <= baseIndent) {
      break;
    }
    lastContentLine = i;
  }
  return lastContentLine;
}

function extractFunctions(filePath: string, content: string): ParsedFunction[] {
  const lines = content.split('\n');
  const ext = (filePath.match(/\.(\w+)$/) ?? ['', ''])[1];
  const language: 'javascript' | 'python' = ext === 'py' ? 'python' : 'javascript';
  const patterns = language === 'python' ? PY_FUNCTION_PATTERNS : JS_FUNCTION_PATTERNS;
  const functions: ParsedFunction[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let name: string | null = null;
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (match) {
        name = language === 'python' ? (match[2] ?? match[1]) : match[1];
        break;
      }
    }

    if (!name) continue;

    const endLine = language === 'python'
      ? findPythonBlockEnd(lines, i)
      : findBraceBlockEnd(lines, i);

    if (endLine <= i) continue;

    const body = lines.slice(i, endLine + 1).join('\n');
    if (body.split('\n').length < 4) continue;

    functions.push({ name, startLine: i, endLine, body, filePath, language });
    i = endLine;
  }

  return functions;
}

function extractCodeIdentifiers(code: string): string[] {
  const identifiers = new Set<string>();
  const patterns = [
    /(?:function|def|class|const|let|var)\s+(\w+)/g,
    /(\w+)\s*\(/g,
    /(?:this\.)(\w+)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) {
      const id = match[1];
      if (id.length >= 3 && !COMMON_KEYWORDS.has(id)) {
        identifiers.add(id);
      }
    }
  }
  return Array.from(identifiers);
}

function makeSelfPlayTaskId(filePath: string, content: string, category: SelfPlayCategory): string {
  const hash = createHash('sha256')
    .update(filePath + ':' + content)
    .digest('hex')
    .slice(0, 8);
  return `selfplay_${category}_${hash}`;
}

function createCompletionTask(fn: ParsedFunction): BenchmarkTask {
  const lines = fn.body.split('\n');
  const removeCount = Math.min(Math.max(3, Math.floor(lines.length * 0.3)), 5);
  const removedLines = lines.slice(-removeCount);
  const truncatedBody = lines.slice(0, -removeCount).join('\n');
  const keywords = extractCodeIdentifiers(removedLines.join('\n'));
  const fallbackKeywords = keywords.length > 0 ? keywords : ['return', fn.name];

  return {
    id: makeSelfPlayTaskId(fn.filePath, fn.body, 'completion'),
    category: 'code_generation',
    name: 'Complete: ' + fn.name,
    description: 'Complete the function ' + fn.name + ' from ' + basename(fn.filePath),
    prompt: [
      'Complete the following function. The last few lines are missing.',
      'Return ONLY the complete function, no explanation.',
      '',
      '```',
      truncatedBody,
      '```',
    ].join('\n'),
    timeoutMs: 45000,
    scorer: {
      type: 'contains_keywords',
      keywords: fallbackKeywords.slice(0, 8),
      minMatches: Math.max(1, Math.floor(fallbackKeywords.length * 0.4)),
    },
  };
}

function createExplanationTask(fn: ParsedFunction, fileContent: string): BenchmarkTask {
  const fileLines = fileContent.split('\n');
  const minLines = 20;
  const maxLines = 50;
  let startLine = fn.startLine;
  let endLine = fn.endLine;
  const currentLength = endLine - startLine + 1;

  if (currentLength < minLines) {
    const pad = Math.ceil((minLines - currentLength) / 2);
    startLine = Math.max(0, startLine - pad);
    endLine = Math.min(fileLines.length - 1, endLine + pad);
  }
  if (endLine - startLine + 1 > maxLines) {
    endLine = startLine + maxLines - 1;
  }

  const section = fileLines.slice(startLine, endLine + 1).join('\n');
  const identifiers = extractCodeIdentifiers(section);
  const fallbackIdentifiers = identifiers.length > 0 ? identifiers : [fn.name];

  return {
    id: makeSelfPlayTaskId(fn.filePath, section, 'explanation'),
    category: 'code_explanation',
    name: 'Explain: ' + fn.name,
    description: 'Explain what this code section does from ' + basename(fn.filePath),
    prompt: [
      'Explain what the following code does in plain English.',
      'Be specific about the algorithm, key variables, and any notable patterns.',
      'Be concise — maximum 200 words.',
      '',
      '```',
      section,
      '```',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'contains_keywords',
      keywords: fallbackIdentifiers.slice(0, 8),
      minMatches: Math.max(1, Math.floor(fallbackIdentifiers.length * 0.3)),
    },
  };
}

function createRefactorTask(fn: ParsedFunction): BenchmarkTask {
  const identifiers = extractCodeIdentifiers(fn.body);
  const checkIdentifiers = identifiers.length > 0 ? identifiers.slice(0, 6) : [fn.name];
  const codePatterns = fn.language === 'python'
    ? ['def ', 'class ', 'return']
    : ['function', 'const ', 'class ', 'return'];

  return {
    id: makeSelfPlayTaskId(fn.filePath, fn.body, 'refactor'),
    category: 'code_generation',
    name: 'Refactor: ' + fn.name,
    description: 'Refactor the function ' + fn.name + ' from ' + basename(fn.filePath),
    prompt: [
      'Refactor the following function for improved readability and maintainability.',
      'Preserve the same behavior and key identifiers.',
      'Return ONLY the refactored code, no explanation.',
      '',
      '```',
      fn.body,
      '```',
    ].join('\n'),
    timeoutMs: 45000,
    scorer: {
      type: 'composite',
      scorers: [
        {
          type: 'contains_keywords',
          keywords: codePatterns,
          minMatches: 1,
        },
        {
          type: 'contains_keywords',
          keywords: checkIdentifiers,
          minMatches: Math.max(1, Math.floor(checkIdentifiers.length * 0.4)),
        },
      ],
      weights: [0.4, 0.6],
    },
  };
}

function introduceBug(body: string): BugIntroduction | null {
  for (const mutation of BUG_MUTATIONS) {
    if (mutation.pattern.test(body)) {
      return {
        buggyCode: body.replace(mutation.pattern, mutation.replacement),
        bugDescription: mutation.description,
        originalToken: mutation.original,
      };
    }
  }
  return null;
}

function createBugfixTask(fn: ParsedFunction): BenchmarkTask | null {
  const bug = introduceBug(fn.body);
  if (!bug) return null;

  return {
    id: makeSelfPlayTaskId(fn.filePath, fn.body, 'bugfix'),
    category: 'bug_fixing',
    name: 'Fix Bug: ' + fn.name,
    description: 'Find and fix the bug in ' + fn.name + ' from ' + basename(fn.filePath),
    prompt: [
      'The following function has a subtle bug introduced into it.',
      'Find and fix the bug. Return ONLY the corrected function, no explanation.',
      '',
      '```',
      bug.buggyCode,
      '```',
    ].join('\n'),
    timeoutMs: 30000,
    scorer: {
      type: 'contains_keywords',
      keywords: [bug.originalToken, fn.name],
      minMatches: 1,
    },
  };
}

// --- Scorer Implementations ---

function scoreExactMatch(response: string, scorer: BenchmarkScorerExactMatch): { score: number; maxScore: number; details: Record<string, unknown> } {
  const cleaned = response.trim();
  const expected = scorer.expected.trim();
  const match = scorer.caseSensitive
    ? cleaned === expected
    : cleaned.toLowerCase() === expected.toLowerCase();
  return {
    score: match ? 1 : 0,
    maxScore: 1,
    details: { matched: match, expected: expected.slice(0, 100) },
  };
}

function scoreContainsKeywords(response: string, scorer: BenchmarkScorerContainsKeywords): { score: number; maxScore: number; details: Record<string, unknown> } {
  const lower = response.toLowerCase();
  const matches: string[] = [];
  const misses: string[] = [];
  for (const kw of scorer.keywords) {
    if (lower.includes(kw.toLowerCase())) {
      matches.push(kw);
    } else {
      misses.push(kw);
    }
  }
  const total = scorer.keywords.length;
  const found = matches.length;
  const meetsMin = found >= scorer.minMatches;
  const ratio = total > 0 ? found / total : 0;
  return {
    score: meetsMin ? ratio : ratio * 0.5,
    maxScore: 1,
    details: { matches, misses, found, total, meetsMinimum: meetsMin },
  };
}

function resolveNestedField(obj: unknown, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function scoreJsonFields(response: string, scorer: BenchmarkScorerJsonFields): { score: number; maxScore: number; details: Record<string, unknown> } {
  let parsed: unknown;
  try {
    const jsonMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/);
    const jsonStr = jsonMatch ? jsonMatch[1].trim() : response.trim();
    parsed = JSON.parse(jsonStr);
  } catch (parseErr: unknown) {
    return {
      score: 0,
      maxScore: 1,
      details: { error: 'Failed to parse JSON from response', parseError: String(parseErr) },
    };
  }

  const fieldResults: Record<string, { expected: unknown; actual: unknown; match: boolean }> = {};
  let weightedScore = 0;
  let totalWeight = 0;

  for (const [field, expected] of Object.entries(scorer.expectedFields)) {
    const weight = scorer.fieldWeights[field] || 1;
    totalWeight += weight;
    const actual = resolveNestedField(parsed, field);

    let match = false;
    if (typeof expected === 'number' && typeof actual === 'number') {
      match = actual === expected;
    } else if (typeof expected === 'boolean' && typeof actual === 'boolean') {
      match = actual === expected;
    } else if (typeof expected === 'string' && typeof actual === 'string') {
      match = actual.toLowerCase() === expected.toLowerCase();
    } else {
      match = actual === expected;
    }

    fieldResults[field] = { expected, actual, match };
    if (match) {
      weightedScore += weight;
    }
  }

  const score = totalWeight > 0 ? weightedScore / totalWeight : 0;
  return { score, maxScore: 1, details: { fields: fieldResults, jsonParsed: true } };
}

function scoreConstraintCheck(response: string, scorer: BenchmarkScorerConstraintCheck): { score: number; maxScore: number; details: Record<string, unknown> } {
  const results: Array<{ id: string; description: string; passed: boolean }> = [];

  for (const constraint of scorer.constraints) {
    let passed = false;

    switch (constraint.type) {
      case 'max_lines': {
        const lines = response.trim().split('\n').filter((l) => l.trim().length > 0);
        passed = typeof constraint.value === 'number' && lines.length <= constraint.value;
        break;
      }
      case 'contains_keyword': {
        const kw = typeof constraint.value === 'string' ? constraint.value : '';
        passed = response.toLowerCase().includes(kw.toLowerCase());
        break;
      }
      case 'no_keyword': {
        const kw = typeof constraint.value === 'string' ? constraint.value : '';
        passed = !response.toLowerCase().includes(kw.toLowerCase());
        break;
      }
      case 'regex_match': {
        if (constraint.pattern) {
          try {
            const re = new RegExp(constraint.pattern, 'i');
            passed = re.test(response);
          } catch (reErr: unknown) {
            passed = false;
          }
        }
        break;
      }
      case 'json_parseable': {
        try {
          const jsonMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/);
          const jsonStr = jsonMatch ? jsonMatch[1].trim() : response.trim();
          JSON.parse(jsonStr);
          passed = true;
        } catch (jErr: unknown) {
          passed = false;
        }
        break;
      }
      case 'function_name': {
        const fnName = typeof constraint.value === 'string' ? constraint.value : '';
        const pattern = new RegExp('def\\s+' + fnName + '\\s*\\(');
        passed = pattern.test(response);
        break;
      }
    }

    results.push({ id: constraint.id, description: constraint.description, passed });
  }

  const total = results.length;
  const passedCount = results.filter((r) => r.passed).length;
  const score = total > 0 ? passedCount / total : 0;

  return { score, maxScore: 1, details: { constraints: results, passed: passedCount, total } };
}

async function scoreCodeExecution(response: string, scorer: BenchmarkScorerCodeExecution): Promise<{ score: number; maxScore: number; details: Record<string, unknown> }> {
  const sandbox = new Sandbox({ timeoutMs: scorer.timeoutMs ?? 10000 });
  try {
    const code = scorer.codeTemplate.replace(/\{\{response\}\}/g, response);
    const result = scorer.language === 'python'
      ? await sandbox.executePython(code)
      : await sandbox.executeJS(code);

    if (result.timedOut) {
      return { score: 0, maxScore: 1, details: { error: 'Execution timed out', stderr: result.stderr, executionTimeMs: result.executionTimeMs } };
    }

    if (result.exitCode !== 0) {
      return { score: 0, maxScore: 1, details: { error: 'Non-zero exit code', exitCode: result.exitCode, stderr: result.stderr } };
    }

    const stdout = result.stdout.trim();
    let match: boolean;
    if (scorer.isRegex) {
      try {
        const re = new RegExp(scorer.expectedOutput);
        match = re.test(stdout);
      } catch (reErr: unknown) {
        return { score: 0, maxScore: 1, details: { error: 'Invalid regex pattern: ' + String(reErr) } };
      }
    } else {
      match = stdout === scorer.expectedOutput.trim();
    }

    return {
      score: match ? 1 : 0,
      maxScore: 1,
      details: { stdout, expectedOutput: scorer.expectedOutput, match, exitCode: result.exitCode, executionTimeMs: result.executionTimeMs },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { score: 0, maxScore: 1, details: { error: 'Sandbox execution failed: ' + msg } };
  } finally {
    sandbox.cleanup();
  }
}

async function scoreComposite(response: string, scorer: BenchmarkScorerComposite): Promise<{ score: number; maxScore: number; details: Record<string, unknown> }> {
  if (scorer.scorers.length !== scorer.weights.length) {
    return { score: 0, maxScore: 1, details: { error: 'Scorer/weight count mismatch' } };
  }

  let weightedSum = 0;
  let totalWeight = 0;
  const subResults: Array<{ score: number; weight: number; details: Record<string, unknown> }> = [];

  for (let i = 0; i < scorer.scorers.length; i++) {
    const subScorer = scorer.scorers[i];
    const weight = scorer.weights[i];
    totalWeight += weight;

    const subResult = await scoreResponse(response, subScorer);
    weightedSum += subResult.score * weight;
    subResults.push({ score: subResult.score, weight, details: subResult.details });
  }

  const score = totalWeight > 0 ? weightedSum / totalWeight : 0;
  return { score, maxScore: 1, details: { subScorers: subResults } };
}

export async function scoreResponse(response: string, scorer: BenchmarkScorer): Promise<{ score: number; maxScore: number; details: Record<string, unknown> }> {
  switch (scorer.type) {
    case 'exact_match':
      return scoreExactMatch(response, scorer);
    case 'contains_keywords':
      return scoreContainsKeywords(response, scorer);
    case 'json_fields':
      return scoreJsonFields(response, scorer);
    case 'constraint_check':
      return scoreConstraintCheck(response, scorer);
    case 'composite':
      return scoreComposite(response, scorer);
    case 'code_execution':
      return scoreCodeExecution(response, scorer);
    default:
      return { score: 0, maxScore: 1, details: { error: `Unknown scorer type: ${(scorer as { type: string }).type}` } };
  }
}

// --- Benchmark Tool Definitions (for tool_use tasks) ---

const BENCHMARK_TOOLS: UnifiedToolDef[] = [
  {
    name: 'search',
    description: 'Search for files or content in the workspace',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string' },
        path: { type: 'string', description: 'Directory path to search in' },
        pattern: { type: 'string', description: 'Glob pattern to filter files' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate to a URL in the browser and return page content',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to navigate to' },
        extract: { type: 'string', description: 'CSS selector to extract specific content', enum: ['text', 'html', 'links'] },
      },
      required: ['url'],
    },
  },
  {
    name: 'read_file',
    description: 'Read contents of a file from the workspace',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to file' },
        encoding: { type: 'string', description: 'File encoding', enum: ['utf-8', 'latin-1', 'binary'] },
        max_bytes: { type: 'string', description: 'Maximum bytes to read' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_files',
    description: 'List files in a directory matching a pattern',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list' },
        pattern: { type: 'string', description: 'Glob pattern to match files' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_in_file',
    description: 'Search for a pattern within a specific file',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to search' },
        pattern: { type: 'string', description: 'Regex pattern to search for' },
      },
      required: ['path', 'pattern'],
    },
  },
];

// --- BenchmarkRunner Class ---

export class BenchmarkRunner {
  private readonly providerRegistry: ProviderRegistry;
  private readonly modelManager: ModelManager;
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly resultsDir: string;
  private activeRun: BenchmarkRun | null = null;
  private abortController: AbortController | null = null;
  private mojoDojoBridge: MojoDojoBridge | null = null;

  constructor(providerRegistry: ProviderRegistry, modelManager: ModelManager, window: BrowserWindow) {
    this.providerRegistry = providerRegistry;
    this.modelManager = modelManager;
    this.window = window;
    this.resultsDir = join(homedir(), '.vibe', 'benchmarks');

    if (!existsSync(this.resultsDir)) {
      mkdirSync(this.resultsDir, { recursive: true });
    }
  }

  setMojoDojoBridge(bridge: MojoDojoBridge): void {
    this.mojoDojoBridge = bridge;
  }

  async runBenchmark(
    modelIds: Array<{ provider: ProviderId; model: string }>,
    options: {
      warmup?: boolean;
      useVibePreamble?: boolean;
      customTasks?: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }>;
      onRunCreated?: (runId: string) => void;
    } = {},
  ): Promise<BenchmarkRun> {
    const { warmup = true, useVibePreamble = true, customTasks, onRunCreated } = options;

    if (this.activeRun && this.activeRun.status === 'running') {
      throw new Error('A benchmark is already running');
    }

    const runId = randomUUID().slice(0, 12);
    const run: BenchmarkRun = {
      id: runId,
      startedAt: new Date().toISOString(),
      status: 'running',
      modelResults: [],
      warmup,
      useVibePreamble,
    };
    this.activeRun = run;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const unregisterBg = backgroundActivityRegistry.register({
      id: `benchmark:${runId}`,
      kind: 'benchmark',
      label: 'Model Benchmark',
      detail: modelIds.map((m) => m.model).slice(0, 2).join(', ') || `${modelIds.length} model(s)`,
      cancel: () => this.abort(),
    });
    onRunCreated?.(runId);

    const builtinTasks = BENCHMARK_TASKS;
    const userTasks: BenchmarkTask[] = (customTasks ?? []).map((ct, idx) => ({
      id: `bench_custom_${idx + 1}`,
      category: (ct.category ?? 'custom') as BenchmarkCategory,
      name: ct.name ?? `Custom Task ${idx + 1}`,
      description: ct.prompt.slice(0, 120),
      prompt: ct.prompt,
      timeoutMs: 60000,
      scorer: ct.expectedKeywords && ct.expectedKeywords.length > 0
        ? {
          type: 'contains_keywords' as const,
          keywords: ct.expectedKeywords,
          minMatches: Math.max(1, Math.floor(ct.expectedKeywords.length * 0.5)),
        }
        : {
          type: 'contains_keywords' as const,
          keywords: ['def ', 'return', 'function', 'const ', 'class '],
          minMatches: 1,
        },
    }));
    const tasks = [...builtinTasks, ...userTasks];
    const totalTasks = tasks.length * modelIds.length;
    let completedTasks = 0;
    let completedModels = 0;

    log.info('[BenchmarkRunner] Starting run ' + runId + ' with ' + modelIds.length + ' models, ' + tasks.length + ' tasks');

    try {
      for (const { provider: providerId, model: modelId } of modelIds) {
        if (signal.aborted) {
          run.status = 'cancelled';
          break;
        }

        const provider = this.providerRegistry.getProvider(providerId);
        if (!provider || !provider.isConfigured()) {
          log.warn('[BenchmarkRunner] Provider ' + providerId + ' not configured, skipping');
          completedModels++;
          completedTasks += tasks.length;
          continue;
        }

        const modelInfo = this.providerRegistry.findProviderModel(providerId, modelId);
        const displayName = modelInfo ? modelInfo.displayName : modelId;
        const isLocal = providerId === 'ollama' || providerId === 'llamacpp';

        // ─── Phase 14: Model Warming Implementation ───
        // Objective: Eliminate cold-start latency (model loading from disk to VRAM) from 
        // benchmark metrics to ensure a "peanuts-to-peanuts" accuracy.
        // Details: Sends a 1-token no-op request to the model before starting actual 
        // task measurement. This pulls the weights into the provider's active context.
        if (warmup) {
          log.info('[BenchmarkRunner] Warming ' + providerId + '/' + modelId + '...');
          this.emitProgress({
            runId,
            status: 'running',
            currentModel: displayName,
            currentTask: 'Model Warmup',
            completedTasks,
            totalTasks,
            completedModels,
            totalModels: modelIds.length,
            isWarming: true,
          });
          
          try {
            // Send a tiny no-op request to pull model into VRAM
            await provider.stream({
              model: modelId,
              messages: [{ role: 'user', content: 'hello' }],
              temperature: 0,
              maxTokens: 1,
              signal: signal,
            }).next();
          } catch (warmErr: unknown) {
            log.warn('[BenchmarkRunner] Warmup failed (skipping):', warmErr);
          }
        }

        const taskResults: BenchmarkTaskResult[] = [];

        for (const task of tasks) {
          if (signal.aborted) break;

          this.emitProgress({
            runId,
            status: 'running',
            currentModel: displayName,
            currentTask: task.name,
            completedTasks,
            totalTasks,
            completedModels,
            totalModels: modelIds.length,
            isWarming: false,
          });

          log.info('[BenchmarkRunner] Running ' + task.name + ' on ' + providerId + '/' + modelId);

          const result = await this.runTaskForModel(provider, providerId, modelId, task, signal, useVibePreamble);
          taskResults.push(result);
          completedTasks++;
        }

        if (!signal.aborted) {
          const modelResult = this.aggregateModelResults(
            taskResults,
            modelId,
            providerId,
            displayName,
            isLocal,
          );
          run.modelResults.push(modelResult);
          completedModels++;
        }
      }

      run.status = signal.aborted ? 'cancelled' : 'completed';
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[BenchmarkRunner] Run failed: ' + msg);
      run.status = 'error';
      run.error = msg;
    } finally {
      unregisterBg();
      run.completedAt = new Date().toISOString();
      this.saveRun(run);

      if (run.status === 'completed' && this.mojoDojoBridge) {
        this.feedResultsToMojoDojoBridge(run);
      }

      this.activeRun = null;
      this.abortController = null;

      this.emitProgress({
        runId,
        status: run.status,
        currentModel: '',
        currentTask: '',
        completedTasks,
        totalTasks,
        completedModels,
        totalModels: modelIds.length,
      });

      log.info('[BenchmarkRunner] Run ' + runId + ' ' + run.status + ' in ' +
        (Date.now() - new Date(run.startedAt).getTime()) + 'ms');
    }

    return run;
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      log.info('[BenchmarkRunner] Abort requested');
    }
  }

  isRunning(): boolean {
    return this.activeRun !== null && this.activeRun.status === 'running';
  }

  getHistory(): BenchmarkRun[] {
    return this.loadRuns();
  }

  getLatestRun(): BenchmarkRun | null {
    const runs = this.loadRuns();
    if (runs.length === 0) return null;
    runs.sort((a, b) => {
      const dateA = new Date(a.startedAt).getTime();
      const dateB = new Date(b.startedAt).getTime();
      return dateB - dateA;
    });
    return runs[0];
  }

  deleteRun(runId: string): boolean {
    const filePath = join(this.resultsDir, runId + '.json');
    if (existsSync(filePath)) {
      unlinkSync(filePath);
      return true;
    }
    return false;
  }

  // --- Private Methods ---

  private async runTaskForModel(
    provider: AIProvider,
    providerId: string,
    modelId: string,
    task: BenchmarkTask,
    signal: AbortSignal,
    useVibePreamble: boolean = false,
  ): Promise<BenchmarkTaskResult> {
    const startTime = performance.now();
    let firstTokenTime = 0;
    let accumulatedText = '';
    let outputTokens = 0;
    const toolCallsReceived: Array<{ name: string; arguments: Record<string, unknown> }> = [];

    // Use Anthropic XML prompt format — neutral across all model families.
    // Avoids instruction-format biases (Mistral [INST], ChatML, etc.) by
    // standardizing on XML-tagged content that every model handles equally.
    
    // ─── Phase 14: Dynamic Optimization Integration ───
    // Objective: Benchmark models exactly as they perform in the main app environment.
    // 1. Shared KV-Cache Preamble: When enabled, prepends VIBE_PREAMBLE to 
    //    maximize KV-cache context reuse across local model runs.
    // 2. Per-Model Conditioning: Applies getOptimizedPrompt() which uses model-specific
    //    profiles (e.g., concise mode for <14b models) to match real-time agent behavior.
    
    let baseSystemPrompt = [
      '<role>expert programmer and technical assistant</role>',
      '<instructions>',
      'Complete each task precisely and concisely.',
      'Follow the stated requirements exactly.',
      'Return only what is requested — no extra explanation unless explicitly asked.',
      '</instructions>',
    ].join('\n');

    // Apply per-model dynamic optimizations (concise profiles, stripping examples, etc.)
    let finalSystemPrompt = getOptimizedPrompt(baseSystemPrompt, modelId);

    if (useVibePreamble) {
      finalSystemPrompt = VIBE_PREAMBLE + '\n\n' + finalSystemPrompt;
    }

    const messages = [
      {
        role: 'system' as const,
        content: finalSystemPrompt,
      },
      {
        role: 'user' as const,
        content: `<task>\n${task.prompt}\n</task>`,
      },
    ];

    const inputTokens = estimateTokenCount(messages.map((m) => m.content).join(' '));

    const taskAbort = new AbortController();
    const timeoutId = setTimeout(() => taskAbort.abort(), task.timeoutMs);

    let onParentAbort: (() => void) | null = null;
    if (signal.aborted) {
      clearTimeout(timeoutId);
      taskAbort.abort();
    } else {
      onParentAbort = (): void => {
        clearTimeout(timeoutId);
        taskAbort.abort();
      };
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const request: ProviderRequest = {
      model: modelId,
      messages,
      temperature: 0,
      maxTokens: 1024,
      signal: taskAbort.signal,
    };

    if (task.category === 'tool_use') {
      request.tools = BENCHMARK_TOOLS;
    }

    // ─── Phase 14: Reasoning & Thinking Optimizations ───
    // Objective: Incorporate advanced reasoning capabilities into benchmark runs.
    // Logic: If the model supports thinking (e.g. OpenAI o3/o4, local reasoning models)
    // and optimized mode is enabled, it applies the dynamic thinking budget or 
    // reasoning effort level defined in the user settings, ensuring benchmark accuracy
    // for high-reasoning tasks.
    const modelInfo = this.modelManager.getModel(modelId);
    if (useVibePreamble && modelInfo?.supportsThinking) {
      const settings = this.providerRegistry.getSettings();
      // Use thinking budget if set in the model definition, otherwise use reasoning effort
      const metadataBudget = modelInfo.metadata.thinkingBudget;
      if (metadataBudget) {
        request.enableThinking = true;
        request.thinkingBudget = parseInt(metadataBudget, 10) || 0;
      } else {
        request.reasoningEffort = (settings.defaultReasoningEffort as 'low' | 'medium' | 'high') ?? 'medium';
      }
    }

    try {
      for await (const chunk of provider.stream(request)) {
        if (taskAbort.signal.aborted) break;
        switch (chunk.type) {
          case 'text':
            if (firstTokenTime === 0) {
              firstTokenTime = performance.now();
            }
            accumulatedText += chunk.text;
            break;
          case 'tool_calls':
            if (firstTokenTime === 0) {
              firstTokenTime = performance.now();
            }
            for (const tc of chunk.toolCalls) {
              toolCallsReceived.push({ name: tc.name, arguments: tc.arguments });
              accumulatedText += JSON.stringify({ tool: tc.name, arguments: tc.arguments }) + '\n';
              log.info('[BenchmarkRunner] Tool call: ' + tc.name + '(' + JSON.stringify(tc.arguments) + ')');
            }
            break;
          case 'done':
            if (chunk.usage) {
              outputTokens = chunk.usage.completionTokens;
            }
            break;
          case 'error':
            clearTimeout(timeoutId);
            return {
              taskId: task.id,
              category: task.category,
              modelId,
              provider: providerId,
              response: '',
              prompt: task.prompt,
              score: 0,
              maxScore: 1,
              scoreDetails: { error: chunk.error },
              metrics: { ttftMs: 0, totalLatencyMs: 0, tokensPerSecond: 0, outputTokens: 0, estimatedCostUsd: null },
              error: chunk.error,
            };
        }
      }
    } catch (streamErr: unknown) {
      clearTimeout(timeoutId);
      const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
      if (taskAbort.signal.aborted && !signal.aborted) {
        return {
          taskId: task.id,
          category: task.category,
          modelId,
          provider: providerId,
          response: accumulatedText,
          prompt: task.prompt,
          score: 0,
          maxScore: 1,
          scoreDetails: { error: 'Task timed out after ' + task.timeoutMs + 'ms' },
          metrics: { ttftMs: 0, totalLatencyMs: task.timeoutMs, tokensPerSecond: 0, outputTokens: 0, estimatedCostUsd: null },
          error: 'Timeout',
        };
      }
      return {
        taskId: task.id,
        category: task.category,
        modelId,
        provider: providerId,
        response: accumulatedText,
        prompt: task.prompt,
        score: 0,
        maxScore: 1,
        scoreDetails: { error: errMsg },
        metrics: { ttftMs: 0, totalLatencyMs: 0, tokensPerSecond: 0, outputTokens: 0, estimatedCostUsd: null },
        error: errMsg,
      };
    } finally {
      clearTimeout(timeoutId);
      if (onParentAbort !== null) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }

    const endTime = performance.now();
    const ttftMs = firstTokenTime > 0 ? Math.round(firstTokenTime - startTime) : Math.round(endTime - startTime);
    const totalLatencyMs = Math.round(endTime - startTime);

    if (outputTokens === 0) {
      outputTokens = estimateTokenCount(accumulatedText);
    }

    const tokensPerSecond = totalLatencyMs > 0
      ? Math.round((outputTokens / (totalLatencyMs / 1000)) * 10) / 10
      : 0;

    const estimatedCostUsd = estimateCost(providerId, inputTokens, outputTokens);

    const { score, maxScore, details } = await scoreResponse(accumulatedText, task.scorer);

    const scoreDetails: Record<string, unknown> = { ...details };
    if (toolCallsReceived.length > 0) {
      scoreDetails.toolCalls = toolCallsReceived;
    }

    return {
      taskId: task.id,
      category: task.category,
      modelId,
      provider: providerId,
      response: accumulatedText,
      prompt: task.prompt,
      score,
      maxScore,
      scoreDetails,
      metrics: {
        ttftMs,
        totalLatencyMs,
        tokensPerSecond,
        outputTokens,
        estimatedCostUsd,
      },
    };
  }

  private aggregateModelResults(
    taskResults: BenchmarkTaskResult[],
    modelId: string,
    provider: string,
    displayName: string,
    isLocal: boolean,
  ): BenchmarkModelResult {
    const categoryScores: Record<string, number> = {};
    const categoryTaskCounts: Record<string, number> = {};

    for (const result of taskResults) {
      const cat = result.category;
      if (categoryScores[cat] === undefined) {
        categoryScores[cat] = 0;
        categoryTaskCounts[cat] = 0;
      }
      categoryScores[cat] += result.score;
      categoryTaskCounts[cat]++;
    }

    for (const cat of Object.keys(categoryScores)) {
      const count = categoryTaskCounts[cat];
      if (count > 0) {
        categoryScores[cat] = Math.round((categoryScores[cat] / count) * 1000) / 1000;
      }
    }

    let overallScore = 0;
    let totalWeight = 0;
    for (const [cat, score] of Object.entries(categoryScores)) {
      const weight = BENCHMARK_CATEGORY_WEIGHTS[cat as BenchmarkCategory] || 0;
      overallScore += score * weight;
      totalWeight += weight;
    }
    if (totalWeight > 0) {
      overallScore = Math.round((overallScore / totalWeight) * 1000) / 1000;
    }

    const validMetrics = taskResults.filter((r) => r.metrics.ttftMs > 0);
    const avgTtftMs = validMetrics.length > 0
      ? Math.round(validMetrics.reduce((s, r) => s + r.metrics.ttftMs, 0) / validMetrics.length)
      : 0;

    const avgTokensPerSecond = validMetrics.length > 0
      ? Math.round(validMetrics.reduce((s, r) => s + r.metrics.tokensPerSecond, 0) / validMetrics.length * 10) / 10
      : 0;

    const totalLatencyMs = Math.round(
      taskResults.reduce((s, r) => s + r.metrics.totalLatencyMs, 0),
    );

    let estimatedTotalCostUsd: number | null = null;
    const costs = taskResults.map((r) => r.metrics.estimatedCostUsd).filter((c): c is number => c !== null);
    if (costs.length > 0) {
      estimatedTotalCostUsd = Math.round(costs.reduce((s, c) => s + c, 0) * 1000000) / 1000000;
    }

    return {
      modelId,
      provider,
      displayName,
      isLocal,
      overallScore,
      categoryScores,
      avgTtftMs,
      avgTokensPerSecond,
      totalLatencyMs,
      estimatedTotalCostUsd,
      taskResults,
      completedAt: new Date().toISOString(),
    };
  }

  private feedResultsToMojoDojoBridge(run: BenchmarkRun): void {
    if (!this.mojoDojoBridge) return;

    for (const modelResult of run.modelResults) {
      try {
        const mojoBenchmarkResult: MojoDojoBenchmarkResult = {
          model: modelResult.modelId,
          suite: 'vibe-builtin',
          totalScore: modelResult.taskResults.reduce((sum, tr) => sum + tr.score, 0),
          maxScore: modelResult.taskResults.reduce((sum, tr) => sum + tr.maxScore, 0),
          percentage: modelResult.overallScore * 100,
          results: modelResult.taskResults.map((tr) => ({
            name: tr.taskId,
            score: tr.score,
            maxScore: tr.maxScore,
            latencyMs: tr.metrics.totalLatencyMs,
            response: tr.response,
          })),
          completedAt: modelResult.completedAt,
        };

        this.mojoDojoBridge.importBenchmarkResult(
          modelResult.modelId,
          mojoBenchmarkResult,
        );

        log.info(
          '[BenchmarkRunner] Fed calibration for ' + modelResult.modelId +
          ' to MojoDojoBridge (score=' + (modelResult.overallScore * 100).toFixed(1) + '%)',
        );
      } catch (bridgeErr: unknown) {
        const msg = bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr);
        log.warn('[BenchmarkRunner] Failed to feed results to MojoDojoBridge for ' + modelResult.modelId + ': ' + msg);
      }
    }

    try {
      this.mojoDojoBridge.buildPhaseCalibrations();
      log.info('[BenchmarkRunner] Rebuilt phase calibrations from benchmark results');
    } catch (phaseErr: unknown) {
      const msg = phaseErr instanceof Error ? phaseErr.message : String(phaseErr);
      log.warn('[BenchmarkRunner] Failed to rebuild phase calibrations: ' + msg);
    }
  }

  private emitProgress(progress: BenchmarkProgress): void {
    try {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:benchmark-progress', progress);
      }
    } catch (emitErr: unknown) {
      const msg = emitErr instanceof Error ? emitErr.message : String(emitErr);
      log.warn('[BenchmarkRunner] Failed to emit progress: ' + msg);
    }
  }

  private saveRun(run: BenchmarkRun): void {
    try {
      const filePath = join(this.resultsDir, run.id + '.json');
      writeFileSync(filePath, JSON.stringify(run, null, 2), 'utf-8');
      log.info('[BenchmarkRunner] Saved run ' + run.id);
    } catch (saveErr: unknown) {
      const msg = saveErr instanceof Error ? saveErr.message : String(saveErr);
      log.error('[BenchmarkRunner] Failed to save run: ' + msg);
    }
  }

  private loadRuns(): BenchmarkRun[] {
    const runs: BenchmarkRun[] = [];
    try {
      if (!existsSync(this.resultsDir)) return runs;
      const files = readdirSync(this.resultsDir).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const raw = readFileSync(join(this.resultsDir, file), 'utf-8');
          const run = JSON.parse(raw) as BenchmarkRun;
          runs.push(run);
        } catch (parseErr: unknown) {
          const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          log.warn('[BenchmarkRunner] Failed to parse run file ' + file + ': ' + msg);
        }
      }
    } catch (readErr: unknown) {
      const msg = readErr instanceof Error ? readErr.message : String(readErr);
      log.error('[BenchmarkRunner] Failed to list benchmark runs: ' + msg);
    }
    return runs;
  }

  /**
   * Export a benchmark run as JSONL training data for mojodojo fine-tuning.
   * Each task result becomes a training row: { prompt, response, score, model, category }.
   * Returns the JSONL content string (caller decides how to save/send).
   */
  exportRunAsTrainingData(runId: string): { jsonl: string; rowCount: number } | null {
    const runs = this.loadRuns();
    const run = runs.find(r => r.id === runId);
    if (!run) return null;

    const rows: string[] = [];
    for (const modelResult of run.modelResults) {
      for (const taskResult of modelResult.taskResults) {
        const row = {
          messages: [
            { role: 'system', content: 'You are a helpful coding assistant. Answer precisely and concisely.' },
            { role: 'user', content: redactSecrets(taskResult.prompt ?? taskResult.taskId, { force: true }) },
            { role: 'assistant', content: redactSecrets(taskResult.response, { force: true }) },
          ],
          metadata: {
            source: 'vibe-benchmark',
            runId: run.id,
            model: modelResult.modelId,
            provider: modelResult.provider,
            category: taskResult.category,
            score: taskResult.score,
            maxScore: taskResult.maxScore,
            scoreRatio: taskResult.maxScore > 0 ? taskResult.score / taskResult.maxScore : 0,
            ttftMs: taskResult.metrics.ttftMs,
            tokensPerSecond: taskResult.metrics.tokensPerSecond,
          },
        };
        rows.push(JSON.stringify(row));
      }
    }
    return { jsonl: rows.join('\n') + '\n', rowCount: rows.length };
  }

  /**
   * Export a benchmark run to mojodojo's HTTP API for training.
   * mojodojo must be running (`mojodojo serve`).
   * Returns the mojodojo response or error.
   */
  async exportToMojodojo(
    runId: string,
    mojoUrl = 'http://localhost:9302',
  ): Promise<{ success: boolean; message?: string; error?: string }> {
    const data = this.exportRunAsTrainingData(runId);
    if (!data) {
      return { success: false, error: 'Benchmark run not found: ' + runId };
    }

    // Write JSONL to a temp file for mojodojo training
    const tempPath = join(this.resultsDir, `export_${runId}.jsonl`);
    try {
      writeFileSync(tempPath, data.jsonl, 'utf-8');
    } catch (writeErr: unknown) {
      const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
      return { success: false, error: 'Failed to write export file: ' + msg };
    }

    // POST to mojodojo /api/train for validation (dry run first)
    try {
      const response = await fetch(`${mojoUrl}/api/train`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dataset: tempPath,
          dry_run: true,
          // No model hardcoded — let mojodojo use its configured default
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        const errBody = await response.text();
        return { success: false, error: `mojodojo responded ${response.status}: ${errBody}` };
      }

      const result = await response.json() as { status: string; training_plan?: Record<string, unknown> };
      log.info('[BenchmarkRunner] Exported ' + data.rowCount + ' rows to mojodojo: ' + result.status);
      return {
        success: true,
        message: `Exported ${data.rowCount} training rows to ${tempPath}. mojodojo status: ${result.status}`,
      };
    } catch (fetchErr: unknown) {
      const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
        return {
          success: false,
          error: `Cannot reach mojodojo at ${mojoUrl}. Start it with: mojodojo serve`,
        };
      }
      return { success: false, error: 'mojodojo export failed: ' + msg };
    }
  }

  /**
   * Generate benchmark tasks from the user's actual codebase via self-play.
   * Scans source files for functions and creates completion, explanation,
   * refactor, and bugfix tasks heuristically — no LLM calls involved.
   */
  async generateSelfPlayTasks(config: SelfPlayConfig): Promise<BenchmarkTask[]> {
    const sourceDir = config.sourceDir;
    if (!existsSync(sourceDir)) {
      log.warn('[BenchmarkRunner] Source directory does not exist: ' + sourceDir);
      return [];
    }

    const files = scanSourceFiles(sourceDir);
    if (files.length === 0) {
      log.warn('[BenchmarkRunner] No source files found in ' + sourceDir);
      return [];
    }

    // Sort for determinism
    files.sort();

    const allFunctions: ParsedFunction[] = [];
    const fileContents = new Map<string, string>();

    for (const file of files) {
      try {
        const content = readFileSync(file, 'utf-8');
        fileContents.set(file, content);
        const fns = extractFunctions(file, content);
        allFunctions.push(...fns);
      } catch (readErr: unknown) {
        const msg = readErr instanceof Error ? readErr.message : String(readErr);
        log.warn('[BenchmarkRunner] Failed to read file ' + file + ': ' + msg);
      }
    }

    if (allFunctions.length === 0) {
      log.warn('[BenchmarkRunner] No functions found in source files');
      return [];
    }

    // Sort for determinism: file path + function name
    allFunctions.sort((a, b) => {
      const keyA = a.filePath + ':' + a.name;
      const keyB = b.filePath + ':' + b.name;
      return keyA.localeCompare(keyB);
    });

    const taskCount = config.taskCount > 0 ? config.taskCount : 5;
    const categories: SelfPlayCategory[] = config.categories.length > 0
      ? config.categories
      : ['completion', 'explanation', 'refactor', 'bugfix'];

    const tasks: BenchmarkTask[] = [];

    for (let i = 0; i < taskCount; i++) {
      const category = categories[i % categories.length];
      const fn = allFunctions[i % allFunctions.length];
      const fileContent = fileContents.get(fn.filePath) ?? '';

      let task: BenchmarkTask | null = null;

      switch (category) {
        case 'completion':
          task = createCompletionTask(fn);
          break;
        case 'explanation':
          task = createExplanationTask(fn, fileContent);
          break;
        case 'refactor':
          task = createRefactorTask(fn);
          break;
        case 'bugfix': {
          // Try current function, then subsequent ones for a suitable mutation
          for (let j = 0; j < allFunctions.length; j++) {
            const candidate = allFunctions[(i + j) % allFunctions.length];
            task = createBugfixTask(candidate);
            if (task) break;
          }
          break;
        }
      }

      if (task) {
        tasks.push(task);
      }
    }

    log.info('[BenchmarkRunner] Generated ' + tasks.length + ' self-play tasks from ' + allFunctions.length + ' functions in ' + files.length + ' files');
    return tasks;
  }

}
