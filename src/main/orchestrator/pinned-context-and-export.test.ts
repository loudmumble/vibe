/**
 * pinned-context-and-export.test.ts — Positive and Negative/Security tests for:
 *  - Pinned context folders (workspace context injection, sensitive-path blocks, symlink blocks, cap)
 *  - JSONL training trace & directory corpus export (redaction, binary/skip filtering, symlink escapes)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  addPinnedContextFolder,
  buildPinnedContextBlock,
  clearPinnedContextFolders,
  getPinnedContextFolders,
  MAX_PINNED_FOLDERS_PER_WORKSPACE,
  removePinnedContextFolder,
  validatePinnedContextDir,
} from './pinned-context';
import { buildHarnessPromptContext } from './harness-middleware';
import { TrainingExporter } from './training-export';

describe('Pinned Context Folders (positive & negative/security)', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let refDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pinned-ctx-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    refDir = path.join(tmpRoot, 'docs-ref');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
  });

  afterEach(() => {
    clearPinnedContextFolders(workspaceDir);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('POSITIVE: pins a valid folder, injects redacted README & layout into buildHarnessPromptContext, and unpins cleanly', () => {
    const fakeSecret = 'sk-ant-api03-SUPERSECRETKEY1234567890ABCDEF';
    fs.writeFileSync(path.join(refDir, 'README.md'), `# Reference Docs\nDo not leak ${fakeSecret}\n`, 'utf8');
    fs.writeFileSync(path.join(refDir, 'guide.ts'), 'export const x = 1;\n', 'utf8');

    const added = addPinnedContextFolder(workspaceDir, refDir);
    expect(added.success).toBe(true);
    expect(added.folders).toHaveLength(1);
    expect(getPinnedContextFolders(workspaceDir)).toEqual(added.folders);

    const ctx = buildHarnessPromptContext({
      cwd: workspaceDir,
      sessionId: 'sess-1',
      allTools: [],
    });
    const combined = ctx.supplementaryBlocks.join('\n');
    expect(combined).toContain('<pinned_context_folders>');
    expect(combined).toContain('docs-ref');
    expect(combined).toContain('guide.ts');
    expect(combined).toContain('Reference Docs');
    expect(combined).not.toContain(fakeSecret);

    const afterRemove = removePinnedContextFolder(workspaceDir, refDir);
    expect(afterRemove).toEqual([]);
    expect(buildPinnedContextBlock(afterRemove)).toBeNull();
  });

  it('NEGATIVE (Security): blocks root, home root, system paths, credential dirs, symlinks to sensitive dirs, non-dirs, and max-folder overflow', () => {
    const home = os.homedir();
    const blockedCandidates = [
      '/',
      home,
      '/etc',
      '/proc',
      '/sys',
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.vibe'),
      path.join(tmpRoot, 'does-not-exist'),
    ];

    for (const bad of blockedCandidates) {
      const check = validatePinnedContextDir(bad);
      expect(check.valid).toBe(false);
      const res = addPinnedContextFolder(workspaceDir, bad);
      expect(res.success).toBe(false);
    }

    // Regular file (not directory) must be rejected
    const filePath = path.join(refDir, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');
    expect(addPinnedContextFolder(workspaceDir, filePath).success).toBe(false);

    // Symlink pointing to /etc must be rejected
    const symlinkToEtc = path.join(tmpRoot, 'sneaky-etc');
    fs.symlinkSync('/etc', symlinkToEtc);
    expect(addPinnedContextFolder(workspaceDir, symlinkToEtc).success).toBe(false);

    // Enforce MAX_PINNED_FOLDERS_PER_WORKSPACE cap
    for (let i = 0; i < MAX_PINNED_FOLDERS_PER_WORKSPACE; i++) {
      const d = path.join(tmpRoot, `extra-${i}`);
      fs.mkdirSync(d, { recursive: true });
      expect(addPinnedContextFolder(workspaceDir, d).success).toBe(true);
    }
    const overflowDir = path.join(tmpRoot, 'extra-overflow');
    fs.mkdirSync(overflowDir, { recursive: true });
    const overflowRes = addPinnedContextFolder(workspaceDir, overflowDir);
    expect(overflowRes.success).toBe(false);
    expect(overflowRes.error).toMatch(/At most/i);
  });
});

describe('JSONL Training Trace & Directory Corpus Export (positive & negative/security)', () => {
  let tmpRoot: string;
  let corpusDir: string;
  let outDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-jsonl-export-'));
    corpusDir = path.join(tmpRoot, 'corpus');
    outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(corpusDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('POSITIVE: exports valid text/code files to JSONL with forced secret redaction and skips node_modules, hidden files, lockfiles, and binary files', async () => {
    const secret = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    fs.writeFileSync(path.join(corpusDir, 'app.ts'), `export const token = "${secret}";\n`, 'utf8');
    fs.writeFileSync(path.join(corpusDir, 'notes.md'), '# Notes\nClean markdown.\n', 'utf8');
    fs.writeFileSync(path.join(corpusDir, 'package-lock.json'), '{"lockfileVersion": 3}', 'utf8');
    fs.writeFileSync(path.join(corpusDir, '.env'), 'API_KEY=should-be-skipped', 'utf8');
    fs.writeFileSync(path.join(corpusDir, 'binary.txt'), Buffer.from([0x61, 0x00, 0x62]));
    fs.mkdirSync(path.join(corpusDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(corpusDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;', 'utf8');

    const exporter = new TrainingExporter(outDir);
    const outFile = path.join(outDir, 'exported-corpus.jsonl');
    const res = await exporter.exportDirectoryCorpus([corpusDir], outFile);

    expect(res.success).toBe(true);
    expect(res.rowCount).toBe(2);
    expect(res.skippedCount).toBeGreaterThanOrEqual(4);

    const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    const tsRow = lines.find((r) => r.relative_path === 'app.ts');
    expect(tsRow).toBeDefined();
    expect(tsRow.kind).toBe('corpus_document');
    expect(tsRow.language).toBe('typescript');
    expect(tsRow.content).not.toContain(secret);
    expect(tsRow.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('POSITIVE: exportSession redacts secrets across instruction, tool input, and assistant output', async () => {
    const secret = 'sk-ant-api03-ANOTHERSECRETVALUE9876543210ABC';
    const exporter = new TrainingExporter(outDir);
    const tracePath = path.join(outDir, 'trace.jsonl');
    const res = await exporter.exportSession(
      [
        { role: 'user', content: `Use key ${secret}` },
        { role: 'tool', toolName: 'bash', content: `echo ${secret}` },
        { role: 'assistant', content: `Done using ${secret}` },
      ],
      'sess-redact',
      'build',
      'qwen4',
      tracePath,
    );

    expect(res.rowCount).toBe(1);
    const raw = fs.readFileSync(tracePath, 'utf8');
    expect(raw).not.toContain(secret);
  });

  it('NEGATIVE (Security): rejects sensitive directories, skips symlink escapes out of corpus root, and refuses writing through an output symlink', async () => {
    const exporter = new TrainingExporter(outDir);

    // 1. Sensitive root rejected
    expect((await exporter.exportDirectoryCorpus(['/etc'])).success).toBe(false);
    expect((await exporter.exportDirectoryCorpus([path.join(os.homedir(), '.ssh')])).success).toBe(false);
    expect((await exporter.exportDirectoryCorpus([])).success).toBe(false);

    // 2. Symlink escape inside corpus dir MUST be skipped
    const outsideSecretFile = path.join(tmpRoot, 'outside.ts');
    fs.writeFileSync(outsideSecretFile, 'export const leaked = "SHOULD_NOT_APPEAR";\n', 'utf8');
    fs.symlinkSync(outsideSecretFile, path.join(corpusDir, 'escape.ts'));
    fs.writeFileSync(path.join(corpusDir, 'safe.ts'), 'export const ok = true;\n', 'utf8');

    const safeOut = path.join(outDir, 'safe-corpus.jsonl');
    const escapeRes = await exporter.exportDirectoryCorpus([corpusDir], safeOut);
    expect(escapeRes.success).toBe(true);
    expect(escapeRes.rowCount).toBe(1);
    const content = fs.readFileSync(safeOut, 'utf8');
    expect(content).toContain('safe.ts');
    expect(content).not.toContain('SHOULD_NOT_APPEAR');

    // 3. Output path symlink MUST be refused without modifying target
    const victim = path.join(tmpRoot, 'victim.txt');
    fs.writeFileSync(victim, 'DO_NOT_OVERWRITE', 'utf8');
    const symlinkOut = path.join(outDir, 'evil-out.jsonl');
    fs.symlinkSync(victim, symlinkOut);

    const clobberRes = await exporter.exportDirectoryCorpus([corpusDir], symlinkOut);
    expect(clobberRes.success).toBe(false);
    expect(clobberRes.error).toMatch(/symlink/i);
    expect(fs.readFileSync(victim, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 4. Symlink alias pointing to an excluded file (package-lock.json or .env) MUST be skipped
    const lockedDir = path.join(tmpRoot, 'canonical-skip');
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'package-lock.json'), '{"name":"locked"}\n', 'utf8');
    fs.symlinkSync(path.join(lockedDir, 'package-lock.json'), path.join(lockedDir, 'alias.json'));
    fs.writeFileSync(path.join(lockedDir, 'real.ts'), 'export const keep = 1;\n', 'utf8');
    fs.symlinkSync(path.join(lockedDir, 'real.ts'), path.join(lockedDir, 'good-alias.ts'));
    const canonOut = path.join(outDir, 'canonical-out.jsonl');
    const canonRes = await exporter.exportDirectoryCorpus([lockedDir], canonOut);
    expect(canonRes.success).toBe(true);
    const canonRows = fs.readFileSync(canonOut, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(canonRows.some((r) => String(r.content).includes('"locked"'))).toBe(false);
    expect(canonRows.some((r) => String(r.content).includes('keep = 1'))).toBe(true);

    // 5. Constructor must not eagerly create default outputDir, and 0-row export must not truncate existing file
    const lazyDir = path.join(tmpRoot, 'never-created-dir');
    const lazyExporter = new TrainingExporter(lazyDir);
    expect(fs.existsSync(lazyDir)).toBe(false);
    const emptyDir = path.join(tmpRoot, 'empty-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    const existingTarget = path.join(outDir, 'keep-me.jsonl');
    fs.writeFileSync(existingTarget, '{"existing":true}\n', 'utf8');
    const emptyRes = await lazyExporter.exportDirectoryCorpus([emptyDir], existingTarget);
    expect(emptyRes.success).toBe(false);
    expect(fs.readFileSync(existingTarget, 'utf8')).toBe('{"existing":true}\n');

    // 6. Pinned context block enforces 12 KiB strictly in UTF-8 bytes (multi-byte chars)
    const mbDir = path.join(tmpRoot, 'multibyte-pin');
    fs.mkdirSync(mbDir, { recursive: true });
    fs.writeFileSync(path.join(mbDir, 'README.md'), '🚀'.repeat(4000), 'utf8');
    const mbBlock = buildPinnedContextBlock([mbDir]);
    if (mbBlock) {
      expect(Buffer.byteLength(mbBlock, 'utf8')).toBeLessThanOrEqual(12_000);
    }
  });
});
