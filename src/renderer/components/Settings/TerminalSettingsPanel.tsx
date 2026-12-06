/**
 * TerminalSettingsPanel — configure terminal emulator preferences and tmux settings.
 *
 * Saves preferences via IPC handlers:
 *   - terminalSavePrefs / terminalLoadPrefs  — emulator selection + Ghostty config
 *   - tmuxSaveConfig / tmuxLoadConfig        — prefix key + custom key bindings
 *   - tmuxApplyConfig                        — write ~/.tmux.conf and source it
 */

import React, { useState, useEffect, useCallback } from 'react';

// ─── Types ────────────────────────────────────────────────────────────────────

interface TmuxKeyBinding {
  key: string;
  action: string;
}

interface TmuxConfig {
  prefix?: string;
  keyBindings?: TmuxKeyBinding[];
}

interface TerminalPrefs {
  emulator: string;
  ghosttyConfig?: Record<string, string>;
}

const EMULATORS = [
  { value: 'auto',           label: 'Auto-detect (recommended)' },
  { value: 'ghostty',        label: 'Ghostty' },
  { value: 'kitty',          label: 'Kitty' },
  { value: 'alacritty',      label: 'Alacritty' },
  { value: 'wezterm',        label: 'WezTerm' },
  { value: 'konsole',        label: 'Konsole (KDE)' },
  { value: 'gnome-terminal', label: 'GNOME Terminal' },
  { value: 'xterm',          label: 'xterm (fallback)' },
];

const TMUX_PREFIXES = [
  { value: 'C-b', label: 'Ctrl+B (default)' },
  { value: 'C-a', label: 'Ctrl+A (screen-style)' },
  { value: 'C-Space', label: 'Ctrl+Space' },
  { value: 'C-x', label: 'Ctrl+X' },
];

const GHOSTTY_DEFAULTS: Record<string, string> = {
  'font-size':       '13',
  'window-padding-x': '8',
  'window-padding-y': '6',
  'cursor-style':    'block',
  'shell-integration': 'detect',
};

const DEFAULT_BINDINGS: TmuxKeyBinding[] = [
  { key: 'v', action: 'split-window -h' },
  { key: 's', action: 'split-window -v' },
  { key: 'h', action: 'select-pane -L' },
  { key: 'j', action: 'select-pane -D' },
  { key: 'k', action: 'select-pane -U' },
  { key: 'l', action: 'select-pane -R' },
  { key: 'r', action: 'source-file ~/.tmux.conf \\; display "Config reloaded"' },
];

// ─── Component ────────────────────────────────────────────────────────────────

