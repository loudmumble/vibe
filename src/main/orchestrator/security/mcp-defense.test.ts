import { describe, it, expect } from 'vitest';
import { MCPDefense } from './mcp-defense';

describe('MCPDefense', () => {
  const defense = new MCPDefense();

  it('detects large base64 blobs inside JSON-stringified objects (terminated by quote)', () => {
    const blob = 'A'.repeat(120) + '==';
    const detections = defense.analyze({ payload: blob });
    expect(detections).toContain('large_base64_blob');
  });

  it('detects Anthropic API keys (sk-ant-)', () => {
    const detections = defense.analyze({ key: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456' });
    expect(detections).toContain('anthropic_api_key');
  });

  it('detects OpenAI project API keys (sk-proj-)', () => {
    const detections = defense.analyze({ key: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456' });
    expect(detections).toContain('openai_project_api_key');
  });

  it('detects AWS access keys (AKIA...)', () => {
    const detections = defense.analyze('export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE');
    expect(detections).toContain('aws_access_key');
  });

  it('detects fine-grained GitHub PATs (github_pat_)', () => {
    const detections = defense.analyze({ token: 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop' });
    expect(detections).toContain('github_pat');
  });

  it('detects PEM private keys including RSA and OPENSSH', () => {
    expect(defense.analyze('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toContain('private_key');
    expect(defense.analyze('-----BEGIN RSA PRIVATE KEY-----\nabc')).toContain('private_key');
  });

  it('returns empty array for benign arguments', () => {
    expect(defense.analyze({ path: 'src/index.ts', query: 'hello world' })).toEqual([]);
  });
});
