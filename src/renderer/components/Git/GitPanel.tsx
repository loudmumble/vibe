import React, { useState, useEffect, useCallback } from 'react';
import GitPublishSection from './GitPublishSection';

interface FileStatus {
  status: string;
  path:   string;
  staged: boolean;
}

interface LogEntry {
  hash:    string;
  message: string;
}

type GitTab = 'status' | 'diff' | 'log' | 'branches' | 'publish';

const GitPanel: React.FC<{ currentPath?: string | null }> = ({ currentPath }) => {
  const [cwd,        setCwd]        = useState('');
  const [cwdInput,   setCwdInput]   = useState('');
  const [tab,        setTab]        = useState<GitTab>('status');
  const [files,      setFiles]      = useState<FileStatus[]>([]);
  const [diff,       setDiff]       = useState('');
  const [stagedDiff, setStagedDiff] = useState('');
  const [logLines,   setLogLines]   = useState<LogEntry[]>([]);
  const [branches,   setBranches]   = useState<string[]>([]);
  const [curBranch,  setCurBranch]  = useState('');
  const [commitMsg,  setCommitMsg]  = useState('');
  const [error,      setError]      = useState('');
  const [loading,    setLoading]    = useState(false);
  const [message,    setMessage]    = useState('');

  const showMsg = (m: string) => { setMessage(m); setTimeout(() => setMessage(''), 3000); };

  const loadStatus = useCallback(async (dir: string) => {
    setLoading(true);
    setError('');
    try {
      const r = await window.electronAPI.gitStatus(dir);
      if (!r.success) { setError(r.error ?? 'Not a git repository'); setLoading(false); return; }

      const parsed: FileStatus[] = [];
      for (const line of (r.short ?? '').split('\n')) {
        if (!line.trim()) continue;
        const xy      = line.slice(0, 2);
        const rawPath = line.slice(3).trim();
        const renameSep = rawPath.indexOf(' -> ');
        const cleanPath = (renameSep !== -1 ? rawPath.slice(renameSep + 4) : rawPath).replace(/^"(.*)"$/, '$1');
        const x       = xy[0];
        const y       = xy[1];
        if (x !== ' ' && x !== '?') parsed.push({ status: x, path: cleanPath, staged: true });
        if (y !== ' ' && y !== '?') parsed.push({ status: y === '?' ? '?' : y, path: cleanPath, staged: false });
        if (x === '?' && y === '?') parsed.push({ status: '?', path: cleanPath, staged: false });
      }
      setFiles(parsed);
      setCurBranch(r.branch ?? '');
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }
    setLoading(false);
  }, []);

  const loadDiff = useCallback(async (dir: string) => {
    setLoading(true);
    try {
      const [unstaged, staged] = await Promise.all([
        window.electronAPI.gitDiff(dir, false),
        window.electronAPI.gitDiff(dir, true),
      ]);
      setDiff(unstaged.diff ?? unstaged.error ?? '(no changes)');
      setStagedDiff(staged.diff ?? staged.error ?? '(nothing staged)');
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }
    setLoading(false);
  }, []);

  const loadLog = useCallback(async (dir: string) => {
    setLoading(true);
    try {
      const r = await window.electronAPI.gitLog(dir);
      if (r.success && r.log) {
        const entries = r.log.split('\n').filter(Boolean).map(line => ({
          hash:    line.slice(0, 7),
          message: line.slice(8),
        }));
        setLogLines(entries);
      }
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }
    setLoading(false);
  }, []);

  const loadBranches = useCallback(async (dir: string) => {
    setLoading(true);
    try {
      const r = await window.electronAPI.gitBranches(dir);
      if (r.success && r.output) {
        setBranches(r.output.split('\n').map(b => b.replace(/^\*?\s+/, '').trim()).filter(Boolean));
        setCurBranch(r.current ?? '');
      }
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }
    setLoading(false);
  }, []);

  const refreshActiveTab = useCallback(() => {
    if (!cwd) return;
    if (tab === 'status') void loadStatus(cwd);
    else if (tab === 'diff') void loadDiff(cwd);
    else if (tab === 'log') void loadLog(cwd);
    else if (tab === 'branches') void loadBranches(cwd);
    else void loadStatus(cwd);
  }, [cwd, tab, loadStatus, loadDiff, loadLog, loadBranches]);

  const setDirectory = async (dir: string) => {
    if (!dir.trim()) return;
    setCwd(dir.trim());
    setError('');
    await loadStatus(dir.trim());
  };

  // Auto-bind to the opened project root (single source of truth for the loaded repo).
  // Manual override via the directory picker still works (the ✕ clears cwd).
  useEffect(() => {
    if (currentPath && currentPath !== cwd) {
      setCwd(currentPath);
      setError('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath]);

  const remoteOp = async (op: 'fetch' | 'pull' | 'push') => {
    if (!cwd) return;
    setLoading(true);
    setError('');
    const fn = op === 'fetch' ? window.electronAPI.gitFetch
             : op === 'pull'  ? window.electronAPI.gitPull
             :                  window.electronAPI.gitPush;
    const r = await fn(cwd);
    setLoading(false);
    if (r.success) {
      showMsg((r as { output?: string }).output || `${op} complete`);
      void loadStatus(cwd);
      void loadBranches(cwd);
    } else {
      setError(r.error ?? `${op} failed`);
    }
  };

  useEffect(() => {
    if (!cwd) return;
    if (tab === 'status')   void loadStatus(cwd);
    if (tab === 'diff')     void loadDiff(cwd);
    if (tab === 'log')      void loadLog(cwd);
    if (tab === 'branches') void loadBranches(cwd);
  }, [tab, cwd, loadStatus, loadDiff, loadLog, loadBranches]);

  const stageFile = async (path: string) => {
    if (!cwd) return;
    const r = await window.electronAPI.gitStage(cwd, [path]);
    if (r.success) { showMsg(`Staged ${path}`); void loadStatus(cwd); }
    else setError(r.error ?? 'Stage failed');
  };

  const stageAll = async () => {
    if (!cwd) return;
    const paths = files.filter(f => !f.staged).map(f => f.path);
    if (paths.length === 0) return;
    const r = await window.electronAPI.gitStage(cwd, paths);
    if (r.success) { showMsg(`Staged ${paths.length} file${paths.length > 1 ? 's' : ''}`); void loadStatus(cwd); }
    else setError(r.error ?? 'Stage all failed');
  };

  const unstageFile = async (path: string) => {
    if (!cwd) return;
    const r = await window.electronAPI.gitUnstage(cwd, [path]);
    if (r.success) { showMsg(`Unstaged ${path}`); void loadStatus(cwd); }
    else setError(r.error ?? 'Unstage failed');
  };

  const unstageAll = async () => {
    if (!cwd) return;
    const paths = files.filter(f => f.staged).map(f => f.path);
    if (paths.length === 0) return;
    const r = await window.electronAPI.gitUnstage(cwd, paths);
    if (r.success) { showMsg(`Unstaged ${paths.length} file${paths.length > 1 ? 's' : ''}`); void loadStatus(cwd); }
    else setError(r.error ?? 'Unstage all failed');
  };

  const commit = async () => {
    if (!cwd || !commitMsg.trim()) return;
    const r = await window.electronAPI.gitCommit(cwd, commitMsg.trim());
    if (r.success) { setCommitMsg(''); showMsg('Committed'); void loadStatus(cwd); }
    else setError(r.error ?? 'Commit failed');
  };

  const checkoutBranch = async (branch: string) => {
    if (!cwd) return;
    const r = await window.electronAPI.gitCheckout(cwd, branch);
    if (r.success) { showMsg(`Switched to ${branch}`); void loadStatus(cwd); void loadBranches(cwd); }
    else setError(r.error ?? 'Checkout failed');
  };

  const statusColor = (s: string) => {
    if (s === 'M') return 'text-yellow';
    if (s === 'A') return 'text-green';
    if (s === 'D') return 'text-red';
    if (s === 'R') return 'text-blue';
    if (s === '?') return 'text-subtext0';
    return 'text-text';
  };

  const statusLabel = (s: string) => {
    if (s === 'M') return 'modified';
    if (s === 'A') return 'added';
    if (s === 'D') return 'deleted';
    if (s === 'R') return 'renamed';
    if (s === '?') return 'untracked';
    return s;
  };

  // Colorize diff output line-by-line
  const renderDiff = (raw: string) => {
    return raw.split('\n').map((line, i) => {
      let cls = 'text-subtext0';
      if (line.startsWith('+') && !line.startsWith('+++')) cls = 'text-green';
      if (line.startsWith('-') && !line.startsWith('---')) cls = 'text-red';
      if (line.startsWith('@@'))  cls = 'text-mauve';
      if (line.startsWith('diff') || line.startsWith('index') || line.startsWith('+++') || line.startsWith('---'))
        cls = 'text-blue font-medium';
      return (
        <span key={i} className={`block ${cls} font-mono`} style={{ fontSize: '0.72rem', lineHeight: '1.4' }}>
          {line || ' '}
        </span>
      );
    });
  };

  const TABS: { id: GitTab; label: string }[] = [
    { id: 'status',   label: 'Status' },
    { id: 'diff',     label: 'Diff' },
    { id: 'log',      label: 'Log' },
    { id: 'branches', label: 'Branches' },
    { id: 'publish',  label: 'Publish ▲' },
  ];

  return (
    <div className="flex flex-col h-full bg-base text-text text-sm">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <span className="text-green font-bold">⎇ Git</span>
        {curBranch && (
          <span className="text-xs bg-surface0 rounded px-1.5 py-0.5 text-subtext1">{curBranch}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {cwd && (
            <>
              <button onClick={() => remoteOp('fetch')} disabled={loading} className="text-xs text-subtext0 hover:text-blue disabled:opacity-40 px-1" title="git fetch --all --prune">⭳ Fetch</button>
              <button onClick={() => remoteOp('pull')}  disabled={loading} className="text-xs text-subtext0 hover:text-green disabled:opacity-40 px-1" title="git pull --ff-only">⇣ Pull</button>
              <button onClick={() => remoteOp('push')}  disabled={loading} className="text-xs text-subtext0 hover:text-mauve disabled:opacity-40 px-1" title="git push">⇡ Push</button>
            </>
          )}
          <button
            onClick={refreshActiveTab}
            className="text-xs text-subtext0 hover:text-text"
            title="Refresh active tab"
          >
            ↺
          </button>
        </div>
      </div>

      {/* Directory picker */}
      {!cwd ? (
        <div className="p-4 space-y-2">
          <div className="text-xs text-subtext0">Enter project directory:</div>
          <div className="flex gap-2">
            <input
              value={cwdInput}
              onChange={e => setCwdInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && setDirectory(cwdInput)}
              placeholder="/path/to/project"
              className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-1.5 text-sm outline-none focus:border-mauve"
            />
            <button
              onClick={() => setDirectory(cwdInput)}
              className="px-3 py-1.5 bg-green/20 text-green border border-green/30 rounded text-xs hover:bg-green/30"
            >
              Open
            </button>
          </div>
          <button
            onClick={async () => {
              const r = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
              if (!r.canceled && r.filePaths[0]) { setCwdInput(r.filePaths[0]); setDirectory(r.filePaths[0]); }
            }}
            className="text-xs text-blue hover:underline"
          >
            Browse…
          </button>
        </div>
      ) : (
        <>
          <div className="px-3 py-1 bg-surface0/50 border-b border-surface0 flex items-center gap-2 flex-shrink-0">
            <span className="text-xs text-subtext0 truncate flex-1">{cwd}</span>
            <button onClick={() => { setCwd(''); setFiles([]); }} className="text-xs text-subtext0 hover:text-text">✕</button>
          </div>

          {/* Tabs */}
          <div className="flex border-b border-surface0 flex-shrink-0">
            {TABS.map(t => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-1.5 text-xs ${tab === t.id ? 'border-b-2 border-mauve text-mauve' : 'text-subtext0 hover:text-text'}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {error && (
            <div className="mx-3 mt-2 text-xs text-red bg-red/10 border border-red/20 rounded px-2 py-1">{error}</div>
          )}
          {message && (
            <div className="mx-3 mt-2 text-xs text-green bg-green/10 border border-green/20 rounded px-2 py-1">{message}</div>
          )}

          <div className="flex-1 overflow-y-auto min-h-0">
            {loading && (
              <div className="text-center text-subtext0 text-xs mt-4">Loading…</div>
            )}

            {/* STATUS TAB */}
            {!loading && tab === 'status' && (
              <div className="p-3 space-y-3">
                {/* Staged files */}
                {files.filter(f => f.staged).length > 0 && (
                  <div>
                    <div className="flex items-center mb-1">
                      <div className="text-xs font-bold text-green">STAGED CHANGES ({files.filter(f => f.staged).length})</div>
                      <button onClick={unstageAll} className="text-xs text-subtext0 hover:text-red hover:underline ml-auto">− Unstage all</button>
                    </div>
                    {files.filter(f => f.staged).map((f, i) => (
                      <div key={i} className="flex items-center gap-2 py-0.5 hover:bg-surface0/50 rounded px-1 group">
                        <span className={`text-xs font-mono w-3 ${statusColor(f.status)}`}>{f.status}</span>
                        <span className="text-xs flex-1 truncate text-subtext1">{f.path}</span>
                        <span className="text-xs text-subtext0 group-hover:hidden">{statusLabel(f.status)}</span>
                        <button onClick={() => unstageFile(f.path)} className="text-xs text-red hover:underline hidden group-hover:inline">− Unstage</button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Unstaged files */}
                {files.filter(f => !f.staged).length > 0 && (
                  <div>
                    <div className="flex items-center mb-1">
                      <div className="text-xs font-bold text-yellow">UNSTAGED / UNTRACKED ({files.filter(f => !f.staged).length})</div>
                      <button onClick={stageAll} className="text-xs text-green hover:underline ml-auto">+ Stage all</button>
                    </div>
                    {files.filter(f => !f.staged).map((f, i) => (
                      <div key={i} className="flex items-center gap-2 py-0.5 hover:bg-surface0/50 rounded px-1">
                        <span className={`text-xs font-mono w-3 ${statusColor(f.status)}`}>{f.status}</span>
                        <span className="text-xs flex-1 truncate text-subtext1">{f.path}</span>
                        <button
                          onClick={() => stageFile(f.path)}
                          className="text-xs text-green hover:underline"
                        >
                          + Stage
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {files.length === 0 && !error && (
                  <div className="text-xs text-subtext0 text-center mt-4">Nothing to commit, working tree clean.</div>
                )}

                {/* Commit */}
                {files.filter(f => f.staged).length > 0 && (
                  <div className="border-t border-surface0 pt-3">
                    <div className="text-xs font-bold text-subtext0 mb-1">COMMIT</div>
                    <textarea
                      value={commitMsg}
                      onChange={e => setCommitMsg(e.target.value)}
                      placeholder="Commit message…"
                      className="w-full bg-surface0 border border-surface1 rounded px-2 py-1.5 text-xs outline-none focus:border-mauve resize-none"
                      rows={3}
                    />
                    <button
                      onClick={commit}
                      disabled={!commitMsg.trim()}
                      className="mt-1.5 w-full py-1.5 bg-green/20 text-green border border-green/30 rounded text-xs hover:bg-green/30 disabled:opacity-40"
                    >
                      ✓ Commit
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* DIFF TAB */}
            {!loading && tab === 'diff' && (
              <div className="p-3 space-y-3">
                {stagedDiff && stagedDiff !== '(nothing staged)' && (
                  <div>
                    <div className="text-xs font-bold text-green mb-1">STAGED DIFF</div>
                    <pre className="bg-crust rounded p-2 overflow-x-auto text-xs">{renderDiff(stagedDiff)}</pre>
                  </div>
                )}
                <div>
                  <div className="text-xs font-bold text-yellow mb-1">WORKING TREE DIFF</div>
                  <pre className="bg-crust rounded p-2 overflow-x-auto">
                    {diff ? renderDiff(diff) : <span className="text-subtext0 text-xs">No unstaged changes.</span>}
                  </pre>
                </div>
              </div>
            )}

            {/* LOG TAB */}
            {!loading && tab === 'log' && (
              <div className="p-3">
                <div className="space-y-1">
                  {logLines.map((entry, i) => (
                    <div key={i} className="flex items-start gap-2 hover:bg-surface0/50 rounded px-1 py-0.5">
                      <span className="font-mono text-mauve text-xs flex-shrink-0">{entry.hash}</span>
                      <span className="text-xs text-subtext1 flex-1">{entry.message}</span>
                    </div>
                  ))}
                  {logLines.length === 0 && (
                    <div className="text-xs text-subtext0 text-center mt-4">No commits yet.</div>
                  )}
                </div>
              </div>
            )}

            {/* BRANCHES TAB */}
            {!loading && tab === 'branches' && (
              <div className="p-3 space-y-1">
                {branches.map((b, i) => {
                  const isCurrent = b === curBranch || b === `* ${curBranch}`;
                  const cleanName = b.replace(/^\*\s+/, '').trim();
                  return (
                    <div key={i} className="flex items-center gap-2 hover:bg-surface0/50 rounded px-1 py-1">
                      <span className={`text-xs ${isCurrent ? 'text-green font-bold' : 'text-subtext1'}`}>
                        {isCurrent ? '⎇' : '○'} {cleanName}
                      </span>
                      {!isCurrent && (
                        <button
                          onClick={() => checkoutBranch(cleanName)}
                          className="ml-auto text-xs text-blue hover:underline"
                        >
                          Checkout
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {tab === 'publish' && <GitPublishSection cwd={cwd} />}
          </div>
        </>
      )}
    </div>
  );
};

export default GitPanel;
