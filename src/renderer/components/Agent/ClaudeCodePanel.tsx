/**
 * ClaudeCodePanel.tsx
 *
 * Direct interface to the official Claude Code CLI (claude --output-format
 * stream-json). Renders parsed stream-json events as a structured chat with
 * collapsible tool-call cards and configurable scope control.
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import MarkdownMessage from '../shared/MarkdownMessage';
import { useClaudeCodeOptStore, OptimizationMode, TaskQueueItem, SuggestionChip } from '../../stores/claudeCodeOptStore';
import { VibeIcon } from '../VibeIcon';
import type { ClaudeCodeAuthStatus } from '../../types/electron';

// ─── Types mirrored from bridge (renderer can't import Node modules) ──────────

interface CCTextBlock  { type: 'text'; text: string; }
interface CCToolUseBlock { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; }

interface CCAssistantEvent {
  type: 'assistant';
  message: { role: string; content: Array<CCTextBlock | CCToolUseBlock>; };
}
interface CCSystemEvent   { type: 'system'; subtype: string; session_id: string; tools?: string[]; model?: string; }
interface CCToolResultEvent { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean; }
interface CCResultEvent { type: 'result'; subtype: string; result: string; session_id: string; cost_usd?: number; total_cost_usd?: number; is_error: boolean; num_turns?: number; }
type CCStreamEvent = CCAssistantEvent | CCSystemEvent | CCToolResultEvent | CCResultEvent | { type: string; [k: string]: unknown };

// ─── Display message types ────────────────────────────────────────────────────

type DisplayEntry =
  | { kind: 'user'; text: string; id: string }
  | { kind: 'text'; text: string; id: string }
  | { kind: 'tool_use'; toolId: string; name: string; input: Record<string, unknown>; id: string }
  | { kind: 'tool_result'; toolId: string; content: string; isError: boolean; id: string }
  | { kind: 'result'; text: string; cost?: number; turns?: number; isError: boolean; id: string }
  | { kind: 'session_init'; sessionId: string; id: string }
  | { kind: 'error'; text: string; id: string };

// ─── Tool classification ──────────────────────────────────────────────────────

const READ_ONLY = new Set([
  'Read','Glob','Grep','LS','WebFetch','WebSearch',
  'NotebookRead','BashOutput','TaskOutput','TaskList','TaskGet',
]);
const WRITE_OPS = new Set(['Write','Edit','MultiEdit','NotebookEdit']);
const EXEC_OPS  = new Set(['Bash','Task','TaskCreate','TaskUpdate','TaskStop']);

function toolBadgeClass(name: string): string {
  if (READ_ONLY.has(name)) return 'border-teal text-teal';
  if (WRITE_OPS.has(name)) return 'border-yellow text-yellow';
  if (EXEC_OPS.has(name))  return 'border-red text-red';
  return 'border-lavender text-lavender';
}

function toolDotClass(name: string): string {
  if (READ_ONLY.has(name)) return 'bg-teal';
  if (WRITE_OPS.has(name)) return 'bg-yellow';
  if (EXEC_OPS.has(name))  return 'bg-red';
  return 'bg-lavender';
}

let _entrySeq = 0;
function nextId() { return `e${++_entrySeq}`; }

// ─── Optimization mode constants ──────────────────────────────────────────────

const MODE_LABELS: Record<OptimizationMode, string> = {
  vanilla:       '1 VANILLA',
  passive:       '2 PASSIVE',
  'hybrid-deep': '3 HYBRID-DEEP',
  orchestrated:  '4 ORCHESTRATED',
};

const MODE_TIPS: Record<OptimizationMode, string> = {
  vanilla:       'Raw Claude CLI — no optimization layers, direct passthrough',
  passive:       'Adds VIBE system markers for context — lightweight enhancement',
  'hybrid-deep': 'Adds CPEV verification loop + optional deep analysis mode',
  orchestrated:  'Full multi-task orchestration with parallel sessions and verification',
};

const MODE_COLORS: Record<OptimizationMode, string> = {
  vanilla:       'bg-surface0 text-subtext0 border-surface1',
  passive:       'bg-blue/10 text-blue border-blue/30',
  'hybrid-deep': 'bg-teal/10 text-teal border-teal/30',
  orchestrated:  'bg-mauve/10 text-mauve border-mauve/30',
};

const MODE_DOT_COLORS: Record<OptimizationMode, string> = {
  vanilla:       'bg-surface2',
  passive:       'bg-blue',
  'hybrid-deep': 'bg-teal',
  orchestrated:  'bg-mauve',
};

const CLASSIFY_MODELS = ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-6'];

// ─── Sub-components ───────────────────────────────────────────────────────────

const ToolCallCard: React.FC<{
  name: string;
  input: Record<string, unknown>;
  collapsed: boolean;
  onToggle: () => void;
}> = ({ name, input, collapsed, onToggle }) => (
  <div className="rounded border border-yellow/25 bg-yellow/5 text-[11px] font-mono overflow-hidden">
    <button
      onClick={onToggle}
      className="w-full flex items-center gap-1.5 px-2 py-1 bg-yellow/10 hover:bg-yellow/15 border-b border-yellow/20 transition-colors text-left"
    >
      <span className="text-[10px] font-bold text-yellow/90 uppercase tracking-widest">⟫ {name.replace(/_/g, ' ')}</span>
      <span className="ml-auto text-yellow/60">{collapsed ? '▶' : '▼'}</span>
    </button>
    {!collapsed && (
      <pre className="px-2 py-1.5 text-yellow/90 overflow-x-auto whitespace-pre-wrap break-all max-h-60 m-0 bg-transparent">
        {JSON.stringify(input, null, 2)}
      </pre>
    )}
  </div>
);

const ToolResultCard: React.FC<{
  content: string;
  isError: boolean;
  collapsed: boolean;
  onToggle: () => void;
}> = ({ content, isError, collapsed, onToggle }) => (
  <div className={`rounded border ${isError ? 'border-red/30 bg-red/5 text-red' : 'border-green/20 bg-green/5 text-green'} text-[10px] font-mono overflow-hidden`}>
    <button
      onClick={onToggle}
      className={`w-full flex items-center gap-1.5 px-2 py-0.5 transition-colors text-left ${isError ? 'hover:bg-red/10' : 'hover:bg-green/10'}`}
    >
      <span>{isError ? '✗ error' : '✓ result'}</span>
      <span className="ml-auto opacity-70">{collapsed ? '▶' : '▼'}</span>
    </button>
    {!collapsed && (
      <pre className={`px-2 py-1.5 overflow-x-auto whitespace-pre-wrap break-all max-h-48 border-t m-0 bg-transparent ${isError ? 'border-red/20 text-red/90' : 'border-green/20 text-green/90'}`}>
        {content}
      </pre>
    )}
  </div>
);

// ─── Settings drawer ──────────────────────────────────────────────────────────

interface ToolPresets { readOnly: string[]; writes: string[]; exec: string[]; all: string[]; }

const SettingsDrawer: React.FC<{
  onClose: () => void;
}> = ({ onClose }) => {
  const [cwd, setCwd] = useState('');
  const [model, setModel] = useState('');
  const [allowedTools, setAllowedTools] = useState<string[]>([]);
  const [skipPerms, setSkipPerms] = useState(false);
  const [presets, setPresets] = useState<ToolPresets | null>(null);
  const [saved, setSaved] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'scope' | 'claudemd' | 'hooks'>('scope');
  const { config: optConfig, setConfig: setOptConfig } = useClaudeCodeOptStore();

  useEffect(() => {
    (async () => {
      const [cfg, p] = await Promise.all([
        window.electronAPI.claudeCodeGetConfig(),
        window.electronAPI.claudeCodeToolPresets(),
      ]);
      setCwd(cfg.cwd ?? '');
      setModel(cfg.model ?? '');
      setAllowedTools(cfg.allowedTools ?? []);
      setSkipPerms(cfg.dangerouslySkipPermissions ?? false);
      setPresets(p);
    })();
  }, []);

  const toggleTool = (name: string) => {
    setAllowedTools(prev =>
      prev.includes(name) ? prev.filter(t => t !== name) : [...prev, name]
    );
  };

  const applyPreset = (names: string[]) => {
    setAllowedTools(prev => {
      const set = new Set(prev);
      names.forEach(n => set.add(n));
      return [...set];
    });
  };

  const save = async () => {
    await window.electronAPI.claudeCodeSetConfig({
      cwd,
      allowedTools,
      dangerouslySkipPermissions: optConfig.permissionMode === 'bypassPermissions',
      permissionMode: optConfig.permissionMode,
      model: model.trim() || undefined,
      sessionName: optConfig.sessionName || undefined,
    });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  const ToolToggle: React.FC<{ name: string }> = ({ name }) => (
    <button
      onClick={() => toggleTool(name)}
      className={`text-[10px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
        allowedTools.includes(name)
          ? `${toolBadgeClass(name)} bg-surface1`
          : 'border-surface2 text-overlay0 bg-surface0'
      }`}
    >
      {name}
    </button>
  );

  return (
    <div className="flex flex-col h-full bg-mantle border-l border-surface0 text-xs">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
        <div className="flex gap-0">
          {(['scope', 'claudemd', 'hooks'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setDrawerTab(tab)}
              className={`text-[10px] px-2 py-1 font-semibold transition-colors ${
                drawerTab === tab
                  ? 'text-mauve border-b-2 border-mauve'
                  : 'text-overlay0 hover:text-subtext0'
              }`}
            >
              {tab === 'scope' ? 'Scope' : tab === 'claudemd' ? 'CLAUDE.md' : 'Hooks'}
            </button>
          ))}
        </div>
        <button onClick={onClose} className="text-subtext0 hover:text-text px-1">✕</button>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {drawerTab === 'claudemd' && <ClaudeMdEditor />}
        {drawerTab === 'hooks' && <HooksEditor />}
        {drawerTab === 'scope' && <>
        {/* Optimization Mode */}
        <div>
          <label className="text-subtext0 block mb-2 font-semibold">Optimization Mode</label>
          <div className="grid grid-cols-2 gap-1">
            {(['vanilla', 'passive', 'hybrid-deep', 'orchestrated'] as OptimizationMode[]).map(m => (
              <button
                key={m}
                onClick={() => setOptConfig({ mode: m })}
                title={MODE_TIPS[m]}
                className={`px-2 py-1.5 rounded border text-[10px] font-bold transition-colors ${
                  optConfig.mode === m
                    ? MODE_COLORS[m] + ' opacity-100'
                    : 'bg-surface0 text-overlay0 border-surface1 hover:bg-surface1'
                }`}
              >
                {MODE_LABELS[m]}
              </button>
            ))}
          </div>
          <p className="text-overlay0 text-[9px] mt-1">Changes apply on next message send.</p>
        </div>

        {/* Global Toggles — visible at all modes; no-op (disabled) in Vanilla per AC2 */}
        {(() => {
          const isVanilla = optConfig.mode === 'vanilla';
          return (
          <div className={`space-y-2 ${isVanilla ? 'opacity-40 pointer-events-none' : ''}`}>
            <label className="text-subtext0 block font-semibold">
              Optimization Toggles
              {isVanilla && <span className="ml-2 text-overlay0 text-[9px] font-normal">(no-op in Vanilla)</span>}
            </label>

            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={optConfig.cpevEnabled}
                onChange={e => setOptConfig({ cpevEnabled: e.target.checked })}
                className="accent-teal" disabled={isVanilla} />
              <span className="text-text">CPEV Loop (Classify → Plan → Execute → Verify)</span>
            </label>

            {optConfig.cpevEnabled && !isVanilla && (
              <div className="ml-4 space-y-1">
                <div>
                  <label className="text-overlay0 block mb-0.5">Classify model</label>
                  <select
                    value={optConfig.cpevClassifyModel}
                    onChange={e => setOptConfig({ cpevClassifyModel: e.target.value })}
                    className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
                  >
                    {CLASSIFY_MODELS.map(m => <option key={m} value={m}>{m}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-overlay0 block mb-0.5">Verify model</label>
                  <select
                    value={optConfig.cpevVerifyModel}
                    onChange={e => setOptConfig({ cpevVerifyModel: e.target.value })}
                    className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
                  >
                    {CLASSIFY_MODELS.map(m => <option key={m} value={m}>{m}</option>)}
                  </select>
                </div>
              </div>
            )}

            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={optConfig.gstackEnabled}
                onChange={e => setOptConfig({ gstackEnabled: e.target.checked })}
                className="accent-teal" disabled={isVanilla} />
              <span className="text-text">gstack Prompt Structuring</span>
            </label>

            {optConfig.mode === 'hybrid-deep' && (
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={optConfig.deepModeEnabled}
                  onChange={e => setOptConfig({ deepModeEnabled: e.target.checked })}
                  className="accent-mauve" />
                <span className="text-mauve font-semibold">Deep Mode (auto-fire all suggestions)</span>
              </label>
            )}

            {optConfig.mode === 'orchestrated' && (
              <div>
                <label className="text-overlay0 block mb-0.5">Ralph max iterations</label>
                <select
                  value={optConfig.ralphMaxIterations}
                  onChange={e => setOptConfig({ ralphMaxIterations: Number(e.target.value) })}
                  className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
                >
                  {[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
            )}
          </div>
        );
        })()}

        {/* Working directory */}
        <div>
          <label className="text-subtext0 block mb-1">Working directory</label>
          <input
            value={cwd}
            onChange={e => setCwd(e.target.value)}
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
            placeholder="~/projects/..."
          />
        </div>

        {/* Model override */}
        <div>
          <label className="text-subtext0 block mb-1">Model override <span className="text-overlay0">(--model flag)</span></label>
          <input
            list="cc-model-list"
            value={model}
            onChange={e => setModel(e.target.value)}
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
            placeholder="Default (claude picks automatically)"
          />
          <datalist id="cc-model-list">
            <option value="claude-opus-4-6" />
            <option value="claude-sonnet-4-6" />
            <option value="claude-haiku-4-5-20251001" />
            <option value="claude-sonnet-4-5-20241022" />
          </datalist>
          <p className="text-overlay0 text-[9px] mt-0.5">Leave blank to use the claude CLI default.</p>
        </div>

        {/* Session name */}
        <div>
          <label className="text-subtext0 block mb-1">Session name <span className="text-overlay0">(--name flag)</span></label>
          <input
            value={optConfig.sessionName}
            onChange={e => setOptConfig({ sessionName: e.target.value })}
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve"
            placeholder="Optional display name for this session"
          />
        </div>

        {/* Tool presets */}
        {presets && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-subtext0">Allowed tools</span>
              <div className="flex gap-1">
                <button onClick={() => applyPreset(presets.readOnly)} className="text-[9px] px-1 py-0.5 bg-surface1 text-teal rounded hover:bg-surface2">+Read</button>
                <button onClick={() => applyPreset(presets.writes)}   className="text-[9px] px-1 py-0.5 bg-surface1 text-yellow rounded hover:bg-surface2">+Write</button>
                <button onClick={() => applyPreset(presets.exec)}     className="text-[9px] px-1 py-0.5 bg-surface1 text-red rounded hover:bg-surface2">+Exec</button>
                <button onClick={() => setAllowedTools([])}           className="text-[9px] px-1 py-0.5 bg-surface1 text-overlay0 rounded hover:bg-surface2">Clear</button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1">
              {presets.all.map(t => <ToolToggle key={t} name={t} />)}
            </div>
            <div className="text-overlay0 text-[9px]">
              <span className="text-teal">■</span> read-only&nbsp;
              <span className="text-yellow">■</span> writes&nbsp;
              <span className="text-red">■</span> exec
            </div>
          </div>
        )}

        {/* Permission Mode */}
        <div>
          <label className="text-subtext0 block mb-2 font-semibold">Permission Mode</label>
          <div className="space-y-1">
            {([
              { value: 'auto' as const, label: 'Auto', desc: 'LLM classifier predicts approvals — recommended', activeClass: 'border-green bg-surface1 text-green' },
              { value: 'acceptEdits' as const, label: 'Accept Edits', desc: 'Auto-approves file edits in working directory', activeClass: 'border-teal bg-surface1 text-teal' },
              { value: 'plan' as const, label: 'Plan', desc: 'Read-only — no writes or execution allowed', activeClass: 'border-blue bg-surface1 text-blue' },
              { value: 'default' as const, label: 'Default', desc: 'Asks permission for every action', activeClass: 'border-subtext0 bg-surface1 text-subtext0' },
              { value: 'bypassPermissions' as const, label: 'Bypass All', desc: 'Skip ALL permission checks — dangerous', activeClass: 'border-red bg-surface1 text-red' },
            ]).map(pm => (
              <button
                key={pm.value}
                onClick={() => {
                  setOptConfig({ permissionMode: pm.value });
                  if (pm.value === 'bypassPermissions') setSkipPerms(true);
                  else setSkipPerms(false);
                }}
                className={`w-full text-left px-2 py-1.5 rounded border text-[10px] transition-colors ${
                  optConfig.permissionMode === pm.value
                    ? pm.activeClass
                    : 'border-surface1 text-overlay0 bg-surface0 hover:bg-surface1'
                }`}
              >
                <span className="font-bold">{pm.label}</span>
                <span className="ml-1.5 text-overlay0 text-[9px]">{pm.desc}</span>
              </button>
            ))}
          </div>
        </div>
        </>}
      </div>
      {drawerTab === 'scope' && (
      <div className="p-3 border-t border-surface0">
        <button
          onClick={save}
          className={`w-full py-1 rounded text-xs font-semibold transition-colors ${saved ? 'bg-green text-base' : 'bg-mauve text-base hover:bg-lavender'}`}
        >
          {saved ? '✓ Saved' : 'Save'}
        </button>
        <p className="text-overlay0 text-[9px] mt-1 text-center">Changes apply to the next message</p>
      </div>
      )}
    </div>
  );
};

