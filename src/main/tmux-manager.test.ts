import { describe, it, expect, afterEach } from 'vitest';
import * as os from 'os';
import { TMuxManager } from './tmux-manager';

describe('TMuxManager literal environment forwarding', () => {
  let mgr: TMuxManager | null = null;
  let sessionName: string | null = null;

  afterEach(() => {
    if (mgr && sessionName) {
      mgr.killSession(sessionName);
    }
    sessionName = null;
    mgr = null;
  });

  it('forwards special shell characters literally without shell evaluation or pane echo', async () => {
    mgr = new TMuxManager();
    if (!mgr.isAvailable) return;

    const literalValue = 'hello world $HOME `uname` \\slash "quoted"';
    const hiddenSecret = 'SUPER_SECRET_NON_GH_TOKEN_987654';
    sessionName = mgr.createSession({
      name: `vibe-env-test-${Date.now().toString(36)}`,
      cwd: os.tmpdir(),
      env: {
        VIBE_LITERAL_TEST: literalValue,
        VIBE_NON_GH_SECRET: hiddenSecret,
      },
      timeoutMs: 15_000,
    });

    // Wait briefly for shell init, then print ONLY VIBE_LITERAL_TEST
    await new Promise((r) => setTimeout(r, 300));
    mgr.sendKeys(sessionName, 'printf "VAL=%s\\n" "$VIBE_LITERAL_TEST"');
    await new Promise((r) => setTimeout(r, 400));

    const output = mgr.captureAll(sessionName).join('\n');
    expect(output).toContain(`VAL=${literalValue}`);
    // Non-GitHub secret must NOT appear in pane scrollback since it was never typed via send-keys
    expect(output).not.toContain(hiddenSecret);
  });

  it('does not immediately kill a session when timeoutMs is 0 or negative (D-38)', async () => {
    mgr = new TMuxManager();
    sessionName = mgr.createSession({
      name: `vibe-notimeout-${Date.now().toString(36)}`,
      cwd: os.tmpdir(),
      timeoutMs: 0,
    });
    await new Promise((r) => setTimeout(r, 100));
    const sessions = mgr.listSessions().map((s) => s.name);
    expect(sessions).toContain(sessionName);
  });
});
