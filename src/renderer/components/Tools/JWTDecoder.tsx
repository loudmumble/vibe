import React, { useState, useEffect } from 'react';
import { useGameStore } from '../../stores/gameStore';

interface JWTHeader  { alg: string; typ: string; [k: string]: unknown }
interface JWTPayload { iss?: string; sub?: string; exp?: number; iat?: number; [k: string]: unknown }

const b64url = (s: string): string => {
  let p = s; while (p.length % 4) p += '=';
  return atob(p.replace(/-/g,'+').replace(/_/g,'/'));
};

const jwtEnc = new TextEncoder();
const b64urlEncodeBytes = (b: Uint8Array): string => {
  let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
};
const HS_HASH: Record<string, string> = { HS256: 'SHA-256', HS384: 'SHA-384', HS512: 'SHA-512' };

const JWTDecoder: React.FC = () => {
  const [token, setToken]       = useState('');
  const [header, setHeader]     = useState<JWTHeader | null>(null);
  const [payload, setPayload]   = useState<JWTPayload | null>(null);
  const [sig, setSig]           = useState('');
  const [error, setError]       = useState('');
  const [attacks, setAttacks]   = useState<string[]>([]);
  const [secret, setSecret]     = useState('');
  const [verifyResult, setVerifyResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const { addXP }               = useGameStore();

  useEffect(() => {
    setVerifyResult(null);
    if (!token.trim()) { setHeader(null); setPayload(null); setSig(''); setError(''); return; }
    try {
      const parts = token.trim().split('.');
      if (parts.length !== 3) throw new Error('Invalid JWT — expected 3 parts');
      setHeader(JSON.parse(b64url(parts[0])));
      setPayload(JSON.parse(b64url(parts[1])));
      setSig(parts[2]);
      setError('');
      addXP(10, 'JWT decoded');
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }
  }, [token]);

  const isExpired = payload?.exp ? payload.exp < Date.now()/1000 : false;

  const generateAttacks = () => {
    if (!header || !payload) return;
    const atks: string[] = [];
    // alg:none attack
    const fakeHeader = { ...header, alg: 'none' };
    const fakeToken  = `${btoa(JSON.stringify(fakeHeader)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')}.${token.split('.')[1]}.`;
    atks.push(`=== Algorithm Confusion (alg: none) ===\n${fakeToken}`);
    // Extended exp
    const extPayload = { ...payload, exp: Math.floor(Date.now()/1000) + 86400 * 365 };
    const extToken   = `${token.split('.')[0]}.${btoa(JSON.stringify(extPayload)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')}.${sig}`;
    atks.push(`=== Extended Expiry (needs secret to resign) ===\n${extToken}`);
    // HS256 with empty secret
    atks.push(`=== Brute force with hashcat ===\nhashcat -a 0 -m 16500 "${token}" /path/to/wordlist.txt`);
    setAttacks(atks);
    addXP(25, 'JWT attack generated');
  };

  const verifySig = async () => {
    if (!header) return;
    const hashName = HS_HASH[String(header.alg)];
    if (!hashName) {
      setVerifyResult({ ok: false, msg: `Verification here supports HS256/384/512 only — this token uses "${header.alg}" (RS/ES/PS need the public key).` });
      return;
    }
    try {
      const parts = token.trim().split('.');
      const data = jwtEnc.encode(`${parts[0]}.${parts[1]}`);
      const key = await crypto.subtle.importKey('raw', jwtEnc.encode(secret), { name: 'HMAC', hash: hashName }, false, ['sign']);
      const mac = b64urlEncodeBytes(new Uint8Array(await crypto.subtle.sign('HMAC', key, data)));
      const ok = mac === parts[2];
      setVerifyResult({ ok, msg: ok ? 'Signature VALID for this secret ✓' : 'Signature does NOT match this secret ✗' });
      if (ok) addXP(25, 'JWT signature verified');
    } catch (e: unknown) {
      setVerifyResult({ ok: false, msg: (e instanceof Error ? e.message : String(e)) });
    }
  };

  const formatTime = (ts: number) => new Date(ts * 1000).toLocaleString();

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0">
        <span>🎫</span>
        <span className="font-semibold text-sm">JWT Decoder & Attacker</span>
      </div>

      <div className="p-3 border-b border-surface0">
        <textarea value={token} onChange={e => setToken(e.target.value)}
          placeholder="Paste JWT token here..." rows={3}
          className="input text-xs font-mono w-full resize-none" />
        {error && <p className="text-red text-xs mt-1">{error}</p>}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {header && (
          <div className="panel p-3">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-semibold text-blue">Header</span>
              <span className="badge text-xs bg-blue/20 text-blue">{header.alg}</span>
              {header.alg === 'none' && <span className="badge bg-red/20 text-red text-xs">⚠️ alg:none!</span>}
            </div>
            <pre className="text-xs text-text font-mono whitespace-pre-wrap">{JSON.stringify(header, null, 2)}</pre>
          </div>
        )}
        {payload && (
          <div className="panel p-3">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-semibold text-green">Payload</span>
              {isExpired && <span className="badge bg-red/20 text-red text-xs">⏰ EXPIRED</span>}
              {!isExpired && payload.exp && <span className="badge bg-green/20 text-green text-xs">✓ Valid</span>}
            </div>
            <pre className="text-xs text-text font-mono whitespace-pre-wrap">{JSON.stringify(payload, null, 2)}</pre>
            {payload.exp && (
              <div className="mt-2 text-xs text-subtext0">
                <p>Issued:  {payload.iat ? formatTime(payload.iat as number) : 'N/A'}</p>
                <p>Expires: {formatTime(payload.exp)}</p>
              </div>
            )}
          </div>
        )}
        {sig && (
          <div className="panel p-3">
            <span className="text-xs font-semibold text-yellow">Signature</span>
            <p className="text-xs font-mono text-text mt-1 break-all">{sig}</p>
            <p className="text-[10px] text-subtext0 mt-1">
              This is a cryptographic signature ({String(header?.alg)}) over the header + payload — it is <b>not</b> encoded data and does not decode to text. Verify it by supplying the secret/key.
            </p>
            <div className="flex items-center gap-2 mt-2">
              <input
                type="text"
                value={secret}
                onChange={e => { setSecret(e.target.value); setVerifyResult(null); }}
                placeholder={HS_HASH[String(header?.alg)] ? 'HMAC secret…' : 'public key / secret…'}
                className="input text-xs font-mono flex-1"
              />
              <button onClick={verifySig} className="btn-secondary text-xs whitespace-nowrap">Verify signature</button>
            </div>
            {verifyResult && (
              <p className={`text-xs mt-2 ${verifyResult.ok ? 'text-green' : 'text-red'}`}>{verifyResult.msg}</p>
            )}
          </div>
        )}
        {header && payload && (
          <div>
            <button onClick={generateAttacks} className="btn-danger text-xs w-full">🔓 Generate Attack Vectors</button>
          </div>
        )}
        {attacks.length > 0 && attacks.map((atk, i) => (
          <div key={i} className="panel p-3 border-red/30">
            <pre className="text-xs font-mono text-red whitespace-pre-wrap">{atk}</pre>
            <button onClick={() => navigator.clipboard.writeText(atk.split('\n').slice(1).join('\n'))}
              className="text-xs text-blue hover:underline mt-1">📋 Copy</button>
          </div>
        ))}
        {!header && !error && (
          <div className="text-center text-subtext0 py-8 text-xs">
            <div className="text-4xl mb-2">🎫</div>
            <p>Paste a JWT token to decode and analyze</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default JWTDecoder;