// ─── CLAUDE.md editor ────────────────────────────────────────────────────────

const ClaudeMdEditor: React.FC = () => {
  const [files, setFiles] = useState<Array<{
    path: string; content: string; exists: boolean; charCount: number;
  }>>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [edited, setEdited] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    window.electronAPI.claudeCodeReadClaudeMd().then(results => {
      setFiles(results);
      if (results.length > 0) setEdited(results[0].content);
    });
  }, []);

  const switchFile = (idx: number) => {
    setActiveIdx(idx);
    setEdited(files[idx]?.content ?? '');
    setDirty(false);
  };

  const save = async () => {
    const file = files[activeIdx];
    if (!file) return;
    setSaving(true);
    const result = await window.electronAPI.claudeCodeWriteClaudeMd({
      path: file.path,
      content: edited,
    });
    if (result.success) {
      const updated = [...files];
      updated[activeIdx] = { ...file, content: edited, exists: true, charCount: edited.length };
      setFiles(updated);
      setDirty(false);
    }
    setSaving(false);
  };

  const charLimit = 40000;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <label className="text-subtext0 font-semibold">CLAUDE.md</label>
        <span className={`text-[9px] font-mono ${edited.length > charLimit * 0.9 ? 'text-red' : 'text-overlay0'}`}>
          {edited.length.toLocaleString()} / {charLimit.toLocaleString()} chars
        </span>
      </div>

      <div className="flex gap-1">
        {files.map((f, i) => (
          <button
            key={f.path}
            onClick={() => switchFile(i)}
            className={`text-[9px] px-2 py-0.5 rounded border transition-colors ${
              i === activeIdx
                ? 'border-mauve text-mauve bg-surface1'
                : 'border-surface1 text-overlay0 bg-surface0 hover:bg-surface1'
            }`}
          >
            {f.path.includes('.claude/') ? 'Global' : 'Project'}
            {!f.exists && ' (new)'}
          </button>
        ))}
      </div>

      <p className="text-[9px] text-overlay0 font-mono truncate" title={files[activeIdx]?.path}>{files[activeIdx]?.path}</p>

      <textarea
        value={edited}
        onChange={e => { setEdited(e.target.value); setDirty(true); }}
        className="w-full h-48 bg-surface0 border border-surface1 rounded px-2 py-1.5 text-[10px] text-text font-mono outline-none resize-y focus:border-mauve"
        placeholder={'# CLAUDE.md\n\nDescribe your project, coding standards, and preferences here...'}
        spellCheck={false}
      />

      <button
        onClick={save}
        disabled={!dirty || saving}
        className={`w-full py-1 rounded text-xs font-semibold transition-colors ${
          saving ? 'bg-green text-base' : dirty ? 'bg-mauve text-base hover:bg-lavender' : 'bg-surface1 text-overlay0'
        }`}
      >
        {saving ? 'Saved' : dirty ? 'Save CLAUDE.md' : 'No changes'}
      </button>

      <p className="text-[9px] text-overlay0">
        Loaded into every Claude Code turn. Use it for coding standards, architecture, and preferences.
      </p>
    </div>
  );
};

