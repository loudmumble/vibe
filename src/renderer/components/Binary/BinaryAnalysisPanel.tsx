import React, { useState, useEffect, useCallback } from 'react';
import NumberInput from '../common/NumberInput';

interface BinaryAnalysisPanelProps {
  filePath: string;
  fileName: string;
  fileSize: number;
}

type AnalysisTab = 'hex' | 'strings' | 'headers' | 'disasm' | 'symbols' | 'entropy' | 'sections';

interface HexLine { address: string; bytes: string[]; ascii: string }
interface StringEntry { offset: string; value: string }
interface SectionEntry { name: string; address: string; size: string; flags: string; entropy: number }
interface SymbolEntry { address: string; type: string; name: string }
interface HeaderInfo { [key: string]: string }

const TAB_CONFIG: { id: AnalysisTab; label: string; icon: string }[] = [
  { id: 'hex', label: 'Hex Dump', icon: '🔢' },
  { id: 'strings', label: 'Strings', icon: '📝' },
  { id: 'headers', label: 'Headers', icon: '📋' },
  { id: 'disasm', label: 'Disassembly', icon: '🔧' },
  { id: 'symbols', label: 'Symbols', icon: '🔣' },
  { id: 'entropy', label: 'Entropy', icon: '📊' },
  { id: 'sections', label: 'Sections', icon: '📦' },
];

