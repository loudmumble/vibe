import React, { useEffect, useState, useCallback, Suspense, lazy, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useEditorStore } from './stores/editorStore';
import { useAIStore, AIProvider } from './stores/aiStore';
import { useGameStore } from './stores/gameStore';
import { useTargetStore } from './stores/targetStore';
import { crashReporter } from './utils/crashReporter';

import Sidebar from './components/Sidebar/Sidebar';
import TabBar from './components/Editor/TabBar';
import { QuickOpen } from './components/Editor/QuickOpen';
import { GamificationOverlay, StatusBar } from './components/Gamification/GamificationOverlay';
import { ErrorBoundary } from './components/ErrorBoundary';
import CommandPalette from './components/CommandPalette/CommandPalette';
import KeyboardShortcutsModal from './components/KeyboardShortcutsModal';
import SessionSwitcher from './components/SessionSwitcher';
import { VibeIcon } from './components/VibeIcon';
import { PanelIcon } from './components/PanelIcons';
import { APP_VERSION } from './version';

import { useKeybindings } from './hooks/useKeybindings';
import { ToastProvider } from './components/Toast/ToastProvider';
import OrchestratorBackground from './components/OrchestratorBackground';
import MuxBackground from './components/MuxBackground';
import BottomPanelComponent from './components/BottomPanel';
import { useOrchestratorStore, selectIsOrchestratorActive } from './stores/orchestratorStore';
import WalkthroughOverlay from './components/Walkthrough/WalkthroughOverlay';
import { FirstRunSetup } from './components/Setup/FirstRunSetup';
import { applyThemeToDocument } from './utils/theme';
import {
  loadPinnedRightTabs,
  savePinnedRightTabs,
  togglePinnedRightTab,
  MAX_PINNED_RIGHT_TABS,
} from './utils/workspacePinnedTabs';
// Lazy panel imports — only loaded when first activated
const CodeEditor         = lazy(() => import('./components/Editor/CodeEditor'));
const AIPanel            = lazy(() => import('./components/AI/AIPanel'));
const MultiTerminalPanel = lazy(() => import('./components/Terminal/MultiTerminalPanel'));
const DecompilerPanel    = lazy(() => import('./components/Decompiler/DecompilerPanel'));
const ExploitationPanel  = lazy(() => import('./components/Exploitation/ExploitationPanel'));
const GDBPanel           = lazy(() => import('./components/Debugger/GDBPanel'));
const HexViewer          = lazy(() => import('./components/Binary/HexViewer'));
const ROPChainBuilder    = lazy(() => import('./components/Exploitation/ROPChainBuilder'));
const FormatStringHelper = lazy(() => import('./components/Exploitation/FormatStringHelper'));
const ShellcodeLauncher  = lazy(() => import('./components/Exploitation/ShellcodeLauncher'));
const MemoryViewer       = lazy(() => import('./components/Exploitation/MemoryViewer'));
const CTFToolsPanel      = lazy(() => import('./components/CTF/CTFToolsPanel'));
const GlobalSearch       = lazy(() => import('./components/Search/GlobalSearch'));
const ProcessManager     = lazy(() => import('./components/Tools/ProcessManager'));
const NetworkAnalyzer    = lazy(() => import('./components/Tools/NetworkAnalyzer'));
const SQLInjectionHelper = lazy(() => import('./components/Tools/SQLInjectionHelper'));
const JWTDecoder         = lazy(() => import('./components/Tools/JWTDecoder'));
const SettingsPanel      = lazy(() => import('./components/Settings/SettingsPanel'));
const AgentPanel         = lazy(() => import('./components/Agent/AgentPanel'));
const SkillTree          = lazy(() => import('./components/Gamification/SkillTree'));
const GitPanel           = lazy(() => import('./components/Git/GitPanel'));
const TicketPanel        = lazy(() => import('./components/Tickets/TicketPanel'));
const ChallengeSystem    = lazy(() => import('./components/CTF/ChallengeSystem'));
const HeapVisualizer     = lazy(() => import('./components/Binary/HeapVisualizer'));
const CallGraphViewer    = lazy(() => import('./components/Binary/CallGraphViewer'));
const ExploitGenPanel    = lazy(() => import('./components/Exploitation/ExploitGenPanel'));
const BenchmarkPanel    = lazy(() => import('./components/Benchmark/BenchmarkPanel'));
const TutorPanel        = lazy(() => import('./components/Tutor/TutorPanel'));
const MentorPanel       = lazy(() => import('./components/Mentor/MentorPanel'));
const MemoryPanel       = lazy(() => import('./components/Memory/MemoryPanel'));
const DeepResearchPanel = lazy(() => import('./components/Manus/DeepResearchPanel'));
const AutoResearchPanel = lazy(() => import('./components/Research/AutoResearchPanel'));
const BinaryAnalysisPanel = lazy(() => import('./components/Binary/BinaryAnalysisPanel'));
const WorkflowsPanel = lazy(() => import('./components/Workflows/WorkflowsPanel'));
const LibraryPanel = lazy(() => import('./components/Library/LibraryPanel'));
const MojoDojoPanel = lazy(() => import('./components/MojoDojo/MojoDojoPanel'));
const MetaHarnessPanel = lazy(() => import('./components/MetaHarness/MetaHarnessPanel'));
const EmailPanel        = lazy(() => import('./components/Email/EmailPanel'));
const CalendarPanel     = lazy(() => import('./components/Calendar/CalendarPanel'));
const ArchMentorPanel   = lazy(() => import('./components/ArchMentor/ArchMentorPanel'));
const MediaPanel        = lazy(() => import('./components/Media/MediaPanel'));
const MediaViewer       = lazy(() => import('./components/Editor/MediaViewer').then((m) => ({ default: m.MediaViewer })));
const ComfyUIEmbedTab   = lazy(() => import('./components/Media/ComfyUIEmbedTab').then((m) => ({ default: m.ComfyUIEmbedTab })));
import { isMediaFilePath } from './utils/mediaFiles';

/**
 * The actual runtime shape of the config:get IPC response.
 * The electron.d.ts declaration says AppConfig, but the main process
 * wraps it in { success, config } with extra _-prefixed key fields.
 */
interface ConfigGetResponse {
  success: boolean;
  config: {
    anthropicApiKey: string;
    openaiApiKey: string;
    ollamaUrl: string;
    ghidraHome: string;
    theme: string;
    defaultProvider: string;
    defaultModel: string;
    anthropicConfigured: boolean;
    openaiConfigured: boolean;
  };
}

type BottomPanel = 'terminal' | 'decompiler' | 'exploitation' | 'debugger' | 'hex' | 'rop' | 'format' | 'shellcode' | 'memory' | 'heap' | 'callgraph';
type RightPanel  = 'ai' | 'benchmark' | 'agent' | 'search' | 'crypto' | 'challenges' | 'skilltree' | 'git' | 'process' | 'network' | 'sql' | 'jwt' | 'settings' | 'exploitgen' | 'tutor' | 'mentor' | 'persistent-memory' | 'manus' | 'autoresearch' | 'speckit' | 'media' | 'library' | 'mojodojo' | 'meta-harness' | 'tickets' | 'email' | 'calendar' | 'archmentor';

export type { BottomPanel };

const BOTTOM_TABS: { id: BottomPanel; label: string; icon: string }[] = [
  { id: 'terminal',     label: 'Terminal',    icon: '⌨️' },
  { id: 'decompiler',   label: 'Decompiler',  icon: '🔍' },
  { id: 'exploitation', label: 'Exploit',     icon: '💥' },
  { id: 'debugger',     label: 'GDB',         icon: '🐞' },
  { id: 'hex',          label: 'Hex',         icon: '🔢' },
  { id: 'rop',          label: 'ROP',         icon: '⛓️' },
  { id: 'format',       label: 'FmtStr',      icon: '📝' },
  { id: 'shellcode',    label: 'Shellcode',   icon: '💉' },
  { id: 'memory',       label: 'Memory',      icon: '🧠' },
  { id: 'heap',         label: 'Heap',        icon: '🏗️' },
  { id: 'callgraph',    label: 'CallGraph',   icon: '📊' },
];

const RIGHT_TABS: { id: RightPanel; label: string; icon: string }[] = [
  { id: 'agent',      label: 'Agent',      icon: '🤖' },
  { id: 'benchmark',  label: 'Bench',      icon: '📊' },
  { id: 'ai',         label: 'Chat AI',    icon: '💬' },
  { id: 'exploitgen', label: 'Exploit',    icon: '💣' },
  { id: 'skilltree',  label: 'Skills',     icon: '🌳' },
  { id: 'challenges', label: 'Challenges', icon: '🏆' },
  { id: 'git',        label: 'Git',        icon: '⏷' },
  { id: 'tickets',    label: 'TaskTracker',    icon: '📋' },
  { id: 'search',     label: 'Search',     icon: '🔎' },
  { id: 'crypto',     label: 'Crypto',     icon: '🔐' },
  { id: 'manus',      label: 'Manus',      icon: '🧠' },
  { id: 'autoresearch', label: 'AutoRes',  icon: '🔬' },
  { id: 'process',    label: 'Proc',       icon: '💻' },
  { id: 'network',    label: 'Net',        icon: '🌐' },
  { id: 'sql',        label: 'SQLi',       icon: '💉' },
  { id: 'jwt',        label: 'JWT',        icon: '🎟️' },
  { id: 'tutor',      label: 'Tutor',      icon: '🎓' },
  { id: 'mentor',     label: 'Mentor',     icon: '👨‍🏫' },
  { id: 'persistent-memory', label: 'Memory', icon: '🧠' },
  { id: 'speckit',    label: 'Workflows',  icon: '🧭' },
  { id: 'media',      label: 'Media',      icon: '🎬' },
  { id: 'library',    label: 'Library',    icon: 'Lib' },
  { id: 'mojodojo',   label: 'MojoDojo',   icon: '🥋' },
  { id: 'meta-harness', label: 'Meta',       icon: '🧪' },
  { id: 'settings',   label: 'Settings',   icon: '⚙️' },
  { id: 'email',      label: 'Email',      icon: '✉️' },
  { id: 'calendar',   label: 'Calendar',   icon: '📅' },
  { id: 'archmentor', label: 'Arch Mentor', icon: '🏛️' },
];

