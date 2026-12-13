import React, { useCallback, useEffect, useState } from 'react';

interface McpToolView {
  name: string;
  registeredId: string;
  description: string;
  schemaHash: string;
  quarantined: boolean;
  previousHash?: string;
}

interface McpServerConfigView {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  trusted?: boolean;
}

interface McpServerStatusView {
  config: McpServerConfigView;
  connected: boolean;
  error?: string;
  tools: McpToolView[];
}

interface McpAuditEntryView {
  timestamp: number;
  serverId: string;
  toolName: string;
  registeredId: string;
  allowed: boolean;
  durationMs: number;
  reason?: string;
}

export const McpSettingsPanel: React.FC = () => {
  const [statuses, setStatuses] = useState<McpServerStatusView[]>([]);
  const [audit, setAudit] = useState<McpAuditEntryView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Add server form state
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [trusted, setTrusted] = useState(false);

  const refresh = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.mcpListServers === 'function') {
        const list = await window.electronAPI.mcpListServers() as McpServerStatusView[];
        setStatuses(Array.isArray(list) ? list : []);
      }
      if (typeof window.electronAPI?.mcpAuditLog === 'function') {
        const logEntries = await window.electronAPI.mcpAuditLog() as McpAuditEntryView[];
        setAudit(Array.isArray(logEntries) ? logEntries.slice(-25).reverse() : []);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (typeof window.electronAPI?.onMcpServersUpdated === 'function') {
      return window.electronAPI.onMcpServersUpdated((next) => {
        if (Array.isArray(next)) setStatuses(next as McpServerStatusView[]);
      });
    }
    return undefined;
  }, [refresh]);

  const applyColabPreset = () => {
    setId('colab-mcp');
    setName('Google Colab GPU');
    setTransport('stdio');
    setCommand('uvx');
    setArgsText('git+https://github.com/googlecolab/colab-mcp');
    setUrl('');
    setTrusted(false);
    setError(null);
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = id.trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      setError('Server ID must be 1–64 alphanumeric, underscore, or hyphen characters.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const cfg: McpServerConfigView = {
        id: cleanId,
        name: name.trim() || cleanId,
        transport,
        enabled: true,
        trusted,
        ...(transport === 'stdio'
          ? {
              command: command.trim(),
              args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
            }
          : { url: url.trim() }),
      };
      const res = await window.electronAPI.mcpUpsertServer(cfg as unknown as Record<string, unknown>) as { success?: boolean; error?: string } | undefined;
      if (res && res.success === false) {
        setError(res.error || 'Failed to save MCP server.');
        return;
      }
      setId('');
      setName('');
      setCommand('');
      setArgsText('');
      setUrl('');
      setTrusted(false);
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (serverId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.mcpConnect(serverId) as (McpServerStatusView & { success?: boolean }) | undefined;
      if (res?.error) setError(res.error);
      else if (res && res.success === false) setError('Failed to connect to MCP server.');
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (serverId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.mcpDisconnect(serverId) as { success?: boolean; error?: string } | undefined;
      if (res && res.success === false) {
        setError(res.error || 'Failed to disconnect MCP server.');
      }
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (serverId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.mcpRemoveServer(serverId) as { success?: boolean; error?: string } | undefined;
      if (res && res.success === false) {
        setError(res.error || 'Failed to remove MCP server.');
      }
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApprovePin = async (serverId: string, toolName: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.mcpApprovePin(serverId, toolName) as { success?: boolean; error?: string } | undefined;
      if (res && res.success === false) {
        setError(res.error || 'Failed to approve tool schema pin.');
      }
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
            <h3 className="text-sm font-semibold text-blue">External MCP Servers</h3>
            <p className="text-[11px] text-subtext0">
              Connect stdio or Streamable HTTP MCP servers. Discovered tools are namespaced as{' '}
              <code className="font-mono text-subtext1">mcp__&lt;server&gt;__&lt;tool&gt;</code>, pinned by SHA-256 schema hash (rug-pull defense), and screened by MCPDefense.
            </p>
          </div>
          <button
            className="text-[11px] text-blue hover:underline shrink-0"
            onClick={() => void refresh()}
          >
            Refresh
          </button>
        </div>

        {error && (
          <div className="text-[11px] text-red bg-red/10 border border-red/30 rounded px-2 py-1">
            {error}
          </div>
        )}

        {statuses.length === 0 ? (
          <p className="text-[11px] text-overlay0 py-2">No MCP servers configured yet.</p>
        ) : (
          <div className="space-y-2">
            {statuses.map((s) => (
              <div key={s.config.id} className="bg-surface0 rounded p-2.5 space-y-2 border border-surface1">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${s.connected ? 'bg-green' : 'bg-overlay0'}`} />
                  <span className="text-xs font-semibold text-text">{s.config.name}</span>
                  <span className="text-[10px] font-mono text-subtext0">({s.config.id} · {s.config.transport})</span>
                  {s.config.trusted && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-green/20 text-green">trusted</span>
                  )}
                  <div className="ml-auto flex items-center gap-2">
                    {s.connected ? (
                      <button
                        disabled={busy}
                        onClick={() => void handleDisconnect(s.config.id)}
                        className="text-[11px] text-yellow hover:underline disabled:opacity-50"
                      >
                        Disconnect
                      </button>
                    ) : (
                      <button
                        disabled={busy}
                        onClick={() => void handleConnect(s.config.id)}
                        className="text-[11px] text-green hover:underline disabled:opacity-50"
                      >
                        Connect
                      </button>
                    )}
                    <button
                      disabled={busy}
                      onClick={() => void handleRemove(s.config.id)}
                      className="text-[11px] text-red hover:underline disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </div>
                </div>

                {s.error && (
                  <p className="text-[11px] text-red font-mono">{s.error}</p>
                )}

                {s.tools.length > 0 && (
                  <div className="space-y-1 pl-3 border-l border-surface2">
                    {s.tools.map((t) => (
                      <div key={t.name} className="flex items-center gap-2 text-[11px]">
                        <span className="font-mono text-subtext1">{t.registeredId}</span>
                        {t.quarantined ? (
                          <>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-red/20 text-red font-semibold">
                              QUARANTINED (schema changed)
                            </span>
                            <button
                              disabled={busy}
                              onClick={() => void handleApprovePin(s.config.id, t.name)}
                              className="text-[10px] text-blue hover:underline"
                            >
                              Re-approve Schema
                            </button>
                          </>
                        ) : (
                          <span className="text-[10px] text-overlay0 truncate flex-1">{t.description}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <form onSubmit={(e) => void handleAdd(e)} className="panel p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-blue">Add MCP Server</h3>
          <button
            type="button"
            onClick={applyColabPreset}
            className="text-[10px] px-2 py-0.5 rounded bg-yellow/15 border border-yellow/30 text-yellow hover:bg-yellow/25 transition-colors"
            title="Pre-fill googlecolab/colab-mcp (requires uv/uvx; uses your browser Google login & dynamic notifications/tools/list_changed)"
          >
            ⚡ Preset: Google Colab (colab-mcp)
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            placeholder="Server ID (e.g. ghidra)"
            value={id}
            onChange={(e) => setId(e.target.value)}
            required
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text"
          />
          <input
            type="text"
            placeholder="Display Name (optional)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text"
          />
        </div>
        <div className="flex items-center gap-4 text-xs text-subtext1">
          <label className="flex items-center gap-1 cursor-pointer">
            <input type="radio" checked={transport === 'stdio'} onChange={() => setTransport('stdio')} />
            stdio (local command)
          </label>
          <label className="flex items-center gap-1 cursor-pointer">
            <input type="radio" checked={transport === 'http'} onChange={() => setTransport('http')} />
            Streamable HTTP
          </label>
        </div>
        {transport === 'stdio' ? (
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              placeholder="Executable (e.g. npx or node)"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              required
              className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
            />
            <input
              type="text"
              placeholder="Arguments (space-separated)"
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              className="bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
            />
          </div>
        ) : (
          <input
            type="url"
            placeholder="https://mcp.example.com/mcp"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text font-mono"
          />
        )}
        <div className="flex items-center justify-between pt-1">
          <label className="flex items-center gap-1.5 text-[11px] text-subtext1 cursor-pointer">
            <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
            Trusted server (skip per-call approval card; MCPDefense still screens arguments)
          </label>
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-1 rounded bg-blue text-crust text-xs font-medium hover:opacity-90 disabled:opacity-50"
          >
            Save Server
          </button>
        </div>
      </form>

      {audit.length > 0 && (
        <div className="panel p-3 space-y-1.5">
          <h3 className="text-sm font-semibold text-blue">Recent MCP Tool Audit Log</h3>
          <div className="max-h-40 overflow-y-auto space-y-1">
            {audit.map((a, idx) => (
              <div key={idx} className="flex items-center gap-2 text-[10px] font-mono bg-surface0 rounded px-2 py-1">
                <span className={a.allowed ? 'text-green' : 'text-red'}>{a.allowed ? 'ALLOW' : 'DENY'}</span>
                <span className="text-text">{a.registeredId}</span>
                <span className="text-overlay0">{a.durationMs}ms</span>
                {a.reason && <span className="text-red truncate">{a.reason}</span>}
                <span className="ml-auto text-overlay0">{new Date(a.timestamp).toLocaleTimeString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default McpSettingsPanel;
