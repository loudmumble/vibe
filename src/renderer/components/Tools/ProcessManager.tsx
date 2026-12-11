import React, { useState, useEffect } from 'react';
import { parseValidPid } from '../../utils/shellQuote';

interface Process { pid: string; user: string; cpu: string; mem: string; name: string; cmd: string }

const ProcessManager: React.FC = () => {
  const [processes, setProcesses] = useState<Process[]>([]);
  const [filter, setFilter]       = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [sortBy, setSortBy]       = useState<'pid' | 'cpu' | 'mem'>('cpu');
  const [selected, setSelected]   = useState<Process | null>(null);

  const loadProcesses = async () => {
    setIsLoading(true);
    try {
      const r = await window.electronAPI.execute(
        `ps aux --no-headers 2>/dev/null | head -n 100`,
        '/tmp'
      );
      if (r.success && r.stdout) {
        const procs: Process[] = r.stdout.split('\n').filter(Boolean).map(line => {
          const parts = line.trim().split(/\s+/);
          const validPid = parseValidPid(parts[1] || '');
          if (!validPid) return null;
          return {
            user: parts[0] || '',
            pid:  validPid,
            cpu:  parts[2] || '0',
            mem:  parts[3] || '0',
            name: parts[10] || parts[0] || 'unknown',
            cmd:  parts.slice(10).join(' ') || '',
          };
        }).filter((p): p is Process => p !== null);
        setProcesses(procs);
      }
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => { void loadProcesses(); }, []);

  const killProcess = async (pid: string, sig: 'TERM' | 'KILL' = 'TERM') => {
    const safePid = parseValidPid(pid);
    if (!safePid) {
      alert(`Invalid PID: ${pid}`);
      return;
    }
    const safeSig = sig === 'KILL' ? 'KILL' : 'TERM';
    if (!confirm(`Kill PID ${safePid} with SIG${safeSig}?`)) return;
    const r = await window.electronAPI.execute(`kill -${safeSig} -- ${safePid}`);
    const errMsg = r.stderr || r.stdout || 'Failed to signal process';
    alert(r.success ? `Sent ${safeSig} to ${safePid}` : `Error: ${errMsg}`);
    void loadProcesses();
  };

  const processInfo = async (proc: Process) => {
    const safePid = parseValidPid(proc.pid);
    if (!safePid) return;
    const r = await window.electronAPI.execute(
      `ls -la /proc/${safePid}/fd 2>/dev/null | wc -l && cat /proc/${safePid}/status 2>/dev/null | head -n 30`, '/tmp'
    );
    setSelected({ ...proc, cmd: r.stdout || proc.cmd });
  };

  const filtered = processes
    .filter(p => !filter || p.name.toLowerCase().includes(filter.toLowerCase()) || p.cmd.toLowerCase().includes(filter.toLowerCase()) || p.pid.includes(filter))
    .sort((a, b) => {
      if (sortBy === 'cpu') return parseFloat(b.cpu) - parseFloat(a.cpu);
      if (sortBy === 'mem') return parseFloat(b.mem) - parseFloat(a.mem);
      return parseInt(a.pid, 10) - parseInt(b.pid, 10);
    });

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
        <div className="flex items-center gap-2">
          <span>⚙️</span>
          <span className="font-semibold text-sm">Process Manager</span>
        </div>
        <button onClick={loadProcesses} disabled={isLoading} className="btn-secondary text-xs">
          {isLoading ? '⏳' : '🔄'} Refresh
        </button>
      </div>

      <div className="flex items-center gap-2 p-3 border-b border-surface0">
        <input value={filter} onChange={e => setFilter(e.target.value)}
          placeholder="Filter by name, PID, command..." className="input text-sm flex-1" />
        <select value={sortBy} onChange={e => setSortBy(e.target.value as 'pid' | 'cpu' | 'mem')} className="input text-xs py-1">
          <option value="cpu">Sort: CPU</option>
          <option value="mem">Sort: MEM</option>
          <option value="pid">Sort: PID</option>
        </select>
      </div>

      <div className="flex-1 overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-crust text-subtext0">
            <tr>
              <th className="px-2 py-1 text-left">PID</th>
              <th className="px-2 py-1 text-left">User</th>
              <th className="px-2 py-1 text-right">CPU%</th>
              <th className="px-2 py-1 text-right">MEM%</th>
              <th className="px-2 py-1 text-left">Name</th>
              <th className="px-2 py-1"></th>
            </tr>
          </thead>
          <tbody>
            {filtered.map(proc => (
              <tr key={proc.pid} className="group border-b border-surface0/30 hover:bg-surface0 cursor-pointer"
                onClick={() => processInfo(proc)}>
                <td className="px-2 py-0.5 text-blue font-mono">{proc.pid}</td>
                <td className="px-2 py-0.5 text-subtext0">{proc.user}</td>
                <td className={`px-2 py-0.5 text-right font-mono ${parseFloat(proc.cpu) > 50 ? 'text-red' : parseFloat(proc.cpu) > 10 ? 'text-yellow' : 'text-green'}`}>
                  {proc.cpu}
                </td>
                <td className={`px-2 py-0.5 text-right font-mono ${parseFloat(proc.mem) > 20 ? 'text-red' : 'text-text'}`}>
                  {proc.mem}
                </td>
                <td className="px-2 py-0.5 text-text truncate max-w-24" title={proc.cmd}>{proc.name.split('/').pop()}</td>
                <td className="px-2 py-0.5">
                  <div className="flex gap-1 opacity-0 group-hover:opacity-100">
                    <button onClick={(e) => { e.stopPropagation(); killProcess(proc.pid, 'TERM'); }}
                      className="text-yellow text-xs hover:underline px-1">TERM</button>
                    <button onClick={(e) => { e.stopPropagation(); killProcess(proc.pid, 'KILL'); }}
                      className="text-red text-xs hover:underline px-1">KILL</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {isLoading && <div className="text-center py-4 text-subtext0 text-xs animate-pulse">Loading...</div>}
        {!isLoading && filtered.length === 0 && <div className="text-center py-4 text-subtext0 text-xs">No processes found</div>}
      </div>

      {selected && (
        <div className="border-t border-surface0 p-3 max-h-40 overflow-y-auto bg-crust">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-blue">PID {selected.pid} — {selected.name}</span>
            <div className="flex gap-2">
              <button onClick={() => killProcess(selected.pid, 'TERM')} className="text-xs text-yellow hover:underline">TERM</button>
              <button onClick={() => killProcess(selected.pid, 'KILL')} className="text-xs text-red hover:underline">KILL</button>
              <button onClick={() => setSelected(null)} className="text-xs text-subtext0 hover:text-text">✕</button>
            </div>
          </div>
          <pre className="text-xs font-mono text-text whitespace-pre-wrap">{selected.cmd}</pre>
        </div>
      )}
    </div>
  );
};

export default ProcessManager;