const VALID_RIGHT_TAB_IDS = new Set<string>(RIGHT_TABS.map(t => t.id));

// Grouped tab layout for the right panel header — 4 independent groups, no dropdowns
const RIGHT_TAB_GROUPS: { label: string; ids: RightPanel[] }[] = [
  { label: 'AI',       ids: ['agent', 'media', 'benchmark', 'meta-harness', 'ai', 'speckit', 'persistent-memory', 'settings'] },
  { label: 'Research', ids: ['manus', 'library', 'skilltree', 'tutor', 'mentor', 'autoresearch', 'email', 'calendar', 'archmentor'] },
  { label: 'Dev',      ids: ['git', 'tickets', 'search', 'network', 'process', 'mojodojo'] },
  { label: 'Sec',      ids: ['crypto', 'challenges', 'exploitgen', 'sql', 'jwt'] },
];

const PanelLoader: React.FC<{ name: string }> = ({ name }) => (
  <div className="flex flex-col items-center justify-center h-full gap-4 text-subtext0">
    <div className="relative w-8 h-8">
      <div className="absolute inset-0 rounded-full border-2 border-surface1" />
      <div
        className="absolute inset-0 rounded-full border-2 border-t-mauve border-r-transparent border-b-transparent border-l-transparent animate-spin"
        style={{ boxShadow: '0 0 10px rgba(203,166,247,0.3)' }}
      />
    </div>
    <div className="flex flex-col items-center gap-2">
      <span className="text-xs font-medium text-subtext0">{name}</span>
      <div className="flex gap-1">
        <div className="w-16 h-1.5 skeleton rounded-full" />
        <div className="w-10 h-1.5 skeleton rounded-full" />
      </div>
      <div className="flex gap-1">
        <div className="w-8 h-1.5 skeleton rounded-full" />
        <div className="w-20 h-1.5 skeleton rounded-full" />
        <div className="w-6 h-1.5 skeleton rounded-full" />
      </div>
    </div>
  </div>
);


// ── ── Panel size persistence with clamping ── ──

const MIN_CENTER_WIDTH = 200;

