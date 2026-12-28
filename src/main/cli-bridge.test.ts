import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeCliEvents, deniedTools, helpFlags, pickFlag, probeCli, toolResultText, type CliEvent } from './cli-bridge';
import { ClaudeCodeBridge, claudeArgs, claudeEnv, claudeModel, describeClaudeAuth, DEFAULT_CLAUDE_CONFIG, READ_ONLY_TOOLS, WRITE_TOOLS, EXEC_TOOLS } from './claudecode-bridge';
import { QwenCodeBridge, qwenArgs, qwenEnv, qwenBackend, qwenPlanModeEnforcementError, ollamaOpenAiUrl, DEFAULT_QWENCODE_CONFIG } from './qwencode-bridge';
import { claudeProjectDir, qwenProjectDirs, describeSession, listCliSessions } from './cli-sessions';
import { readQwenCodeConfig, qwenModel } from './qwencode-settings';
import { cliToolsFor, cliApproval } from './orchestrator/claude-code/cli-tools';
import { HermesAgentBridge, HermesTranslator, hermesArgs, hermesMessage, DEFAULT_HERMES_CONFIG } from './hermesagent-bridge';

/**
 * The Claude Code and Qwen Code bridges. The command-line tools here are stand-ins: small
 * programs that behave as the real ones do in the ways that matter (the real `claude`
 * refuses stream-json without --verbose, reads the message from standard input, and puts
 * tool results inside `user` messages). Whether a real account answers is not tested here.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cli-test-'));

/** Writes a stand-in program and gives back its path. */
function program(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

const FAKE_CLAUDE = program('claude', `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (stand-in)'); process.exit(0); }
if (args[0] === '--help') { console.log('--print --output-format --verbose --permission-mode --allowedTools --model --resume'); process.exit(0); }
if (!args.includes('--verbose')) { console.error('Error: When using --print, --output-format=stream-json requires --verbose'); process.exit(1); }
let said = '';
process.stdin.on('data', (d) => { said += d; });
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify(o));
  const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  const session_id = resumed || 'sess-1';
  out({ type: 'system', subtype: 'init', session_id, tools: ['Read'], model: 'stand-in' });
  if (said === 'fail quietly') { console.error('error: unknown option --nope'); process.exit(1); }
  if (said === 'wait') { setTimeout(() => {}, 60000); return; }
  console.log('not json at all');
  out({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'text', text: 'heard: ' + said }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }] } });
  out({ type: 'user', session_id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'file text' }], is_error: false }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id, total_cost_usd: 0.25, num_turns: 2,
        permission_denials: said === 'needs bash' ? [{ tool_name: 'Bash' }, { tool_name: 'Bash' }, { tool_name: 'Write' }] : [],
        args });
});
`);

const QWEN_BODY = (help: string): string => `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.1'); process.exit(0); }
if (args[0] === '--help') { console.log(${JSON.stringify(help)}); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'system', subtype: 'session_start', session_id: 'q-1', model: 'm' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'q-1',
    args, base: process.env.OPENAI_BASE_URL || null, key: process.env.OPENAI_API_KEY || null }));
});
`;
const QWEN_NEW_HELP = '-p, --prompt  --output-format  --include-partial-messages  --approval-mode [plan|default|auto-edit|yolo]  --allowed-tools  --exclude-tools  --model  --resume  --continue  --system-prompt  --append-system-prompt  --max-session-turns  --auth-type';
const QWEN_OLD_HELP = '-p, --prompt  --output-format  --approval-mode [plan, default, auto_edit, yolo]  --allowedTools  --model  --resume  --yolo';

type Seen = { events: CliEvent[]; statuses: Array<Record<string, unknown>>; errors: string[]; raw: string[]; stderr: string };

/** Sends one message and waits for the turn to end. */
function turn(bridge: ClaudeCodeBridge | QwenCodeBridge | HermesAgentBridge, message: string): Promise<Seen> {
  return new Promise((resolve) => {
    const seen: Seen = { events: [], statuses: [], errors: [], raw: [], stderr: '' };
    const onEvent = (e: CliEvent): void => { seen.events.push(e); };
    const onError = (e: Error): void => { seen.errors.push(e.message); };
    const onRaw = (l: string): void => { seen.raw.push(l); };
    const onErr = (t: string): void => { seen.stderr += t; };
    const onStatus = (s: Record<string, unknown>): void => {
      seen.statuses.push(s);
      if (s.running === false) {
        bridge.off('event', onEvent); bridge.off('error', onError); bridge.off('raw', onRaw); bridge.off('stderr', onErr); bridge.off('status', onStatus);
        resolve(seen);
      }
    };
    bridge.on('event', onEvent); bridge.on('error', onError); bridge.on('raw', onRaw); bridge.on('stderr', onErr); bridge.on('status', onStatus);
    bridge.send(message);
  });
}

describe('reading a command-line tool\'s stream', () => {
  it('turns a tool result inside a user message into the event the panels look for', () => {
    const events = normalizeCliEvents({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'a', content: 'plain', is_error: false },
      { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }], is_error: true },
      { type: 'text', text: 'the person\'s own words' },
    ] } });
    expect(events).toEqual([
      { type: 'tool_result', tool_use_id: 'a', content: 'plain', is_error: false },
      { type: 'tool_result', tool_use_id: 'b', content: 'one\ntwo', is_error: true },
    ]);
    expect(normalizeCliEvents({ type: 'user', message: { role: 'user', content: 'hello' } })).toEqual([]);
    expect(toolResultText(null)).toBe('');
  });

  it('gives a failed result words to show, and passes everything else through', () => {
    const [failed] = normalizeCliEvents({ type: 'result', subtype: 'error_max_turns', session_id: 's' });
    expect(failed.is_error).toBe(true);
    expect(failed.result).toBe('The turn limit was reached before the work was finished.');
    expect(failed.error_message).toBe(failed.result);
    const [ok] = normalizeCliEvents({ type: 'result', subtype: 'success', is_error: false, result: 'fine', cost_usd: 0.5 });
    expect([ok.is_error, ok.result, ok.total_cost_usd]).toEqual([false, 'fine', 0.5]);
    const init = { type: 'system', subtype: 'init', session_id: 's' };
    expect(normalizeCliEvents(init)).toEqual([init]);
    expect(normalizeCliEvents('nonsense')).toEqual([]);
    expect(normalizeCliEvents({ no: 'type' })).toEqual([]);
  });

  it('says which tools were refused', () => {
    expect(deniedTools({ type: 'result', permission_denials: [] })).toBe('');
    expect(deniedTools({ type: 'result' })).toBe('');
    const said = deniedTools({ type: 'result', permission_denials: [{ tool_name: 'Bash' }, { tool_name: 'Bash' }, { tool_name: 'Write' }] });
    expect(said).toContain('It was not allowed to use: Bash (2 times), Write.');
  });

  it('reads the flags a tool lists, and picks the spelling it has', () => {
    const flags = helpFlags('  -p, --prompt <text>\n  --allowed-tools <list>   see --help\n  not--a-flag');
    expect([...flags].sort()).toEqual(['--allowed-tools', '--help', '--prompt']);
    expect(pickFlag({ flags }, '--allowed-tools', '--allowedTools')).toBe('--allowed-tools');
    expect(pickFlag({ flags }, '--thinking')).toBe(null);
    // When the help could not be read, nothing is known, so nothing is held back.
    expect(pickFlag({ flags: new Set() }, '--thinking')).toBe('--thinking');
  });
});