export const BinaryAnalysisPanel: React.FC<BinaryAnalysisPanelProps> = ({
  filePath,
  fileName,
  fileSize,
}) => {
  const [activeTab, setActiveTab] = useState<AnalysisTab>('hex');
  const [loading, setLoading] = useState<Record<AnalysisTab, boolean>>({
    hex: true, strings: false, headers: false, disasm: false, symbols: false, entropy: false, sections: false,
  });
  const [error, setError] = useState<string | null>(null);

  // Data states
  const [hexLines, setHexLines] = useState<HexLine[]>([]);
  const [strings, setStrings] = useState<StringEntry[]>([]);
  const [headers, setHeaders] = useState<HeaderInfo | null>(null);
  const [disasm, setDisasm] = useState<string>('');
  const [symbols, setSymbols] = useState<SymbolEntry[]>([]);
  const [entropyData, setEntropyData] = useState<SectionEntry[]>([]);
  const [sections, setSections] = useState<SectionEntry[]>([]);

  const [hexOffset, setHexOffset] = useState(0);
  const [stringFilter, setStringFilter] = useState('');
  const [minStringLength, setMinStringLength] = useState(4);
  const [disasmSection, setDisasmSection] = useState('.text');

  const PAGE_SIZE = 64;

  // Execute shell command
  const exec = useCallback(async (cmd: string): Promise<string> => {
    const r = await window.electronAPI.execute(cmd, '/tmp');
    return r.success ? (r.stdout || '') : '';
  }, []);

  // Parse xxd output
  const parseXXD = (dump: string): HexLine[] => {
    return dump.split('\n').filter(Boolean).map(line => {
      const m = line.match(/^([0-9a-f]+):\s+((?:[0-9a-f]{2} )+)\s+(.*)/);
      if (!m) return null;
      const bytes = m[2].trim().split(' ');
      return { address: m[1].padStart(8, '0'), bytes, ascii: m[3] };
    }).filter(Boolean) as HexLine[];
  };

  // Load hex dump
  const loadHex = useCallback(async (offset = 0) => {
    setLoading(prev => ({ ...prev, hex: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      const output = await exec(`xxd -g 1 -l ${PAGE_SIZE * 16} -s ${offset} "${escaped}"`);
      setHexLines(parseXXD(output));
    } catch (e) {
      setError('Failed to load hex dump');
    }
    setLoading(prev => ({ ...prev, hex: false }));
  }, [filePath, exec]);

  // Load strings
  const loadStrings = useCallback(async () => {
    setLoading(prev => ({ ...prev, strings: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      const output = await exec(`strings -n ${minStringLength} -t x "${escaped}" | head -1000`);
      const parsed: StringEntry[] = output.split('\n').filter(Boolean).map(line => {
        const match = line.match(/^([0-9a-f]+)\s+(.*)$/);
        if (!match) return null;
        return { offset: match[1], value: match[2] };
      }).filter(Boolean) as StringEntry[];
      setStrings(parsed);
    } catch (e) {
      setError('Failed to extract strings');
    }
    setLoading(prev => ({ ...prev, strings: false }));
  }, [filePath, minStringLength, exec]);

  // Load ELF headers
  const loadHeaders = useCallback(async () => {
    setLoading(prev => ({ ...prev, headers: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      const [fileOutput, readelfOutput] = await Promise.all([
        exec(`file "${escaped}"`),
        exec(`readelf -W "${escaped}" 2>/dev/null | head -100`),
      ]);

      const info: HeaderInfo = {};
      info['File'] = fileOutput.trim();

      // Parse readelf output
      readelfOutput.split('\n').forEach(line => {
        const match = line.match(/^\s*(.+?):\s+(.+)$/);
        if (match) {
          info[match[1].trim()] = match[2].trim();
        }
      });

      setHeaders(info);
    } catch (e) {
      setError('Failed to read headers');
    }
    setLoading(prev => ({ ...prev, headers: false }));
  }, [filePath, exec]);

  // Load disassembly
  const loadDisasm = useCallback(async () => {
    setLoading(prev => ({ ...prev, disasm: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      // Try objdump with specific section
      const output = await exec(`objdump -d -j ${disasmSection} "${escaped}" 2>/dev/null | head -500`);
      if (output) {
        setDisasm(output);
      } else {
        // Fallback to disassemble first section
        const fallback = await exec(`objdump -D "${escaped}" 2>/dev/null | head -500`);
        setDisasm(fallback || 'Disassembly not available');
      }
    } catch (e) {
      setDisasm('Disassembly failed');
    }
    setLoading(prev => ({ ...prev, disasm: false }));
  }, [filePath, disasmSection, exec]);

  // Load symbols
  const loadSymbols = useCallback(async () => {
    setLoading(prev => ({ ...prev, symbols: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      const output = await exec(`nm -C "${escaped}" 2>/dev/null | head -200`);
      const parsed: SymbolEntry[] = output.split('\n').filter(Boolean).map(line => {
        const match = line.match(/^([0-9a-f]+)\s+([a-zA-Z])\s+(.+)$/);
        if (!match) return null;
        return { address: match[1], type: match[2], name: match[3] };
      }).filter(Boolean) as SymbolEntry[];
      setSymbols(parsed);

      // If nm failed, try readelf
      if (parsed.length === 0) {
        const readelfOutput = await exec(`readelf -sW "${escaped}" 2>/dev/null | grep -E "FUNC|OBJECT" | head -200`);
        const readelfParsed: SymbolEntry[] = readelfOutput.split('\n').filter(Boolean).map(line => {
          const match = line.match(/^\s*[0-9a-f]+:\s+[0-9a-f]+\s+(\d+)\s+([A-Z]+)\s+.*\s+([^\s]+)$/);
          if (!match) return null;
          return { address: '', type: match[2], name: match[3] };
        }).filter(Boolean) as SymbolEntry[];
        setSymbols(readelfParsed);
      }
    } catch (e) {
      setError('Failed to load symbols');
    }
    setLoading(prev => ({ ...prev, symbols: false }));
  }, [filePath, exec]);

  // Calculate entropy per section
  const loadEntropy = useCallback(async () => {
    setLoading(prev => ({ ...prev, entropy: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      // Get section list first
      const sectionsOutput = await exec(`readelf -S "${escaped}" 2>/dev/null`);
      const sectionNames: string[] = [];
      sectionsOutput.split('\n').forEach(line => {
        const match = line.match(/^\s*\[\s*\d+\]\s+(\.[a-zA-Z_]+)/);
        if (match) sectionNames.push(match[1]);
      });

      // Calculate entropy for each section
      const entropyResults: SectionEntry[] = [];
      for (const section of sectionNames.slice(0, 15)) {
        const entropy = await exec(`objcopy -O binary -j ${section} "${escaped}" /tmp/vibe_section_tmp 2>/dev/null && python3 -c "
import math, sys
data = open('/tmp/vibe_section_tmp', 'rb').read()
if not data: print('0.00'); sys.exit()
freq = {}
for b in data: freq[b] = freq.get(b, 0) + 1
entropy = -sum((c/len(data)) * math.log2(c/len(data)) for c in freq.values())
print(f'{entropy:.2f}')
" 2>/dev/null || echo "0.00"`);
        const sizeMatch = sectionsOutput.match(new RegExp(`${section}.*?([0-9a-f]+)\\s+[0-9a-f]+\\s`));
        entropyResults.push({
          name: section,
          address: '',
          size: sizeMatch ? sizeMatch[1] : '',
          flags: '',
          entropy: parseFloat(entropy.trim()) || 0,
        });
      }
      setEntropyData(entropyResults);
    } catch (e) {
      setError('Failed to calculate entropy');
    }
    setLoading(prev => ({ ...prev, entropy: false }));
  }, [filePath, exec]);

  // Load sections
  const loadSections = useCallback(async () => {
    setLoading(prev => ({ ...prev, sections: true }));
    try {
      const escaped = filePath.replace(/"/g, '\\"');
      const output = await exec(`readelf -SW "${escaped}" 2>/dev/null`);
      const parsed: SectionEntry[] = [];

      output.split('\n').forEach(line => {
        const match = line.match(/^\s*\[\s*(\d+)\]\s+(\S+)\s+(\S+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+[0-9a-f]+\s+[0-9a-f]+\s+(.*)$/);
        if (match) {
          const flags = match[6].trim();
          parsed.push({
            name: match[2],
            address: match[3],
            size: match[5],
            flags: flags || 'ALLOC',
            entropy: 0,
          });
        }
      });
      setSections(parsed);
    } catch (e) {
      setError('Failed to load sections');
    }
    setLoading(prev => ({ ...prev, sections: false }));
  }, [filePath, exec]);

  // Load data when tab changes
  useEffect(() => {
    switch (activeTab) {
      case 'hex':
        if (hexLines.length === 0) loadHex(0);
        break;
      case 'strings':
        if (strings.length === 0) loadStrings();
        break;
      case 'headers':
        if (!headers) loadHeaders();
        break;
      case 'disasm':
        if (!disasm) loadDisasm();
        break;
      case 'symbols':
        if (symbols.length === 0) loadSymbols();
        break;
      case 'entropy':
        if (entropyData.length === 0) loadEntropy();
        break;
      case 'sections':
        if (sections.length === 0) loadSections();
        break;
    }
  }, [activeTab]);

  const renderHexTab = () => (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-base">
        <span className="text-xs text-subtext0">Showing {hexLines.length} lines</span>
        <div className="flex-1" />
        <button onClick={() => { setHexOffset(0); loadHex(0); }} className="text-xs text-blue hover:text-sky">Reset</button>
        <button onClick={() => { const o = hexOffset + PAGE_SIZE; setHexOffset(o); loadHex(o); }} className="btn-secondary text-xs">Load More</button>
      </div>
      <div className="flex-1 overflow-auto p-2 font-mono text-xs">
        <table className="w-full border-collapse">
          <thead className="sticky top-0 bg-crust text-subtext0">
            <tr>
              <th className="text-left px-2 py-1">Offset</th>
              <th className="text-left px-2 py-1">Bytes</th>
              <th className="text-left px-2 py-1">ASCII</th>
            </tr>
          </thead>
          <tbody>
            {hexLines.map((line, i) => (
              <tr key={i} className={i % 2 === 0 ? '' : 'bg-surface0/20'}>
                <td className="px-2 py-0.5 text-overlay1 select-none">{line.address}</td>
                <td className="px-2 py-0.5">
                  <span className="text-green">{line.bytes.join(' ')}</span>
                </td>
                <td className="px-2 py-0.5 text-subtext0">{line.ascii}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  const renderStringsTab = () => {
    const filtered = stringFilter
      ? strings.filter(s => s.value.toLowerCase().includes(stringFilter.toLowerCase()))
      : strings;

    return (
      <div className="flex flex-col h-full">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-base">
          <input
            value={stringFilter}
            onChange={e => setStringFilter(e.target.value)}
            placeholder="Filter strings..."
            className="input text-xs flex-1 max-w-xs"
          />
          <label className="text-xs text-subtext0">Min length:</label>
          <NumberInput
            value={minStringLength}
            onChange={setMinStringLength}
            defaultValue={4}
            className="input text-xs w-16"
            min={2}
          />
          <button onClick={loadStrings} className="btn-secondary text-xs">Refresh</button>
        </div>
        <div className="flex-1 overflow-auto p-2 font-mono text-xs">
          <div className="text-subtext0 mb-2">{filtered.length} strings found</div>
          <table className="w-full">
            <thead className="text-left text-subtext0">
              <tr><th className="pr-4">Offset</th><th>String</th></tr>
            </thead>
            <tbody>
              {filtered.map((s, i) => (
                <tr key={i} className="hover:bg-surface0/30">
                  <td className="pr-4 text-overlay1">{s.offset}</td>
                  <td className="text-green break-all">{s.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderHeadersTab = () => (
    <div className="flex-1 overflow-auto p-3 font-mono text-xs">
      {!headers ? (
        <div className="text-center text-mauve py-8">Loading headers...</div>
      ) : (
        <div className="space-y-1">
          {Object.entries(headers).map(([key, value]) => (
            <div key={key} className="flex border-b border-surface0/30 py-1">
              <span className="w-48 shrink-0 text-iris font-semibold">{key}</span>
              <span className="text-text break-all">{value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderDisasmTab = () => (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-base">
        <label className="text-xs text-subtext0">Section:</label>
        <select
          value={disasmSection}
          onChange={e => { setDisasmSection(e.target.value); setDisasm(''); }}
          className="input text-xs"
        >
          <option value=".text">.text</option>
          <option value=".plt">.plt</option>
          <option value=".plt.got">.plt.got</option>
          <option value=".init">.init</option>
          <option value=".fini">.fini</option>
        </select>
        <button onClick={loadDisasm} className="btn-secondary text-xs">Reload</button>
      </div>
      <div className="flex-1 overflow-auto p-2 font-mono text-xs">
        <pre className="whitespace-pre-wrap text-text">{disasm || 'Select a section to disassemble'}</pre>
      </div>
    </div>
  );

  const renderSymbolsTab = () => (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-base">
        <span className="text-xs text-subtext0">{symbols.length} symbols</span>
        <div className="flex-1" />
        <button onClick={loadSymbols} className="btn-secondary text-xs">Refresh</button>
      </div>
      <div className="flex-1 overflow-auto p-2 font-mono text-xs">
        <table className="w-full">
          <thead className="text-left text-subtext0 sticky top-0 bg-crust">
            <tr><th className="pr-4">Address</th><th className="pr-4">Type</th><th>Name</th></tr>
          </thead>
          <tbody>
            {symbols.map((s, i) => (
              <tr key={i} className="hover:bg-surface0/30">
                <td className="pr-4 text-overlay1">{s.address}</td>
                <td className="pr-4">
                  <span className={`px-1 rounded text-xs ${
                    s.type === 'T' || s.type === 't' ? 'bg-green/20 text-green' :
                    s.type === 'U' ? 'bg-yellow/20 text-yellow' :
                    s.type === 'D' || s.type === 'd' ? 'bg-blue/20 text-blue' :
                    'bg-surface0 text-subtext0'
                  }`}>{s.type}</span>
                </td>
                <td className="text-text">{s.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  const renderEntropyTab = () => {
    const maxEntropy = 8.0;
    return (
      <div className="flex flex-col h-full">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-base">
          <span className="text-xs text-subtext0">Entropy analysis (0-8 scale)</span>
          <div className="flex-1" />
          <div className="flex items-center gap-1 text-xs">
            <span className="w-3 h-3 bg-green rounded"></span><span className="text-subtext0">Low</span>
            <span className="w-3 h-3 bg-yellow rounded ml-2"></span><span className="text-subtext0">Medium</span>
            <span className="w-3 h-3 bg-red rounded ml-2"></span><span className="text-subtext0">High</span>
          </div>
        </div>
        <div className="flex-1 overflow-auto p-3">
          {entropyData.length === 0 ? (
            <div className="text-center text-subtext0">Calculating entropy...</div>
          ) : (
            <div className="space-y-2">
              {entropyData.map((s, i) => {
                const percent = (s.entropy / maxEntropy) * 100;
                const color = s.entropy > 7 ? 'bg-red' : s.entropy > 5 ? 'bg-yellow' : 'bg-green';
                return (
                  <div key={i} className="flex items-center gap-2">
                    <span className="w-24 text-xs text-text font-mono truncate">{s.name}</span>
                    <div className="flex-1 h-5 bg-surface0 rounded overflow-hidden">
                      <div className={`h-full ${color} transition-all`} style={{ width: `${percent}%` }} />
                    </div>
                    <span className="w-12 text-xs text-subtext0 text-right">{s.entropy.toFixed(2)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSectionsTab = () => (
    <div className="flex-1 overflow-auto p-2 font-mono text-xs">
      <table className="w-full">
        <thead className="text-left text-subtext0 sticky top-0 bg-crust">
          <tr>
            <th className="pr-4">Name</th>
            <th className="pr-4">Address</th>
            <th className="pr-4">Size</th>
            <th>Flags</th>
          </tr>
        </thead>
        <tbody>
          {sections.map((s, i) => (
            <tr key={i} className="hover:bg-surface0/30">
              <td className="pr-4 text-iris">{s.name}</td>
              <td className="pr-4 text-overlay1">{s.address}</td>
              <td className="pr-4 text-green">{s.size}</td>
              <td className="text-subtext0">{s.flags}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const renderTabContent = () => {
    switch (activeTab) {
      case 'hex': return renderHexTab();
      case 'strings': return renderStringsTab();
      case 'headers': return renderHeadersTab();
      case 'disasm': return renderDisasmTab();
      case 'symbols': return renderSymbolsTab();
      case 'entropy': return renderEntropyTab();
      case 'sections': return renderSectionsTab();
    }
  };

  return (
    <div className="flex flex-col h-full bg-mantle">
      {/* Header */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-surface0 bg-base">
        <span className="text-lg">📦</span>
        <span className="font-semibold text-sm text-text">{fileName}</span>
        <span className="text-xs text-subtext0">({(fileSize / 1024).toFixed(1)} KB)</span>
        <div className="flex-1" />
        <button onClick={() => window.electronAPI.openExternal(filePath)} className="text-xs text-blue hover:text-sky">
          Open in Hex Viewer →
        </button>
      </div>

      {/* Tab bar */}
      <div className="flex border-b border-surface0 bg-base">
        {TAB_CONFIG.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-3 py-1.5 text-xs font-medium transition-colors border-b-2 ${
              activeTab === tab.id
                ? 'border-sky text-sky bg-surface0/30'
                : 'border-transparent text-subtext0 hover:text-text hover:bg-surface0/20'
            }`}
          >
            <span className="mr-1">{tab.icon}</span>
            {tab.label}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden">
        {loading[activeTab] ? (
          <div className="flex items-center justify-center h-full text-mauve">
            <div className="animate-pulse text-sm">Loading {activeTab}...</div>
          </div>
        ) : error ? (
          <div className="flex items-center justify-center h-full text-red">
            <span>{error}</span>
            <button onClick={() => setError(null)} className="ml-2 text-xs underline">Dismiss</button>
          </div>
        ) : (
          renderTabContent()
        )}
      </div>
    </div>
  );
};

export default BinaryAnalysisPanel;