// ─── Hooks editor ────────────────────────────────────────────────────────────

const HOOK_EVENTS = [
  { key: 'PreToolUse', desc: 'Before a tool runs — can block it' },
  { key: 'PostToolUse', desc: 'After a tool completes' },
  { key: 'UserPromptSubmit', desc: 'When user sends a message' },
  { key: 'SessionStart', desc: 'When a session begins' },
  { key: 'SessionEnd', desc: 'When a session ends' },
] as const;

const HooksEditor: React.FC = () => {
  const [hooks, setHooks] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [parseError, setParseError] = useState('');

  useEffect(() => {
    window.electronAPI.claudeCodeReadHooksConfig().then(result => {
      setHooks(result.hooks);
      setRawJson(JSON.stringify(result.hooks, null, 2));
    });
  }, []);

  const handleEdit = (val: string) => {
    setRawJson(val);
    setDirty(true);
    try {
      JSON.parse(val);
      setParseError('');
    } catch (e) {
      setParseError(e instanceof Error ? e.message : 'Invalid JSON');
    }
  };

  const save = async () => {
    if (parseError) return;
    setSaving(true);
    try {
      const parsed = JSON.parse(rawJson);
      await window.electronAPI.claudeCodeWriteHooksConfig(parsed);
      setHooks(parsed);
      setDirty(false);
    } catch (_e: unknown) { /* parseError guard prevents reaching here with invalid JSON */ }
    setSaving(false);
  };

  const activeEvents = Object.keys(hooks);

  return (
    <div className="space-y-2">
      <label className="text-subtext0 font-semibold block">Hooks</label>
      <p className="text-[9px] text-overlay0">
        Shell commands that run on Claude Code lifecycle events. Edits ~/.claude/settings.json directly.
      </p>

      <div className="flex flex-wrap gap-1">
        {HOOK_EVENTS.map(h => (
          <span
            key={h.key}
            title={h.desc}
            className={`text-[9px] px-1.5 py-0.5 rounded border ${
              activeEvents.includes(h.key)
                ? 'border-green text-green bg-green/5'
                : 'border-surface1 text-overlay0'
            }`}
          >
            {h.key}
          </span>
        ))}
      </div>

      <textarea
        value={rawJson}
        onChange={e => handleEdit(e.target.value)}
        className={`w-full h-40 bg-surface0 border rounded px-2 py-1.5 text-[10px] text-text font-mono outline-none resize-y ${
          parseError ? 'border-red' : 'border-surface1 focus:border-mauve'
        }`}
        spellCheck={false}
      />
      {parseError && (
        <p className="text-[9px] text-red">{parseError}</p>
      )}

      <button
        onClick={save}
        disabled={!dirty || !!parseError || saving}
        className={`w-full py-1 rounded text-xs font-semibold transition-colors ${
          saving ? 'bg-green text-base' : dirty && !parseError ? 'bg-mauve text-base hover:bg-lavender' : 'bg-surface1 text-overlay0'
        }`}
      >
        {saving ? 'Saved' : dirty ? 'Save Hooks' : 'No changes'}
      </button>
    </div>
  );
};

