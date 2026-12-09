import React, { useState } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { shellQuote } from '../../utils/shellQuote';

const SERVICE_MAP: Record<number, string> = {
  21:'FTP',22:'SSH',23:'Telnet',25:'SMTP',53:'DNS',80:'HTTP',110:'POP3',
  143:'IMAP',443:'HTTPS',445:'SMB',3306:'MySQL',5432:'PostgreSQL',6379:'Redis',
  27017:'MongoDB',8080:'HTTP-alt',8443:'HTTPS-alt',4444:'Metasploit',1337:'CTF',
};

const VALID_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;

const NetworkAnalyzer: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'connections' | 'scan' | 'dns' | 'whois'>('connections');
  const [output, setOutput]       = useState('');
  const [target, setTarget]       = useState('localhost');
  const [portRange, setPortRange] = useState('1-1024');
  const [dnsQuery, setDnsQuery]   = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const { addXP }                 = useGameStore();

  const run = async (cmd: string) => {
    setIsLoading(true);
    try {
      const r = await window.electronAPI.execute(cmd, '/tmp');
      setOutput(r.stdout || r.stderr || 'No output');
    } finally {
      setIsLoading(false);
    }
  };

  const fetchConnections = () => run('ss -tunap 2>/dev/null | head -60 || netstat -tunap 2>/dev/null | head -60');

  const portScan = async () => {
    const cleanTarget = target.trim();
    if (!VALID_HOST_RE.test(cleanTarget)) {
      setOutput('Invalid target hostname or IP');
      return;
    }
    const parts = portRange.trim().split('-');
    const lo = Number(parts[0]);
    const hi = Number(parts.length > 1 ? parts[1] : parts[0]);
    if (
      !Number.isInteger(lo) || !Number.isInteger(hi) ||
      lo < 1 || hi > 65535 || lo > hi || hi - lo > 5000
    ) {
      setOutput('Invalid range (1-65535, max 5000 ports)');
      return;
    }
    const safeRange = `${lo}-${hi}`;
    const qTarget = shellQuote(cleanTarget);
    setIsLoading(true);
    setOutput(`[*] Scanning ${cleanTarget} ports ${safeRange}...\n`);
    try {
      // Use nmap if available, else bash /dev/tcp (passing host as positional arg)
      const r = await window.electronAPI.execute(
        `nmap -T4 -p ${safeRange} --open -- ${qTarget} 2>/dev/null || ` +
        `bash -c 'host=$1; for p in $(seq "$2" "$3"); do (echo >/dev/tcp/"$host"/"$p") 2>/dev/null && echo "$p/tcp open"; done' _ ${qTarget} ${lo} ${hi}`,
        '/tmp'
      );
      const rawOut = r.stdout || r.stderr || '';
      const enriched = rawOut
        ? rawOut
            .split('\n')
            .map(line => {
              const m = line.match(/^(\d+)\/tcp open$/);
              if (!m) return line;
              const portNum = Number(m[1]);
              return `${portNum}/tcp open ${SERVICE_MAP[portNum] || 'unknown'}`;
            })
            .join('\n')
        : 'Scan complete — no output';
      setOutput(enriched);
      addXP(30, 'Port scan');
    } finally {
      setIsLoading(false);
    }
  };

  const dnsLookup = () => {
    const q = dnsQuery.trim();
    if (!q || !VALID_HOST_RE.test(q)) {
      setOutput('Invalid domain or IP');
      return;
    }
    const quoted = shellQuote(q);
    void run(`dig ${quoted} 2>/dev/null || nslookup ${quoted} 2>/dev/null || host ${quoted} 2>/dev/null`);
  };

  const whoisLookup = () => {
    const q = dnsQuery.trim();
    if (!q || !VALID_HOST_RE.test(q)) {
      setOutput('Invalid domain or IP');
      return;
    }
    const quoted = shellQuote(q);
    void run(`whois ${quoted} 2>/dev/null | head -n 80`);
  };

  const TABS = [
    { id: 'connections' as const, label: '🔌 Connections' },
    { id: 'scan'        as const, label: '🔍 Port Scan' },
    { id: 'dns'         as const, label: '🌐 DNS' },
    { id: 'whois'       as const, label: '📋 WHOIS' },
  ];

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0">
        <span>🌐</span>
        <span className="font-semibold text-sm">Network Analyzer</span>
      </div>

      <div className="flex items-center gap-1 px-3 py-1 border-b border-surface0">
        {TABS.map(t => (
          <button key={t.id} onClick={() => setActiveTab(t.id)}
            className={`tab-button ${activeTab === t.id ? 'tab-button-active' : 'tab-button-inactive'}`}>{t.label}</button>
        ))}
      </div>

      <div className="p-3 border-b border-surface0">
        {activeTab === 'connections' && (
          <button onClick={fetchConnections} disabled={isLoading} className="btn-primary text-sm">
            {isLoading ? '⏳' : '🔄'} Refresh Connections
          </button>
        )}
        {activeTab === 'scan' && (
          <div className="flex gap-2">
            <input value={target} onChange={e => setTarget(e.target.value)} placeholder="Target IP/host" className="input text-sm flex-1" />
            <input value={portRange} onChange={e => setPortRange(e.target.value)} placeholder="1-1024" className="input text-sm w-28" />
            <button onClick={portScan} disabled={isLoading} className="btn-primary text-sm">
              {isLoading ? '⏳' : '⚡'} Scan
            </button>
          </div>
        )}
        {(activeTab === 'dns' || activeTab === 'whois') && (
          <div className="flex gap-2">
            <input value={dnsQuery} onChange={e => setDnsQuery(e.target.value)}
              placeholder="Domain or IP..." className="input text-sm flex-1" />
            {activeTab === 'dns'   && <button onClick={dnsLookup}  disabled={isLoading || !dnsQuery} className="btn-primary text-sm">Lookup</button>}
            {activeTab === 'whois' && <button onClick={whoisLookup} disabled={isLoading || !dnsQuery} className="btn-primary text-sm">WHOIS</button>}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        {isLoading && !output && <div className="text-center text-mauve animate-pulse py-8 text-xs">Running...</div>}
        {output ? (
          <pre className="text-xs font-mono whitespace-pre-wrap text-text">{output}</pre>
        ) : (
          !isLoading && <div className="text-center text-subtext0 py-8 text-xs">
            <div className="text-4xl mb-2">🌐</div>
            <p>Select a tab and run a network command</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default NetworkAnalyzer;
