import { describe, it, expect } from 'vitest';
import { deriveAllowedTools } from './loop-manager';
import { READ_ONLY_TOOLS, WRITE_TOOLS, EXEC_TOOLS } from '../claudecode-bridge';
import { CAP_LOOP_EXECUTE, CAP_TOOLS_READ, CAP_TOOLS_WRITE, CAP_TOOLS_EXEC } from './types';

describe('deriveAllowedTools — capability → claude tool gating', () => {
  it('grants nothing for an empty capability set', () => {
    expect(deriveAllowedTools([])).toEqual([]);
  });

  it('the loop gate capability alone grants no tools', () => {
    // loop:execute admits launching a loop; it must NOT by itself authorize tools.
    expect(deriveAllowedTools([CAP_LOOP_EXECUTE])).toEqual([]);
  });

  it('tools:read maps to exactly the read-only tools', () => {
    expect(new Set(deriveAllowedTools([CAP_TOOLS_READ]))).toEqual(new Set(READ_ONLY_TOOLS));
  });

  it('tools:write maps to exactly the write tools', () => {
    expect(new Set(deriveAllowedTools([CAP_TOOLS_WRITE]))).toEqual(new Set(WRITE_TOOLS));
  });

  it('tools:exec maps to exactly the execution tools', () => {
    expect(new Set(deriveAllowedTools([CAP_TOOLS_EXEC]))).toEqual(new Set(EXEC_TOOLS));
  });

  it('unions multiple capabilities', () => {
    const got = new Set(deriveAllowedTools([CAP_LOOP_EXECUTE, CAP_TOOLS_READ, CAP_TOOLS_WRITE]));
    expect(got).toEqual(new Set([...READ_ONLY_TOOLS, ...WRITE_TOOLS]));
  });

  it('ignores unknown capabilities (no tool leakage)', () => {
    expect(deriveAllowedTools(['workspace:/tmp', 'some:unknown'])).toEqual([]);
  });

  it('a read-only loop never receives Bash or Write', () => {
    const tools = deriveAllowedTools([CAP_TOOLS_READ]);
    expect(tools).not.toContain('Bash');
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Edit');
  });
});
