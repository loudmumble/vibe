import React, { useEffect, useState, useCallback } from 'react';
import { GraphRenderer } from './GraphRenderer';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

type ViewMode = 'overview' | 'explain' | 'path' | 'query' | 'graph';

interface GraphifyStatus {
  installed: boolean;
  graphBuilt: boolean;
  serverRunning: boolean;
  nodeCount: number;
  edgeCount: number;
}

interface GraphNode {
  id: string;
  label: string;
  fileType: string;
  sourceFile: string;
  community?: string | number;
}

interface GraphEdge {
  source: string;
  target: string;
  relation: string;
  confidence: string;
  sourceFile: string;
}

export const ArchMentorPanel: React.FC = () => {
  const cwd = useOrchestratorStore(s => s.cwd);
  const [status, setStatus] = useState<GraphifyStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>('overview');
  const [godNodes, setGodNodes] = useState<GraphNode[]>([]);
  const [buildLog, setBuildLog] = useState<string[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [queryResult, setQueryResult] = useState('');
  const [explainEntity, setExplainEntity] = useState('');
  const [explainNode, setExplainNode] = useState<GraphNode | null>(null);
  const [explainNeighbors, setExplainNeighbors] = useState<GraphEdge[]>([]);
  const [pathFrom, setPathFrom] = useState('');
  const [pathTo, setPathTo] = useState('');
  const [pathResult, setPathResult] = useState<{ path: string[]; found: boolean } | null>(null);

  const [stats, setStats] = useState<{ totalNodes: number; totalEdges: number; communities: number } | null>(null);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onGraphifyBuildProgress((data) => {
      setBuildLog(prev => [...prev.slice(-99), data.line]);
    });
    return unsubscribe;
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const result = await window.electronAPI.graphifyStatus();
      if (result.success && result.graphifyStatus) {
        setStatus(result.graphifyStatus as unknown as GraphifyStatus);
      }
    } catch {}
  }, []);

  const refreshStats = useCallback(async () => {
    try {
      const result = await window.electronAPI.graphifyStats();
      if (result.success && result.graphifyStatsResult) {
        setStats(result.graphifyStatsResult as unknown as { totalNodes: number; totalEdges: number; communities: number });
      }
    } catch {}
  }, []);

  useEffect(() => {
    setGodNodes([]);
    setStats(null);
    setExplainNode(null);
    setExplainNeighbors([]);
    setPathResult(null);
    setQueryResult('');
    void refreshStatus();
    if (cwd) void refreshStats();
  }, [cwd, refreshStatus, refreshStats]);

  const handleBuild = async () => {
    if (!cwd) {
      setError('No project loaded. Open a folder in the Explorer (Ctrl+O or File → Open Folder) before building the knowledge graph.');
      return;
    }
    setLoading(true);
    setError(null);
    setBuildLog([]);
    try {
      const alreadyBuilt = status?.graphBuilt;
      const result = alreadyBuilt
        ? await window.electronAPI.graphifyRebuild()
        : await window.electronAPI.graphifyBuild();
      if (result.success) {
        await refreshStatus();
        await refreshStats();
      } else {
        setError(result.error || 'Failed to build graph');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Build failed');
    } finally {
      setLoading(false);
    }
  };

  const handleLoadGodNodes = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.graphifyGodNodes(15);
      if (result.success && result.graphifyGodNodesResult) {
        setGodNodes(result.graphifyGodNodesResult as unknown as GraphNode[]);
        setView('overview');
      } else {
        setError(result.error || 'Failed to load architectural focal points');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load god nodes');
    } finally {
      setLoading(false);
    }
  };

  const handleInstall = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.graphifyInstall();
      if (result.success) {
        await refreshStatus();
      } else {
        setError(result.error || 'Failed to install Graphify');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Installation failed');
    } finally {
      setLoading(false);
    }
  };

  const handleQuery = async () => {
    if (!searchQuery.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.graphifyQuery(searchQuery);
      if (result.success && result.graphifyQueryResult) {
        const data = result.graphifyQueryResult as unknown as { summary: string; error?: string };
        setQueryResult(data.summary || data.error || 'No results');
      } else if (result.success) {
        setQueryResult((result as { summary?: string; output?: string }).summary || (result as { summary?: string; output?: string }).output || 'No results');
      } else {
        setError(result.error || 'Query failed');
      }
      setView('query');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Query failed');
    } finally {
      setLoading(false);
    }
  };

  const handleExplain = async (entity: string) => {
    if (!entity.trim()) return;
    setLoading(true);
    setError(null);
    setExplainEntity(entity);
    try {
      const result = await window.electronAPI.graphifyExplain(entity);
      if (result.success && result.graphifyExplainResult) {
        const data = result.graphifyExplainResult as unknown as { node: GraphNode; neighbors: GraphEdge[] };
        setExplainNode(data.node);
        setExplainNeighbors(data.neighbors || []);
      } else {
        setExplainNode(null);
        setExplainNeighbors([]);
      }
      setView('explain');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Explain failed');
    } finally {
      setLoading(false);
    }
  };

  const handlePath = async () => {
    if (!pathFrom.trim() || !pathTo.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.graphifyPath(pathFrom, pathTo);
      if (result.success && result.graphifyPathResult) {
        const data = result.graphifyPathResult as unknown as { path: string[]; found: boolean };
        setPathResult(data);
      } else if (result.success) {
        const raw = result as { path?: string[]; found?: boolean };
        setPathResult({ path: raw.path || [], found: raw.found ?? false });
      } else {
        setError(result.error || 'Path search failed');
      }
      setView('path');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Path search failed');
    } finally {
      setLoading(false);
    }
  };

  const isReady = status?.installed && status?.graphBuilt;

  const formatEdge = (edge: GraphEdge, inbound: boolean) => {
    const label = inbound ? edge.source : edge.target;
    const icon = edge.confidence === 'EXTRACTED' ? '\u2713' : edge.confidence === 'INFERRED' ? '?' : '~';
    return `${icon} ${label} (${edge.relation})`;
  };

  const inbound = explainNeighbors.filter(e =>
    e.target.toLowerCase() === explainEntity.toLowerCase()
  );
  const outbound = explainNeighbors.filter(e =>
    e.source.toLowerCase() === explainEntity.toLowerCase()
  );

  return (
    <div className="flex flex-col h-full bg-surface0 text-text">
      {/* ── Header ── */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">Architectural Mentor</span>
          {status && (
            <span className={`text-[9px] px-1.5 py-0.5 rounded border ${
              isReady
                ? 'bg-green/20 text-green border-green/40'
                : status.installed
                  ? 'bg-yellow/20 text-yellow border-yellow/40'
                  : 'bg-red/20 text-red border-red/40'
            }`}>
              {isReady ? 'Ready' : status.installed ? 'Not Built' : 'Not Installed'}
            </span>
          )}
        </div>
        <div className="flex gap-1.5">
          {status?.installed && (
            <button
              onClick={handleBuild}
              disabled={loading || !cwd}
              title={!cwd ? 'Open a project folder in the Explorer first' : undefined}
              className="text-[10px] px-2 py-1 bg-blue/20 text-blue border border-blue/40 rounded hover:bg-blue/30 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {loading ? 'Building…' : status.graphBuilt ? 'Rebuild Graph' : 'Build Graph'}
            </button>
          )}
        </div>
      </div>

      {/* ── Tabs ── */}
      <div className="flex gap-1 px-3 pt-2 pb-1 border-b border-surface1">
        {([
          ['overview', 'Overview'],
          ['graph', '🕸 Graph'],
          ['explain', 'Explain'],
          ['path', 'Path'],
          ['query', 'Query'],
        ] as [ViewMode, string][]).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setView(id)}
            className={`text-[10px] px-2 py-1 rounded ${
              view === id
                ? 'bg-mauve/20 text-mauve border border-mauve/40'
                : 'text-subtext0 hover:text-text'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* ── Error ── */}
      {error && (
        <div className="px-3 py-1.5 bg-red/10 text-red text-[10px] flex justify-between">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="text-red/60 hover:text-red">✕</button>
        </div>
      )}

      {/* ── Content ── */}
      <div className="flex-1 overflow-auto p-3">
        {!status?.installed ? (
          <div className="text-center text-subtext0 text-xs mt-8">
            <div className="text-lg mb-2">📃</div>
            <p className="font-medium text-text mb-1">Graphify not installed</p>
            <p className="mb-3">Install the knowledge graph engine to explore your codebase architecture.</p>
            <code className="text-[10px] bg-surface1 px-2 py-1 rounded">uv tool install graphifyy</code>
            <div className="mt-3">
              <button
                onClick={handleInstall}
                disabled={loading}
                className="text-[10px] px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium disabled:opacity-50"
              >
                {loading ? 'Installing...' : 'Install Graphify'}
              </button>
            </div>
          </div>
        ) : !cwd ? (
          <div className="text-center text-subtext0 text-xs mt-8">
            <div className="text-lg mb-2">📂</div>
            <p className="font-medium text-text mb-1">No project loaded</p>
            <p className="mb-3">Open a folder in the Explorer before building the knowledge graph.</p>
            <p className="text-[9px] text-overlay0">Use Ctrl+O or File → Open Folder to load a project.</p>
          </div>
        ) : !status.graphBuilt ? (
          <div className="text-xs">
            {loading ? (
              <div className="flex flex-col h-full">
                <div className="flex items-center gap-2 mb-2">
                  <div className="w-3 h-3 border-2 border-blue border-t-transparent rounded-full animate-spin" />
                  <span className="text-text font-medium">Building knowledge graph...</span>
                </div>
                <div className="flex-1 bg-surface1 rounded border border-surface2 p-2 overflow-auto max-h-[400px]">
                  {buildLog.length === 0 ? (
                    <div className="text-subtext0 text-center py-4">Starting build process...</div>
                  ) : (
                    <div className="font-mono text-[10px] space-y-0.5">
                      {buildLog.map((line, i) => (
                        <div key={i} className={line.startsWith('[stderr]') ? 'text-yellow' : 'text-subtext0'}>
                          {line.startsWith('[stderr]') ? line.slice(8) : line}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <p className="text-[9px] text-subtext0 mt-2 text-center">
                  This may take 1-5 minutes depending on project size
                </p>
              </div>
            ) : (
              <div className="text-center text-subtext0 mt-8">
                <div className="text-lg mb-2">🔧</div>
                <p className="font-medium text-text mb-1">Knowledge graph not built</p>
                <p className="mb-3">Build the graph to start exploring your codebase architecture.</p>
                <button
                  onClick={handleBuild}
                  disabled={loading}
                  className="text-[10px] px-3 py-1.5 bg-blue/20 text-blue border border-blue/40 rounded hover:bg-blue/30 disabled:opacity-40"
                >
                  Build Knowledge Graph
                </button>
              </div>
            )}
          </div>
        ) : view === 'overview' ? (
          <div>
            {/* Stats */}
            <div className="grid grid-cols-3 gap-2 mb-4">
              <div className="bg-surface1 rounded p-2 text-center">
                <div className="text-lg font-bold text-mauve">{status?.nodeCount || 0}</div>
                <div className="text-[9px] text-subtext0">Nodes</div>
              </div>
              <div className="bg-surface1 rounded p-2 text-center">
                <div className="text-lg font-bold text-blue">{status?.edgeCount || 0}</div>
                <div className="text-[9px] text-subtext0">Edges</div>
              </div>
              <div className="bg-surface1 rounded p-2 text-center">
                <div className="text-lg font-bold text-green">{stats?.communities || '?'}</div>
                <div className="text-[9px] text-subtext0">Communities</div>
              </div>
            </div>

            {/* Load stats on first overview */}
            <button
              onClick={() => { refreshStats(); handleLoadGodNodes(); }}
              className="w-full text-[10px] px-2 py-1.5 bg-surface1 text-subtext0 border border-surface2 rounded hover:text-text mb-3"
            >
              Load Architecture Map
            </button>

            {/* God nodes */}
            {godNodes.length > 0 && (
              <div>
                <h3 className="text-[10px] font-semibold text-subtext0 uppercase tracking-wider mb-2">Architectural Focal Points</h3>
                <p className="text-[9px] text-subtext0 mb-2">These are the most connected entities in your codebase — the core modules everything depends on.</p>
                {godNodes.map((node, i) => (
                  <button
                    key={node.id}
                    onClick={() => handleExplain(node.label || node.id)}
                    className="w-full text-left mb-1.5 p-2 bg-surface1 rounded border border-surface2 hover:border-mauve/40 group"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] text-mauve font-mono">{i + 1}.</span>
                        <span className="text-xs text-text group-hover:text-mauve">{node.label || node.id}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {node.fileType && (
                          <span className="text-[8px] px-1 py-0.5 rounded bg-surface2 text-subtext0">{node.fileType}</span>
                        )}
                        {node.community !== undefined && (
                          <span className="text-[8px] px-1 py-0.5 rounded bg-mauve/10 text-mauve">C{node.community}</span>
                        )}
                      </div>
                    </div>
                    {node.sourceFile && (
                      <div className="text-[9px] text-subtext0 mt-0.5 font-mono truncate">{node.sourceFile}</div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : view === 'graph' ? (
          <div className="w-full h-full" style={{ minHeight: 400 }}>
            <GraphRenderer onNodeClick={(node) => { setExplainEntity(node.id); handleExplain(node.id); }} />
          </div>
        ) : view === 'explain' ? (
          <div>
            <div className="mb-3">
              <label className="text-[10px] text-subtext0 block mb-1">Explain Entity</label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  placeholder="e.g. AuthService, config, UserService"
                  value={explainEntity}
                  onChange={e => setExplainEntity(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleExplain(explainEntity)}
                  className="flex-1 bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
                />
                <button
                  onClick={() => handleExplain(explainEntity)}
                  disabled={loading || !explainEntity.trim()}
                  className="text-[10px] px-2.5 py-1.5 bg-mauve/20 text-mauve border border-mauve/40 rounded hover:bg-mauve/30 disabled:opacity-40"
                >
                  Explain
                </button>
              </div>
            </div>

            {loading && <div className="text-xs text-subtext0 text-center py-4">Analyzing...</div>}

            {explainNode && (
              <div className="mb-3 p-3 bg-surface1 rounded border border-surface2">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-sm font-bold text-mauve">{explainNode.label}</span>
                  {explainNode.fileType && (
                    <span className="text-[8px] px-1.5 py-0.5 rounded bg-blue/10 text-blue border border-blue/30">{explainNode.fileType}</span>
                  )}
                </div>
                {explainNode.sourceFile && (
                  <div className="text-[9px] text-subtext0 font-mono">{explainNode.sourceFile}</div>
                )}
                {explainNode.community !== undefined && (
                  <div className="text-[9px] text-subtext0 mt-0.5">Community: {explainNode.community}</div>
                )}
              </div>
            )}

            {outbound.length > 0 && (
              <div className="mb-3">
                <h4 className="text-[10px] font-semibold text-red uppercase tracking-wider mb-1">Depends on ({outbound.length})</h4>
                <div className="space-y-0.5">
                  {outbound.slice(0, 15).map((edge, i) => (
                    <button
                      key={`out-${i}`}
                      onClick={() => { setExplainEntity(edge.target); handleExplain(edge.target); }}
                      className="w-full text-left text-[10px] px-2 py-1 bg-surface1 rounded hover:bg-surface2 text-subtext0 hover:text-text"
                    >
                      {formatEdge(edge, false)}
                    </button>
                  ))}
                  {outbound.length > 15 && (
                    <div className="text-[9px] text-subtext0 px-2">+{outbound.length - 15} more</div>
                  )}
                </div>
              </div>
            )}

            {inbound.length > 0 && (
              <div className="mb-3">
                <h4 className="text-[10px] font-semibold text-green uppercase tracking-wider mb-1">Used by ({inbound.length})</h4>
                <div className="space-y-0.5">
                  {inbound.slice(0, 15).map((edge, i) => (
                    <button
                      key={`in-${i}`}
                      onClick={() => { setExplainEntity(edge.source); handleExplain(edge.source); }}
                      className="w-full text-left text-[10px] px-2 py-1 bg-surface1 rounded hover:bg-surface2 text-subtext0 hover:text-text"
                    >
                      {formatEdge(edge, true)}
                    </button>
                  ))}
                  {inbound.length > 15 && (
                    <div className="text-[9px] text-subtext0 px-2">+{inbound.length - 15} more</div>
                  )}
                </div>
              </div>
            )}

            {!explainNode && !loading && explainEntity && (
              <div className="text-xs text-subtext0 text-center py-4">
                Entity &quot;{explainEntity}&quot; not found. Try a different name or check the graph is built.
              </div>
            )}

            {explainNeighbors.length === 0 && explainNode && (
              <div className="text-[10px] text-subtext0 text-center py-2">
                No connections found for this entity.
              </div>
            )}
          </div>
        ) : view === 'path' ? (
          <div>
            <div className="mb-3">
              <label className="text-[10px] text-subtext0 block mb-1">Dependency Path</label>
              <p className="text-[9px] text-subtext0 mb-2">Find how two entities are connected through import/call chains.</p>
              <div className="space-y-1.5">
                <input
                  type="text"
                  placeholder="From (e.g. AuthService)"
                  value={pathFrom}
                  onChange={e => setPathFrom(e.target.value)}
                  className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
                />
                <input
                  type="text"
                  placeholder="To (e.g. DatabasePool)"
                  value={pathTo}
                  onChange={e => setPathTo(e.target.value)}
                  className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
                />
                <button
                  onClick={handlePath}
                  disabled={loading || !pathFrom.trim() || !pathTo.trim()}
                  className="w-full text-[10px] px-2 py-1.5 bg-mauve/20 text-mauve border border-mauve/40 rounded hover:bg-mauve/30 disabled:opacity-40"
                >
                  Find Path
                </button>
              </div>
            </div>

            {loading && <div className="text-xs text-subtext0 text-center py-4">Searching...</div>}

            {pathResult && (
              <div className="p-3 bg-surface1 rounded border border-surface2">
                {pathResult.found ? (
                  <div>
                    <h4 className="text-[10px] font-semibold text-green uppercase tracking-wider mb-2">Path Found</h4>
                    <div className="space-y-1">
                      {pathResult.path.map((step, i) => (
                        <div key={i} className="flex items-center gap-2">
                          <span className="text-[9px] text-subtext0 font-mono w-4 text-right">{i + 1}</span>
                          <button
                            onClick={() => { setExplainEntity(step); handleExplain(step); }}
                            className="text-xs text-mauve hover:underline"
                          >
                            {step}
                          </button>
                          {i < pathResult.path.length - 1 && (
                            <span className="text-subtext0 text-[9px]">&rarr;</span>
                          )}
                        </div>
                      ))}
                    </div>
                    <div className="text-[9px] text-subtext0 mt-2">
                      {pathResult.path.length - 1} hop{pathResult.path.length - 1 !== 1 ? 's' : ''}
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-subtext0">
                    No path found between &quot;{pathFrom}&quot; and &quot;{pathTo}&quot;.
                    These entities may not be connected in the dependency graph.
                  </div>
                )}
              </div>
            )}
          </div>
        ) : view === 'query' ? (
          <div>
            <div className="mb-3">
              <label className="text-[10px] text-subtext0 block mb-1">Natural Language Query</label>
              <p className="text-[9px] text-subtext0 mb-2">Ask questions about your codebase architecture.</p>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  placeholder="e.g. how does auth connect to the database?"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleQuery()}
                  className="flex-1 bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
                />
                <button
                  onClick={handleQuery}
                  disabled={loading || !searchQuery.trim()}
                  className="text-[10px] px-2.5 py-1.5 bg-mauve/20 text-mauve border border-mauve/40 rounded hover:bg-mauve/30 disabled:opacity-40"
                >
                  Query
                </button>
              </div>
            </div>

            {loading && <div className="text-xs text-subtext0 text-center py-4">Querying...</div>}

            {queryResult && !loading && (
              <div className="p-3 bg-surface1 rounded border border-surface2">
                <h4 className="text-[10px] font-semibold text-subtext0 uppercase tracking-wider mb-2">Result</h4>
                <div className="text-xs text-text whitespace-pre-wrap leading-relaxed">
                  {queryResult}
                </div>
              </div>
            )}

            {!queryResult && !loading && (
              <div className="text-[10px] text-subtext0 text-center py-4">
                Ask a question about your codebase architecture to get started.
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};

export default ArchMentorPanel;