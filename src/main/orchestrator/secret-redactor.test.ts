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

  it('redacts nested values and stream events cleanly', () => {
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const nested = redactSecretsInValue({
      cmd: 'curl -H "Authorization: Bearer sk-1234567890abcdefghijkl"',
      arr: [ghToken, 42],
    });
    expect(nested.cmd).not.toContain('sk-1234567890abcdefghijkl');
    expect(nested.arr[0]).not.toContain(ghToken);
    expect(String(nested.arr[0])).toContain('[REDACTED]');
    expect(nested.arr[1]).toBe(42);

    const ev = redactStreamEvent({
      type: 'tool_call_end',
      result: { output: 'Found AKIAIOSFODNN7EXAMPLE in .env' },
    });
    expect((ev as { result: { output: string } }).result.output).not.toContain('AKIAIOSFODNN7EXAMPLE');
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
