import React, { useCallback, useEffect, useState } from 'react';

interface SshProfileView {
  id: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  remotePath: string;
}

export const RemoteSshPanel: React.FC = () => {
  const [profiles, setProfiles] = useState<SshProfileView[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [user, setUser] = useState('');
  const [port, setPort] = useState('22');
  const [remotePath, setRemotePath] = useState('~');

  const refresh = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.sshListProfiles === 'function') {
        const list = await window.electronAPI.sshListProfiles() as SshProfileView[];
        setProfiles(Array.isArray(list) ? list : []);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const parsedPort = parseInt(port, 10);
      const res = await window.electronAPI.sshUpsertProfile({
        id: id.trim(),
        name: name.trim() || id.trim(),
        host: host.trim(),
        user: user.trim() || undefined,
        port: Number.isFinite(parsedPort) ? parsedPort : 22,
        remotePath: remotePath.trim() || '~',
      }) as { success?: boolean; error?: string };
      if (res && res.success === false) {
        setError(res.error || 'Failed to save SSH profile');
      } else {
        setId('');
        setName('');
        setHost('');
        setUser('');
        setPort('22');
        setRemotePath('~');
        setStatusMsg('SSH workspace profile saved.');
        await refresh();
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (profileId: string) => {
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await window.electronAPI.sshTest(profileId) as { success: boolean; output?: string; error?: string };
      if (res.success) {
        setStatusMsg(`Connected to "${profileId}": ${(res.output || 'OK').trim()}`);
      } else {
        setError(res.error || `Connection test failed for "${profileId}"`);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (profileId: string) => {
    setBusy(true);
    setError(null);
    try {
      await window.electronAPI.sshDisconnect(profileId);
      setStatusMsg(`Closed multiplexed SSH session for "${profileId}".`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (profileId: string) => {
    setBusy(true);
    setError(null);
    try {
      await window.electronAPI.sshRemoveProfile(profileId);
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="panel p-3 space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-blue">Remote SSH Workspaces</h3>
            <p className="text-[11px] text-subtext0">
              Connect to remote Linux GPU boxes or isolated security VMs via your system <code className="font-mono">ssh</code> and <code className="font-mono">ssh-agent</code> (private keys never enter Vibe).
            </p>
          </div>
          <button className="text-[11px] text-blue hover:underline shrink-0" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>

        {error && (
          <div className="text-[11px] text-red bg-red/10 border border-red/30 rounded px-2 py-1">{error}</div>
        )}
        {statusMsg && (
          <div className="text-[11px] text-green bg-green/10 border border-green/30 rounded px-2 py-1 font-mono">{statusMsg}</div>
        )}

        {profiles.length === 0 ? (
          <p className="text-[11px] text-overlay0 py-2">No remote SSH workspaces configured yet.</p>
        ) : (
          <div className="space-y-2">
            {profiles.map((p) => (
              <div key={p.id} className="flex items-center gap-2 bg-surface0 border border-surface1 rounded px-2.5 py-2 text-xs">
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-text">{p.name} <span className="text-[10px] font-mono text-overlay0">({p.id})</span></div>
                  <div className="text-[11px] font-mono text-subtext0 truncate">
                    {p.user ? `${p.user}@` : ''}{p.host}:{p.port ?? 22} — {p.remotePath}
                  </div>
                </div>
                <button disabled={busy} onClick={() => void handleTest(p.id)} className="text-[11px] text-green hover:underline disabled:opacity-50">
                  Test
                </button>
                <button disabled={busy} onClick={() => void handleDisconnect(p.id)} className="text-[11px] text-yellow hover:underline disabled:opacity-50">
                  Disconnect
                </button>
                <button disabled={busy} onClick={() => void handleRemove(p.id)} className="text-[11px] text-red hover:underline disabled:opacity-50">
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <form onSubmit={(e) => void handleSave(e)} className="panel p-3 space-y-2">
        <h3 className="text-sm font-semibold text-blue">Add SSH Workspace</h3>
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            placeholder="Profile ID (e.g. gpu-box)"
            value={id}
            onChange={(e) => setId(e.target.value)}
            required
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
          <input
            type="text"
            placeholder="Display Name (optional)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text"
          />
          <input
            type="text"
            placeholder="Host / IP (e.g. 192.168.1.50)"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            required
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
          <input
            type="text"
            placeholder="Username (optional, uses ssh config)"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
          <input
            type="number"
            min={1}
            max={65535}
            placeholder="Port (22)"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
          <input
            type="text"
            placeholder="Remote Path (e.g. /home/dev/project)"
            value={remotePath}
            onChange={(e) => setRemotePath(e.target.value)}
            required
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
        </div>
        <div className="flex justify-end pt-1">
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-1 rounded bg-blue text-crust text-xs font-medium hover:opacity-90 disabled:opacity-50"
          >
            Save SSH Profile
          </button>
        </div>
      </form>
    </div>
  );
};

export default RemoteSshPanel;
