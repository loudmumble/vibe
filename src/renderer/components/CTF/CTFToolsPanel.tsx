import React, { useState } from 'react';
import { useGameStore } from '../../stores/gameStore';

type Tool = 'base64' | 'hex' | 'binary' | 'url' | 'html' | 'rot13' | 'caesar' | 'xor' | 'hash' | 'ascii';

const TOOLS: { id: Tool; label: string; icon: string }[] = [
  { id: 'base64', label: 'Base64',   icon: '🔤' },
  { id: 'hex',    label: 'Hex',      icon: '🔢' },
  { id: 'binary', label: 'Binary',   icon: '💻' },
  { id: 'url',    label: 'URL',      icon: '🔗' },
  { id: 'html',   label: 'HTML',     icon: '🌐' },
  { id: 'rot13',  label: 'ROT13',    icon: '🔄' },
  { id: 'caesar', label: 'Caesar',   icon: '🏛️' },
  { id: 'xor',    label: 'XOR',      icon: '⊕' },
  { id: 'hash',   label: 'Hash',     icon: '#️⃣' },
  { id: 'ascii',  label: 'ASCII',    icon: '📊' },
];

// ─── Byte-accurate codecs (UTF-8 safe) ──────────────────────────────────────
// btoa/atob + charCodeAt mangle any non-Latin1 input. Everything below routes
// through real UTF-8 byte arrays so round-trips preserve the original text.
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

const bytesToBase64 = (b: Uint8Array): string => { let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); };
const base64ToBytes = (s: string): Uint8Array => { const bin = atob(s.replace(/\s/g, '')); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const bytesToHex = (b: Uint8Array): string => Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
const hexToBytes = (s: string): Uint8Array => { const h = s.replace(/[^0-9a-fA-F]/g, ''); if (h.length % 2 !== 0) throw new Error('Hex input must have an even number of digits'); const out = new Uint8Array(h.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16); return out; };
const bytesToBin = (b: Uint8Array): string => Array.from(b).map(x => x.toString(2).padStart(8, '0')).join(' ');
const binToBytes = (s: string): Uint8Array => { const bits = s.replace(/[^01]/g, ''); if (bits.length % 8 !== 0) throw new Error('Binary input length must be a multiple of 8 bits'); const out = new Uint8Array(bits.length / 8); for (let i = 0; i < out.length; i++) out[i] = parseInt(bits.substr(i * 8, 8), 2); return out; };

const parseXorKey = (k: string): Uint8Array => {
  const t = k.trim();
  if (/^0x[0-9a-fA-F]+$/.test(t)) return new Uint8Array([parseInt(t, 16) & 0xff]);
  if (/^\d+$/.test(t)) return new Uint8Array([parseInt(t, 10) & 0xff]);
  const b = enc.encode(t);
  return b.length ? b : new Uint8Array([0]);
};
const xorBytes = (data: Uint8Array, key: Uint8Array): Uint8Array => { const out = new Uint8Array(data.length); for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i % key.length]; return out; };

// Self-contained MD5 (Web Crypto has no MD5). Verified against Node crypto for
// '', 'testing', long ASCII, and UTF-8 strings.
function md5(input: string): string {
  const bytes = enc.encode(input);
  const rotl = (x: number, c: number) => (x << c) | (x >>> (32 - c));
  const add = (a: number, b: number) => (a + b) | 0;
  const s = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22, 5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
             4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23, 6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const K: number[] = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  const ml = bytes.length, bitLen = ml * 8;
  const total = ((((ml + 1) + 8) + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes); buf[ml] = 0x80;
  for (let i = 0; i < 8; i++) buf[total - 8 + i] = Math.floor(bitLen / Math.pow(2, 8 * i)) & 0xff;
  let a0 = 0x67452301 | 0, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476 | 0;
  const M = new Int32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = buf[off + i * 4] | (buf[off + i * 4 + 1] << 8) | (buf[off + i * 4 + 2] << 16) | (buf[off + i * 4 + 3] << 24);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = add(add(add(F, A), K[i]), M[g]);
      A = D; D = C; C = B; B = add(B, rotl(F, s[i]));
    }
    a0 = add(a0, A); b0 = add(b0, B); c0 = add(c0, C); d0 = add(d0, D);
  }
  const toHex = (n: number) => { let h = ''; for (let i = 0; i < 4; i++) h += ((n >>> (8 * i)) & 0xff).toString(16).padStart(2, '0'); return h; };
  return toHex(a0) + toHex(b0) + toHex(c0) + toHex(d0);
}