describe('the arguments Claude Code is started with', () => {
  it('always asks for verbose stream-json and never carries the message', () => {
    const args = claudeArgs({ ...DEFAULT_CLAUDE_CONFIG, cwd: '/x' }, null);
    expect(args.slice(0, 4)).toEqual(['--print', '--output-format', 'stream-json', '--verbose']);
    expect(args).toContain('--permission-mode');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(READ_ONLY_TOOLS.join(','));
    expect(args.includes('--resume')).toBe(false);
  });

  it('maps each permission mode, resuming and forking', () => {
    const base = { ...DEFAULT_CLAUDE_CONFIG, cwd: '/x' };
    const bypass = claudeArgs({ ...base, permissionMode: 'bypassPermissions' }, null);
    expect(bypass).toContain('--dangerously-skip-permissions');
    expect(bypass.includes('--allowedTools')).toBe(false);
    expect(claudeArgs({ ...base, permissionMode: 'default' }, null).includes('--permission-mode')).toBe(false);
    const plan = claudeArgs({ ...base, permissionMode: 'plan', model: 'sonnet', sessionName: 'work', forkOnResume: true, extraArgs: ['--max-turns', '3'] }, 'abc');
    expect(plan.join(' ')).toContain('--permission-mode plan');
    expect(plan.join(' ')).toContain('--model sonnet --name work --resume abc --fork-session --max-turns 3');
    // The older switch still means "skip every check".
    expect(claudeArgs({ ...base, dangerouslySkipPermissions: true }, null)).toContain('--dangerously-skip-permissions');
  });

  it('only passes on a model that is one of Claude\'s', () => {
    expect(claudeModel('claude-sonnet-4-20250514')).toBe('claude-sonnet-4-20250514');
    expect(claudeModel('opus')).toBe('opus');
    expect(claudeModel('qwen3-coder')).toBe(undefined);
    expect(claudeModel('llama3.2:latest')).toBe(undefined);
    expect(claudeModel('')).toBe(undefined);
  });

  it('keeps API keys out of the CLI only when the subscription is asked for', () => {
    const base = { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', PATH: '/bin' };
    expect(claudeEnv({ auth: 'inherit' }, base)).toEqual(base);
    expect(claudeEnv({}, base)).toEqual(base);
    expect(claudeEnv({ auth: 'subscription' }, base)).toEqual({ PATH: '/bin' });
    expect(base.ANTHROPIC_API_KEY).toBe('k');
  });

  it('says in words what will be billed', () => {
    const none = describeClaudeAuth('2.1.0', '{"loggedIn":false,"authMethod":"none"}', 'inherit');
    expect([none.loggedIn, none.method]).toEqual([false, 'none']);
    expect(none.summary).toContain('claude auth login');
    const key = describeClaudeAuth('2.1.0', '{"loggedIn":true,"authMethod":"api_key","apiKeySource":"ANTHROPIC_API_KEY"}', 'inherit');
    expect(key.summary).toContain('will bill the API key from ANTHROPIC_API_KEY, not a Claude subscription');
    const account = describeClaudeAuth('2.1.0', '{"loggedIn":true,"authMethod":"claude.ai"}', 'subscription');
    expect(account.summary).toContain('counts against that subscription');
    expect(describeClaudeAuth(null, 'not json', 'inherit').loggedIn).toBe(false);
  });
});

describe('the arguments and environment Qwen Code is started with', () => {
  const config = { ...DEFAULT_QWENCODE_CONFIG, cwd: '/x', permissionMode: 'auto-edit' as const, model: 'qwen3:8b', enableThinking: true, sessionName: 'work', excludeTools: ['task'] };

  it('uses the spellings the installed version lists', () => {
    const now = qwenArgs(config, 's1', 'hello', { flags: helpFlags(QWEN_NEW_HELP), help: QWEN_NEW_HELP });
    const line = now.args.join(' ');
    expect(line).toContain('--output-format stream-json --include-partial-messages --approval-mode auto-edit --allowed-tools read_file,');
    expect(line).toContain('--model qwen3:8b --resume s1');
    expect(line).toContain('--exclude-tools task');
    expect(now.args[now.args.length - 1]).toBe('--prompt=hello');
    // This version lists neither --thinking nor --name: left out, and said.
    expect(now.args.includes('--thinking')).toBe(false);
    expect(now.notes.length).toBe(2);
    expect(now.notes.join(' ')).toContain('no --thinking option');

    const old = qwenArgs(config, null, '-starts with a dash', { flags: helpFlags(QWEN_OLD_HELP), help: QWEN_OLD_HELP });
    expect(old.args.join(' ')).toContain('--approval-mode auto_edit --allowedTools read_file,');
    expect(old.args.includes('--include-partial-messages')).toBe(false);
    expect(old.args[old.args.length - 1]).toBe('--prompt=-starts with a dash');
    expect(old.notes.join(' ')).toContain('excluded tools');
  });

  it('holds nothing back when the help could not be read', () => {
    const blind = qwenArgs(config, null, 'hi', { flags: new Set(), help: '' });
    expect(blind.notes).toEqual([]);
    expect(blind.args).toContain('--thinking');
  });

  it('rejects plan-mode turns before spawning when required enforcement flags are unsupported, while preserving supported and non-plan turns', async () => {
    const planCfg = {
      ...DEFAULT_QWENCODE_CONFIG,
      cwd: '/x',
      permissionMode: 'plan' as const,
      excludeTools: ['write_file', 'run_shell_command'],
    };
    // Supported CLI (advertises --approval-mode, --allowed-tools, --exclude-tools) passes
    expect(qwenPlanModeEnforcementError(planCfg, { flags: helpFlags(QWEN_NEW_HELP), help: QWEN_NEW_HELP })).toBeNull();
    // Older CLI lacking --exclude-tools fails closed
    expect(qwenPlanModeEnforcementError(planCfg, { flags: helpFlags(QWEN_OLD_HELP), help: QWEN_OLD_HELP })).toContain('--exclude-tools');
    // Unreadable help fails closed in plan mode
    expect(qwenPlanModeEnforcementError(planCfg, { flags: new Set(), help: '' })).toContain('did not report supported flags');
    // Non-plan turns are unaffected on older CLIs or unreadable help
    expect(qwenPlanModeEnforcementError(config, { flags: helpFlags(QWEN_OLD_HELP), help: QWEN_OLD_HELP })).toBeNull();
    expect(qwenPlanModeEnforcementError(config, { flags: new Set(), help: '' })).toBeNull();

    // End-to-end bridge test: stand-in qwen without --exclude-tools must NOT be spawned for plan mode
    const spawnMarker = path.join(dir, 'qwen-old-spawned.txt');
    const oldQwen = program('qwen-old-plan-test', `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.1.0'); process.exit(0); }
if (args[0] === '--help') { console.log('--output-format --approval-mode --allowedTools --prompt'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(spawnMarker)}, 'spawned');
process.exit(0);
`);
    const bridge = new QwenCodeBridge(planCfg);
    bridge.binary = oldQwen;
    const errors: string[] = [];
    bridge.on('error', (err: Error) => errors.push(err.message));
    await new Promise<void>((resolve) => {
      bridge.on('status', (s: { running: boolean }) => { if (!s.running) resolve(); });
      bridge.send('plan something');
    });
    expect(errors.some((e) => e.includes('--exclude-tools'))).toBe(true);
    expect(fs.existsSync(spawnMarker)).toBe(false);
  });

  it('points qwen at Ollama through its OpenAI-compatible address, or leaves its account alone', () => {
    expect(ollamaOpenAiUrl('192.168.0.27:11434/')).toBe('http://192.168.0.27:11434/v1');
    expect(ollamaOpenAiUrl('http://0.0.0.0')).toBe('http://127.0.0.1:11434/v1');
    expect(ollamaOpenAiUrl(undefined)).toBe('http://localhost:11434/v1');
    expect(ollamaOpenAiUrl('http://h:1/v1')).toBe('http://h:1/v1');

    const local = { ...config, ollamaUrl: 'http://192.168.0.27:11434' };
    expect(qwenBackend(local)).toBe('ollama');
    const env = qwenEnv(local, { PATH: '/bin', OPENAI_API_KEY: 'real-key' });
    expect([env.OPENAI_BASE_URL, env.OPENAI_API_KEY, env.OPENAI_MODEL]).toEqual(['http://192.168.0.27:11434/v1', 'ollama', 'qwen3:8b']);
    expect(qwenArgs(local, null, 'x', { flags: helpFlags(QWEN_NEW_HELP), help: QWEN_NEW_HELP }).args.join(' ')).toContain('--auth-type openai');

    // The person's own account: nothing of theirs is overridden, even with an address saved.
    const own = { ...local, backend: 'account' as const };
    expect(qwenBackend(own)).toBe('account');
    expect(qwenEnv(own, { PATH: '/bin', OPENAI_API_KEY: 'real-key' })).toEqual({ PATH: '/bin', OPENAI_API_KEY: 'real-key' });
    expect(qwenArgs(own, null, 'x', { flags: helpFlags(QWEN_NEW_HELP), help: QWEN_NEW_HELP }).args.includes('--auth-type')).toBe(false);
    expect(qwenBackend(config)).toBe('account');
  });

  it('reads the local model from Vibe\'s settings and passes on only models qwen has', () => {
    const file = path.join(dir, 'provider_settings.json');
    fs.writeFileSync(file, JSON.stringify({ providers: { ollama: { baseUrl: 'http://h:11434', model: 'qwen3:8b' } } }));
    expect(readQwenCodeConfig(file)).toEqual({ model: 'qwen3:8b', ollamaUrl: 'http://h:11434' });
    expect(readQwenCodeConfig(path.join(dir, 'missing.json'))).toEqual({});
    expect(qwenModel('qwen3:8b', 'claude-sonnet-4-20250514')).toBe('qwen3:8b');
    expect(qwenModel(undefined, 'claude-sonnet-4-20250514')).toBe(undefined);
    expect(qwenModel(undefined, 'qwen3-coder')).toBe('qwen3-coder');
  });
});

describe('what an agent may do, as the CLI\'s own tools', () => {
  const groups = { read: READ_ONLY_TOOLS, write: WRITE_TOOLS, exec: EXEC_TOOLS };
  it('gives reading always, and the rest only as far as the agent and the approval setting go', () => {
    const builder = ['read_file', 'write_file', 'bash', 'git_status'];
    expect(cliToolsFor(['read_file', 'glob'], groups)).toEqual([...READ_ONLY_TOOLS]);
    expect(cliToolsFor(builder, groups)).toEqual([...READ_ONLY_TOOLS, ...WRITE_TOOLS, ...EXEC_TOOLS]);
    expect(cliToolsFor(builder, groups, 'edits')).toEqual([...READ_ONLY_TOOLS, ...WRITE_TOOLS]);
    expect(cliToolsFor(builder, groups, 'read')).toEqual([...READ_ONLY_TOOLS]);
    expect([cliApproval('autoApproveAll'), cliApproval('destructiveReqConfirm'), cliApproval('allReqApproval'), cliApproval(undefined)]).toEqual(['all', 'edits', 'read', 'edits']);
    // None of Vibe's own tool names reaches the CLI.
    expect(cliToolsFor(builder, groups).includes('read_file')).toBe(false);
  });
});

describe('finding past sessions', () => {
  it('looks where Claude Code really keeps them', () => {
    expect(claudeProjectDir('/home/me/my_app.v2', '/home/me')).toBe('/home/me/.claude/projects/-home-me-my-app-v2');
    expect(qwenProjectDirs('/w/app', '/h')[0]).toBe('/h/.qwen/projects/-w-app/chats');
    expect(qwenProjectDirs('/w/app', '/h')).toContain('/h/.qwen/projects/w-app');
  });

  it('shows the first thing the person said, not the bookkeeping before it', () => {
    const head = [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '<system-reminder>ignore</system-reminder>' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Fix the\n login page' }] } }),
      JSON.stringify({ type: 'custom-title', customTitle: 'login work' }),
      '{"type":"assistant","message":{"content":"cut sho',
    ].join('\n');
    expect(describeSession(head)).toEqual({ name: 'login work', preview: 'Fix the login page' });
    expect(describeSession('')).toEqual({ name: '', preview: '' });
  });

  it('lists the newest first from the first folder that has any', () => {
    const empty = path.join(dir, 'none');
    const full = path.join(dir, 'sessions');
    fs.mkdirSync(full);
    fs.writeFileSync(path.join(full, 'old.jsonl'), JSON.stringify({ type: 'user', message: { content: 'older' } }) + '\n');
    fs.writeFileSync(path.join(full, 'new.jsonl'), JSON.stringify({ type: 'user', message: { content: 'newer' } }) + '\n');
    fs.writeFileSync(path.join(full, 'notes.txt'), 'not a session');
    fs.utimesSync(path.join(full, 'old.jsonl'), new Date(1000), new Date(1000));
    const found = listCliSessions([empty, full]);
    expect(found.map((s) => [s.id, s.preview])).toEqual([['new', 'newer'], ['old', 'older']]);
    expect(listCliSessions([empty])).toEqual([]);
  });
});

describe('a turn with Claude Code', () => {
  it('sends the message on standard input and hands back the events in order', async () => {
    const bridge = new ClaudeCodeBridge({ cwd: dir });
    bridge.binary = FAKE_CLAUDE;
    const seen = await turn(bridge, '-a message that starts with a dash');
    expect(seen.errors).toEqual([]);
    expect(seen.events.map((e) => e.type)).toEqual(['system', 'assistant', 'tool_result', 'result']);
    const said = (seen.events[1].message as { content: Array<{ text?: string }> }).content[0].text;
    expect(said).toBe('heard: -a message that starts with a dash');
    expect(seen.events[2]).toEqual({ type: 'tool_result', tool_use_id: 't1', content: 'file text', is_error: false });
    expect(seen.raw).toEqual(['not json at all']);
    // One status when it starts, one when it ends.
    expect(seen.statuses.map((s) => s.running)).toEqual([true, false]);
    expect(seen.statuses[1].exitCode).toBe(0);
    expect(bridge.sessionId).toBe('sess-1');
    expect(bridge.isRunning).toBe(false);

    // The next message continues the same session.
    const again = await turn(bridge, 'second');
    const args = again.events[again.events.length - 1].args as string[];
    expect(args.join(' ')).toContain('--resume sess-1');
    expect(args.includes('second')).toBe(false);
  });

  it('tells the person when a tool was refused', async () => {
    const bridge = new ClaudeCodeBridge({ cwd: dir });
    bridge.binary = FAKE_CLAUDE;
    const seen = await turn(bridge, 'needs bash');
    expect(seen.errors.length).toBe(1);
    expect(seen.errors[0]).toContain('Claude Code: It was not allowed to use: Bash (2 times), Write.');
    expect(seen.statuses[1].error).toBe(undefined);
  });

  it('passes on what the tool said when it stops without an answer', async () => {
    const bridge = new ClaudeCodeBridge({ cwd: dir });
    bridge.binary = FAKE_CLAUDE;
    const seen = await turn(bridge, 'fail quietly');
    expect(seen.errors.length).toBe(1);
    expect(seen.errors[0]).toContain('Claude Code stopped before giving an answer (exit code 1).');
    expect(seen.errors[0]).toContain('error: unknown option --nope');
    expect(String(seen.statuses[1].error)).toContain('unknown option');
    expect(bridge.isRunning).toBe(false);
  });

  it('says how to install it when the program is missing', async () => {
    const bridge = new ClaudeCodeBridge({ cwd: dir });
    bridge.binary = path.join(dir, 'no-such-claude');
    const seen = await turn(bridge, 'hello');
    expect(seen.errors.length).toBe(1);
    expect(seen.errors[0]).toContain('was not found');
    expect(seen.errors[0]).toContain('claude auth login');
    expect(seen.statuses.map((s) => s.running)).toEqual([true, false]);
  });

  it('stops a running turn once, and can be used again afterwards', async () => {
    const bridge = new ClaudeCodeBridge({ cwd: dir });
    bridge.binary = FAKE_CLAUDE;
    const statuses: Array<Record<string, unknown>> = [];
    const collect = (s: Record<string, unknown>): void => { statuses.push(s); };
    bridge.on('status', collect);
    const started = new Promise<void>((resolve) => bridge.once('event', () => resolve()));
    bridge.send('wait');
    await started;
    expect(bridge.isRunning).toBe(true);
    bridge.abort();
    expect(bridge.isRunning).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    bridge.off('status', collect);
    expect(statuses).toEqual([{ running: true }, { running: false, aborted: true }]);

    const seen = await turn(bridge, 'after the stop');
    expect(seen.events.map((e) => e.type)).toEqual(['system', 'assistant', 'tool_result', 'result']);
    bridge.newSession();
    expect(bridge.sessionId).toBe(null);
  });
});

describe('a turn with Qwen Code', () => {
  it('starts the installed version with flags it has, pointed at Ollama', async () => {
    const qwen = program('qwen-new', QWEN_BODY(QWEN_NEW_HELP));
    const probe = await probeCli(qwen);
    expect([probe.installed, probe.version, probe.flags.has('--allowed-tools')]).toEqual([true, '0.0.1', true]);

    const bridge = new QwenCodeBridge({ cwd: dir, ollamaUrl: 'http://192.168.0.27:11434', model: 'qwen3:8b', enableThinking: true });
    bridge.binary = qwen;
    const seen = await turn(bridge, 'hello there');
    expect(seen.errors).toEqual([]);
    const result = seen.events[seen.events.length - 1];
    const args = (result.args as string[]).join(' ');
    expect(args).toContain('--allowed-tools read_file,');
    expect(args).toContain('--auth-type openai');
    expect(args).toContain('--prompt=hello there');
    expect(args.includes('--thinking')).toBe(false);
    expect([result.base, result.key]).toEqual(['http://192.168.0.27:11434/v1', 'ollama']);
    expect(seen.stderr).toContain('no --thinking option');
    expect(bridge.sessionId).toBe('q-1');

    // What was left out is said once, not on every turn.
    const again = await turn(bridge, 'more');
    expect(again.stderr).toBe('');
    expect((again.events[again.events.length - 1].args as string[]).join(' ')).toContain('--resume q-1');
  });

  it('works with an older version\'s spellings', async () => {
    const qwen = program('qwen-old', QWEN_BODY(QWEN_OLD_HELP));
    const bridge = new QwenCodeBridge({ cwd: dir, permissionMode: 'auto-edit', backend: 'account' });
    bridge.binary = qwen;
    const seen = await turn(bridge, 'hi');
    const result = seen.events[seen.events.length - 1];
    expect((result.args as string[]).join(' ')).toContain('--approval-mode auto_edit --allowedTools read_file,');
    expect(result.base).toBe(null);
  });

  it('says how to install it when the program is missing', async () => {
    const bridge = new QwenCodeBridge({ cwd: dir });
    bridge.binary = path.join(dir, 'no-such-qwen');
    const seen = await turn(bridge, 'hello');
    expect(seen.errors.length).toBe(1);
    expect(seen.errors[0]).toContain('npm install -g @qwen-code/qwen-code');
  });
});

// ─── Hermes Agent ────────────────────────────────────────────────────────────

const HERMES_HELP = '-q, --query  --query-file PATH  --oneshot  -m, --model  -t, --toolsets  --provider  -Q, --quiet  --format stream-json  --resume  --continue  --yolo  --max-turns';
const HERMES_OLD_HELP = '-q, --query  -m, --model  -t, --toolsets  --provider  -Q, --quiet  --resume  --continue  --yolo';

/** A stand-in `hermes`: flat events, the message on standard input, flags under `chat`. */
const hermesProgram = (name: string, help: string): string => program(name, `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('Hermes Agent v9.9.9'); process.exit(0); }
if (args.includes('--help')) { console.log(${JSON.stringify(help)}); process.exit(0); }
const z = args.indexOf('-z');
if (z >= 0) { console.log('plain answer to: ' + args[z + 1]); process.exit(0); }
if (args[0] !== 'chat' || !args.includes('--format')) { console.error('usage: hermes chat ...'); process.exit(2); }
let said = '';
process.stdin.on('data', (d) => { said += d; });
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify({ timestamp: 1, ...o }));
  out({ type: 'system', subtype: 'init', model: 'm', session_id: 'h-1' });
  if (said === 'circles') {
    const again = () => { out({ type: 'tool_use', name: 'read_file', input: { path: 'a' } }); out({ type: 'tool_result', name: 'read_file', output: 'x', is_error: false }); };
    again(); again(); again();
    setTimeout(() => {}, 60000);
    return;
  }
  if (said === 'distinct-long-commands') {
    const prefix = 'cd /home/loudmumble/Desktop/my-very-long-workspace-project-path/backend/modules && cat << EOF > ';
    for (const file of ['file1.js', 'file2.js', 'file3.js']) {
      out({ type: 'tool_use', name: 'execute_command', input: { command: prefix + file } });
      out({ type: 'tool_result', name: 'execute_command', output: 'ok', is_error: false });
    }
    out({ type: 'text', text: 'Wrote all 3 files.' });
    out({ type: 'result', session_id: 'h-1', exit_code: 0, text: 'Wrote all 3 files.', tokens: { input: 10, output: 4, total: 14 }, duration_ms: 5 });
    return;
  }
  out({ type: 'text', text: 'Looking' });
  out({ type: 'text', text: ' now.' });
  out({ type: 'tool_use', name: 'read_file', input: { path: 'a.txt' } });
  out({ type: 'tool_use', name: 'execute_command', input: { command: 'ls' } });
  out({ type: 'tool_result', name: 'execute_command', output: 'a.txt', duration_ms: 3, is_error: false });
  out({ type: 'tool_result', name: 'read_file', output: 'hello', duration_ms: 2, is_error: false });
  out({ type: 'text', text: 'Done: ' + said });
  out({ type: 'result', session_id: 'h-1', exit_code: said === 'fail' ? 1 : 0, text: 'Done: ' + said, tokens: { input: 10, output: 4, total: 14 }, duration_ms: 9,
        ...(said === 'fail' ? { error: 'the provider refused the key' } : {}), args });
});
`);

describe('Hermes Agent', () => {
  const config = { ...DEFAULT_HERMES_CONFIG, cwd: '/x' };

  it('is started the way `hermes chat` documents, with the message on standard input', () => {
    const plan = hermesArgs({ ...config, permissionMode: 'yolo', model: 'anthropic/claude-sonnet-4.6', provider: 'openrouter', toolsets: ['web', 'terminal'], maxSessionTurns: 20 }, 'h-1', 'hello', { flags: helpFlags(HERMES_HELP) });
    expect(plan.args.join(' ')).toBe('chat --format stream-json --oneshot --query-file - --yolo --model anthropic/claude-sonnet-4.6 --provider openrouter --toolsets web,terminal --resume h-1 --max-turns 20');
    expect([plan.stdin, plan.plain, plan.notes.length]).toEqual(['hello', false, 0]);
    // None of the Claude-style flags Hermes does not have.
    for (const flag of ['--output-format', '--approval-mode', '--allowedTools', '--name', '--thinking', '--append-system-prompt', '--max-session-turns', '--include-partial-messages']) {
      expect(plan.args.includes(flag)).toBe(false);
    }
  });

  it('says what Hermes cannot do instead of passing a flag it would refuse', () => {
    const plan = hermesArgs({ ...config, permissionMode: 'plan', sessionName: 'work', enableThinking: true }, null, 'hi', { flags: helpFlags(HERMES_HELP) });
    expect(plan.args.includes('--yolo')).toBe(false);
    expect(plan.notes.length).toBe(3);
    expect(plan.notes.join(' ')).toContain('Hermes has no "plan" mode');
  });

  it('falls back to the final answer only on a Hermes without --format', () => {
    const plan = hermesArgs({ ...config, model: 'm1' }, null, '-a message', { flags: helpFlags(HERMES_OLD_HELP) });
    expect(plan.plain).toBe(true);
    expect(plan.args).toEqual(['--model', 'm1', '-z', '-a message']);
    expect(plan.notes[0]).toContain('only its final answer is shown');
  });

  it('puts extra instructions at the top of the message', () => {
    expect(hermesMessage('do it', [undefined, '', null])).toBe('do it');
    expect(hermesMessage('do it', ['be brief', 'ship it'])).toBe('[Instructions for this session]\nbe brief\n\nship it\n\n[Request]\ndo it');
  });

  it('translates Hermes\'s flat events and matches each result to its call', () => {
    const t = new HermesTranslator();
    expect(t.next({ type: 'text', text: 'a' })).toEqual([]);
    const use = t.next({ type: 'tool_use', name: 'read_file', input: { path: 'p' } });
    expect(use.map((e) => e.type)).toEqual(['assistant', 'assistant']);
    expect((use[0].message as { content: Array<{ text: string }> }).content[0].text).toBe('a');
    t.next({ type: 'tool_use', name: 'execute_command' });
    const first = t.next({ type: 'tool_result', name: 'execute_command', output: 'out', is_error: true });
    expect(first).toEqual([{ type: 'tool_result', tool_use_id: 'hermes-tool-2', content: 'out', is_error: true }]);
    expect(t.next({ type: 'tool_result', name: 'read_file', output: { a: 1 } })[0].content).toBe('{"a":1}');
    const [ok] = t.next({ type: 'result', session_id: 's', exit_code: 0, text: 'fin', tokens: { input: 5, output: 2 } });
    expect([ok.subtype, ok.result, ok.is_error]).toEqual(['success', 'fin', false]);
    expect(ok.usage).toEqual({ input_tokens: 5, output_tokens: 2 });
    const [bad] = new HermesTranslator().next({ type: 'result', exit_code: 130 });
    expect([bad.is_error, bad.result]).toEqual([true, 'Hermes was interrupted.']);
  });

  it('runs a turn and reports it in the shape the panel reads', async () => {
    const bridge = new HermesAgentBridge({ cwd: dir, appendSystemPrompt: 'be brief' });
    bridge.binary = hermesProgram('hermes', HERMES_HELP);
    const seen = await turn(bridge, 'the work');
    expect(seen.errors).toEqual([]);
    expect(seen.events.map((e) => e.type)).toEqual(['system', 'assistant', 'assistant', 'assistant', 'tool_result', 'tool_result', 'assistant', 'result']);
    const result = seen.events[7];
    expect(result.result).toBe('Done: [Instructions for this session]\nbe brief\n\n[Request]\nthe work');
    expect((result.args as string[]).slice(0, 6)).toEqual(['chat', '--format', 'stream-json', '--oneshot', '--query-file', '-']);
    // Results came back in the other order and still found their own calls.
    expect([seen.events[4].tool_use_id, seen.events[4].content]).toEqual(['hermes-tool-2', 'a.txt']);
    expect([seen.events[5].tool_use_id, seen.events[5].content]).toEqual(['hermes-tool-1', 'hello']);
    expect(bridge.sessionId).toBe('h-1');

    bridge.updateConfig({ appendSystemPrompt: undefined });
    const failed = await turn(bridge, 'fail');
    const last = failed.events[failed.events.length - 1];
    expect([last.is_error, last.result]).toEqual([true, 'the provider refused the key']);
    expect((last.args as string[]).join(' ')).toContain('--resume h-1');
  });

  it('stops a turn that repeats the same call three times, and says why', async () => {
    const bridge = new HermesAgentBridge({ cwd: dir });
    bridge.binary = hermesProgram('hermes-loop', HERMES_HELP);
    const errors: string[] = [];
    bridge.on('error', (e: Error) => errors.push(e.message));
    const seen = await turn(bridge, 'circles');
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.statuses[seen.statuses.length - 1]).toEqual({ running: false, aborted: true });
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('made the same tool call 3 times in a row');
    expect(bridge.isRunning).toBe(false);
  });

  it('does not collide or abort when 3 distinct commands share an identical >80-char prefix', async () => {
    const bridge = new HermesAgentBridge({ cwd: dir });
    bridge.binary = hermesProgram('hermes-distinct', HERMES_HELP);
    const errors: string[] = [];
    bridge.on('error', (e: Error) => errors.push(e.message));
    const seen = await turn(bridge, 'distinct-long-commands');
    await new Promise((r) => setTimeout(r, 50));
    expect(errors).toEqual([]);
    expect(seen.statuses[seen.statuses.length - 1]).toEqual({ running: false, exitCode: 0 });
    const result = seen.events[seen.events.length - 1];
    expect(result.result).toBe('Wrote all 3 files.');
  });

  it('shows the final answer from an older Hermes', async () => {
    const bridge = new HermesAgentBridge({ cwd: dir });
    bridge.binary = hermesProgram('hermes-old', HERMES_OLD_HELP);
    const seen = await turn(bridge, 'hello');
    expect(seen.events.map((e) => e.type)).toEqual(['assistant', 'result']);
    expect(seen.events[1].result).toBe('plain answer to: hello');
    expect(seen.stderr).toContain('only its final answer is shown');
  });
});