const TerminalSettingsPanel: React.FC = () => {
  const [prefs, setPrefs]               = useState<TerminalPrefs>({ emulator: 'auto', ghosttyConfig: { ...GHOSTTY_DEFAULTS } });
  const [tmuxConfig, setTmuxConfig]     = useState<TmuxConfig>({ prefix: 'C-b', keyBindings: [...DEFAULT_BINDINGS] });
  const [loading, setLoading]           = useState(true);
  const [saving, setSaving]             = useState(false);
  const [applyingTmux, setApplyingTmux] = useState(false);
  const [msg, setMsg]                   = useState<{ text: string; ok: boolean } | null>(null);
  const [newKey, setNewKey]             = useState('');
  const [newAction, setNewAction]       = useState('');
  const [ghosttyOpen, setGhosttyOpen]   = useState(false);

  const showMsg = (text: string, ok: boolean) => {
    setMsg({ text, ok });
    setTimeout(() => setMsg(null), 3000);
  };

  // ── Load persisted settings ──────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [prefsResult, tmuxResult] = await Promise.all([
          window.electronAPI.terminalLoadPrefs(),
          window.electronAPI.tmuxLoadConfig(),
        ]);
        if (cancelled) return;
        if (prefsResult.success && prefsResult.prefs) {
          setPrefs({
            emulator: prefsResult.prefs.emulator || 'auto',
            ghosttyConfig: { ...GHOSTTY_DEFAULTS, ...(prefsResult.prefs.ghosttyConfig ?? {}) },
          });
        }
        if (tmuxResult.success && tmuxResult.config) {
          setTmuxConfig({
            prefix:      tmuxResult.config.prefix ?? 'C-b',
            keyBindings: tmuxResult.config.keyBindings ?? [...DEFAULT_BINDINGS],
          });
        }
      } catch (err: unknown) {
        // Non-fatal — first run has no saved config
        void err;
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    return () => { cancelled = true; };
  }, []);

  // ── Save terminal prefs ───────────────────────────────────────────────────
  const savePrefs = useCallback(async () => {
    setSaving(true);
    try {
      const result = await window.electronAPI.terminalSavePrefs({
        emulator: prefs.emulator,
        ghosttyConfig: prefs.ghosttyConfig,
      });
      showMsg(result.success ? '✓ Terminal preferences saved' : (result.error ?? 'Save failed'), result.success);
    } catch (err: unknown) {
      showMsg(`Error: ${err instanceof Error ? err.message : String(err)}`, false);
    } finally {
      setSaving(false);
    }
  }, [prefs]);

  // ── Save + apply tmux config ──────────────────────────────────────────────
  const saveTmux = useCallback(async () => {
    setSaving(true);
    try {
      const result = await window.electronAPI.tmuxSaveConfig(tmuxConfig);
      showMsg(result.success ? '✓ Tmux config saved' : (result.error ?? 'Save failed'), result.success);
    } catch (err: unknown) {
      showMsg(`Error: ${err instanceof Error ? err.message : String(err)}`, false);
    } finally {
      setSaving(false);
    }
  }, [tmuxConfig]);

  const applyTmux = useCallback(async () => {
    setApplyingTmux(true);
    try {
      const result = await window.electronAPI.tmuxApplyConfig(tmuxConfig);
      showMsg(
        result.success
          ? '✓ ~/.tmux.conf written and sourced'
          : (result.error ?? 'Apply failed'),
        result.success,
      );
    } catch (err: unknown) {
      showMsg(`Error: ${err instanceof Error ? err.message : String(err)}`, false);
    } finally {
      setApplyingTmux(false);
    }
  }, [tmuxConfig]);

  // ── Key binding helpers ────────────────────────────────────────────────────
  const addBinding = () => {
    if (!newKey.trim() || !newAction.trim()) return;
    setTmuxConfig(prev => ({
      ...prev,
      keyBindings: [...(prev.keyBindings ?? []), { key: newKey.trim(), action: newAction.trim() }],
    }));
    setNewKey('');
    setNewAction('');
  };

  const removeBinding = (idx: number) => {
    setTmuxConfig(prev => ({
      ...prev,
      keyBindings: (prev.keyBindings ?? []).filter((_, i) => i !== idx),
    }));
  };

  const updateGhosttyField = (key: string, value: string) => {
    setPrefs(prev => ({
      ...prev,
      ghosttyConfig: { ...(prev.ghosttyConfig ?? {}), [key]: value },
    }));
  };

  const resetGhosttyDefaults = () => {
    setPrefs(prev => ({ ...prev, ghosttyConfig: { ...GHOSTTY_DEFAULTS } }));
  };

  // ─── Render ────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12 text-subtext0 text-xs">
        Loading terminal settings…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Status message */}
      {msg && (
        <div className={`text-xs px-3 py-2 rounded ${msg.ok ? 'bg-green/10 text-green' : 'bg-red/10 text-red'}`}>
          {msg.text}
        </div>
      )}

      {/* ── Terminal Emulator ──────────────────────────────────────────────── */}
      <div className="panel p-3 space-y-3">
        <h3 className="text-sm font-semibold text-mauve">🖥️ Terminal Emulator</h3>
        <p className="text-[10px] text-subtext0">
          Choose the terminal emulator used when launching tmux sessions or the Vibe TUI from the bottom panel.
        </p>

        <div className="space-y-1.5">
          <label className="block text-xs text-subtext0">Emulator</label>
          <select
            id="terminal-emulator-select"
            value={prefs.emulator}
            onChange={e => setPrefs(prev => ({ ...prev, emulator: e.target.value }))}
            className="input text-xs w-full"
          >
            {EMULATORS.map(e => (
              <option key={e.value} value={e.value}>{e.label}</option>
            ))}
          </select>
        </div>

        {/* Ghostty-specific config (only shown when Ghostty is selected) */}
        {(prefs.emulator === 'ghostty' || prefs.emulator === 'auto') && (
          <div className="space-y-2">
            <button
              className="flex items-center justify-between w-full text-xs text-subtext0 hover:text-text transition-colors"
              onClick={() => setGhosttyOpen(!ghosttyOpen)}
            >
              <span>⚙️ Ghostty config overrides</span>
              <span>{ghosttyOpen ? '▲' : '▼'}</span>
            </button>
            {ghosttyOpen && (
              <div className="space-y-1.5 pl-2 border-l border-surface1">
                <p className="text-[10px] text-subtext0">
                  These values are written to <span className="font-mono text-text">~/.config/ghostty/config</span> when you save.
                </p>
                {Object.entries(prefs.ghosttyConfig ?? {}).map(([k, v]) => (
                  <div key={k} className="flex items-center gap-2">
                    <span className="text-[10px] font-mono text-subtext0 w-40 shrink-0">{k}</span>
                    <input
                      value={v}
                      onChange={e => updateGhosttyField(k, e.target.value)}
                      className="input text-xs flex-1"
                    />
                  </div>
                ))}
                <button
                  onClick={resetGhosttyDefaults}
                  className="btn-secondary text-[10px] px-2 py-0.5 mt-1"
                >
                  Reset to defaults
                </button>
              </div>
            )}
          </div>
        )}

        <button
          id="terminal-save-prefs-btn"
          onClick={savePrefs}
          disabled={saving}
          className="btn-primary text-xs w-full"
        >
          {saving ? 'Saving…' : 'Save Terminal Preferences'}
        </button>
      </div>

      {/* ── Tmux Configuration ────────────────────────────────────────────── */}
      <div className="panel p-3 space-y-3">
        <h3 className="text-sm font-semibold text-blue">📟 Tmux Configuration</h3>
        <p className="text-[10px] text-subtext0">
          Configure your tmux prefix key and key bindings. Click <em>Apply</em> to write{' '}
          <span className="font-mono text-text">~/.tmux.conf</span> and source it in any running session.
        </p>

        {/* Prefix key */}
        <div className="space-y-1.5">
          <label className="block text-xs text-subtext0">Prefix Key</label>
          <select
            id="tmux-prefix-select"
            value={tmuxConfig.prefix ?? 'C-b'}
            onChange={e => setTmuxConfig(prev => ({ ...prev, prefix: e.target.value }))}
            className="input text-xs w-full"
          >
            {TMUX_PREFIXES.map(p => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
        </div>

        {/* Key bindings table */}
        <div className="space-y-2">
          <div className="text-xs text-subtext0 uppercase tracking-wide font-semibold border-b border-surface1 pb-1">
            Key Bindings
          </div>

          {(tmuxConfig.keyBindings ?? []).length === 0 && (
            <p className="text-[10px] text-subtext0 italic">No custom bindings. Add one below.</p>
          )}

          <div className="space-y-1">
            {(tmuxConfig.keyBindings ?? []).map((binding, idx) => (
              <div key={idx} className="flex items-center gap-2 bg-surface0 rounded px-2 py-1">
                <span className="font-mono text-xs text-mauve w-16 shrink-0">{tmuxConfig.prefix} {binding.key}</span>
                <span className="text-[10px] text-text flex-1 truncate font-mono">{binding.action}</span>
                <button
                  onClick={() => removeBinding(idx)}
                  className="text-red hover:text-red/80 text-xs px-1"
                  title="Remove binding"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>

          {/* Add binding row */}
          <div className="flex items-center gap-2">
            <input
              id="tmux-new-key"
              value={newKey}
              onChange={e => setNewKey(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addBinding()}
              placeholder="key (e.g. v)"
              className="input text-xs w-20"
            />
            <input
              id="tmux-new-action"
              value={newAction}
              onChange={e => setNewAction(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addBinding()}
              placeholder="action (e.g. split-window -h)"
              className="input text-xs flex-1"
            />
            <button
              onClick={addBinding}
              disabled={!newKey.trim() || !newAction.trim()}
              className="btn-secondary text-xs px-2 py-0.5"
            >
              + Add
            </button>
          </div>
        </div>

        {/* Generated config preview */}
        <details className="group">
          <summary className="text-[10px] text-subtext0 cursor-pointer hover:text-text transition-colors list-none flex items-center gap-1">
            <span className="group-open:hidden">▶</span>
            <span className="hidden group-open:inline">▼</span>
            Preview ~/.tmux.conf
          </summary>
          <pre className="mt-2 text-[10px] font-mono bg-mantle rounded p-2 overflow-x-auto whitespace-pre text-text leading-relaxed">
{`# Generated by Vibe — Terminal Settings
set-option -g prefix ${tmuxConfig.prefix ?? 'C-b'}
unbind C-b
bind-key ${tmuxConfig.prefix ?? 'C-b'} send-prefix
set -g base-index 1
setw -g pane-base-index 1
set -g renumber-windows on
set -g mouse on
set -sg escape-time 0
set -g default-terminal "tmux-256color"
set-option -ga terminal-overrides ",xterm-256color:Tc"

${(tmuxConfig.keyBindings ?? []).map(b =>
  `bind-key ${b.key} ${b.action}`
).join('\n')}`}
          </pre>
        </details>

        <div className="flex gap-2">
          <button
            id="tmux-save-btn"
            onClick={saveTmux}
            disabled={saving}
            className="btn-secondary text-xs flex-1"
          >
            {saving ? 'Saving…' : '💾 Save Config'}
          </button>
          <button
            id="tmux-apply-btn"
            onClick={applyTmux}
            disabled={applyingTmux}
            className="btn-primary text-xs flex-1"
          >
            {applyingTmux ? 'Applying…' : '⚡ Save & Apply to ~/.tmux.conf'}
          </button>
        </div>

        <p className="text-[10px] text-subtext0 italic">
          Tip: After applying, run <span className="font-mono text-text">tmux source ~/.tmux.conf</span> in any existing session
          to pick up the changes immediately (Vibe does this automatically in new sessions).
        </p>
      </div>

      {/* ── Quick Reference ───────────────────────────────────────────────── */}
      <div className="panel p-3 space-y-2">
        <h3 className="text-xs font-semibold text-subtext0 uppercase tracking-widest">Quick Reference</h3>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[10px] text-subtext0">
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} c</span> — new window</div>
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} n/p</span> — next/prev window</div>
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} d</span> — detach session</div>
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} [</span> — scroll mode</div>
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} z</span> — zoom pane</div>
          <div><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} $</span> — rename session</div>
          {(tmuxConfig.keyBindings ?? []).map((b, i) => (
            <div key={i}><span className="font-mono text-text">{tmuxConfig.prefix ?? 'C-b'} {b.key}</span> — {b.action.split(' ').slice(0, 2).join(' ')}</div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default TerminalSettingsPanel;