const computeHashes = async (text: string): Promise<string> => {
  const data = enc.encode(text);
  const lines: string[] = [`${'MD5'.padEnd(8)}${md5(text)}`];
  for (const algo of ['SHA-1', 'SHA-256', 'SHA-512'] as const) {
    const buf = await crypto.subtle.digest(algo, data);
    lines.push(`${algo.padEnd(8)}${bytesToHex(new Uint8Array(buf))}`);
  }
  return lines.join('\n');
};

const CryptoToolsPanel: React.FC = () => {
  const [activeTool, setActiveTool] = useState<Tool>('base64');
  const [input, setInput]   = useState('');
  const [output, setOutput] = useState('');
  const [xorKey, setXorKey] = useState('0x41');
  const [error, setError]   = useState('');
  const { addXP }           = useGameStore();

  const encode = (tool: Tool): string => {
    switch (tool) {
      case 'base64': return bytesToBase64(enc.encode(input));
      case 'hex':    return bytesToHex(enc.encode(input));
      case 'binary': return bytesToBin(enc.encode(input));
      case 'url':    return encodeURIComponent(input);
      case 'html':   return input.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]||c));
      case 'rot13':  return input.replace(/[a-zA-Z]/g, c => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode((c.charCodeAt(0)-b+13)%26+b); });
      case 'caesar': return `Caesar brute-force:\n` + Array.from({length:26},(_,i)=>`${i}: ${input.replace(/[a-zA-Z]/g,c=>{const b=c<='Z'?65:97;return String.fromCharCode((c.charCodeAt(0)-b+i)%26+b)})}`).join('\n');
      case 'xor':    return Array.from(xorBytes(enc.encode(input), parseXorKey(xorKey))).map(x => x.toString(16).padStart(2,'0')).join(' ');
      case 'ascii':  return Array.from(input).map(c => `${c} = ${c.charCodeAt(0)} (0x${c.charCodeAt(0).toString(16)})`).join('\n');
      default: return input;
    }
  };

  const decode = (tool: Tool): string => {
    switch (tool) {
      case 'base64': return dec.decode(base64ToBytes(input));
      case 'hex':    return dec.decode(hexToBytes(input));
      case 'binary': return dec.decode(binToBytes(input));
      case 'url':    return decodeURIComponent(input);
      case 'html':   return input.replace(/&amp;|&lt;|&gt;|&quot;|&#39;/g,m=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&#39;':"'"}[m]||m));
      case 'rot13':  return encode('rot13');
      case 'xor':    return dec.decode(xorBytes(hexToBytes(input), parseXorKey(xorKey)));
      default: return input;
    }
  };

  const run = async (mode: 'encode' | 'decode') => {
    setError('');
    try {
      const result = activeTool === 'hash'
        ? await computeHashes(input)
        : (mode === 'encode' ? encode(activeTool) : decode(activeTool));
      setOutput(result);
      addXP(5, 'Crypto tool');
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
      setOutput('');
    }
  };

  const copyOutput = () => navigator.clipboard.writeText(output);
  const swapIO = () => { setInput(output); setOutput(''); };

  if (activeTool === 'ascii') {
    return (
      <div className="h-full flex flex-col bg-mantle">
        <PanelHeader tools={TOOLS} activeTool={activeTool} setActiveTool={setActiveTool} />
        <div className="p-3">
          <input value={input} onChange={e => setInput(e.target.value)} placeholder="Enter text to convert..."
            className="input text-sm w-full mb-2" />
          <button onClick={() => run('encode')} className="btn-primary text-sm">Convert</button>
        </div>
        <div className="flex-1 overflow-y-auto p-3">
          {output && <pre className="text-xs font-mono text-text whitespace-pre-wrap">{output}</pre>}
          {!input && (
            <div className="overflow-auto mt-2">
              <p className="text-xs text-subtext0 mb-2">Printable ASCII characters (32-126):</p>
              <div className="grid grid-cols-8 gap-1 text-xs font-mono">
                {Array.from({length:95},(_,i)=>i+32).map(n=>(
                  <div key={n} className="panel p-1 text-center">
                    <div className="text-text">{n>=32&&n<127?String.fromCharCode(n):''}</div>
                    <div className="text-blue">{n}</div>
                    <div className="text-green text-xs">0x{n.toString(16)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-mantle">
      <PanelHeader tools={TOOLS} activeTool={activeTool} setActiveTool={setActiveTool} />
      <div className="flex-1 flex flex-col p-3 gap-3 overflow-hidden">
        {activeTool === 'xor' && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-subtext0">XOR Key:</span>
            <input value={xorKey} onChange={e => setXorKey(e.target.value)}
              placeholder="0x41 or 65 or 'A'" className="input text-xs w-32" />
          </div>
        )}
        <div className="flex-1 flex flex-col gap-2">
          <textarea value={input} onChange={e => setInput(e.target.value)}
            placeholder="Input..." rows={5}
            className="flex-1 input text-sm font-mono resize-none" />
          <div className="flex gap-2">
            {activeTool !== 'caesar' && activeTool !== 'hash' && (
              <>
                <button onClick={() => run('encode')} className="btn-primary text-sm">Encode</button>
                <button onClick={() => run('decode')} className="btn-secondary text-sm">Decode</button>
              </>
            )}
            {(activeTool === 'caesar' || activeTool === 'rot13') && (
              <button onClick={() => run('encode')} className="btn-primary text-sm">Apply</button>
            )}
            {activeTool === 'hash' && (
              <button onClick={() => run('encode')} className="btn-primary text-sm">Compute hashes</button>
            )}
            {output && (
              <>
                <button onClick={swapIO} className="btn-secondary text-xs">⇅ Swap</button>
                <button onClick={copyOutput} className="btn-secondary text-xs">📋 Copy</button>
              </>
            )}
          </div>
          {activeTool !== 'caesar' && activeTool !== 'hash' && (
            <p className="text-[10px] text-subtext0">Encode/Decode transform the <b>Input</b> box. To round-trip a result, click <b>⇅ Swap</b> to move the output back into Input, then run the reverse.</p>
          )}
          {error && <p className="text-red text-xs">{error}</p>}
          {output && (
            <textarea readOnly value={output} rows={5}
              className="flex-1 input text-sm font-mono resize-none bg-surface0/50 text-green" />
          )}
        </div>
      </div>
    </div>
  );
};

const PanelHeader: React.FC<{tools: typeof TOOLS; activeTool: Tool; setActiveTool: (t: Tool) => void}> = ({tools, activeTool, setActiveTool}) => (
  <div className="flex flex-col border-b border-surface0">
    <div className="flex items-center gap-2 px-3 py-2">
      <span>🔐</span>
      <span className="font-semibold text-sm">Crypto Tools</span>
    </div>
    <div className="flex flex-wrap gap-1 px-3 pb-2">
      {tools.map(t => (
        <button key={t.id} onClick={() => setActiveTool(t.id)}
          className={`text-xs px-2 py-0.5 rounded flex items-center gap-1 transition-colors ${
            activeTool === t.id ? 'bg-mauve text-base' : 'bg-surface0 hover:bg-surface1 text-text'
          }`}>
          {t.icon} {t.label}
        </button>
      ))}
    </div>
  </div>
);

export default CryptoToolsPanel;
