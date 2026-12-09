import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import { ClaudeCodeEngine } from './orchestrator/claude-code/claude-code-engine';
import { QwenCodeEngine } from './orchestrator/claude-code/qwen-code-engine';
import { HermesAgentEngine } from './orchestrator/claude-code/hermes-agent-engine';
import type { EngineRunOptions } from './orchestrator/types';

/**
 * The orchestrator's Claude Code, Qwen Code and Hermes Agent engines, run against stand-in
 * programs named `claude`, `qwen` and `hermes` placed first on the PATH. What is checked is what the rest of
 * the orchestrator relies on: the stream of events for one run, ending exactly once.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cli-engine-'));
const STAND_IN = (name: string): string => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
if (args[0] === '--help') { console.log('--prompt --print --output-format --verbose --permission-mode --approval-mode --allowedTools --allowed-tools --model --resume'); process.exit(0); }
let said = '';
process.stdin.on('data', (d) => { said += d; });
process.stdin.on('end', () => {
  const prompt = (args.find((a) => a.startsWith('--prompt=')) || '').slice(9) || said;
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: 's' });
  if (prompt === 'break') { console.error('${name}: something went wrong'); process.exit(3); }
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] } });
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'seen', is_error: false }] } });
  out({ type: 'result', subtype: prompt === 'refuse' ? 'error_during_execution' : 'success', is_error: prompt === 'refuse', result: prompt === 'refuse' ? '' : 'done', session_id: 's', args });
});
`;
for (const name of ['claude', 'qwen']) fs.writeFileSync(path.join(dir, name), STAND_IN(name), { mode: 0o755 });

// Hermes speaks differently: flags under `chat`, flat events.
fs.writeFileSync(path.join(dir, 'hermes'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
if (args.includes('--help')) { console.log('--query-file --oneshot --format --model --provider --resume --yolo --max-turns'); process.exit(0); }
let said = '';
process.stdin.on('data', (d) => { said += d; });
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: 's' });
  if (said === 'break') { console.error('hermes: something went wrong'); process.exit(3); }
  out({ type: 'text', text: 'working' });
  out({ type: 'tool_use', name: 'read_file', input: {} });
  out({ type: 'tool_result', name: 'read_file', output: 'seen', is_error: false });
  out({ type: 'result', session_id: 's', exit_code: said === 'refuse' ? 1 : 0, text: said === 'refuse' ? '' : 'done', ...(said === 'refuse' ? { error: 'refused' } : {}) });
});
`, { mode: 0o755 });

type Sent = { type: string; [key: string]: unknown };

async function run(Engine: typeof ClaudeCodeEngine | typeof QwenCodeEngine | typeof HermesAgentEngine, message: string, approvalMode: EngineRunOptions['approvalMode'] = 'autoApproveAll'): Promise<Sent[]> {
  const sent: Sent[] = [];
  const window = { isDestroyed: () => false, webContents: { send: (_channel: string, event: Sent) => { sent.push(event); } } } as unknown as BrowserWindow;
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before ?? ''}`;
  try {
    const engine = new Engine({ window, cwd: dir });
    await engine.run({ requestId: 'r1', agentId: 'build', userMessage: message, approvalMode } as EngineRunOptions);
  } finally {
    process.env.PATH = before;
  }
  return sent;
}

for (const [name, Engine, toolId] of [['Claude Code', ClaudeCodeEngine, 't1'], ['Qwen Code', QwenCodeEngine, 't1'], ['Hermes Agent', HermesAgentEngine, 'hermes-tool-1']] as const) {
  describe(`the ${name} engine`, () => {
    it('reports a run from start to one finish, with its tool call and the tool\'s result', async () => {
      const sent = await run(Engine, 'do the work');
      // run_start is emitted once by orchestrator:prompt IPC before engine.run() (D-59).
      expect(sent.map((e) => e.type)).toEqual(['text', 'tool_calls', 'tool_call_end', 'done']);
      expect(sent[2].toolCallId).toBe(toolId);
      expect((sent[2].result as { output: string }).output).toBe('seen');
      expect(sent[3].doneReason).toBe('stop');
    });

    it('runs under the strictest approval setting and still ends exactly once', async () => {
      const sent = await run(Engine, 'do the work', 'allReqApproval');
      expect(sent.filter((e) => e.type === 'done').length).toBe(1);
      expect(sent.some((e) => e.type === 'error')).toBe(false);
    });

    it('ends once, as an error, when the CLI says the run failed', async () => {
      const sent = await run(Engine, 'refuse');
      expect(sent.filter((e) => e.type === 'done').map((e) => e.doneReason)).toEqual(['error']);
      expect(sent.filter((e) => e.type === 'error').length).toBe(1);
    });

    it('ends once, as an error with the reason, when the CLI stops without an answer', async () => {
      const sent = await run(Engine, 'break');
      expect(sent.filter((e) => e.type === 'done').map((e) => e.doneReason)).toEqual(['error']);
      const errors = sent.filter((e) => e.type === 'error');
      expect(errors.length).toBe(1);
      expect(String(errors[0].error)).toContain('something went wrong');
    });
  });
}
