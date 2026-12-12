import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  isSecretRedactionEnabled,
  redactSecrets,
  redactSecretsInValue,
  redactStreamEvent,
  setRuntimeSecretValues,
  setSecretRedactionEnabled,
  StreamDeltaRedactor,
} from './secret-redactor';
import { maybeSpillToolOutput } from './tools/output-spiller';

describe('secret-redactor', () => {
  beforeEach(() => {
    setSecretRedactionEnabled(true);
    setRuntimeSecretValues([]);
  });

  afterEach(() => {
    setSecretRedactionEnabled(true);
    setRuntimeSecretValues([]);
  });

  it('redacts common API keys, tokens, PEM blocks, and DB URLs', () => {
    const sample = [
      'ANTHROPIC=sk-ant-api03-abcdefghijklmnopqrstuvwx123456',
      'OPENAI=sk-proj-1234567890abcdefghijklmnop',
      'GH=ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.sig',
      'postgres://admin:superSecretPass99@db.internal:5432/prod',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain('sk-ant-api03-');
    expect(redacted).not.toContain('sk-proj-1234567890');
    expect(redacted).not.toContain('ghp_1234567890');
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIs');
    expect(redacted).not.toContain('superSecretPass99');
    expect(redacted).not.toContain('MIIEpAIBAAKCAQEAtest');
    expect(redacted).toContain('[REDACTED]');
  });

  it('redacts JSON auth headers, short Basic/Bearer credentials, and quoted secrets with spaces or escaped quotes while preserving max_tokens', () => {
    const sample = [
      '{"api_key": "opaque-secret-value-1234", "name": "demo"}',
      '{"Authorization": "Bearer abcdefghijklmnopqrstuvwxyz123456"}',
      '{"proxy-authorization": "Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk"}',
      'Authorization: Basic dXNlcjpwYXNz',
      'Authorization: Bearer short123',
      '{"password": "my secret \\"quoted\\" passphrase"}',
      "API_SECRET='multi word secret value'",
      'MY_APP_PASSWD=superSecretPass99',
      '{"dbPassword": "camelCaseSecret99"}',
      '{"x-api-key": "hyphenated-secret-key-42"}',
      '{"max_tokens": "12345678", "eos_token": "<|endoftext|>"}',
    ].join('\n');
    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain('opaque-secret-value-1234');
    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(redacted).not.toContain('dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk');
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).not.toContain('short123');
    expect(redacted).not.toContain('my secret');
    expect(redacted).not.toContain('passphrase');
    expect(redacted).not.toContain('multi word secret value');
    expect(redacted).not.toContain('superSecretPass99');
    expect(redacted).not.toContain('camelCaseSecret99');
    expect(redacted).not.toContain('hyphenated-secret-key-42');
    expect(redacted).toContain('"name": "demo"');
    expect(redacted).toContain('"max_tokens": "12345678"');
    expect(redacted).toContain('"eos_token": "<|endoftext|>"');
    // Values containing [REDACTED] plus additional text must still be replaced completely
    const mixed = '{"password": "real-secret-[REDACTED]-tail"}\nAPI_KEY=realSecret[REDACTED]';
    const mixedRedacted = redactSecrets(mixed);
    expect(mixedRedacted).toBe('{"password": "***[REDACTED]"}\nAPI_KEY=***[REDACTED]');
    // Idempotent on second pass
    expect(redactSecrets(mixedRedacted)).toBe(mixedRedacted);
    expect(redactSecrets(redacted)).toBe(redacted);
  });

  it('does not leak 4-char prefix hints for short secrets (< 16 chars) in either path', () => {
    const shortLiteral = 'shortSec1234'; // 12 chars (< 16)
    setRuntimeSecretValues([shortLiteral]);
    const litOut = redactSecrets(`val=${shortLiteral}`);
    expect(litOut).toBe('val=***[REDACTED]');
    expect(litOut).not.toContain('shor');

    const objOut = redactSecretsInValue({ password: 'shortPass123' });
    expect(objOut.password).toBe('***[REDACTED]');
    expect(objOut.password).not.toContain('shor');
  });

  it('redacts dynamically registered runtime secret values', () => {
    const custom = 'my-custom-provider-secret-987654';
    setRuntimeSecretValues([custom]);
    const out = redactSecrets(`Header leaked: ${custom}!`);
    expect(out).not.toContain(custom);
    expect(out).toContain('[REDACTED]');
  });

  it('honors opt-out toggle for live sessions while force:true still redacts', () => {
    setSecretRedactionEnabled(false);
    expect(isSecretRedactionEnabled()).toBe(false);

    const raw = 'Token is ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    expect(redactSecrets(raw)).toBe(raw);
    expect(redactSecrets(raw, { force: true })).not.toContain('ghp_1234567890');
    expect(redactSecrets(raw, { force: true })).toContain('[REDACTED]');
  });

  it('redacts nested values, sensitive object keys, and all stream event fields without mutating originals', () => {
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const origObj = {
      cmd: 'curl -H "Authorization: Bearer sk-1234567890abcdefghijkl"',
      arr: [ghToken, 42],
      token: 'opaque-token-xyz',
      password: 'my-plain-password',
      api_key: 'opaque-key-999',
      authorization: 'Basic dXNlcjpwYXNz',
    };
    const nested = redactSecretsInValue(origObj);
    expect(nested.cmd).not.toContain('sk-1234567890abcdefghijkl');
    expect(nested.arr[0]).not.toContain(ghToken);
    expect(String(nested.arr[0])).toContain('[REDACTED]');
    expect(nested.arr[1]).toBe(42);
    expect(nested.token).not.toContain('opaque-token-xyz');
    expect(nested.password).not.toContain('my-plain-password');
    expect(nested.api_key).not.toContain('opaque-key-999');
    expect(nested.authorization).not.toContain('dXNlcjpwYXNz');
    // Original object must remain untouched
    expect(origObj.token).toBe('opaque-token-xyz');
    expect(origObj.password).toBe('my-plain-password');

    const thoughtEv = redactStreamEvent({
      type: 'thought_delta',
      delta: 'Found ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      accumulated: 'Found ghp_1234567890abcdefghijklmnopqrstuvwxyz',
    });
    expect(thoughtEv.delta).not.toContain('ghp_1234567890');
    expect(thoughtEv.accumulated).not.toContain('ghp_1234567890');

    const origToolCalls = [{
      id: 'call_123',
      function: { name: 'http_req', arguments: { api_key: 'opaque-secret-abc', url: 'https://example.com' } },
    }];
    const tcEv = redactStreamEvent({
      type: 'tool_calls',
      toolCalls: origToolCalls,
    } as { type: string; toolCalls: typeof origToolCalls });
    expect(tcEv.toolCalls[0].id).toBe('call_123');
    expect(tcEv.toolCalls[0].function.arguments.api_key).not.toContain('opaque-secret-abc');
    expect(origToolCalls[0].function.arguments.api_key).toBe('opaque-secret-abc');

    const taskEv = redactStreamEvent({
      type: 'task_update',
      tasks: [{ id: 't1', content: 'Use key sk-proj-1234567890abcdefghijklmnop' }],
    } as { type: string; tasks: Array<{ id: string; content: string }> });
    expect(taskEv.tasks[0].content).not.toContain('sk-proj-1234567890');

    const doneEv = redactStreamEvent({
      type: 'done',
      question: 'Should I rotate AKIAIOSFODNN7EXAMPLE?',
    } as { type: string; question: string });
    expect(doneEv.question).not.toContain('AKIAIOSFODNN7EXAMPLE');

    const ev = redactStreamEvent({
      type: 'tool_call_end',
      result: { output: 'Found AKIAIOSFODNN7EXAMPLE in .env' },
    });
    expect((ev as { result: { output: string } }).result.output).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('buffers and masks secrets split across consecutive StreamDeltaRedactor chunks', () => {
    const customSecret = 'runtime-secret-token-split-987654321';
    setRuntimeSecretValues([customSecret]);

    const redactor = new StreamDeltaRedactor();
    const chunks = [
      'Prefix text '.repeat(12),
      'token=runtime-secret-',
      'token-split-987654321 and ',
      'ghp_1234567890',
      'abcdefghijklmnopqrstuvwxyz\n',
      '{"api_key": "',
      'opaque-split-secret-42"}',
    ];
    let emitted = '';
    for (const c of chunks) {
      emitted += redactor.push(c);
    }
    emitted += redactor.flush();

    expect(emitted).not.toContain(customSecret);
    expect(emitted).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');
    expect(emitted).not.toContain('opaque-split-secret-42');
    expect(emitted).toContain('[REDACTED]');
    expect(emitted).toContain('Prefix text');
  });

  it('masks a registered secret spanning the forced cut inside a 1000-char whitespace-free string', () => {
    const secret = 'UNBROKEN_SECRET_VALUE_9876543210_XYZ';
    setRuntimeSecretValues([secret]);

    // Place the secret right around the forced-cut boundary (~870 chars into a 1000-char run)
    const before = 'A'.repeat(860);
    const after = 'B'.repeat(1000 - before.length - secret.length);
    const payload = `${before}${secret}${after}`;
    expect(payload.length).toBe(1000);

    const redactor = new StreamDeltaRedactor();
    let emitted = '';
    for (let i = 0; i < payload.length; i += 37) {
      const piece = redactor.push(payload.slice(i, i + 37));
      expect(piece).not.toContain(secret);
      emitted += piece;
    }
    emitted += redactor.flush();

    expect(emitted).not.toContain(secret);
    expect(emitted).toContain('[REDACTED]');
  });

  it('redacts spilled tool output before writing to disk', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-spill-redact-'));
    try {
      const secret = 'ghp_9999999999abcdefghijklmnopqrstuvwxyz';
      const big = `${'x'.repeat(20000)}\nLEAK=${secret}\n${'y'.repeat(20000)}`;
      const res = maybeSpillToolOutput(big, {
        toolName: 'bash',
        baseDir: tmp,
        sessionId: 'sess-redact',
        callId: 'tc-1',
        thresholdChars: 1000,
      });
      expect(res.spilled).toBe(true);
      expect(res.output).not.toContain(secret);
      expect(res.spillPath).toBeTruthy();
      const onDisk = fs.readFileSync(res.spillPath!, 'utf-8');
      expect(onDisk).not.toContain(secret);
      expect(onDisk).toContain('[REDACTED]');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