// ─── Suggestion chips panel ───────────────────────────────────────────────────

const SuggestionChipsPanel: React.FC<{
  chips: SuggestionChip[];
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
  onFire: (tool: string) => void;
}> = ({ chips, onDismiss, onDismissAll, onFire }) => {
  const [countdowns, setCountdowns] = useState<Record<string, number>>({});
  const firedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const hasAutoFire = chips.some((c) => Boolean(c.autoFireAt));
    if (!hasAutoFire) {
      setCountdowns((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const interval = setInterval(() => {
      const now = Date.now();
      const updated: Record<string, number> = {};
      const toFire: string[] = [];
      chips.forEach((c: SuggestionChip) => {
        if (c.autoFireAt) {
          const remaining = Math.max(0, c.autoFireAt - now);
          updated[c.id] = remaining;
          if (remaining === 0 && !firedIdsRef.current.has(c.id)) {
            firedIdsRef.current.add(c.id);
            toFire.push(c.tool);
          }
        }
      });
      setCountdowns(updated);
      for (const tool of toFire) onFire(tool);
    }, 500);
    return () => clearInterval(interval);
  }, [chips, onFire]);

  if (chips.length === 0) return null;

  return (
    <div className="border-t border-surface0 bg-surface0/50 px-3 py-2">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[9px] text-subtext0 font-semibold uppercase tracking-wider">Vibe suggests</span>
        <button onClick={onDismissAll} className="text-[9px] text-overlay0 hover:text-text">✕ dismiss all</button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {chips.map((chip: SuggestionChip) => {
          const countdown = countdowns[chip.id];
          const hasCountdown = chip.autoFireAt !== undefined && countdown !== undefined && countdown > 0;
          return (
            <div key={chip.id} className="flex items-center gap-1 bg-surface1 border border-surface2 rounded px-1.5 py-0.5">
              <button
                onClick={() => onFire(chip.tool)}
                className="text-[10px] text-teal hover:text-green font-mono"
                title={chip.reason}
              >
                ▶ {chip.tool}
              </button>
              {hasCountdown && (
                <span className="text-[9px] text-overlay0">
                  {Math.ceil(countdown / 1000)}s
                </span>
              )}
              <button onClick={() => onDismiss(chip.id)} className="text-[9px] text-overlay0 hover:text-red ml-0.5">✕</button>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ─── Session browser ─────────────────────────────────────────────────────────

const SessionBrowser: React.FC<{
  onResume: (id: string, fork: boolean) => void;
  onClose: () => void;
}> = ({ onResume, onClose }) => {
  const [sessions, setSessions] = useState<Array<{
    id: string; name: string; preview: string; modifiedAt: number; sizeBytes: number;
  }>>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    window.electronAPI.claudeCodeListSessions().then(s => {
      setSessions(s);
      setLoading(false);
    });
  }, []);

  const formatTime = (ms: number) => {
    const diffH = (Date.now() - ms) / 3600000;
    if (diffH < 1) return `${Math.max(1, Math.round(diffH * 60))}m ago`;
    if (diffH < 24) return `${Math.round(diffH)}h ago`;
    return new Date(ms).toLocaleDateString();
  };

  return (
    <div className="absolute top-8 left-0 z-50 w-80 max-h-64 overflow-y-auto bg-mantle border border-surface1 rounded shadow-lg">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-surface0">
        <span className="text-[10px] font-semibold text-subtext0 uppercase tracking-wider">Recent Sessions</span>
        <button onClick={onClose} className="text-[9px] text-overlay0 hover:text-text">✕</button>
      </div>
      {loading ? (
        <p className="text-[10px] text-overlay0 px-3 py-3 text-center">Loading...</p>
      ) : sessions.length === 0 ? (
        <p className="text-[10px] text-overlay0 px-3 py-3 text-center">No sessions found for this project.</p>
      ) : (
        sessions.map(s => (
          <div key={s.id} className="flex items-center gap-2 px-3 py-1.5 border-b border-surface0/50 hover:bg-surface0 group">
            <div className="flex-1 min-w-0">
              <div className="text-[10px] text-text font-mono truncate">
                {s.name || s.id.slice(0, 12)}
              </div>
              <div className="text-[9px] text-overlay0 truncate">{s.preview || 'No preview'}</div>
            </div>
            <span className="text-[9px] text-overlay0 flex-shrink-0">{formatTime(s.modifiedAt)}</span>
            <button
              onClick={() => onResume(s.id, false)}
              className="text-[9px] px-1.5 py-0.5 bg-teal/10 text-teal border border-teal/30 rounded opacity-0 group-hover:opacity-100 transition-opacity"
              title="Resume this session"
            >
              Resume
            </button>
            <button
              onClick={() => onResume(s.id, true)}
              className="text-[9px] px-1.5 py-0.5 bg-blue/10 text-blue border border-blue/30 rounded opacity-0 group-hover:opacity-100 transition-opacity"
              title="Fork this session (new branch)"
            >
              Fork
            </button>
          </div>
        ))
      )}
    </div>
  );
};

// ─── Task queue panel (Orchestrated mode) ─────────────────────────────────────

const TaskQueuePanel: React.FC<{
  tasks: TaskQueueItem[];
  taskInput: string;
  setTaskInput: (v: string) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
  onStart: () => void;
  onAbort: () => void;
  running: boolean;
}> = ({ tasks, taskInput, setTaskInput, onAdd, onRemove, onStart, onAbort, running }) => {
  const done  = tasks.filter(t => t.status === 'done').length;
  const total = tasks.length;
  const pct   = total > 0 ? Math.round((done / total) * 100) : 0;

  const statusColor = (s: TaskQueueItem['status']) => ({
    pending:  'text-subtext0',
    running:  'text-yellow animate-pulse',
    done:     'text-green',
    failed:   'text-red',
  }[s]);

  const phaseLabel = (t: TaskQueueItem) => {
    if (t.status !== 'running') return t.status;
    return t.phase ? `${t.phase}…` : 'running…';
  };

  return (
    <div className="flex flex-col border-t border-surface0">
      <div className="flex items-center justify-between px-3 py-1.5 bg-surface0/50">
        <span className="text-[9px] font-semibold text-subtext0 uppercase tracking-wider">Task Queue</span>
        <div className="flex gap-1">
          {running
            ? <button onClick={onAbort} className="text-[9px] px-2 py-0.5 bg-red/10 text-red border border-red/30 rounded font-bold">■ Abort</button>
            : <button onClick={onStart} disabled={tasks.filter(t => t.status === 'pending').length === 0} className="text-[9px] px-2 py-0.5 bg-mauve/10 text-mauve border border-mauve/30 rounded font-bold disabled:opacity-40">▶ Run All</button>
          }
        </div>
      </div>

      <div className="max-h-32 overflow-y-auto">
        {tasks.map((t, i) => (
          <div key={t.id} className="flex items-center gap-2 px-3 py-1 border-b border-surface0/50 text-[10px]">
            <span className="text-overlay0 w-4 text-right">{i + 1}.</span>
            <span className={`w-2 h-2 rounded-full flex-shrink-0 ${t.status === 'running' ? 'bg-yellow animate-pulse' : t.status === 'done' ? 'bg-green' : t.status === 'failed' ? 'bg-red' : 'bg-surface2'}`} />
            <span className="text-text flex-1 truncate">{t.text}</span>
            <span className={`text-[9px] ${statusColor(t.status)} w-20 text-right`}>{phaseLabel(t)}</span>
            {t.status === 'pending' && (
              <button onClick={() => onRemove(t.id)} className="text-overlay0 hover:text-red text-[9px]">✕</button>
            )}
          </div>
        ))}
        {tasks.length === 0 && (
          <p className="text-overlay0 text-[10px] px-3 py-2 text-center">No tasks queued.</p>
        )}
      </div>

      {total > 0 && (
        <div className="px-3 py-1 flex items-center gap-2">
          <div className="flex-1 h-1 bg-surface1 rounded-full overflow-hidden">
            <div className="h-full bg-mauve transition-all" style={{ width: `${pct}%` }} />
          </div>
          <span className="text-[9px] text-subtext0">{done}/{total}</span>
        </div>
      )}

      <div className="flex gap-1 px-3 py-1.5 border-t border-surface0">
        <input
          value={taskInput}
          onChange={e => setTaskInput(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), onAdd())}
          placeholder="Add task…"
          className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-1 text-[10px] text-text outline-none focus:border-mauve"
        />
        <button
          onClick={onAdd}
          disabled={!taskInput.trim()}
          className="px-2 py-1 bg-mauve/10 text-mauve border border-mauve/30 rounded text-[10px] font-bold disabled:opacity-40 hover:bg-mauve/20"
        >
          + Queue
        </button>
      </div>
    </div>
  );
};

// ─── Main panel ───────────────────────────────────────────────────────────────

export const ClaudeCodePanel: React.FC = () => {
  const [entries, setEntries]           = useState<DisplayEntry[]>([]);
  const [input, setInput]               = useState('');
  const [isRunning, setIsRunning]       = useState(false);
  const [sessionId, setSessionId]       = useState<string | null>(null);
  const [collapsed, setCollapsed]       = useState<Set<string>>(new Set());
  const [showSettings, setShowSettings] = useState(false);
  const [claudeAvailable, setClaudeAvailable] = useState<boolean | null>(null);
  const [taskInput, setTaskInput]       = useState('');
  const [showSessionBrowser, setShowSessionBrowser] = useState(false);
  const [turnCount, setTurnCount]   = useState(0);
  const [totalCost, setTotalCost]   = useState(0);
  // What the CLI will answer with: a Claude account (subscription) or an API key.
  const [auth, setAuth] = useState<ClaudeCodeAuthStatus | null>(null);
  const [authChoice, setAuthChoice] = useState<'inherit' | 'subscription'>('inherit');
  const refreshAuth = useCallback(() => {
    window.electronAPI.claudeCodeAuthStatus().then(setAuth).catch(() => setAuth(null));
  }, []);
  const toggleAuth = useCallback(async () => {
    const next = authChoice === 'subscription' ? 'inherit' : 'subscription';
    setAuthChoice(next);
    await window.electronAPI.claudeCodeSetConfig({ auth: next });
    refreshAuth();
  }, [authChoice, refreshAuth]);

  const {
    config: optConfig,
    chips, addChip, dismissChip, dismissAllChips,
    taskQueue, addTask, removeTask, orchRunning, setOrchRunning,
    applyOrchProgress,
  } = useClaudeCodeOptStore();

  const bottomRef     = useRef<HTMLDivElement>(null);
  const inputRef      = useRef<HTMLTextAreaElement>(null);
  const unsubsRef     = useRef<Array<() => void>>([]);

  // ── Auto-scroll ────────────────────────────────────────────────────────────
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries]);

  // ── Check if claude CLI is available ──────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const result = await window.electronAPI.execute('claude --version 2>&1');
        setClaudeAvailable(result.success !== false);
      } catch (_e: unknown) {
        setClaudeAvailable(false);
      }
    })();
  }, []);

  // ── Wire IPC events ────────────────────────────────────────────────────────
  useEffect(() => {
    const unsubs = unsubsRef.current;

    // Parse and append stream events to display list
    const onEvent = (raw: Record<string, unknown>) => {
      const ev = raw as CCStreamEvent;
      const appended: DisplayEntry[] = [];

      if (ev.type === 'system') {
        const se = ev as CCSystemEvent;
        if (se.subtype === 'init') {
          setSessionId(se.session_id);
          appended.push({ kind: 'session_init', sessionId: se.session_id, id: nextId() });
        }
      } else if (ev.type === 'assistant') {
        const ae = ev as CCAssistantEvent;
        for (const block of ae.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            appended.push({ kind: 'text', text: block.text, id: nextId() });
          } else if (block.type === 'tool_use') {
            appended.push({ kind: 'tool_use', toolId: block.id, name: block.name, input: block.input, id: nextId() });
          }
        }
      } else if (ev.type === 'tool_result') {
        const tr = ev as CCToolResultEvent;
        appended.push({ kind: 'tool_result', toolId: tr.tool_use_id, content: tr.content ?? '', isError: tr.is_error, id: nextId() });
      } else if (ev.type === 'result') {
        const re = ev as CCResultEvent;
        if (re.num_turns) setTurnCount(re.num_turns);
        if (re.total_cost_usd) setTotalCost(re.total_cost_usd);
        appended.push({ kind: 'result', text: re.result ?? '', cost: re.total_cost_usd, turns: re.num_turns, isError: re.is_error, id: nextId() });
      }

      if (appended.length > 0) {
        setEntries((prev) => [...prev, ...appended]);
      }
    };

    const onStatus = (s: Record<string, unknown>) => {
      setIsRunning(Boolean(s.running));
    };

    const onError = (e: { message: string }) => {
      setEntries(prev => [...prev, { kind: 'error', text: e.message, id: nextId() }]);
      setIsRunning(false);
    };

    const onSessionCleared = () => {
      setEntries([]);
      setSessionId(null);
      setTurnCount(0);
      setTotalCost(0);
    };

    const u1 = window.electronAPI.onClaudeCodeEvent(onEvent);
    const u2 = window.electronAPI.onClaudeCodeStatus(onStatus);
    const u3 = window.electronAPI.onClaudeCodeError(onError);
    const u4 = window.electronAPI.onClaudeCodeSessionCleared(onSessionCleared);

    // Optimization: chip events from VIBE markers
    const u5 = window.electronAPI.onClaudeCodeOptChips((markers) => {
      const currentOpt = useClaudeCodeOptStore.getState().config;
      const isDeep = currentOpt.mode === 'orchestrated' || (currentOpt.mode === 'hybrid-deep' && currentOpt.deepModeEnabled);
      markers.forEach(m => {
        if (m.type === 'suggest') {
          const delayMs = 5000;
          const autoFireAt = isDeep ? Date.now() + delayMs : undefined;
          addChip({ tool: m.tool, reason: m.reason, autoFireAt, autoFireDelayMs: delayMs });
        }
      });
    });

    const u6 = window.electronAPI.onClaudeCodeOptVerifyResult((result) => {
      if (!result.pass) {
        addChip({ tool: 'ralph-loop', reason: `Verify failed: ${result.reason}`, autoFireDelayMs: 5000 });
      }
    });

    const u7 = window.electronAPI.onClaudeCodeOrchProgress((p) => {
      applyOrchProgress({
        taskId: p.taskId,
        phase: p.phase as TaskQueueItem['phase'],
        status: p.status as TaskQueueItem['status'],
        sessionId: p.sessionId,
      });
    });

    const u8 = window.electronAPI.onClaudeCodeOrchRunning((r) => {
      setOrchRunning(r);
    });

    unsubs.push(u1, u2, u3, u4, u5, u6, u7, u8);

    // Sync initial status
    window.electronAPI.claudeCodeStatus().then((s: { running: boolean; sessionId: string | null }) => {
      setIsRunning(s.running);
      setSessionId(s.sessionId);
    });
    window.electronAPI.claudeCodeGetConfig().then((cfg) => {
      if (cfg.auth === 'subscription' || cfg.auth === 'inherit') setAuthChoice(cfg.auth);
    }).catch(() => { /* the defaults stand */ });
    refreshAuth();

    return () => { unsubs.forEach(u => u()); unsubsRef.current = []; };
  }, []);

  // ── Actions ────────────────────────────────────────────────────────────────

  const send = useCallback(async () => {
    const msg = input.trim();
    if (!msg || isRunning) return;
    setInput('');
    setEntries(prev => [...prev, { kind: 'user', text: msg, id: nextId() }]);
    dismissAllChips();

    if (optConfig.mode === 'vanilla') {
      const result = await window.electronAPI.claudeCodeSend(msg);
      if (result && !result.success) {
        setEntries(prev => [...prev, { kind: 'error', text: result.error ?? 'Unknown error', id: nextId() }]);
      }
      return;
    }

    const cfg = await window.electronAPI.claudeCodeGetConfig();
    const isResume = Boolean(sessionId);

    const result = await window.electronAPI.claudeCodeSendOptimized({
      message: msg,
      mode: optConfig.mode,
      gstackEnabled: optConfig.gstackEnabled,
      cpevEnabled: optConfig.cpevEnabled,
      cpevClassifyModel: optConfig.cpevClassifyModel,
      cpevVerifyModel: optConfig.cpevVerifyModel,
      allowedTools: (cfg as { allowedTools?: string[] }).allowedTools ?? [],
      isResume,
    });

    if (result && !result.success) {
      setEntries(prev => [...prev, { kind: 'error', text: result.error ?? 'Unknown error', id: nextId() }]);
    }
  }, [input, isRunning, optConfig, sessionId, dismissAllChips]);

  const abort = useCallback(() => {
    window.electronAPI.claudeCodeAbort();
  }, []);

  const fireChip = useCallback(async (tool: string) => {
    dismissAllChips();
    const cfg = await window.electronAPI.claudeCodeGetConfig();
    const result = await window.electronAPI.claudeCodeSendOptimized({
      message: `/${tool}`,
      mode: optConfig.mode,
      gstackEnabled: false,
      cpevEnabled: false,
      cpevClassifyModel: optConfig.cpevClassifyModel,
      cpevVerifyModel: optConfig.cpevVerifyModel,
      allowedTools: (cfg as { allowedTools?: string[] }).allowedTools ?? [],
      isResume: true,
    });
    if (result && !result.success) {
      setEntries(prev => [...prev, { kind: 'error', text: result.error ?? 'Unknown error', id: nextId() }]);
    }
  }, [optConfig, dismissAllChips]);

  const startOrchestration = useCallback(async () => {
    const pending = taskQueue.filter(t => t.status === 'pending');
    if (pending.length === 0 || orchRunning) return;
    const cfg = await window.electronAPI.claudeCodeGetConfig();
    await window.electronAPI.claudeCodeOrchestrate({
      tasks: pending.map(t => ({ id: t.id, text: t.text })),
      cpevClassifyModel: optConfig.cpevClassifyModel,
      cpevVerifyModel: optConfig.cpevVerifyModel,
      ralphMaxIterations: optConfig.ralphMaxIterations,
      taskSessionMode: optConfig.taskSessionMode,
      gstackEnabled: optConfig.gstackEnabled,
      allowedTools: (cfg as { allowedTools?: string[] }).allowedTools ?? [],
    });
  }, [taskQueue, orchRunning, optConfig]);

  const abortOrchestration = useCallback(() => {
    void window.electronAPI.claudeCodeOrchestrateAbort();
  }, []);

  const newSession = useCallback(() => {
    window.electronAPI.claudeCodeNewSession();
  }, []);

  const resumeSession = useCallback(async (id: string, fork: boolean) => {
    const result = await window.electronAPI.claudeCodeResumeSession(id, fork);
    if (result.success) {
      setSessionId(id);
      setShowSessionBrowser(false);
      setEntries(prev => [...prev, {
        kind: 'session_init' as const,
        sessionId: id,
        id: nextId(),
      }]);
    }
  }, []);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsed(prev => {
      const s = new Set(prev);
      s.has(id) ? s.delete(id) : s.add(id);
      return s;
    });
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  if (claudeAvailable === false) {
    return (
      <div className="h-full flex items-center justify-center p-6 text-center">
        <div className="space-y-3 max-w-sm">
          <div className="text-4xl">🔴</div>
          <p className="text-text font-semibold">Claude CLI not found</p>
          <p className="text-subtext0 text-xs">Install Claude Code first:</p>
          <pre className="bg-surface0 rounded px-3 py-2 text-xs font-mono text-teal">npm install -g @anthropic-ai/claude-code</pre>
          <p className="text-overlay0 text-xs">Then restart Vibe.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex">
      {/* Main column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Toolbar */}
        <div className="flex items-center gap-2 px-2 py-1 border-b border-surface0 bg-mantle flex-shrink-0">
          {/* Session badge — clickable to open browser */}
          <div className="relative">
            <button
              onClick={() => setShowSessionBrowser(s => !s)}
              className="flex items-center gap-1 text-[10px] text-subtext0 min-w-0 hover:text-text transition-colors"
              title="Browse sessions"
            >
              <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${isRunning ? 'bg-green animate-pulse' : sessionId ? 'bg-yellow' : 'bg-overlay0'}`} />
              {sessionId
                ? <span className="truncate font-mono">{sessionId.slice(0, 8)}…</span>
                : <span>No session</span>
              }
            </button>
            {showSessionBrowser && (
              <SessionBrowser
                onResume={resumeSession}
                onClose={() => setShowSessionBrowser(false)}
              />
            )}
          </div>
          <div className="flex-1" />
          {/* Mode pill */}
          {optConfig.mode !== 'vanilla' && (
            <button
              onClick={() => setShowSettings(true)}
              className={`flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[9px] font-bold ${MODE_COLORS[optConfig.mode]}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${MODE_DOT_COLORS[optConfig.mode]} ${
                optConfig.mode === 'hybrid-deep' && optConfig.deepModeEnabled ? 'animate-pulse' : ''
              }`} />
              {optConfig.mode === 'hybrid-deep' && optConfig.deepModeEnabled ? 'HYBRID-DEEP · DEEP' :
               optConfig.mode === 'orchestrated' ? 'ORCH' : MODE_LABELS[optConfig.mode].replace(/^\d+ /, '')}
            </button>
          )}
          {/* Who answers and who pays. Click to switch between the environment's API key and the signed-in Claude account. */}
          {auth && (
            <button
              onClick={() => { void toggleAuth(); }}
              disabled={isRunning}
              title={`${auth.summary}\n\nNow: ${authChoice === 'subscription' ? 'API keys in the environment are ignored, so the signed-in Claude account is used.' : 'The CLI uses an API key from the environment if there is one, otherwise the signed-in account.'} Click to switch.`}
              className={`px-1.5 py-0.5 rounded-full border text-[9px] font-bold ${
                !auth.installed || !auth.loggedIn ? 'border-red/40 text-red bg-red/10'
                  : auth.method === 'api_key' || auth.apiKeySource ? 'border-yellow/40 text-yellow bg-yellow/10'
                    : 'border-green/40 text-green bg-green/10'
              }`}
            >
              {!auth.installed ? 'CLI NOT FOUND' : !auth.loggedIn ? 'NOT SIGNED IN' : auth.method === 'api_key' || auth.apiKeySource ? 'API KEY' : 'CLAUDE ACCOUNT'}
            </button>
          )}
          {sessionId && (turnCount > 0 || totalCost > 0) && (
            <span className="text-[9px] text-overlay0 font-mono">
              {turnCount > 0 && `${turnCount}t`}
              {turnCount > 0 && totalCost > 0 && ' · '}
              {totalCost > 0 && `$${totalCost.toFixed(3)}`}
            </span>
          )}
          <button
            onClick={() => {
              if (isRunning || !sessionId) return;
              setEntries(prev => [...prev, { kind: 'user', text: '/compact', id: nextId() }]);
              if (optConfig.mode === 'vanilla') {
                window.electronAPI.claudeCodeSend('/compact');
              } else {
                window.electronAPI.claudeCodeSendOptimized({
                  message: '/compact',
                  mode: optConfig.mode,
                  gstackEnabled: false,
                  cpevEnabled: false,
                  cpevClassifyModel: optConfig.cpevClassifyModel,
                  cpevVerifyModel: optConfig.cpevVerifyModel,
                  allowedTools: [],
                  isResume: true,
                });
              }
            }}
            disabled={isRunning || !sessionId}
            title="Compact context — summarize conversation to free up tokens"
            className="text-[10px] px-2 py-0.5 rounded bg-surface1 text-subtext0 hover:bg-surface2 disabled:opacity-40 transition-colors"
          >
            Compact
          </button>
          <button
            onClick={newSession}
            disabled={isRunning}
            className="text-[10px] px-2 py-0.5 rounded bg-surface1 text-subtext0 hover:bg-surface2 disabled:opacity-40 transition-colors"
          >
            New session
          </button>
          <button
            onClick={() => setShowSettings(s => !s)}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${showSettings ? 'bg-mauve text-base' : 'bg-surface1 text-subtext0 hover:bg-surface2'}`}
          >
            ⚙ Scope
          </button>
        </div>

        {/* Message feed */}
        <div className="flex-1 overflow-y-auto px-2 py-2 space-y-1.5 min-h-0">
          {entries.length === 0 && !isRunning && (
            <div className="flex flex-col items-center justify-center h-full text-center text-subtext0 gap-3 py-8">
              <VibeIcon size={32} glow />
              <p className="text-sm font-semibold text-text">Claude Code — Direct</p>
              <p className="text-xs max-w-xs">Full access to the official Claude Code CLI. Configure allowed tools in <strong>⚙ Scope</strong> before sending.</p>
              <div className="text-[10px] space-y-1 text-overlay0">
                <p><span className="text-teal">■</span> Read-only tools auto-approved</p>
                <p><span className="text-yellow">■</span> Write tools — configure in scope</p>
                <p><span className="text-red">■</span> Exec tools — configure in scope</p>
              </div>
            </div>
          )}

          {entries.map(entry => {
            switch (entry.kind) {
              case 'user':
                return (
                  <div key={entry.id} className="flex justify-end">
                    <div className="bg-mauve text-base rounded-lg px-3 py-1.5 max-w-[80%] text-xs whitespace-pre-wrap">
                      {entry.text}
                    </div>
                  </div>
                );

              case 'text':
                return (
                  <div key={entry.id} className="text-xs text-text">
                    <MarkdownMessage content={entry.text} />
                  </div>
                );

              case 'tool_use':
                return (
                  <ToolCallCard
                    key={entry.id}
                    name={entry.name}
                    input={entry.input}
                    collapsed={!collapsed.has(entry.id)}
                    onToggle={() => toggleCollapse(entry.id)}
                  />
                );

              case 'tool_result':
                return (
                  <ToolResultCard
                    key={entry.id}
                    content={entry.content}
                    isError={entry.isError}
                    collapsed={!collapsed.has(entry.id)}
                    onToggle={() => toggleCollapse(entry.id)}
                  />
                );

              case 'result':
                return (
                  <div key={entry.id} className={`rounded border px-2 py-1.5 text-[10px] ${entry.isError ? 'border-red text-red bg-surface0' : 'border-green text-green bg-surface0'}`}>
                    <div className="font-semibold mb-0.5">{entry.isError ? '✗ Error' : '✓ Done'}</div>
                    {entry.text && <p className="text-subtext0 whitespace-pre-wrap">{entry.text}</p>}
                    <div className="flex gap-3 mt-1 text-overlay0">
                      {entry.turns !== undefined && <span>{entry.turns} turn{entry.turns !== 1 ? 's' : ''}</span>}
                      {entry.cost !== undefined && <span>${entry.cost.toFixed(4)}</span>}
                    </div>
                  </div>
                );

              case 'session_init':
                return (
                  <div key={entry.id} className="text-[9px] text-overlay0 font-mono text-center py-0.5">
                    session {entry.sessionId.slice(0, 16)}…
                  </div>
                );

              case 'error':
                return (
                  <div key={entry.id} className="rounded border border-red bg-surface0 px-2 py-1 text-[10px] text-red">
                    ⚠ {entry.text}
                  </div>
                );

              default:
                return null;
            }
          })}

          {isRunning && (
            <div className="flex items-center gap-1.5 text-[10px] text-subtext0 py-1">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-green animate-pulse" />
              Claude is working…
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <SuggestionChipsPanel
          chips={chips}
          onDismiss={dismissChip}
          onDismissAll={dismissAllChips}
          onFire={fireChip}
        />

        {/* Input area */}
        {optConfig.mode === 'orchestrated' ? (
          <TaskQueuePanel
            tasks={taskQueue}
            taskInput={taskInput}
            setTaskInput={setTaskInput}
            onAdd={() => { const t = taskInput.trim(); if (t) { addTask(t); setTaskInput(''); } }}
            onRemove={removeTask}
            onStart={startOrchestration}
            onAbort={abortOrchestration}
            running={orchRunning}
          />
        ) : (
          <div className="border-t border-surface0 bg-mantle px-2 py-2 flex-shrink-0">
            <div className="flex gap-1.5 items-end">
              <textarea
                ref={inputRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={isRunning}
                rows={2}
                placeholder={isRunning ? 'Claude is working…' : 'Message Claude… (Enter to send, Shift+Enter for newline)'}
                className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-1.5 text-xs text-text outline-none resize-none focus:border-mauve disabled:opacity-50 disabled:cursor-not-allowed placeholder-overlay0"
              />
              {isRunning ? (
                <button
                  onClick={abort}
                  className="px-2 py-1.5 rounded bg-red text-base text-xs font-semibold hover:bg-maroon transition-colors flex-shrink-0"
                >
                  ■ Stop
                </button>
              ) : (
                <button
                  onClick={() => void send()}
                  disabled={!input.trim()}
                  className="px-2 py-1.5 rounded bg-mauve text-base text-xs font-semibold hover:bg-lavender disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex-shrink-0"
                >
                  Send
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Settings drawer */}
      {showSettings && (
        <div className="w-64 flex-shrink-0 border-l border-surface0">
          <SettingsDrawer onClose={() => setShowSettings(false)} />
        </div>
      )}
    </div>
  );
};

export default ClaudeCodePanel;
