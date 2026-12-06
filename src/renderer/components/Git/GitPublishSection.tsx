import React, { useState, useEffect, useCallback } from 'react';
import type { PublishConfig, DetectResult, PreviewResult, PublishRunResult } from '../../../main/publish/publish-types';

const linesToArr = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const arrToLines = (a: string[] = []) => a.join('\n');
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);

const GitPublishSection: React.FC<{ cwd: string }> = ({ cwd }) => {
  const [repo, setRepo]       = useState('');
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [markers, setMarkers] = useState('');
  const [token, setToken]     = useState(''); // NON-PERSISTED — never saved anywhere
  const [imported, setImported] = useState(false);

  const [detect, setDetect]   = useState<DetectResult | null>(null);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [busy, setBusy]       = useState(false);
  const [err, setErr]         = useState('');
  const [msg, setMsg]         = useState('');
  const [runResult, setRunResult] = useState<PublishRunResult | null>(null);

  const note = (m: string) => { setMsg(m); setTimeout(() => setMsg(''), 4000); };
  const cfg = (): PublishConfig => ({ githubRepo: repo.trim(), include: linesToArr(include), exclude: linesToArr(exclude), forbiddenMarkers: linesToArr(markers) });

  const norm = (p: string) => p.replace(/\/+$/, '');
  const refreshImported = useCallback(async () => {
    const reg = await window.electronAPI.gitPublishRegistryList();
    setImported(!!reg.registry?.some((e) => norm(e.path) === norm(cwd)));
  }, [cwd]);

  // Load committed config (.vibe/publish.json) + enrollment when the repo changes.
  useEffect(() => {
    setDetect(null); setPreview(null); setRunResult(null); setErr(''); setToken('');
    if (!cwd) return;
    (async () => {
      const r = await window.electronAPI.gitPublishLoadConfig(cwd);
      if (r.success && r.config) {
        setRepo(r.config.githubRepo ?? '');
        setInclude(arrToLines(r.config.include));
        setExclude(arrToLines(r.config.exclude));
        setMarkers(arrToLines(r.config.forbiddenMarkers));
      } else { setRepo(''); setInclude(''); setExclude(''); setMarkers(''); }
      await refreshImported();
    })();
  }, [cwd, refreshImported]);

  const doImport = async () => {
    const r = await window.electronAPI.gitPublishImport(cwd, repo.trim());
    if (r.success) { setImported(!!r.imported); note('Repo imported into the publish pipeline (explicit opt-in).'); }
    else setErr(r.error ?? 'Import failed');
  };
  const doEject = async () => {
    const r = await window.electronAPI.gitPublishEject(cwd);
    if (r.success) { setImported(!!r.imported); note('Repo removed from the publish pipeline.'); }
    else setErr(r.error ?? 'Eject failed');
  };

  const runDetect = useCallback(async () => {
    if (!cwd) return;
    setBusy(true); setErr(''); setPreview(null);
    try {
      const r = await window.electronAPI.gitPublishDetect(cwd);
      if (!r.success || !r.result) { setErr(r.error ?? 'Detect failed'); return; }
      setDetect(r.result);
      // Proposal merges into editable fields (dev reviews before saving).
      setInclude(arrToLines(r.result.proposed.include));
      setExclude(arrToLines(r.result.proposed.exclude));
      setMarkers(arrToLines(r.result.proposed.forbiddenMarkers));
      note('Proposed an allowlist — review it; nothing is published yet.');
    } finally { setBusy(false); }
  }, [cwd]);

  const saveCfg = async () => {
    if (!cwd) return;
    const r = await window.electronAPI.gitPublishSaveConfig(cwd, cfg());
    if (r.success) note('Saved .vibe/publish.json (commit it for a replicable, auditable config).');
    else setErr(r.error ?? 'Save failed');
  };

  const runPreview = async () => {
    if (!cwd) return;
    setBusy(true); setErr(''); setRunResult(null);
    try {
      const r = await window.electronAPI.gitPublishPreview(cwd, cfg());
      if (!r.success || !r.preview) { setErr(r.error ?? 'Preview failed'); return; }
      setPreview(r.preview);
    } finally { setBusy(false); }
  };

  const runPublish = async () => {
    if (!cwd || !preview?.gatePassed || !token.trim() || !repo.trim()) return;
    setBusy(true); setErr('');
    try {
      const r = await window.electronAPI.gitPublishRun(cwd, cfg(), token.trim());
      setToken(''); // discard immediately — human-in-the-loop, never persisted
      if (!r.success || !r.result) { setErr(r.error ?? 'Publish failed'); return; }
      setRunResult(r.result);
      if (r.result.success) note(r.result.skipped ? `${r.result.tag} already on GitHub (no-op).` : `Published ${r.result.tag} → ${r.result.pushedTo}`);
      else setErr(r.result.error ?? 'Publish failed');
    } finally { setBusy(false); }
  };

  const canPublish = imported && !!preview?.gatePassed && !!token.trim() && !!repo.trim() && !busy;
  const ta = 'w-full bg-surface0 text-text text-xs font-mono rounded p-2 border border-surface1 focus:border-mauve/40 focus:outline-none';
  const lbl = 'text-[11px] font-bold text-subtext0 uppercase tracking-wide';

  if (!cwd) return <div className="p-4 text-xs text-subtext0">Open a git repository to use the sanitized publish workflow.</div>;

  return (
    <div className="p-3 space-y-3 overflow-y-auto text-xs">
      {/* Honest capability framing */}
      <div className="rounded border border-mauve/30 bg-mauve/5 p-2 text-[11px] text-subtext1 leading-relaxed">
        <div className="font-bold text-mauve mb-1">Sanitized GitLab → GitHub publish</div>
        The <b>deterministic guarantee</b> is the allowlist + forbidden-marker gate + the dry-run
        preview below — same inputs, same output, every time. <b>Auto-detect only proposes</b> an
        allowlist from fixed rules and flags likely secrets for your review; it is not a safety
        guarantee, and files it can't categorize are listed for you to decide. The GitHub token is
        <b> never stored</b> — you enter it for each push (human-in-the-loop by design).
      </div>

      {/* Explicit enrollment — publish only runs on imported repos */}
      <div className="flex items-center gap-2 rounded border border-surface1 bg-surface0/40 px-2 py-1.5">
        <span className={`text-[11px] font-bold ${imported ? 'text-green' : 'text-subtext0'}`}>
          {imported ? '● Imported into pipeline' : '○ Not imported'}
        </span>
        {imported
          ? <button onClick={doEject} className="ml-auto text-[11px] text-red hover:underline">Eject</button>
          : <button onClick={doImport} className="ml-auto text-[11px] px-2 py-0.5 rounded bg-mauve/20 text-mauve border border-mauve/30 hover:bg-mauve/30">Import this repo</button>}
      </div>

      {msg && <div className="rounded bg-green/10 text-green px-2 py-1">{msg}</div>}
      {err && <div className="rounded bg-red/10 text-red px-2 py-1 whitespace-pre-wrap">{err}</div>}

      <div className="flex gap-2">
        <button onClick={runDetect} disabled={busy} className="px-2 py-1 rounded bg-surface0 hover:bg-surface1 border border-surface1 disabled:opacity-50">
          {busy ? '…' : '⌕ Auto-detect (propose)'}
        </button>
        <button onClick={saveCfg} disabled={busy} className="px-2 py-1 rounded bg-surface0 hover:bg-surface1 border border-surface1 disabled:opacity-50">
          ⇩ Save config
        </button>
        <button onClick={runPreview} disabled={busy} className="px-2 py-1 rounded bg-blue/20 text-blue hover:bg-blue/30 border border-blue/30 disabled:opacity-50">
          ◷ Dry-run preview
        </button>
      </div>

      <div className="space-y-1">
        <span className={lbl}>Target GitHub repo (owner/name)</span>
        <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name"
          className="w-full bg-surface0 text-text text-xs rounded p-2 border border-surface1 focus:border-mauve/40 focus:outline-none" />
      </div>

      <div className="grid grid-cols-1 gap-2">
        <div className="space-y-1">
          <span className={lbl}>Include (allowlist — prefixes end in /)</span>
          <textarea value={include} onChange={(e) => setInclude(e.target.value)} rows={5} className={ta} />
        </div>
        <div className="space-y-1">
          <span className={lbl}>Exclude (takes precedence over include)</span>
          <textarea value={exclude} onChange={(e) => setExclude(e.target.value)} rows={4} className={ta} />
        </div>
        <div className="space-y-1">
          <span className={lbl}>Forbidden markers (abort publish if found)</span>
          <textarea value={markers} onChange={(e) => setMarkers(e.target.value)} rows={3} className={ta} />
        </div>
      </div>

      {/* Detect findings */}
      {detect && (
        <div className="space-y-1">
          {detect.uncategorized.length > 0 && (
            <div className="rounded border border-yellow/30 bg-yellow/5 p-2">
              <div className="text-yellow font-bold text-[11px] mb-1">⚠ {detect.uncategorized.length} uncategorized file(s) — you decide (not auto-included):</div>
              <div className="font-mono text-[10px] text-subtext0 max-h-28 overflow-y-auto">{detect.uncategorized.join('\n')}</div>
            </div>
          )}
          {detect.secretWarnings.length > 0 && (
            <div className="rounded border border-red/30 bg-red/5 p-2">
              <div className="text-red font-bold text-[11px] mb-1">⚠ {detect.secretWarnings.length} possible secret(s) (heuristic — review):</div>
              <div className="font-mono text-[10px] text-subtext0 max-h-28 overflow-y-auto">
                {detect.secretWarnings.map((w, i) => <div key={i}>{w.file}:{w.line} — {w.kind}</div>)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Preview / gate */}
      {preview && (
        <div className={`rounded border p-2 ${preview.gatePassed ? 'border-green/30 bg-green/5' : 'border-red/40 bg-red/10'}`}>
          <div className="flex items-center justify-between mb-1">
            <span className="font-bold">{preview.tag} — {preview.fileCount} files · {fmtBytes(preview.totalBytes)}</span>
            <span className={`font-bold ${preview.gatePassed ? 'text-green' : 'text-red'}`}>{preview.gatePassed ? '✓ GATE PASS' : '✗ GATE FAIL'}</span>
          </div>
          <div className="font-mono text-[10px] text-subtext0 max-h-32 overflow-y-auto">
            {preview.byTopDir.map((d) => <div key={d.dir}>{String(d.count).padStart(5)}  {d.dir}  ({fmtBytes(d.bytes)})</div>)}
          </div>
          {!preview.gatePassed && (
            <div className="mt-1 text-red text-[10px] font-mono max-h-24 overflow-y-auto">
              {preview.violations.map((v, i) => <div key={i}>{v.file} :: "{v.marker}"</div>)}
            </div>
          )}
          {preview.secretWarnings.length > 0 && (
            <div className="mt-1 text-yellow text-[10px]">⚠ {preview.secretWarnings.length} secret warning(s) — review before publishing.</div>
          )}
        </div>
      )}

      {/* Publish (gated) */}
      <div className="space-y-1 border-t border-surface0 pt-2">
        <span className={lbl}>GitHub token (not stored — required each push)</span>
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… / fine-grained PAT (contents:write)"
          className="w-full bg-surface0 text-text text-xs rounded p-2 border border-surface1 focus:border-mauve/40 focus:outline-none" />
        <button onClick={runPublish} disabled={!canPublish}
          className="w-full mt-1 px-3 py-2 rounded font-bold bg-mauve/20 text-mauve hover:bg-mauve/30 border border-mauve/30 disabled:opacity-40 disabled:cursor-not-allowed">
          {busy ? 'Publishing…' : '▲ Publish scrubbed snapshot to GitHub'}
        </button>
        {!imported && <div className="text-[10px] text-subtext0">Import this repo into the pipeline (above) to enable publishing.</div>}
        {imported && !preview?.gatePassed && <div className="text-[10px] text-subtext0">Run a clean dry-run preview (gate must pass) to enable publishing.</div>}
      </div>

      {runResult && runResult.success && (
        <div className="rounded bg-green/10 text-green px-2 py-1 text-[11px]">
          {runResult.skipped ? `${runResult.tag} already existed on GitHub (idempotent no-op).` : `✓ Published ${runResult.tag} → ${runResult.pushedTo}`}
        </div>
      )}
    </div>
  );
};

export default GitPublishSection;