function loadPanelSize(key: string, fallback: number): number {
  try {
    const stored = localStorage.getItem('vibe_panel_' + key);
    if (stored !== null) {
      const parsed = parseInt(stored, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
  } catch (e: unknown) {
    console.warn('Failed to load panel size:', e);
  }
  return fallback;
}

function clampRightPanelWidth(width: number, sidebarW: number): number {
  const maxW = window.innerWidth - (sidebarW + MIN_CENTER_WIDTH);
  return Math.max(50, Math.min(width, maxW));
}

function clampSidebarWidth(width: number): number {
  return Math.max(30, Math.min(width, window.innerWidth - MIN_CENTER_WIDTH));
}

function savePanelSize(key: string, value: number): void {
  try {
    localStorage.setItem('vibe_panel_' + key, String(Math.round(value)));
  } catch (e: unknown) {
    console.warn('Failed to save panel size:', e);
  }
}

type LayoutMode = 'cursor' | 'hybrid' | 'agent-first' | 'top-split' | 'windsurf';

const LAYOUT_MODES: { id: LayoutMode; icon: string; title: string }[] = [
  { id: 'cursor',      icon: '⊟', title: 'Editor (minimal agent)' },
  { id: 'hybrid',     icon: '⊞', title: 'Hybrid (50/50 split)' },
  { id: 'agent-first', icon: '⦿', title: 'Agent (80%+ agent)' },
  { id: 'top-split',  icon: '⊟', title: 'Top-Split (vertical)' },
  { id: 'windsurf',   icon: '⊠', title: 'Windsurf (always-on)' },
];

function loadLayoutMode(): LayoutMode {
  try {
    const v = localStorage.getItem('vibe_layout_mode');
    if (v === 'cursor' || v === 'hybrid' || v === 'agent-first' || v === 'top-split' || v === 'windsurf') return v;
  } catch (_e: unknown) { void _e; }
  return 'hybrid';
}

function saveLayoutMode(mode: LayoutMode): void {
  try {
    localStorage.setItem('vibe_layout_mode', mode);
    // Telemetry: track layout switches for product decisions
    const history = JSON.parse(localStorage.getItem('vibe_layout_telemetry') || '[]') as { mode: string; ts: number }[];
    history.push({ mode, ts: Date.now() });
    if (history.length > 100) history.splice(0, history.length - 100);
    localStorage.setItem('vibe_layout_telemetry', JSON.stringify(history));
  } catch (_e: unknown) { void _e; }
}

function getDefaultRightWidth(layout: LayoutMode): number {
  switch (layout) {
    case 'cursor': return 300;
    case 'hybrid': return Math.round(window.innerWidth * 0.35);
    case 'agent-first': return Math.round(window.innerWidth * 0.75);
    default: return 420;
  }
}

const App: React.FC = () => {
  useEffect(() => {
    crashReporter.init();
  }, []);

  const [sidebarWidth,      setSidebarWidth]      = useState(() => clampSidebarWidth(loadPanelSize('sidebar', 250)));
  const [rightPanelWidth,   setRightPanelWidth]   = useState(() => {
    const layout = loadLayoutMode();
    const sidebarW = clampSidebarWidth(loadPanelSize('sidebar', 250));
    const saved = localStorage.getItem('vibe_panel_right');
    const raw = saved ? parseInt(saved, 10) : getDefaultRightWidth(layout);
    return clampRightPanelWidth(isNaN(raw) ? getDefaultRightWidth(layout) : raw, sidebarW);
  });
  const [bottomPanelHeight, setBottomPanelHeight] = useState(() => loadPanelSize('bottom', 280));
  const [showBottom,        setShowBottom]        = useState(false);
  const [bottomPanel,       setBottomPanel]       = useState<BottomPanel>('terminal');
  const showBottomRef = useRef(showBottom);
  const bottomPanelRef = useRef(bottomPanel);
  showBottomRef.current = showBottom;
  bottomPanelRef.current = bottomPanel;
  const [showRight,         setShowRight]         = useState(true);
  const [showSidebar,       setShowSidebar]       = useState(true);
  const [rightPanel,        setRightPanel]        = useState<RightPanel>('agent');
  const rightPanelRef = useRef<RightPanel>('agent');
  const [currentPath,       setCurrentPath]       = useState<string | null>(null);
  const [showQuickOpen,     setShowQuickOpen]     = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showShortcuts,     setShowShortcuts]     = useState(false);
  const [firstRunDismissed, setFirstRunDismissed] = useState(() => {
    try { return localStorage.getItem('vibe_setup_complete_v1') === 'true'; }
    catch { return false; }
  });
  const [draggingResize,    setDraggingResize]    = useState<'sidebar' | 'right' | 'bottom' | 'topsplit' | null>(null);
  const [layoutMode,       setLayoutMode]        = useState<LayoutMode>(loadLayoutMode);
  const [topSplitHeight,   setTopSplitHeight]    = useState(() => loadPanelSize('topsplit', Math.round(window.innerHeight * 0.45)));
  // Refs to track latest panel sizes for the resize onUp handler (avoids stale closure)
  const sidebarWidthRef = useRef(sidebarWidth);
  const rightPanelWidthRef = useRef(rightPanelWidth);
  const bottomPanelHeightRef = useRef(bottomPanelHeight);
  const topSplitHeightRef = useRef(topSplitHeight);
  sidebarWidthRef.current = sidebarWidth;
  rightPanelWidthRef.current = rightPanelWidth;
  bottomPanelHeightRef.current = bottomPanelHeight;
  topSplitHeightRef.current = topSplitHeight;
  const [orchExpanded,     setOrchExpanded]     = useState(false);
  const mainContentRef = useRef<HTMLDivElement>(null);
  // Keep-alive: track which panels have been visited so we keep them mounted
  const [visitedBottom, setVisitedBottom] = useState<Set<BottomPanel>>(() => new Set<BottomPanel>(['terminal']));
  const [visitedRight,  setVisitedRight]  = useState<Set<RightPanel>>(() => new Set<RightPanel>(['agent']));

  const { addFile, files, toggleAutocomplete } = useEditorStore(
    useShallow((s) => ({
      addFile: s.addFile,
      files: s.files,
      toggleAutocomplete: s.toggleAutocomplete,
    })),
  );
  const createSession = useAIStore((s) => s.createSession);
  const { loadStats, incrementAction } = useGameStore(
    useShallow((s) => ({
      loadStats: s.loadStats,
      incrementAction: s.incrementAction,
    })),
  );
  const isOrchestratorActive = useOrchestratorStore(selectIsOrchestratorActive);
  const { isRunning, abort, defaultModel: orchDefaultModel } = useOrchestratorStore(
    useShallow((s) => ({
      isRunning: s.isRunning,
      abort: s.abort,
      defaultModel: s.defaultModel,
    })),
  );
  const firstRunComplete = firstRunDismissed || Boolean(orchDefaultModel);

  // Reactive selector — avoids stale closure bug from getState().activeFileId
  const activeFileId = useEditorStore(s => s.activeFileId);
  const activeFile   = files.find(f => f.id === activeFileId);
  const edSplitFileId = useEditorStore(s => s.splitFileId);
  const edSplitFile = files.find(f => f.id === edSplitFileId);
  const edSplitFileName = edSplitFile?.name ?? 'Split';
  const edTutorTabActive = useEditorStore(s => s.activeFileId === '__virtual_tutor');
  const edComfyTabActive = useEditorStore(s => s.activeFileId === '__virtual_comfyui');
  const [blockedSaveNotice, setBlockedSaveNotice] = useState<string | null>(null);
  const blockedSaveTimerRef = useRef<number | null>(null);
  const showBlockedSaveNotice = useCallback((msg: string) => {
    setBlockedSaveNotice(msg);
    if (blockedSaveTimerRef.current !== null) {
      window.clearTimeout(blockedSaveTimerRef.current);
    }
    blockedSaveTimerRef.current = window.setTimeout(() => {
      setBlockedSaveNotice(null);
      blockedSaveTimerRef.current = null;
    }, 4500);
  }, []);
  useEffect(() => () => {
    if (blockedSaveTimerRef.current !== null) {
      window.clearTimeout(blockedSaveTimerRef.current);
    }
  }, []);

  // Helper: switch bottom panel and mark it visited (keep-alive)
  const switchBottomPanel = useCallback((panel: BottomPanel) => {
    setVisitedBottom(prev => new Set([...prev, panel]));
    setBottomPanel(panel);
    setShowBottom(true);
  }, []);

  // Helper: switch right panel and mark it visited (keep-alive)
  const switchRightPanel = useCallback((panel: RightPanel) => {
    setVisitedRight(prev => new Set([...prev, panel]));
    setRightPanel(panel);
    rightPanelRef.current = panel;
    setShowRight(true);
  }, []);

  // Pinned favorite right-panel tabs for 1-click access from the titlebar
  const [pinnedRightTabs, setPinnedRightTabs] = useState<RightPanel[]>(() =>
    loadPinnedRightTabs(window.localStorage, VALID_RIGHT_TAB_IDS) as RightPanel[],
  );

  const handleTogglePinRightTab = useCallback((panel: RightPanel) => {
    setPinnedRightTabs((prev) => {
      const { next, action } = togglePinnedRightTab(prev, panel, VALID_RIGHT_TAB_IDS);
      if (action === 'ignored') return prev;
      savePinnedRightTabs(window.localStorage, next);
      return next as RightPanel[];
    });
  }, []);

  // Remember the last child tab visited per parent group, so clicking a parent
  // section in the titlebar reopens where you left off (children live in the
  // right-panel header, not the titlebar — the titlebar shows parents only).
  const lastChildByGroup = useRef<Record<string, RightPanel>>({});
  useEffect(() => {
    const g = RIGHT_TAB_GROUPS.find(gr => gr.ids.includes(rightPanel));
    if (g) lastChildByGroup.current[g.label] = rightPanel;
  }, [rightPanel]);

  // Titlebar parent-section click: toggle the panel closed if this group is
  // already active, else open the group at its last-visited child.
  const openGroup = useCallback((group: { label: string; ids: RightPanel[] }) => {
    if (group.ids.includes(rightPanelRef.current as RightPanel) && showRight) { setShowRight(false); return; }
    switchRightPanel(lastChildByGroup.current[group.label] ?? group.ids[0]);
  }, [showRight, switchRightPanel]);

  // --- Save As handler ---
  const handleSaveAs = useCallback(async () => {
    const { files: storeFiles, activeFileId: currentId } = useEditorStore.getState();
    const fileToSave = storeFiles.find(f => f.id === currentId);
    if (!fileToSave) return;
    if (fileToSave.binaryInfo || isMediaFilePath(fileToSave.path)) {
      showBlockedSaveNotice(
        `Cannot Save As "${fileToSave.name}": media and binary tabs are read-only in the text editor. Use Media Studio to export or edit media files.`,
      );
      return;
    }
    const r = await window.electronAPI.saveFileDialog({
      defaultPath: fileToSave.path || fileToSave.name,
    });
    if (r.canceled || !r.filePath) return;
    const writeResult = await window.electronAPI.writeFile(r.filePath, fileToSave.content);
    if (writeResult.success) {
      useEditorStore.getState().updateFilePath(fileToSave.id, r.filePath);
    }
  }, [showBlockedSaveNotice]);

  // --- New file handler ---
  const handleNewFile = useCallback(() => {
    useEditorStore.getState().addFile({
      name: 'Untitled',
      path: '',
      content: '',
      language: 'plaintext',
      isModified: false,
    });
  }, []);

  const handleFileOpen = useCallback(async (filePath: string) => {
    if (isMediaFilePath(filePath)) {
      const name = filePath.split(/[\\/]/).pop() || 'Media';
      addFile({
        name,
        path: filePath,
        content: '',
        isModified: false,
        language: 'plaintext',
      });
      incrementAction('filesOpened');
      return;
    }

    const result = await window.electronAPI.readFile(filePath);
    if (result.success && result.content !== undefined) {
      const name = filePath.split('/').pop() || 'Untitled';

      if (result.isBinary) {
        // Binary files show BinaryAnalysisPanel via binaryInfo
        addFile({
          name,
          path: filePath,
          content: '',
          isModified: false,
          language: 'plaintext',
          binaryInfo: { fileSize: result.fileSize ?? 0, hexDump: result.content },
        });
      } else {
        addFile({ name, path: filePath, content: result.content, isModified: false, language: '' });
      }
      incrementAction('filesOpened');
    }
  }, [addFile, incrementAction]);

  const handleOpenIcmGraphFile = useCallback(async (graphCwd: string, relPath: string) => {
    const result = await window.electronAPI.orchestratorIcmReadFile(graphCwd, relPath);
    if (result.success && result.content !== undefined && result.filePath) {
      const name = result.filePath.split('/').pop() || 'Untitled';
      if (result.isBinary) {
        addFile({
          name,
          path: result.filePath,
          content: '',
          isModified: false,
          language: 'plaintext',
          binaryInfo: { fileSize: result.fileSize ?? 0, hexDump: result.content },
        });
      } else {
        addFile({ name, path: result.filePath, content: result.content, isModified: false, language: '' });
      }
      incrementAction('filesOpened');
    }
  }, [addFile, incrementAction]);

  // Open a project folder: set the file-tree root AND propagate the working
  // directory to the orchestrator so the agent/model operates inside the opened
  // project (single source of truth for "the loaded project").
  const openProject = useCallback(async (folderPath: string) => {
    setCurrentPath(folderPath);
    try {
      await useOrchestratorStore.getState().setCwd(folderPath);
    } catch (err) {
      console.error('Failed to propagate project cwd to orchestrator:', err);
    }
  }, []);

  // Two-way sync: when a session bound to a different project directory is loaded
  // or created, automatically sync the File Browser root to that session's cwd.
  const orchestratorCwd = useOrchestratorStore((s) => s.cwd);
  useEffect(() => {
    if (orchestratorCwd) {
      setCurrentPath((prev) => (prev === orchestratorCwd ? prev : orchestratorCwd));
    }
  }, [orchestratorCwd]);

  // Ctrl+P → quick-open (go to file). Only when a project is loaded.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        if (currentPath) setShowQuickOpen(v => !v);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [currentPath]);

  // Ctrl+/ (outside Monaco) or ? (outside editable inputs) → toggle keyboard shortcuts modal
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '/') {
        if (target?.closest('.monaco-editor')) {
          return;
        }
        e.preventDefault();
        setShowShortcuts(v => !v);
        return;
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = target?.tagName?.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable || target?.closest('.monaco-editor')) {
          return;
        }
        e.preventDefault();
        setShowShortcuts(v => !v);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // --- Global keybindings (shortcuts NOT handled by Electron menu) ---
  useKeybindings({
    newWindow: () => {
      window.electronAPI.execute('electron . &', undefined).catch(() => {
        console.warn('[App] New window not yet supported');
      });
    },
  });

  useEffect(() => {
    // Load saved stats
    (async () => {
      try {
        const r = await window.electronAPI.getStats();
        if (r.success && r.stats) loadStats(r.stats);
      } catch (err) {
        console.error('[App] Failed to load stats:', err);
      }

      // Check AI providers — cast through unknown because the declared type (AppConfig)
      // does not match the actual IPC response shape ({ success, config: { ... } })
      const {
        setOllamaStatus,
        setAvailableModels,
        setAnthropicConfigured,
        setOpenAIConfigured,
        setProvider,
        setModel,
      } = useAIStore.getState();

      try {
        const cfg = await window.electronAPI.getConfig() as unknown as ConfigGetResponse;
        if (cfg.success) {
          if (cfg.config.anthropicConfigured) {
            setAnthropicConfigured(true);
            if (!cfg.config.defaultProvider) {
              setProvider('anthropic');
            }
          }
          if (cfg.config.openaiConfigured) setOpenAIConfigured(true);
          if (cfg.config.defaultProvider) setProvider(cfg.config.defaultProvider as AIProvider);
          if (cfg.config.defaultModel)    setModel(cfg.config.defaultModel);
        }
      } catch (err) {
        console.error('[App] Failed to load config:', err);
      }

      try {
        const ollamaCheck = await window.electronAPI.checkOllama();
        if (ollamaCheck.running) {
          setOllamaStatus('connected');
          setAvailableModels('ollama', ollamaCheck.models ?? []);
        } else {
          setOllamaStatus('disconnected');
        }
      } catch (err) {
        console.error('[App] Ollama check failed:', err);
        setOllamaStatus('disconnected');
      }

      // Create initial AI session
      const { sessions } = useAIStore.getState();
      if (sessions.length === 0) createSession();

      // Restore previously-open editor files (re-reads disk so content is never stale).
      void useEditorStore.getState().restoreSession();
    })();

    // Apply persisted Catppuccin theme, accent color, font family, and UI zoom
    const applyAppearance = () => {
      const s = useEditorStore.getState();
      applyThemeToDocument(s.themeId, s.accentColor);
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.style.setProperty('--vibe-editor-font', s.fontFamily);
        document.documentElement.style.fontSize = `${Math.max(80, Math.min(130, s.uiZoom || 100))}%`;
      }
    };
    applyAppearance();
    const unsubAppearance = useEditorStore.subscribe((state, prev) => {
      if (
        state.themeId !== prev.themeId ||
        state.accentColor !== prev.accentColor ||
        state.fontFamily !== prev.fontFamily ||
        state.uiZoom !== prev.uiZoom
      ) {
        applyAppearance();
      }
    });
    const mediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)')
      : null;
    const onSchemeChange = () => {
      if (useEditorStore.getState().themeId === 'system') applyAppearance();
    };
    mediaQuery?.addEventListener?.('change', onSchemeChange);

    // IPC event listeners — capture unsubscribe functions returned by preload
    const unsubs: Array<unknown> = [
      unsubAppearance,
      () => mediaQuery?.removeEventListener?.('change', onSchemeChange),
    ];
    unsubs.push(window.electronAPI.onFileOpen(handleFileOpen));
    unsubs.push(window.electronAPI.onFolderOpen((p) => { void openProject(p); }));
    unsubs.push(window.electronAPI.onAITogglePanel(() => {
      if (rightPanelRef.current === 'ai') setShowRight(s => !s);
      else switchRightPanel('ai');
    }));
    unsubs.push(window.electronAPI.onToggleAutocomplete(() => toggleAutocomplete()));
    unsubs.push(window.electronAPI.onTerminalNew(() => switchBottomPanel('terminal')));
    unsubs.push(window.electronAPI.onDecompilerOpen((p) => {
      if (typeof p === 'string' && p.trim()) {
        useTargetStore.getState().setTarget(p);
      }
      switchBottomPanel('decompiler');
    }));

    // Handle panel switch events (routes bottom panels & 'gdb' alias to bottom panel)
    const handlePanelSwitch = (e: Event) => {
      const detail = (e as CustomEvent).detail as { panel?: string; target?: 'bottom' | 'right' } | undefined;
      if (!detail?.panel) return;
      if (detail.panel === 'gdb' || detail.panel === 'debugger') {
        switchBottomPanel('debugger');
        return;
      }
      if (detail.target === 'bottom' || BOTTOM_TABS.some(t => t.id === detail.panel)) {
        switchBottomPanel(detail.panel as BottomPanel);
        return;
      }
      switchRightPanel(detail.panel as RightPanel);
    };
    window.addEventListener('vibe:switch-panel', handlePanelSwitch);
    
    // Handle tutor "Full View" — close right panel so the editor tab is visible
    const handleCloseRightPanel = () => setShowRight(false);
    window.addEventListener('vibe:close-right-panel', handleCloseRightPanel);

    // Handle opening terminal from anywhere
    const handleOpenTerminal = () => {
      setShowBottom(true);
      setVisitedBottom(v => new Set([...v, 'terminal']));
      setBottomPanel('terminal');
    };
    window.addEventListener('vibe:open-terminal', handleOpenTerminal);

    // Handle code-lens "Run in Terminal"
    const handleRunInTerminal = (e: Event) => {
      const detail = (e as CustomEvent).detail as { filePath?: string; command?: string } | undefined;
      switchBottomPanel('terminal');
      const cmd = detail?.command || (detail?.filePath ? { filePath: detail.filePath } : undefined);
      if (cmd) {
        const name = detail?.filePath?.split(/[\\/]/).pop() || 'Run';
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('launch-custom-terminal-tab', { detail: { command: cmd, name } }));
        }, 100);
      }
    };
    window.addEventListener('vibe:run-in-terminal', handleRunInTerminal);

    // Handle code-lens "Debug"
    const handleDebugFunction = (e: Event) => {
      const detail = (e as CustomEvent).detail as { filePath?: string; funcName?: string } | undefined;
      switchBottomPanel('debugger');
      if (detail?.filePath || detail?.funcName) {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('vibe:gdb-debug-target', { detail }));
        }, 100);
      }
    };
    window.addEventListener('vibe:debug-function', handleDebugFunction);

    // Handle menu:new-file
    unsubs.push(window.electronAPI.onMenuNewFile(() => handleNewFile()));

    // Handle menu:save-as — Save As dialog
    unsubs.push(window.electronAPI.onMenuSaveAs(() => void handleSaveAs()));

    // Handle menu:close-tab
    unsubs.push(window.electronAPI.onMenuCloseTab(() => {
      const { files: f, activeFileId: aid, removeFile: rm } = useEditorStore.getState();
      if (aid && f.length > 0) rm(aid);
    }));

    // Handle view shortcuts from Electron menu
    unsubs.push(window.electronAPI.onViewToggleSidebar(() => setShowSidebar(s => !s)));
    unsubs.push(window.electronAPI.onViewToggleTerminal(() => {
      // Toggle: if terminal is currently visible, hide bottom panel; otherwise open/switch to terminal
      if (showBottomRef.current && bottomPanelRef.current === 'terminal') {
        setShowBottom(false);
      } else {
        setVisitedBottom(v => new Set([...v, 'terminal']));
        setBottomPanel('terminal');
        setShowBottom(true);
      }
    }));
    unsubs.push(window.electronAPI.onViewSearchPanel(() => switchRightPanel('search')));
    unsubs.push(window.electronAPI.onViewGotoLine(() => document.dispatchEvent(new CustomEvent('vibe:goto-line'))));

    // Handle menu:save — delegate to Monaco editor (for format-on-save) with direct-save / Save As fallback
    unsubs.push(window.electronAPI.onMenuSave(() => {
      const { files: storeFiles, activeFileId: currentActiveId } = useEditorStore.getState();
      const fileToSave = storeFiles.find(f => f.id === currentActiveId);
      if (fileToSave && (fileToSave.binaryInfo || isMediaFilePath(fileToSave.path))) {
        showBlockedSaveNotice(
          `Cannot save "${fileToSave.name}": media and binary tabs are read-only in the text editor. Use Media Studio to edit or export media files.`,
        );
        return;
      }
      const saveEvent = new CustomEvent('vibe:editor-save', { cancelable: true });
      const notHandledByEditor = window.dispatchEvent(saveEvent);
      if (!notHandledByEditor) return;
      if (!fileToSave) return;
      if (fileToSave.path) {
        window.electronAPI.writeFile(fileToSave.path, fileToSave.content)
          .then(r => {
            if (r.success) {
              useEditorStore.getState().setFileModified(fileToSave.id, false);
            }
          })
          .catch(err => console.error('[App] Failed to save file:', err));
      } else {
        void handleSaveAs();
      }
    }));

    return () => {
      for (const unsub of unsubs) {
        if (typeof unsub === 'function') {
          (unsub as () => void)();
        }
      }
      window.removeEventListener('vibe:switch-panel', handlePanelSwitch);
      window.removeEventListener('vibe:close-right-panel', handleCloseRightPanel);
      window.removeEventListener('vibe:open-terminal', handleOpenTerminal);
      window.removeEventListener('vibe:run-in-terminal', handleRunInTerminal);
      window.removeEventListener('vibe:debug-function', handleDebugFunction);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Resize drag handlers
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (draggingResize === 'sidebar') {
        setSidebarWidth(clampSidebarWidth(e.clientX));
      } else if (draggingResize === 'right') {
        setRightPanelWidth(() => clampRightPanelWidth(Math.max(50, window.innerWidth - e.clientX), sidebarWidthRef.current));
      } else if (draggingResize === 'bottom') {
        const h = window.innerHeight - e.clientY;
        setBottomPanelHeight(Math.max(50, h));
      } else if (draggingResize === 'topsplit') {
        const containerTop = mainContentRef.current?.getBoundingClientRect().top ?? 36;
        const h = e.clientY - containerTop;
        setTopSplitHeight(Math.max(50, h));
      }
    };
    const onUp = () => {
      if (draggingResize === 'sidebar') savePanelSize('sidebar', sidebarWidthRef.current);
      else if (draggingResize === 'right') savePanelSize('right', rightPanelWidthRef.current);
      else if (draggingResize === 'bottom') savePanelSize('bottom', bottomPanelHeightRef.current);
      else if (draggingResize === 'topsplit') savePanelSize('topsplit', topSplitHeightRef.current);
      setDraggingResize(null);
    };
    if (draggingResize) {
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingResize]);

  // ── ── Re-clamp panel widths on window resize ── ──
  useEffect(() => {
    const onResize = () => {
      const clampedSidebar = clampSidebarWidth(sidebarWidthRef.current);
      if (clampedSidebar !== sidebarWidthRef.current) {
        setSidebarWidth(clampedSidebar);
        savePanelSize('sidebar', clampedSidebar);
      }
      const clampedRight = clampRightPanelWidth(rightPanelWidthRef.current, clampedSidebar);
      if (clampedRight !== rightPanelWidthRef.current) {
        setRightPanelWidth(clampedRight);
        savePanelSize('right', clampedRight);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /**
   * Keep-alive bottom panel renderer.
   * Each panel div stays in the DOM after first activation; visibility
   * is toggled via CSS display so the component never remounts on tab switch.
   */
  /**
   * Contextual navbar for right panel - shows only buttons relevant to the current panel's group.
   */
  const renderRightPanelHeader = (onClose?: () => void) => {
    const tab = RIGHT_TABS.find(t => t.id === rightPanel);

    // Find which group the current panel belongs to
    const currentGroup = RIGHT_TAB_GROUPS.find(g => g.ids.includes(rightPanel));
    const groupTabs = currentGroup
      ? currentGroup.ids.map(id => RIGHT_TABS.find(t => t.id === id)).filter(Boolean)
      : [];


    const groupColorClass =
      currentGroup?.label === 'AI'       ? 'tab-active-ai' :
      currentGroup?.label === 'Research' ? 'tab-active-research' :
      currentGroup?.label === 'Sec'      ? 'tab-active-security' :
      'tab-active-dev';
    const groupTextActive =
      currentGroup?.label === 'AI'       ? 'text-mauve' :
      currentGroup?.label === 'Research' ? 'text-blue' :
      currentGroup?.label === 'Sec'      ? 'text-red' :
      'text-green';

    return (
      <div className="flex items-center justify-between bg-mantle border-b border-surface0 px-2 py-1 flex-shrink-0">
        {/* Group label */}
        {currentGroup && (
          <span className="text-[9px] font-bold text-subtext0/50 uppercase tracking-wider mr-2">
            {currentGroup.label}
          </span>
        )}

        {/* Contextual buttons */}
        <div className="flex items-center gap-0.5">
          {groupTabs.map(t => {
            if (!t) return null;
            const isActive = rightPanel === t.id;
            return (
              <button
                key={t.id}
                onClick={() => switchRightPanel(t.id)}
                className={`flex items-center gap-1 px-2 py-1 text-xs font-medium whitespace-nowrap rounded transition-colors relative ${
                  isActive ? `${groupColorClass} ${groupTextActive} bg-surface0/30` : 'text-subtext0 hover:text-text hover:bg-surface0/20'
                }`}
                title={t.label}
              >
                <PanelIcon id={t.id} fallback={t.icon} size={14} />
                <span className="hidden sm:inline">{t.label}</span>
                {t.id === 'agent' && isOrchestratorActive && !isActive && (
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: 'var(--vibe-accent)' }} />
                )}
              </button>
            );
          })}

          {/* Emergency Stop button when running */}
          {isRunning && (
            <button
              onClick={async () => {
                await abort();
              }}
              className="flex items-center gap-1 px-2 py-1 text-xs font-medium whitespace-nowrap rounded bg-red/20 text-red hover:bg-red/30 transition-colors ml-2"
              title="Stop agent execution"
            >
              <span>⏹</span>
              <span className="hidden sm:inline">Stop</span>
            </button>
          )}
        </div>

        {/* Pin active tab & Close button */}
        <div className="flex items-center gap-1 ml-auto flex-shrink-0">
          {tab && (() => {
            const isPinned = pinnedRightTabs.includes(tab.id);
            const atCap = !isPinned && pinnedRightTabs.length >= MAX_PINNED_RIGHT_TABS;
            return (
              <button
                type="button"
                onClick={() => handleTogglePinRightTab(tab.id)}
                disabled={atCap}
                aria-pressed={isPinned}
                className={`px-1.5 py-0.5 text-xs rounded transition-colors ${
                  isPinned
                    ? 'text-mauve bg-mauve/10 hover:bg-mauve/20'
                    : atCap
                      ? 'text-overlay0/50 cursor-not-allowed'
                      : 'text-subtext0 hover:text-text hover:bg-surface0/40'
                }`}
                title={
                  isPinned
                    ? `Unpin "${tab.label}" from quick-access bar`
                    : atCap
                      ? `Up to ${MAX_PINNED_RIGHT_TABS} pinned tabs — unpin one first`
                      : `Pin "${tab.label}" to quick-access bar`
                }
              >
                {isPinned ? '★' : '☆'}
              </button>
            );
          })()}
          {onClose && (
            <button onClick={onClose} className="text-subtext0 hover:text-text text-sm px-2" title="Hide panel">×</button>
          )}
        </div>
      </div>
    );
  };

  const renderBottom = () => (
    <div className="h-full overflow-hidden relative">
      {visitedBottom.has('terminal') && (
        <div style={{ display: bottomPanel === 'terminal' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Terminal">
            <Suspense fallback={<PanelLoader name="Terminal" />}>
              <MultiTerminalPanel initialCwd={currentPath ?? undefined} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('decompiler') && (
        <div style={{ display: bottomPanel === 'decompiler' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Decompiler">
            <Suspense fallback={<PanelLoader name="Decompiler" />}>
              <DecompilerPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('exploitation') && (
        <div style={{ display: bottomPanel === 'exploitation' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Exploitation">
            <Suspense fallback={<PanelLoader name="Exploitation" />}>
              <ExploitationPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('debugger') && (
        <div style={{ display: bottomPanel === 'debugger' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="GDB Debugger">
            <Suspense fallback={<PanelLoader name="GDB Debugger" />}>
              <GDBPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('hex') && (
        <div style={{ display: bottomPanel === 'hex' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Hex Viewer">
            <Suspense fallback={<PanelLoader name="Hex Viewer" />}>
              <HexViewer />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('rop') && (
        <div style={{ display: bottomPanel === 'rop' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="ROP Chain Builder">
            <Suspense fallback={<PanelLoader name="ROP Chain Builder" />}>
              <ROPChainBuilder />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('format') && (
        <div style={{ display: bottomPanel === 'format' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Format String Helper">
            <Suspense fallback={<PanelLoader name="Format String Helper" />}>
              <FormatStringHelper />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('shellcode') && (
        <div style={{ display: bottomPanel === 'shellcode' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Shellcode Launcher">
            <Suspense fallback={<PanelLoader name="Shellcode Launcher" />}>
              <ShellcodeLauncher />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('memory') && (
        <div style={{ display: bottomPanel === 'memory' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Memory Viewer">
            <Suspense fallback={<PanelLoader name="Memory Viewer" />}>
              <MemoryViewer />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('heap') && (
        <div style={{ display: bottomPanel === 'heap' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Heap Visualizer">
            <Suspense fallback={<PanelLoader name="Heap Visualizer" />}>
              <HeapVisualizer />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedBottom.has('callgraph') && (
        <div style={{ display: bottomPanel === 'callgraph' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Call Graph">
            <Suspense fallback={<PanelLoader name="Call Graph" />}>
              <CallGraphViewer />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
    </div>
  );

  /**
   * Keep-alive right panel renderer.
   * Same pattern as renderBottom — panels are hidden via display:none,
   * not unmounted, so state is preserved across tab switches.
   */
  const renderRight = () => (
    <div className="h-full overflow-hidden relative">
      {visitedRight.has('agent') && layoutMode !== 'top-split' && (
        <div style={{ display: rightPanel === 'agent' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Agent">
            <Suspense fallback={<PanelLoader name="Agent" />}>
              <AgentPanel onExpand={(expanded) => {
                if (expanded) {
                  setRightPanelWidth(clampRightPanelWidth(window.innerWidth - 50, sidebarWidth));
                } else {
                  setRightPanelWidth(clampRightPanelWidth(420, sidebarWidth));
                }
              }} currentPath={currentPath} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('benchmark') && (
        <div style={{ display: rightPanel === 'benchmark' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Benchmark">
            <Suspense fallback={<PanelLoader name="Benchmark" />}>
              <BenchmarkPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('ai') && (
        <div style={{ display: rightPanel === 'ai' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="AI Chat">
            <Suspense fallback={<PanelLoader name="AI Chat" />}>
              <AIPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('skilltree') && (
        <div style={{ display: rightPanel === 'skilltree' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Skill Tree">
            <Suspense fallback={<PanelLoader name="Skill Tree" />}>
              <SkillTree />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('tutor') && (
        <div style={{ display: rightPanel === 'tutor' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="AI Tutor">
            <Suspense fallback={<PanelLoader name="AI Tutor" />}>
              <TutorPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('mentor') && (
        <div style={{ display: rightPanel === 'mentor' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Mentor Mode">
            <Suspense fallback={<PanelLoader name="Mentor" />}>
              <MentorPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('challenges') && (
        <div style={{ display: rightPanel === 'challenges' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Challenges">
            <Suspense fallback={<PanelLoader name="Challenges" />}>
              <ChallengeSystem />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('git') && (
        <div style={{ display: rightPanel === 'git' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Git">
            <Suspense fallback={<PanelLoader name="Git" />}>
              <GitPanel currentPath={currentPath} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('tickets') && (
        <div style={{ display: rightPanel === 'tickets' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Tickets">
            <Suspense fallback={<PanelLoader name="Tickets" />}>
              <TicketPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('search') && (
        <div style={{ display: rightPanel === 'search' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Search">
            <Suspense fallback={<PanelLoader name="Search" />}>
              <GlobalSearch rootPath={currentPath ?? undefined} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('crypto') && (
        <div style={{ display: rightPanel === 'crypto' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Crypto Tools">
            <Suspense fallback={<PanelLoader name="Crypto Tools" />}>
              <CTFToolsPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('process') && (
        <div style={{ display: rightPanel === 'process' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Process Manager">
            <Suspense fallback={<PanelLoader name="Process Manager" />}>
              <ProcessManager />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('network') && (
        <div style={{ display: rightPanel === 'network' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Network Analyzer">
            <Suspense fallback={<PanelLoader name="Network Analyzer" />}>
              <NetworkAnalyzer />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('sql') && (
        <div style={{ display: rightPanel === 'sql' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="SQL Injection Helper">
            <Suspense fallback={<PanelLoader name="SQL Injection Helper" />}>
              <SQLInjectionHelper />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('jwt') && (
        <div style={{ display: rightPanel === 'jwt' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="JWT Decoder">
            <Suspense fallback={<PanelLoader name="JWT Decoder" />}>
              <JWTDecoder />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('manus') && (
        <div style={{ display: rightPanel === 'manus' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Manus Research">
            <Suspense fallback={<PanelLoader name="Manus Research" />}>
              <DeepResearchPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('exploitgen') && (
        <div style={{ display: rightPanel === 'exploitgen' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Exploit Generator">
            <Suspense fallback={<PanelLoader name="Exploit Generator" />}>
              <ExploitGenPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('settings') && (
        <div style={{ display: rightPanel === 'settings' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Settings">
            <Suspense fallback={<PanelLoader name="Settings" />}>
              <SettingsPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('persistent-memory') && (
        <div style={{ display: rightPanel === 'persistent-memory' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Persistent Memory">
            <Suspense fallback={<PanelLoader name="Memory" />}>
              <MemoryPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('speckit') && (
        <div style={{ display: rightPanel === 'speckit' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Workflows">
            <Suspense fallback={<PanelLoader name="Workflows" />}>
              <WorkflowsPanel currentPath={currentPath} onOpenIcmFile={handleOpenIcmGraphFile} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('media') && (
        <div style={{ display: rightPanel === 'media' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Media Studio">
            <Suspense fallback={<PanelLoader name="Media Studio" />}>
              <MediaPanel currentPath={currentPath} onOpenAssetInEditor={handleFileOpen} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('library') && (
        <div style={{ display: rightPanel === 'library' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Library">
            <Suspense fallback={<PanelLoader name="Library" />}>
              <LibraryPanel currentPath={currentPath} onOpenFile={handleFileOpen} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('mojodojo') && (
        <div style={{ display: rightPanel === 'mojodojo' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="MojoDojo">
            <Suspense fallback={<PanelLoader name="MojoDojo" />}>
              <MojoDojoPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('meta-harness') && (
        <div style={{ display: rightPanel === 'meta-harness' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="MetaHarness">
            <Suspense fallback={<PanelLoader name="Meta-Harness" />}>
              <MetaHarnessPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('autoresearch') && (
        <div style={{ display: rightPanel === 'autoresearch' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="AutoResearch">
            <Suspense fallback={<PanelLoader name="Auto-Research" />}>
              <AutoResearchPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('email') && (
        <div style={{ display: rightPanel === 'email' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Email">
            <Suspense fallback={<PanelLoader name="Email" />}>
              <EmailPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('calendar') && (
        <div style={{ display: rightPanel === 'calendar' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="Calendar">
            <Suspense fallback={<PanelLoader name="Calendar" />}>
              <CalendarPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
      {visitedRight.has('archmentor') && (
        <div style={{ display: rightPanel === 'archmentor' ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
          <ErrorBoundary name="ArchMentor">
            <Suspense fallback={<PanelLoader name="ArchMentor" />}>
              <ArchMentorPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
    </div>
  );

  return (
    <ToastProvider>
    <div className="h-screen flex flex-col bg-base text-text overflow-hidden">
      {/* Persistent orchestrator IPC listener — never unmounts */}
      <OrchestratorBackground />
      {/* Persistent mux orchestrator event listener */}
      <MuxBackground />
      {/* ═══ Unified Header: title + tab groups + window controls ═══ */}
      {/* Title and window controls are pinned. Only the tab groups area scrolls when cramped. */}
      <div
        className="flex-shrink-0 border-b border-surface1 select-none"
        style={{
          WebkitAppRegion: 'drag',
          background: 'linear-gradient(to right, #11111b 0%, #13131f 60%, #151520 100%)',
        } as React.CSSProperties}
      >
        <div className="flex items-stretch h-10 min-w-0">
          {/* App title — draggable, never shrinks */}
          <div className="flex items-center px-3 gap-1.5 flex-shrink-0 border-r border-surface1/50">
            <VibeIcon size={14} glow />
            <span
              className="text-xs font-bold truncate max-w-[120px] text-mauve"
              style={{ textShadow: '0 0 12px rgba(203,166,247,0.45)' }}
              title={activeFile?.name}
            >
              {activeFile?.name ? `${activeFile.name} — vibe` : 'vibe'}
            </span>
            <span className="text-[9px] text-subtext0/60 ml-1 flex-shrink-0" title={`vibe v${APP_VERSION}`}>v{APP_VERSION}</span>
          </div>

          {/* Parent sections only — children live in the right-panel header. No
              horizontal overflow (4 buttons), so no scrollbar to clip labels and
              plenty of room for the drag region + window controls. */}
          <div
            className="flex items-stretch flex-1 min-w-0"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {RIGHT_TAB_GROUPS.map((group) => {
              const groupColorClass =
                group.label === 'AI'       ? 'tab-active-ai' :
                group.label === 'Research' ? 'tab-active-research' :
                group.label === 'Sec'      ? 'tab-active-security' :
                'tab-active-dev';
              const groupTextActive =
                group.label === 'AI'       ? 'text-mauve' :
                group.label === 'Research' ? 'text-blue' :
                group.label === 'Sec'      ? 'text-red' :
                'text-green';
              const inGroup = group.ids.includes(rightPanel);
              const isActive = showRight && inGroup;
              const activeChild = inGroup ? RIGHT_TABS.find(t => t.id === rightPanel) : null;
              return (
                <button
                  key={group.label}
                  onClick={() => openGroup(group)}
                  title={`${group.label}${activeChild ? ` — ${activeChild.label}` : ''}`}
                  className={`relative flex items-center gap-1.5 px-3 text-xs font-bold uppercase tracking-wide whitespace-nowrap border-b-2 transition-colors flex-shrink-0 ${isActive ? `${groupColorClass} ${groupTextActive} bg-surface0/30` : 'border-transparent text-subtext0 hover:text-text hover:bg-surface0/20'}`}
                >
                  <span>{group.label}</span>
                  {activeChild && <PanelIcon id={activeChild.id} fallback={activeChild.icon} size={13} className="opacity-90" />}
                  {group.ids.includes('agent') && isOrchestratorActive && !isActive && (
                    <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full animate-pulse" style={{ backgroundColor: 'var(--vibe-accent)' }} />
                  )}
                </button>
              );
            })}

            {/* Pinned favorite right-panel tabs — 1-click cross-group shortcuts */}
            {pinnedRightTabs.length > 0 && (
              <div
                className="hidden md:flex items-center gap-0.5 pl-2 ml-1 border-l border-surface1/60 self-center flex-shrink-0"
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                aria-label="Pinned quick-access panels"
              >
                {pinnedRightTabs.map((id) => {
                  const pinnedTab = RIGHT_TABS.find((t) => t.id === id);
                  if (!pinnedTab) return null;
                  const isActive = showRight && rightPanel === pinnedTab.id;
                  return (
                    <button
                      key={pinnedTab.id}
                      type="button"
                      onClick={() => switchRightPanel(pinnedTab.id)}
                      title={`Open ${pinnedTab.label} (pinned)`}
                      className={`relative flex items-center gap-1 px-1.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                        isActive
                          ? 'bg-mauve/15 text-mauve border border-mauve/30'
                          : 'text-subtext0 hover:text-text hover:bg-surface0/40 border border-transparent'
                      }`}
                    >
                      <PanelIcon id={pinnedTab.id} fallback={pinnedTab.icon} size={13} />
                      <span className="hidden xl:inline">{pinnedTab.label}</span>
                      {pinnedTab.id === 'agent' && isOrchestratorActive && !isActive && (
                        <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full animate-pulse" style={{ backgroundColor: 'var(--vibe-accent)' }} />
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex-1 min-w-4" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties} />

            {/* Layout mode toggle — pinned, never scrolls */}
            <div className="flex items-center gap-0.5 px-2 self-center border-l border-surface1 ml-1 flex-shrink-0" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
              {LAYOUT_MODES.map(lm => (
                <button
                  key={lm.id}
                  onClick={() => {
                    setLayoutMode(lm.id);
                    saveLayoutMode(lm.id);
                    const targetWidth = clampRightPanelWidth(getDefaultRightWidth(lm.id), sidebarWidthRef.current);
                    setRightPanelWidth(targetWidth);
                    savePanelSize('right', targetWidth);
                  }}
                  className={`px-1.5 py-0.5 text-xs rounded transition-colors ${layoutMode === lm.id ? 'text-mauve' : 'text-subtext0 hover:text-text'}`}
                  title={lm.title}
                >
                  {lm.icon}
                </button>
              ))}
            </div>
          </div>

          {/* Window controls — pinned to right edge, ALWAYS visible */}
          <div
            className="flex items-center h-full flex-shrink-0 border-l border-surface1/50"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <button onClick={() => window.electronAPI.minimize()}
              className="h-full px-3 hover:bg-surface0 transition-colors flex items-center" title="Minimize">
              <svg width="10" height="10" viewBox="0 0 12 12" className="text-subtext0 fill-current">
                <rect width="10" height="1" x="1" y="6" />
              </svg>
            </button>
            <button onClick={() => window.electronAPI.maximize()}
              className="h-full px-3 hover:bg-surface0 transition-colors flex items-center" title="Maximize">
              <svg width="10" height="10" viewBox="0 0 12 12" className="text-subtext0">
                <rect fill="none" stroke="currentColor" width="9" height="9" x="1.5" y="1.5" />
              </svg>
            </button>
            <button onClick={() => window.electronAPI.close()}
              className="h-full px-3 hover:bg-red transition-colors flex items-center" title="Close">
              <svg width="10" height="10" viewBox="0 0 12 12" className="text-subtext0 fill-current">
                <path d="M6.9 6l3.5-3.5a.6.6 0 1 0-.9-.9L6 5.1 2.5 1.6a.6.6 0 1 0-.9.9L5.1 6 1.6 9.5a.6.6 0 1 0 .9.9L6 6.9l3.5 3.5a.6.6 0 1 0 .9-.9L6.9 6z" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <div
        ref={mainContentRef}
        className="flex-1 flex overflow-hidden"
        style={{ userSelect: draggingResize ? 'none' : undefined }}
      >

        {/* ═══ LAYOUT MODE: top-split (DEFAULT) ═══
            Orchestrator on top, editor on bottom, sidebar on left */}
        {layoutMode === 'top-split' && (
          <>
            {/* Sidebar */}
            {showSidebar && (
              <div className="flex-shrink-0 border-r border-surface0 flex" style={{ width: sidebarWidth }}>
                <div className="flex-1 overflow-hidden">
                  <Sidebar currentPath={currentPath} onFileSelect={handleFileOpen} onOpenFolder={openProject} />
                </div>
                <div className="resize-handle" onMouseDown={() => setDraggingResize('sidebar')} />
              </div>
            )}

            {/* Main column: Agent top, Editor bottom */}
            <div className="flex-1 flex flex-col min-w-0">
              {/* Top: Orchestrator / Agent Panel */}
              <div className="flex-shrink-0 flex flex-col border-b border-surface0" style={{ height: orchExpanded ? '100%' : topSplitHeight }}>
                <div className="flex items-center justify-between px-2 py-0.5 bg-mantle border-b border-surface0">
                  <span className="text-xs font-semibold text-mauve flex items-center gap-1.5">
                    🤖 Orchestrator
                    {isOrchestratorActive && <span className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ backgroundColor: 'var(--vibe-accent)' }} />}
                  </span>
                  <button
                    onClick={() => setOrchExpanded(e => !e)}
                    className="text-xs text-subtext0 hover:text-mauve transition-colors px-1"
                    title={orchExpanded ? 'Restore editor' : 'Expand orchestrator'}
                  >
                    {orchExpanded ? '⊞' : '⊟'}
                  </button>
                </div>
                <div className="flex-1 overflow-hidden">
                  <ErrorBoundary name="Agent">
                    <Suspense fallback={<PanelLoader name="Agent" />}>
                      {visitedRight.has('agent') && <AgentPanel currentPath={currentPath} />}
                    </Suspense>
                  </ErrorBoundary>
                </div>
              </div>

              {/* Resize handle between agent and editor — hidden when expanded */}
              {!orchExpanded && <div className="resize-handle-h cursor-row-resize" onMouseDown={() => setDraggingResize('topsplit')} />}

              {/* Bottom: Editor + tools — kept mounted via CSS display:none when orchestrator is expanded */}
              <div className="flex-1 flex flex-col min-h-0" style={{ display: orchExpanded ? 'none' : undefined }}>
                <TabBar />
                <div className="flex-1 flex min-h-0">
                  {/* Main editor pane — shows Tutor when tutor tab active, BinaryAnalysisPanel for binaries, else CodeEditor */}
                  <div className={`flex-1 flex flex-col min-h-0 ${edSplitFileId ? 'border-r border-surface0' : ''}`}>
                  {edTutorTabActive ? (
                    <ErrorBoundary name="Tutor">
                      <Suspense fallback={<PanelLoader name="Tutor" />}>
                        <TutorPanel />
                      </Suspense>
                    </ErrorBoundary>
                  ) : edComfyTabActive ? (
                    <ErrorBoundary name="ComfyUI Graph">
                      <Suspense fallback={<PanelLoader name="ComfyUI Graph" />}>
                        <ComfyUIEmbedTab
                          workspaceRoot={currentPath || orchestratorCwd || ''}
                          suspendEmbed={showQuickOpen || showCommandPalette || showShortcuts || orchExpanded || !firstRunComplete}
                          onOpenAssetInEditor={(p) => void handleFileOpen(p)}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  ) : activeFile?.binaryInfo ? (
                    <Suspense fallback={<PanelLoader name="Binary Analysis" />}>
                      <BinaryAnalysisPanel
                        filePath={activeFile.path}
                        fileName={activeFile.name}
                        fileSize={activeFile.binaryInfo.fileSize}
                      />
                    </Suspense>
                  ) : activeFile && isMediaFilePath(activeFile.path) ? (
                    <Suspense fallback={<PanelLoader name="Media Viewer" />}>
                      <MediaViewer
                        filePath={activeFile.path}
                        fileName={activeFile.name}
                        workspaceRoot={currentPath || orchestratorCwd || ''}
                        onOpenMediaStudio={() => switchRightPanel('media')}
                      />
                    </Suspense>
                  ) : (
                    <Suspense fallback={<PanelLoader name="Editor" />}>
                      <CodeEditor />
                    </Suspense>
                  )}
                  </div>
                  {/* Split pane — second file side-by-side */}
                  {edSplitFileId && (
                    <div className="flex-1 flex flex-col min-h-0">
                      <div className="flex items-center bg-mantle border-b border-surface0 px-2 py-1 flex-shrink-0">
                        <span className="text-xs text-subtext0 truncate flex-1">
                          {edSplitFileName}
                        </span>
                        <button onClick={() => useEditorStore.getState().closeSplit()}
                          className="text-subtext0 hover:text-red text-xs px-1 cursor-pointer">×</button>
                      </div>
                      {edSplitFile?.binaryInfo ? (
                        <Suspense fallback={<PanelLoader name="Binary Analysis" />}>
                          <BinaryAnalysisPanel
                            filePath={edSplitFile.path}
                            fileName={edSplitFile.name}
                            fileSize={edSplitFile.binaryInfo.fileSize}
                          />
                        </Suspense>
                      ) : edSplitFile && isMediaFilePath(edSplitFile.path) ? (
                        <Suspense fallback={<PanelLoader name="Media Viewer" />}>
                          <MediaViewer
                            filePath={edSplitFile.path}
                            fileName={edSplitFile.name}
                            workspaceRoot={currentPath || orchestratorCwd || ''}
                            onOpenMediaStudio={() => switchRightPanel('media')}
                          />
                        </Suspense>
                      ) : (
                        <Suspense fallback={<PanelLoader name="Editor" />}>
                          <CodeEditor splitFileId={edSplitFileId} />
                        </Suspense>
                      )}
                    </div>
                  )}
                </div>
                <BottomPanelComponent
                  isOpen={showBottom}
                  activeTab={bottomPanel}
                  height={bottomPanelHeight}
                  isDragging={draggingResize === 'bottom'}
                  tabs={BOTTOM_TABS}
                  onTabSelect={switchBottomPanel}
                  onClose={() => setShowBottom(false)}
                  onResizeStart={() => setDraggingResize('bottom')}
                  onLaunchTmuxTerminal={() => {
                    setShowBottom(true);
                    switchBottomPanel('terminal');
                    setTimeout(() => window.dispatchEvent(new CustomEvent('launch-tmux-terminal-tab')), 100);
                  }}
                >
                  {renderBottom()}
                </BottomPanelComponent>
              </div>
            </div>

            {/* Secondary tool panel — sibling to main column so it sits side-by-side */}
            {(showRight && rightPanel !== 'agent') && <div className="resize-handle" onMouseDown={() => setDraggingResize('right')} />}
            <div
              className="flex-shrink-0 overflow-hidden"
              style={{
                width: (showRight && rightPanel !== 'agent') ? rightPanelWidth : 0,
                overflow: 'hidden',
                display: (showRight && rightPanel !== 'agent') ? undefined : 'none',
                transition: draggingResize === 'right' ? 'none' : 'width 220ms cubic-bezier(0.4,0,0.2,1)',
                minWidth: 0,
              }}
            >
              <div className="border-l border-surface0 flex flex-col h-full" style={{ width: rightPanelWidth }}>
                {renderRightPanelHeader(() => setShowRight(false))}
                <div className="flex-1 overflow-hidden">{renderRight()}</div>
              </div>
            </div>
          </>
        )}

        {/* ═══ HORIZONTAL LAYOUT MODES: cursor / hybrid / agent-first / windsurf ═══
            Sidebar | Editor + Bottom Panel | Right Panel */}
        {(layoutMode === 'cursor' || layoutMode === 'hybrid' || layoutMode === 'agent-first' || layoutMode === 'windsurf') && (
          <>
            {/* Sidebar */}
            {showSidebar && (
              <div className="flex-shrink-0 border-r border-surface0 flex" style={{ width: sidebarWidth }}>
                <div className="flex-1 overflow-hidden">
                  <Sidebar currentPath={currentPath} onFileSelect={handleFileOpen} onOpenFolder={openProject} />
                </div>
                <div className="resize-handle" onMouseDown={() => setDraggingResize('sidebar')} />
              </div>
            )}

            {/* Center: Editor + Bottom Panel */}
            <div className="flex-1 flex flex-col min-w-0">
              <TabBar />
              <div className="flex-1 flex flex-col min-h-0">
                <div className="flex-1 flex min-h-0">
                  <div className={`flex-1 flex flex-col min-h-0 ${edSplitFileId ? 'border-r border-surface0' : ''}`}>
                    {edTutorTabActive ? (
                      <ErrorBoundary name="Tutor"><Suspense fallback={<PanelLoader name="Tutor" />}><TutorPanel /></Suspense></ErrorBoundary>
                    ) : edComfyTabActive ? (
                      <ErrorBoundary name="ComfyUI Graph">
                        <Suspense fallback={<PanelLoader name="ComfyUI Graph" />}>
                          <ComfyUIEmbedTab
                            workspaceRoot={currentPath || orchestratorCwd || ''}
                            suspendEmbed={showQuickOpen || showCommandPalette || showShortcuts || !firstRunComplete}
                            onOpenAssetInEditor={(p) => void handleFileOpen(p)}
                          />
                        </Suspense>
                      </ErrorBoundary>
                    ) : activeFile?.binaryInfo ? (
                      <Suspense fallback={<PanelLoader name="Binary Analysis" />}>
                        <BinaryAnalysisPanel
                          filePath={activeFile.path}
                          fileName={activeFile.name}
                          fileSize={activeFile.binaryInfo.fileSize}
                        />
                      </Suspense>
                    ) : activeFile && isMediaFilePath(activeFile.path) ? (
                      <Suspense fallback={<PanelLoader name="Media Viewer" />}>
                        <MediaViewer
                          filePath={activeFile.path}
                          fileName={activeFile.name}
                          workspaceRoot={currentPath || orchestratorCwd || ''}
                          onOpenMediaStudio={() => switchRightPanel('media')}
                        />
                      </Suspense>
                    ) : (
                      <Suspense fallback={<PanelLoader name="Editor" />}>
                        <CodeEditor />
                      </Suspense>
                    )}
                  </div>
                  {edSplitFileId && (
                    <div className="flex-1 flex flex-col min-h-0">
                      <div className="flex items-center bg-mantle border-b border-surface0 px-2 py-1 flex-shrink-0">
                        <span className="text-xs text-subtext0 truncate flex-1">
                          {edSplitFileName}
                        </span>
                        <button onClick={() => useEditorStore.getState().closeSplit()}
                          className="text-subtext0 hover:text-red text-xs px-1 cursor-pointer">×</button>
                      </div>
                      {edSplitFile?.binaryInfo ? (
                        <Suspense fallback={<PanelLoader name="Binary Analysis" />}>
                          <BinaryAnalysisPanel
                            filePath={edSplitFile.path}
                            fileName={edSplitFile.name}
                            fileSize={edSplitFile.binaryInfo.fileSize}
                          />
                        </Suspense>
                      ) : edSplitFile && isMediaFilePath(edSplitFile.path) ? (
                        <Suspense fallback={<PanelLoader name="Media Viewer" />}>
                          <MediaViewer
                            filePath={edSplitFile.path}
                            fileName={edSplitFile.name}
                            workspaceRoot={currentPath || orchestratorCwd || ''}
                            onOpenMediaStudio={() => switchRightPanel('media')}
                          />
                        </Suspense>
                      ) : (
                        <Suspense fallback={<PanelLoader name="Editor" />}>
                          <CodeEditor splitFileId={edSplitFileId} />
                        </Suspense>
                      )}
                    </div>
                  )}
                </div>
                <BottomPanelComponent
                  isOpen={showBottom}
                  activeTab={bottomPanel}
                  height={bottomPanelHeight}
                  isDragging={draggingResize === 'bottom'}
                  tabs={BOTTOM_TABS}
                  onTabSelect={switchBottomPanel}
                  onClose={() => setShowBottom(false)}
                  onResizeStart={() => setDraggingResize('bottom')}
                  onLaunchTmuxTerminal={() => {
                    setShowBottom(true);
                    switchBottomPanel('terminal');
                    setTimeout(() => window.dispatchEvent(new CustomEvent('launch-tmux-terminal-tab')), 100);
                  }}
                >
                  {renderBottom()}
                </BottomPanelComponent>
              </div>
            </div>

            {/* Resize handle */}
            {showRight && (
              <div className="resize-handle" onMouseDown={() => setDraggingResize('right')} />
            )}

            {/* Right Panel — kept mounted via CSS display:none across all horizontal modes with reopen chevron */}
            <div
              className="flex-shrink-0 overflow-hidden border-l border-surface0"
              style={{
                width: showRight ? rightPanelWidth : 0,
                display: showRight ? undefined : 'none',
                transition: (draggingResize === 'right' || layoutMode === 'windsurf') ? 'none' : 'width 220ms cubic-bezier(0.4,0,0.2,1)',
              }}
            >
              <div className="flex flex-col h-full" style={{ width: rightPanelWidth }}>
                {renderRightPanelHeader(() => setShowRight(false))}
                <div className="flex-1 overflow-hidden">{renderRight()}</div>
              </div>
            </div>
            {!showRight && (
              <button
                onClick={() => setShowRight(true)}
                className="flex-shrink-0 w-6 bg-mantle border-l border-surface0 flex items-center justify-center text-subtext0 hover:text-text hover:bg-surface0 relative"
                title={isOrchestratorActive ? 'Show panels (⚡ Orchestrator running)' : 'Show panels'}
              >
                ‹
                {isOrchestratorActive && <span className="absolute top-1 right-0.5 w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: 'var(--vibe-accent)' }} />}
              </button>
            )}
          </>
        )}

      </div>

      <StatusBar onTogglePanel={(panel) => switchRightPanel(panel as RightPanel)} />
      {blockedSaveNotice && (
        <div
          role="status"
          className="fixed bottom-10 right-4 z-50 max-w-md rounded-lg border border-yellow/40 bg-mantle/95 px-3 py-2 text-xs text-yellow shadow-lg flex items-center gap-2"
        >
          <span>⚠</span>
          <span className="flex-1 text-text">{blockedSaveNotice}</span>
          <button
            type="button"
            onClick={() => setBlockedSaveNotice(null)}
            className="text-subtext0 hover:text-text px-1"
            aria-label="Dismiss notice"
          >
            ×
          </button>
        </div>
      )}
      <GamificationOverlay />

      {showQuickOpen && currentPath && (
        <QuickOpen rootPath={currentPath} onClose={() => setShowQuickOpen(false)} />
      )}

      <CommandPalette
        onOpenChange={setShowCommandPalette}
        onSwitchBottomPanel={(p) => switchBottomPanel(p as BottomPanel)}
        onSwitchRightPanel={(p) => switchRightPanel(p as RightPanel)}
        onShowBottom={() => setShowBottom(true)}
        onNewFile={() => {
          useEditorStore.getState().addFile({
            name: 'Untitled',
            path: '',
            content: '',
            language: 'plaintext',
            isModified: false,
          });
        }}
        onOpenFile={() => {
          window.electronAPI
            .openFileDialog({ properties: ['openFile'] })
            .then(r => {
              if (!r.canceled && r.filePaths[0]) {
                handleFileOpen(r.filePaths[0]);
              }
            })
            .catch(err => console.error('[App] Failed to open file dialog:', err));
        }}
      />
    </div>
      <KeyboardShortcutsModal open={showShortcuts} onClose={() => setShowShortcuts(false)} />
      <SessionSwitcher />
      <FirstRunSetup onComplete={() => setFirstRunDismissed(true)} />
      <WalkthroughOverlay enabled={firstRunComplete} />
    </ToastProvider>
  );
};

export default App;
