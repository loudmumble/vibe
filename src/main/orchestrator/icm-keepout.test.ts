import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  checkWriteAgainstKeepOut,
  isKeepOutExemptRelPath,
  loadKeepOutTerms,
  parseKeepOutContent,
  scanFilesForKeepOut,
  scanTextForKeepOut,
} from './icm-keepout';
import { writeFileTool } from './tools/write';
import { editFileTool } from './tools/edit';
import {
  beginLandAuthorization,
  endLandAuthorization,
  landSideBranchPrTool,
} from './tools/workflow-tools';
import type { ToolContext } from './types';

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    agentId: 'build',
    sessionId: 'test-keepout-session',
    messageId: 'test-keepout-msg',
    abort: new AbortController().signal,
  };
}

describe('ICM _meta/keep-out.txt Guard (Phase 3)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-icm-keepout-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE: parses keep-out rules with UTF-8 BOM, comments, and whole-word Unicode boundaries', () => {
    const terms = parseKeepOutContent('\uFEFF# Comment line\n\nProject Nightingale\nAcmeCorp\n');
    expect(terms).toHaveLength(2);

    const hits = scanTextForKeepOut('We discussed project nightingale in detail.\nSuperAcmeCorp is fine.\nAcmeCorp leaked.', terms);
    expect(hits).toEqual([
      { ruleIndex: 1, lineNumber: 1 },
      { ruleIndex: 2, lineNumber: 3 },
    ]);
  });

  it('POSITIVE & NEGATIVE: write_file blocks keep-out leaks in publishable .md/.txt without writing to disk, and permits exempt dirs', async () => {
    fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'SecretClientName\n', 'utf-8');

    const ctx = makeCtx(tmpDir);

    // NEGATIVE: publishable markdown draft must be blocked BEFORE touching disk
    const blocked = await writeFileTool.execute(
      { path: '02_script/output/draft.md', content: '# Draft\nNever mention SecretClientName here.\n' },
      ctx,
    );
    expect(blocked.success).toBe(false);
    expect(blocked.error).toBe('Keep-out violation');
    expect(blocked.output).toContain('_meta/keep-out.txt');
    // Must not echo the forbidden phrase itself in the error message
    expect(blocked.output).not.toContain('SecretClientName');
    expect(fs.existsSync(path.join(tmpDir, '02_script', 'output', 'draft.md'))).toBe(false);

    // POSITIVE: raw source under sources/raw/ IS exempt
    const rawAllowed = await writeFileTool.execute(
      { path: 'sources/raw/interview.txt', content: 'Speaker said SecretClientName on the record.\n' },
      ctx,
    );
    expect(rawAllowed.success).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'sources', 'raw', 'interview.txt'))).toBe(true);

    // POSITIVE: clean publishable draft succeeds
    const cleanAllowed = await writeFileTool.execute(
      { path: '02_script/output/draft.md', content: '# Draft\nClean anonymized summary.\n' },
      ctx,
    );
    expect(cleanAllowed.success).toBe(true);

    // NEGATIVE: edit_file introducing a keep-out phrase is blocked and preserves original content
    const editBlocked = await editFileTool.execute(
      {
        path: '02_script/output/draft.md',
        oldText: 'Clean anonymized summary.',
        newText: 'Mentioning secretclientname again.',
      },
      ctx,
    );
    expect(editBlocked.success).toBe(false);
    expect(editBlocked.error).toBe('Keep-out violation');
    expect(fs.readFileSync(path.join(tmpDir, '02_script', 'output', 'draft.md'), 'utf-8')).toContain('Clean anonymized summary.');
  });

  it('NEGATIVE: fails closed when _meta/keep-out.txt is a symlink escaping workspace root', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'evil.txt');
      fs.writeFileSync(outsideFile, 'Anything\n', 'utf-8');
      fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
      fs.symlinkSync(outsideFile, path.join(tmpDir, '_meta', 'keep-out.txt'));

      const loaded = loadKeepOutTerms(tmpDir);
      expect(loaded.exists).toBe(true);
      expect(loaded.error).toMatch(/escapes workspace root/i);

      const writeCheck = checkWriteAgainstKeepOut(tmpDir, path.join(tmpDir, 'notes.md'), 'Hello world');
      expect(writeCheck.allowed).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('POSITIVE: exempt path classification matches quotes.py rules', () => {
    expect(isKeepOutExemptRelPath('sources/raw/transcript.txt')).toBe(true);
    expect(isKeepOutExemptRelPath('_meta/keep-out.txt')).toBe(true);
    expect(isKeepOutExemptRelPath('_templates/draft.md')).toBe(true);
    expect(isKeepOutExemptRelPath('_tools/quotes.py')).toBe(true);
    expect(isKeepOutExemptRelPath('01_research/output/report.md')).toBe(false);
    expect(isKeepOutExemptRelPath('draft.txt')).toBe(false);
  });

  it('NEGATIVE: land_side_branch_pr blocks outgoing commits containing keep-out phrases in publishable files', async () => {
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-icm-remote-'));
    try {
      execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: tmpDir, stdio: 'ignore' });

      fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Repo\n', 'utf-8');
      execFileSync('git', ['add', 'README.md'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: tmpDir, stdio: 'ignore' });

      execFileSync('git', ['checkout', '-b', 'feat/icm-draft'], { cwd: tmpDir, stdio: 'ignore' });
      // Local untracked _meta/keep-out.txt still protects outgoing commits!
      fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'ConfidentialSourceX\n', 'utf-8');

      fs.mkdirSync(path.join(tmpDir, '02_draft'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '02_draft', 'article.md'), '# Article\nLeaked ConfidentialSourceX.\n', 'utf-8');
      execFileSync('git', ['add', '02_draft/article.md'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add draft'], { cwd: tmpDir, stdio: 'ignore' });

      const ac = new AbortController();
      beginLandAuthorization(ac.signal, 'land-req-1');
      try {
        const res = await landSideBranchPrTool.execute(
          { create_pr: false, base_branch: 'main' },
          { cwd: tmpDir, agentId: 'build', sessionId: 's1', messageId: 'land-req-1', abort: ac.signal },
        );
        expect(res.success).toBe(false);
        expect(res.output).toMatch(/_meta\/keep-out\.txt/i);
        expect(res.output).toContain('02_draft/article.md');
      } finally {
        endLandAuthorization(ac.signal, 'land-req-1');
      }
    } finally {
      fs.rmSync(bareRemote, { recursive: true, force: true });
    }
  });

  it('POSITIVE: scanFilesForKeepOut reports exact file violations and passes clean outputs', () => {
    fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'InternalCodename\n', 'utf-8');
    fs.mkdirSync(path.join(tmpDir, '01_stage', 'output'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '01_stage', 'output', 'clean.md'), 'Public summary only.\n', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, '01_stage', 'output', 'bad.md'), 'Mentions InternalCodename here.\n', 'utf-8');

    const cleanRes = scanFilesForKeepOut(tmpDir, ['01_stage/output/clean.md']);
    expect(cleanRes.ok).toBe(true);
    if (cleanRes.ok) expect(cleanRes.violations).toHaveLength(0);

    const badRes = scanFilesForKeepOut(tmpDir, ['01_stage/output/bad.md']);
    expect(badRes.ok).toBe(true);
    if (badRes.ok) {
      expect(badRes.violations).toHaveLength(1);
      expect(badRes.violations[0].relPath).toBe('01_stage/output/bad.md');
      expect(badRes.violations[0].hits[0].lineNumber).toBe(1);
    }
  });

  it('NEGATIVE: fails closed when _meta/keep-out.txt exceeds 1000 rules or when a publishable file exceeds scan cap', () => {
    fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
    const manyRules = Array.from({ length: 1001 }, (_, i) => `term${i}`).join('\n');
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), manyRules, 'utf-8');

    const loaded = loadKeepOutTerms(tmpDir);
    expect(loaded.exists).toBe(true);
    expect(loaded.error).toMatch(/exceeds maximum supported rule count/i);

    const writeCheck = checkWriteAgainstKeepOut(tmpDir, path.join(tmpDir, 'draft.md'), 'Benign text');
    expect(writeCheck.allowed).toBe(false);

    // Valid small rule list + oversized (> 2 MiB) publishable output must fail closed
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'SecretPhrase\n', 'utf-8');
    fs.mkdirSync(path.join(tmpDir, '01_stage', 'output'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '01_stage', 'output', 'huge.md'), 'a'.repeat(2 * 1024 * 1024 + 128), 'utf-8');

    const scanRes = scanFilesForKeepOut(tmpDir, ['01_stage/output/huge.md']);
    expect(scanRes.ok).toBe(false);
    if (!scanRes.ok) expect(scanRes.error).toMatch(/exceeds .* scan limit/i);
  });

  it('NEGATIVE: land_side_branch_pr blocks a pure Git rename from exempt sources/raw/ into a publishable path', async () => {
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-icm-rename-remote-'));
    try {
      execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: tmpDir, stdio: 'ignore' });

      // Commit protected phrase inside exempt sources/raw/ on main
      fs.mkdirSync(path.join(tmpDir, 'sources', 'raw'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'sources', 'raw', 'interview.txt'), 'Off the record: TopSecretWitness\n', 'utf-8');
      execFileSync('git', ['add', 'sources/raw/interview.txt'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add raw source'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: tmpDir, stdio: 'ignore' });

      execFileSync('git', ['checkout', '-b', 'feat/rename-leak'], { cwd: tmpDir, stdio: 'ignore' });
      fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'TopSecretWitness\n', 'utf-8');

      // Pure rename (100% similarity -> zero added `+` lines in git log -p) into publishable folder
      fs.mkdirSync(path.join(tmpDir, '02_draft'), { recursive: true });
      execFileSync('git', ['mv', 'sources/raw/interview.txt', '02_draft/published.txt'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'rename raw source'], { cwd: tmpDir, stdio: 'ignore' });

      const ac = new AbortController();
      beginLandAuthorization(ac.signal, 'land-rename-1');
      try {
        const res = await landSideBranchPrTool.execute(
          { create_pr: false, base_branch: 'main' },
          { cwd: tmpDir, agentId: 'build', sessionId: 's2', messageId: 'land-rename-1', abort: ac.signal },
        );
        expect(res.success).toBe(false);
        expect(res.output).toMatch(/_meta\/keep-out\.txt/i);
        expect(res.output).toContain('02_draft/published.txt');
      } finally {
        endLandAuthorization(ac.signal, 'land-rename-1');
      }
    } finally {
      fs.rmSync(bareRemote, { recursive: true, force: true });
    }
  });
});
