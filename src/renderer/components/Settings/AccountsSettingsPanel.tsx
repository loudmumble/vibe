import React, { useState, useEffect, useCallback } from 'react';

interface EmailAccount {
  id: string;
  name: string;
  fromAddress: string;
  isPrimary: boolean;
}

interface CalendarAccount {
  id: string;
  name: string;
  url: string;
  user: string;
  isPrimary: boolean;
}

interface TestResult {
  imap?: boolean;
  smtp?: boolean;
  caldav?: boolean;
  error?: string;
}

const emptyEmailForm = () => ({
  name: '',
  fromAddress: '',
  fromName: '',
  imapHost: '',
  imapPort: '993',
  imapUser: '',
  imapPassword: '',
  imapTls: true,
  smtpHost: '',
  smtpPort: '587',
  smtpUser: '',
  smtpPassword: '',
  smtpTls: true,
});

const emptyCalendarForm = () => ({
  name: '',
  url: '',
  user: '',
  password: '',
});

export const AccountsSettingsPanel: React.FC = () => {
  const [emailAccounts, setEmailAccounts] = useState<EmailAccount[]>([]);
  const [calendarAccounts, setCalendarAccounts] = useState<CalendarAccount[]>([]);
  const [emailForm, setEmailForm] = useState(emptyEmailForm());
  const [calendarForm, setCalendarForm] = useState(emptyCalendarForm());
  const [showEmailForm, setShowEmailForm] = useState(false);
  const [showCalendarForm, setShowCalendarForm] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [testing, setTesting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  const flash = (text: string, ok: boolean) => {
    setMsg({ text, ok });
    setTimeout(() => setMsg(null), 3000);
  };

  const loadAccounts = useCallback(async () => {
    try {
      const [emailRes, calRes] = await Promise.all([
        window.electronAPI.emailListAccounts(),
        window.electronAPI.calendarListAccounts(),
      ]);
      if (emailRes.success && emailRes.accounts) setEmailAccounts((emailRes.accounts as unknown) as EmailAccount[]);
      if (calRes.success && calRes.accounts) setCalendarAccounts((calRes.accounts as unknown) as CalendarAccount[]);
    } catch (e) {
      flash('Failed to load accounts', false);
    }
  }, []);

  useEffect(() => { loadAccounts(); }, [loadAccounts]);

  const addEmailAccount = async () => {
    const f = emailForm;
    if (!f.name || !f.fromAddress || !f.imapHost || !f.smtpHost || !f.imapUser || !f.imapPassword) {
      flash('Fill in all required email fields', false);
      return;
    }
    setSaving(true);
    try {
      const config = {
        id: crypto.randomUUID(),
        name: f.name,
        fromAddress: f.fromAddress,
        fromName: f.fromName || f.name,
        imap: { host: f.imapHost, port: Number(f.imapPort), user: f.imapUser, password: f.imapPassword, tls: f.imapTls },
        smtp: { host: f.smtpHost, port: Number(f.smtpPort), user: f.smtpUser || f.imapUser, password: f.smtpPassword || f.imapPassword, tls: f.smtpTls },
        isPrimary: emailAccounts.length === 0,
      };
      const res = await window.electronAPI.emailAddAccount(config);
      if (res.success) {
        flash('Email account added', true);
        setEmailForm(emptyEmailForm());
        setShowEmailForm(false);
        await loadAccounts();
      } else {
        flash(res.error || 'Failed to add account', false);
      }
    } catch (e) {
      flash(String(e), false);
    }
    setSaving(false);
  };

  const addCalendarAccount = async () => {
    const f = calendarForm;
    if (!f.name || !f.url || !f.user || !f.password) {
      flash('Fill in all required calendar fields', false);
      return;
    }
    setSaving(true);
    try {
      const config = {
        id: crypto.randomUUID(),
        name: f.name,
        url: f.url,
        user: f.user,
        password: f.password,
        isPrimary: calendarAccounts.length === 0,
      };
      const res = await window.electronAPI.calendarAddAccount(config);
      if (res.success) {
        flash('Calendar account added', true);
        setCalendarForm(emptyCalendarForm());
        setShowCalendarForm(false);
        await loadAccounts();
      } else {
        flash(res.error || 'Failed to add account', false);
      }
    } catch (e) {
      flash(String(e), false);
    }
    setSaving(false);
  };

  const removeEmail = async (id: string) => {
    try {
      await window.electronAPI.emailRemoveAccount(id);
      await loadAccounts();
    } catch { flash('Failed to remove account', false); }
  };

  const removeCalendar = async (id: string) => {
    try {
      await window.electronAPI.calendarRemoveAccount(id);
      await loadAccounts();
    } catch { flash('Failed to remove account', false); }
  };

  const testEmail = async (id: string) => {
    setTesting(id);
    try {
      const res = await window.electronAPI.emailTestConnection(id);
      // Handler spreads TestResult fields onto { success, ...testResult } — cast through unknown
      const tr = res.success ? (res as unknown as TestResult) : { error: res.error };
      setTestResults(prev => ({ ...prev, [id]: tr }));
    } catch (e) {
      setTestResults(prev => ({ ...prev, [id]: { error: String(e) } }));
    }
    setTesting(null);
  };

  const testCalendar = async (id: string) => {
    setTesting(id);
    try {
      const res = await window.electronAPI.calendarTestConnection(id);
      const tr = res.success ? (res as unknown as TestResult) : { error: res.error };
      setTestResults(prev => ({ ...prev, [id]: tr }));
    } catch (e) {
      setTestResults(prev => ({ ...prev, [id]: { error: String(e) } }));
    }
    setTesting(null);
  };

  const inputCls = 'w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-xs text-text placeholder-overlay0 focus:outline-none focus:border-mauve';
  const labelCls = 'text-[10px] text-subtext0 uppercase font-semibold tracking-wide';
  const btnPrimary = 'px-3 py-1 bg-mauve text-base rounded text-xs font-semibold hover:bg-mauve/80 transition-colors disabled:opacity-50';
  const btnDanger = 'px-2 py-0.5 bg-red/20 text-red border border-red/30 rounded text-[10px] hover:bg-red/30 transition-colors';
  const btnSecondary = 'px-2 py-0.5 bg-surface1 text-subtext1 border border-surface2 rounded text-[10px] hover:bg-surface2 transition-colors disabled:opacity-50';

  return (
    <div className="space-y-6">
      {msg && (
        <div className={`text-xs px-3 py-1.5 rounded font-medium ${msg.ok ? 'bg-green/15 text-green border border-green/30' : 'bg-red/15 text-red border border-red/30'}`}>
          {msg.text}
        </div>
      )}

      {/* ── Email Accounts ──────────────────────────────────────────────────── */}
      <div className="panel p-3 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-blue">📧 Email Accounts</h3>
          <button className={btnPrimary} onClick={() => setShowEmailForm(v => !v)}>
            {showEmailForm ? 'Cancel' : '+ Add Account'}
          </button>
        </div>

        {emailAccounts.length === 0 && !showEmailForm && (
          <p className="text-xs text-subtext0 italic">No email accounts configured.</p>
        )}

        {emailAccounts.map(a => (
          <div key={a.id} className="flex items-center justify-between bg-surface0 rounded px-3 py-2 border border-surface1">
            <div>
              <span className="text-xs font-semibold text-text">{a.name}</span>
              <span className="text-[10px] text-subtext0 ml-2">{a.fromAddress}</span>
              {a.isPrimary && <span className="ml-2 text-[9px] bg-green/15 text-green border border-green/30 px-1 rounded">PRIMARY</span>}
            </div>
            <div className="flex items-center gap-2">
              {testResults[a.id] && (
                <span className={`text-[10px] font-mono ${testResults[a.id].error ? 'text-red' : 'text-green'}`}>
                  {testResults[a.id].error
                    ? `✗ ${testResults[a.id].error}`
                    : `✓ IMAP:${testResults[a.id].imap ? 'ok' : 'fail'} SMTP:${testResults[a.id].smtp ? 'ok' : 'fail'}`}
                </span>
              )}
              <button className={btnSecondary} disabled={testing === a.id} onClick={() => testEmail(a.id)}>
                {testing === a.id ? '…' : 'Test'}
              </button>
              <button className={btnDanger} onClick={() => removeEmail(a.id)}>Remove</button>
            </div>
          </div>
        ))}

        {showEmailForm && (
          <div className="border border-surface1 rounded p-3 space-y-3 bg-surface0/30">
            <p className="text-[10px] text-subtext0 font-semibold uppercase tracking-wide">New Email Account</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className={labelCls}>Display Name *</label>
                <input className={inputCls} placeholder="My Gmail" value={emailForm.name} onChange={e => setEmailForm(p => ({ ...p, name: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <label className={labelCls}>From Address *</label>
                <input className={inputCls} placeholder="you@example.com" value={emailForm.fromAddress} onChange={e => setEmailForm(p => ({ ...p, fromAddress: e.target.value }))} />
              </div>
            </div>

            <div className="border-t border-surface1 pt-2">
              <p className="text-[10px] text-mauve font-semibold mb-2">IMAP (Receive)</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className={labelCls}>Host *</label>
                  <input className={inputCls} placeholder="imap.gmail.com" value={emailForm.imapHost} onChange={e => setEmailForm(p => ({ ...p, imapHost: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Port</label>
                  <input className={inputCls} type="number" placeholder="993" value={emailForm.imapPort} onChange={e => setEmailForm(p => ({ ...p, imapPort: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Username *</label>
                  <input className={inputCls} placeholder="you@example.com" value={emailForm.imapUser} onChange={e => setEmailForm(p => ({ ...p, imapUser: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Password *</label>
                  <input className={inputCls} type="password" placeholder="••••••••" value={emailForm.imapPassword} onChange={e => setEmailForm(p => ({ ...p, imapPassword: e.target.value }))} />
                </div>
              </div>
              <label className="flex items-center gap-2 mt-2 text-xs text-subtext1 cursor-pointer">
                <input type="checkbox" checked={emailForm.imapTls} onChange={e => setEmailForm(p => ({ ...p, imapTls: e.target.checked }))} />
                Use TLS
              </label>
            </div>

            <div className="border-t border-surface1 pt-2">
              <p className="text-[10px] text-green font-semibold mb-2">SMTP (Send)</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className={labelCls}>Host *</label>
                  <input className={inputCls} placeholder="smtp.gmail.com" value={emailForm.smtpHost} onChange={e => setEmailForm(p => ({ ...p, smtpHost: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Port</label>
                  <input className={inputCls} type="number" placeholder="587" value={emailForm.smtpPort} onChange={e => setEmailForm(p => ({ ...p, smtpPort: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Username</label>
                  <input className={inputCls} placeholder="same as IMAP if blank" value={emailForm.smtpUser} onChange={e => setEmailForm(p => ({ ...p, smtpUser: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className={labelCls}>Password</label>
                  <input className={inputCls} type="password" placeholder="same as IMAP if blank" value={emailForm.smtpPassword} onChange={e => setEmailForm(p => ({ ...p, smtpPassword: e.target.value }))} />
                </div>
              </div>
              <label className="flex items-center gap-2 mt-2 text-xs text-subtext1 cursor-pointer">
                <input type="checkbox" checked={emailForm.smtpTls} onChange={e => setEmailForm(p => ({ ...p, smtpTls: e.target.checked }))} />
                Use TLS/STARTTLS
              </label>
            </div>

            <button className={btnPrimary} disabled={saving} onClick={addEmailAccount}>
              {saving ? 'Saving…' : 'Add Email Account'}
            </button>
          </div>
        )}
      </div>

      {/* ── Calendar Accounts ───────────────────────────────────────────────── */}
      <div className="panel p-3 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-blue">📅 Calendar Accounts (CalDAV)</h3>
          <button className={btnPrimary} onClick={() => setShowCalendarForm(v => !v)}>
            {showCalendarForm ? 'Cancel' : '+ Add Account'}
          </button>
        </div>

        {calendarAccounts.length === 0 && !showCalendarForm && (
          <p className="text-xs text-subtext0 italic">No calendar accounts configured.</p>
        )}

        {calendarAccounts.map(a => (
          <div key={a.id} className="flex items-center justify-between bg-surface0 rounded px-3 py-2 border border-surface1">
            <div>
              <span className="text-xs font-semibold text-text">{a.name}</span>
              <span className="text-[10px] text-subtext0 ml-2 font-mono">{a.url}</span>
              {a.isPrimary && <span className="ml-2 text-[9px] bg-green/15 text-green border border-green/30 px-1 rounded">PRIMARY</span>}
            </div>
            <div className="flex items-center gap-2">
              {testResults[a.id] && (
                <span className={`text-[10px] font-mono ${testResults[a.id].error ? 'text-red' : 'text-green'}`}>
                  {testResults[a.id].error ? `✗ ${testResults[a.id].error}` : '✓ Connected'}
                </span>
              )}
              <button className={btnSecondary} disabled={testing === a.id} onClick={() => testCalendar(a.id)}>
                {testing === a.id ? '…' : 'Test'}
              </button>
              <button className={btnDanger} onClick={() => removeCalendar(a.id)}>Remove</button>
            </div>
          </div>
        ))}

        {showCalendarForm && (
          <div className="border border-surface1 rounded p-3 space-y-3 bg-surface0/30">
            <p className="text-[10px] text-subtext0 font-semibold uppercase tracking-wide">New CalDAV Account</p>
            <p className="text-[10px] text-subtext0">
              Compatible with Nextcloud, Baikal, Apple iCloud, Fastmail, Google Calendar (via CalDAV bridge), and any RFC 4791 CalDAV server.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className={labelCls}>Display Name *</label>
                <input className={inputCls} placeholder="Work Calendar" value={calendarForm.name} onChange={e => setCalendarForm(p => ({ ...p, name: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <label className={labelCls}>CalDAV URL *</label>
                <input className={inputCls} placeholder="https://cal.example.com/dav/user/" value={calendarForm.url} onChange={e => setCalendarForm(p => ({ ...p, url: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <label className={labelCls}>Username *</label>
                <input className={inputCls} placeholder="username or email" value={calendarForm.user} onChange={e => setCalendarForm(p => ({ ...p, user: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <label className={labelCls}>Password *</label>
                <input className={inputCls} type="password" placeholder="••••••••" value={calendarForm.password} onChange={e => setCalendarForm(p => ({ ...p, password: e.target.value }))} />
              </div>
            </div>
            <button className={btnPrimary} disabled={saving} onClick={addCalendarAccount}>
              {saving ? 'Saving…' : 'Add Calendar Account'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
