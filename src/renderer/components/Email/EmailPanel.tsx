import React, { useEffect, useState } from 'react';
import { useEmailStore } from '../../stores/emailStore';

const TriageBadge: React.FC<{ category: string }> = ({ category }) => {
  const colors: Record<string, string> = {
    urgent: 'bg-red/20 text-red border-red/40',
    important: 'bg-orange-400/20 text-orange-400 border-orange-400/40',
    normal: '',
    newsletter: 'bg-blue/20 text-blue border-blue/40',
    spam: 'bg-overlay0/20 text-overlay0 border-overlay0/40',
  };
  if (!colors[category]) return null;
  return (
    <span className={`text-[9px] px-1.5 py-0.5 rounded border font-medium ${colors[category]}`}>
      {category.toUpperCase()}
    </span>
  );
};

export const EmailPanel: React.FC = () => {
  const {
    accounts,
    selectedAccountId,
    selectedFolder,
    emails,
    selectedEmail,
    folders,
    isLoading,
    error,
    loadAccounts,
    loadEmails,
    loadEmail,
    selectAccount,
    selectFolder,
    clearError,
    deleteEmails,
    markRead,
    triageEmails,
    isTriaging,
  } = useEmailStore();

  const [showSettings, setShowSettings] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set());

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  const handleSelectEmail = (uid: string) => {
    if (selectedAccountId) {
      loadEmail(selectedAccountId, selectedFolder, uid);
      markRead(selectedAccountId, selectedFolder, [uid]);
    }
  };

  const handleDelete = async () => {
    if (selectedUids.size > 0 && selectedAccountId) {
      await deleteEmails(selectedAccountId, selectedFolder, Array.from(selectedUids));
      setSelectedUids(new Set());
    }
  };

  const handleTriage = async () => {
    if (selectedAccountId) {
      const uids = emails.filter(e => !e.flags.includes('\\Seen')).map(e => e.uid);
      if (uids.length > 0) {
        await triageEmails(selectedAccountId, selectedFolder, uids);
      }
    }
  };

  const formatDate = (dateStr: string) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  if (accounts.length === 0 && !isLoading) {
    return (
      <div className="flex flex-col h-full bg-mantle items-center justify-center p-8">
        <div className="text-subtext0 text-sm mb-4">No email accounts configured</div>
        <button
          onClick={() => setShowSettings(true)}
          className="px-4 py-2 bg-mauve text-base rounded hover:bg-mauve/80 text-sm"
        >
          Add Account
        </button>
        {showSettings && <EmailSettingsPanel onClose={() => { setShowSettings(false); loadAccounts(); }} />}
      </div>
    );
  }

  return (
    <div className="flex h-full bg-mantle">
      {/* Sidebar */}
      <div className="w-48 border-r border-surface0 flex flex-col">
        <div className="p-2 border-b border-surface0">
          <select
            value={selectedAccountId || ''}
            onChange={e => selectAccount(e.target.value)}
            className="w-full bg-surface0 border border-surface1 rounded text-text text-xs px-2 py-1"
          >
            {accounts.map(a => (
              <option key={a.id} value={a.id}>{a.name || a.fromAddress}</option>
            ))}
          </select>
        </div>

        <div className="flex-1 overflow-y-auto p-1">
          {folders.map(f => (
            <button
              key={f.path}
              onClick={() => selectFolder(f.path)}
              className={`w-full text-left px-2 py-1.5 text-xs rounded transition-colors ${
                selectedFolder === f.path
                  ? 'bg-mauve/20 text-mauve'
                  : 'text-subtext0 hover:bg-surface1 hover:text-text'
              }`}
            >
              {f.name}
            </button>
          ))}
        </div>

        <div className="p-2 border-t border-surface0 space-y-1">
          <button
            onClick={() => setComposeOpen(true)}
            className="w-full px-2 py-1.5 bg-mauve text-base rounded text-xs font-medium hover:bg-mauve/80"
          >
            Compose
          </button>
          <button
            onClick={handleTriage}
            disabled={isTriaging}
            className="w-full px-2 py-1.5 bg-surface1 text-text rounded text-xs hover:bg-surface2 disabled:opacity-50"
          >
            {isTriaging ? 'Triaging\u2026' : 'AI Triage'}
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="w-full px-2 py-1.5 bg-surface0 text-subtext0 rounded text-xs hover:text-text"
          >
            Settings
          </button>
        </div>
      </div>

      {/* Email List */}
      <div className="w-80 border-r border-surface0 flex flex-col">
        <div className="p-2 border-b border-surface0 flex items-center gap-2">
          <button
            onClick={() => selectedAccountId && loadEmails(selectedAccountId, selectedFolder)}
            className="text-subtext0 hover:text-text text-xs"
          >
            Refresh
          </button>
          {selectedUids.size > 0 && (
            <button onClick={handleDelete} className="text-red hover:text-red/80 text-xs">
              Delete ({selectedUids.size})
            </button>
          )}
          {error && (
            <button onClick={clearError} className="text-red text-xs ml-auto">
              {error.slice(0, 30)}{'\u00D7'}
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto">
          {isLoading && emails.length === 0 ? (
            <div className="p-4 text-overlay0 text-xs text-center">Loading{'\u2026'}</div>
          ) : emails.length === 0 ? (
            <div className="p-4 text-overlay0 text-xs text-center">No emails</div>
          ) : (
            emails.map(email => {
              const isChecked = selectedUids.has(email.uid);
              return (
                <div
                  key={email.uid}
                  onClick={() => handleSelectEmail(email.uid)}
                  className={`px-3 py-2 border-b border-surface0/50 cursor-pointer transition-colors ${
                    selectedEmail?.uid === email.uid ? 'bg-mauve/10' : 'hover:bg-surface1'
                  } ${!email.flags.includes('\\Seen') ? 'font-semibold' : 'text-subtext0'}`}
                >
                  <div className="flex items-center gap-1.5 mb-0.5">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      aria-label={`Select email ${email.subject || '(no subject)'}`}
                      onClick={e => e.stopPropagation()}
                      onChange={e => {
                        e.stopPropagation();
                        setSelectedUids(prev => {
                          const next = new Set(prev);
                          if (next.has(email.uid)) next.delete(email.uid);
                          else next.add(email.uid);
                          return next;
                        });
                      }}
                      className="accent-mauve flex-shrink-0 cursor-pointer"
                    />
                    <span className="text-text text-xs truncate flex-1">{email.subject || '(no subject)'}</span>
                    {email.triage && <TriageBadge category={email.triage.category} />}
                  </div>
                  <div className="flex items-center gap-2 text-[10px] text-overlay0 pl-5">
                    <span className="truncate">{email.from.address}</span>
                    <span className="ml-auto shrink-0">{formatDate(email.date)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Email View */}
      <div className="flex-1 overflow-y-auto p-4">
        {selectedEmail ? (
          <div className="text-text">
            <h2 className="text-lg font-semibold mb-2">{selectedEmail.subject}</h2>
            <div className="text-xs text-subtext0 mb-1">
              From: {selectedEmail.from.name ? `${selectedEmail.from.name} ` : ''}&lt;{selectedEmail.from.address}&gt;
            </div>
            <div className="text-xs text-subtext0 mb-1">
              To: {selectedEmail.to.map(t => t.address).join(', ')}
            </div>
            {selectedEmail.cc?.length > 0 && (
              <div className="text-xs text-subtext0 mb-1">
                CC: {selectedEmail.cc.map(c => c.address).join(', ')}
              </div>
            )}
            <div className="text-xs text-overlay0 mb-4">{new Date(selectedEmail.date).toLocaleString()}</div>
            {selectedEmail.attachments.length > 0 && (
              <div className="flex gap-2 mb-3">
                {selectedEmail.attachments.map((a, i) => (
                  <span key={i} className="text-[10px] bg-surface1 px-2 py-1 rounded text-subtext0">
                    {a.filename} ({(a.size / 1024).toFixed(1)}KB)
                  </span>
                ))}
              </div>
            )}
            <div className="whitespace-pre-wrap text-sm leading-relaxed">
              {selectedEmail.textBody || '(no plain text body)'}
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-center h-full text-overlay0 text-sm">
            Select an email to read
          </div>
        )}
      </div>

      {showSettings && <EmailSettingsPanel onClose={() => { setShowSettings(false); loadAccounts(); }} />}
      {composeOpen && <EmailComposePanel onClose={() => setComposeOpen(false)} />}
    </div>
  );
};

const EmailSettingsPanel: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { addAccount, removeAccount, testConnection, accounts } = useEmailStore();
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [imapUser, setImapUser] = useState('');
  const [imapPass, setImapPass] = useState('');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [fromName, setFromName] = useState('');
  const [testResult, setTestResult] = useState<{ imap: boolean; smtp: boolean; error?: string } | null>(null);
  const [testing, setTesting] = useState(false);

  const handleTest = async (accountId?: string) => {
    const targetId = accountId || fromAddress.replace(/[^a-zA-Z0-9]/g, '_') || accounts[0]?.id;
    if (!targetId) return;
    setTesting(true);
    try {
      const res = await testConnection(targetId);
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  };

  const handleAdd = async () => {
    const id = fromAddress.replace(/[^a-zA-Z0-9]/g, '_');
    const success = await addAccount({
      id, name: fromName || fromAddress,
      imap: { host: imapHost, port: parseInt(imapPort) || 993, user: imapUser, password: imapPass, tls: true },
      smtp: { host: smtpHost, port: parseInt(smtpPort) || 587, user: smtpUser, password: smtpPass, tls: true },
      fromAddress, fromName, isPrimary: accounts.length === 0,
    });
    if (success) onClose();
  };

  return (
    <div className="fixed inset-0 bg-base/50 flex items-center justify-center z-50">
      <div className="bg-mantle border border-surface1 rounded-lg p-6 w-[500px] max-h-[80vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-text font-semibold">Email Settings</h3>
          <button onClick={onClose} className="text-subtext0 hover:text-text">{'\u2715'}</button>
        </div>

        <div className="space-y-3 text-sm">
          <div>
            <label className="text-subtext0 text-xs block mb-1">From Address</label>
            <input value={fromAddress} onChange={e => setFromAddress(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" placeholder="you@example.com" />
          </div>
          <div>
            <label className="text-subtext0 text-xs block mb-1">Display Name</label>
            <input value={fromName} onChange={e => setFromName(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" placeholder="Your Name" />
          </div>

          <div className="border-t border-surface1 pt-3 mt-3">
            <div className="text-text font-medium text-xs mb-2">IMAP</div>
            <div className="grid grid-cols-2 gap-2">
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Host</label><input value={imapHost} onChange={e => setImapHost(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" placeholder="imap.example.com" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Port</label><input value={imapPort} onChange={e => setImapPort(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">User</label><input value={imapUser} onChange={e => setImapUser(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Password</label><input type="password" value={imapPass} onChange={e => setImapPass(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
            </div>
          </div>

          <div className="border-t border-surface1 pt-3 mt-3">
            <div className="text-text font-medium text-xs mb-2">SMTP</div>
            <div className="grid grid-cols-2 gap-2">
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Host</label><input value={smtpHost} onChange={e => setSmtpHost(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" placeholder="smtp.example.com" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Port</label><input value={smtpPort} onChange={e => setSmtpPort(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">User</label><input value={smtpUser} onChange={e => setSmtpUser(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
              <div><label className="text-subtext0 text-[10px] block mb-0.5">Password</label><input type="password" value={smtpPass} onChange={e => setSmtpPass(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text text-xs" /></div>
            </div>
          </div>

          {testResult && (
            <div className="text-xs space-y-1">
              <span className={testResult.imap ? 'text-green' : 'text-red'}>IMAP: {testResult.imap ? 'Connected' : 'Failed'}</span>
              <span className="ml-2" />
              <span className={testResult.smtp ? 'text-green' : 'text-red'}>SMTP: {testResult.smtp ? 'Connected' : 'Failed'}</span>
              {testResult.error && <div className="text-red text-[10px]">{testResult.error}</div>}
            </div>
          )}

          <div className="flex gap-2 pt-2">
            <button onClick={handleAdd} disabled={!fromAddress || !imapHost} className="px-3 py-1.5 bg-mauve text-base rounded text-xs hover:bg-mauve/80 disabled:opacity-50">Add Account</button>
            <button
              onClick={() => void handleTest()}
              disabled={testing || (!fromAddress && accounts.length === 0)}
              className="px-3 py-1.5 bg-surface1 text-text rounded text-xs hover:bg-surface2 disabled:opacity-50"
            >
              {testing ? 'Testing\u2026' : 'Test Connection'}
            </button>
            <button onClick={onClose} className="px-3 py-1.5 bg-surface1 text-text rounded text-xs hover:bg-surface2">Cancel</button>
          </div>

          {accounts.length > 0 && (
            <div className="border-t border-surface1 pt-3 mt-3">
              <div className="text-text font-medium text-xs mb-2">Accounts</div>
              {accounts.map(a => (
                <div key={a.id} className="flex items-center justify-between py-1 gap-2">
                  <span className="text-subtext0 text-xs truncate">{a.name} ({a.fromAddress})</span>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <button onClick={() => void handleTest(a.id)} disabled={testing} className="text-blue text-[10px] hover:text-blue/80 disabled:opacity-50">Test Connection</button>
                    <button onClick={() => removeAccount(a.id)} className="text-red text-[10px] hover:text-red/80">Remove</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const EmailComposePanel: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { sendEmail, accounts, selectedAccountId, error, clearError } = useEmailStore();
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState('');

  const handleSend = async () => {
    if (!to || !subject || !body) return;
    clearError();
    setLocalError('');
    const accountId = selectedAccountId || accounts[0]?.id;
    if (!accountId) { setLocalError('No email account configured — add one in Settings first.'); return; }
    setSending(true);
    const success = await sendEmail(accountId, {
      to: to.split(',').map(s => s.trim()),
      subject,
      body,
    });
    setSending(false);
    if (success) { alert('Email sent.'); onClose(); }
    // On failure the store sets `error`; surfaced in the modal below.
  };

  return (
    <div className="fixed inset-0 bg-base/50 flex items-center justify-center z-50">
      <div className="bg-mantle border border-surface1 rounded-lg p-6 w-[600px]">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-text font-semibold">Compose Email</h3>
          <button onClick={onClose} className="text-subtext0 hover:text-text">{'\u2715'}</button>
        </div>
        <div className="space-y-3">
          <input value={to} onChange={e => setTo(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1.5 text-text text-xs" placeholder="To (comma-separated)" />
          <input value={subject} onChange={e => setSubject(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1.5 text-text text-xs" placeholder="Subject" />
          <textarea value={body} onChange={e => setBody(e.target.value)} className="w-full bg-surface0 border border-surface1 rounded px-2 py-1.5 text-text text-xs h-64 resize-y" placeholder="Body" />
          {(localError || error) && <p className="text-red text-xs">{localError || error}</p>}
          <div className="flex gap-2">
            <button onClick={handleSend} disabled={sending || !to || !subject || !body} className="px-3 py-1.5 bg-mauve text-base rounded text-xs hover:bg-mauve/80 disabled:opacity-50">
              {sending ? 'Sending\u2026' : 'Send'}
            </button>
            <button onClick={onClose} className="px-3 py-1.5 bg-surface1 text-text rounded text-xs hover:bg-surface2">Cancel</button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EmailPanel;