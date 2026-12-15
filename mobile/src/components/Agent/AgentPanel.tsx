import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList, ScrollView, Modal,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { subscribeEvents } from '../../services/transport';
import {
  vibeApi,
  type RemoteApprovalRequest,
  type RemoteBackgroundActivity,
  type RemoteMcpElicitationRequest,
  type RemoteSessionSummary,
} from '../../services/vibeApi';
import { useConnectionStore } from '../../stores/connectionStore';
import { colors } from '../../theme/colors';
import { selectLatestRewindTurnId } from './rewindUtils';

// ─── Types ─────────────────────────────────────────────────────────

interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool' | 'tool_result';
  content: string;
  toolName?: string;
  success?: boolean;
  timestamp: number;
}

export interface AgentDef {
  id: string;
  name: string;
  icon: string;
  description: string;
}

export const AGENTS: AgentDef[] = [
  { id: 'sisyphus',   name: 'Sisyphus',   icon: '🪨', description: 'General-purpose orchestrator' },
  { id: 'build',      name: 'Build',      icon: '🔨', description: 'Code generation & compilation' },
  { id: 'atlas',      name: 'ATLAS',      icon: '🗺️', description: 'Attack surface mapping' },
  { id: 'junior',     name: 'Junior',     icon: '👶', description: 'Simple tasks, fast execution' },
  { id: 'security',   name: 'Security',   icon: '🛡️', description: 'Security review & vulnerability analysis' },
  { id: 'oracle',     name: 'Oracle',     icon: '🔮', description: 'Deep reasoning & architecture' },
];

const ENGINES = ['pi', 'legacy', 'mythos', 'agent'] as const;
type EngineId = typeof ENGINES[number];
const COMPACTION_MODES = ['hybrid', 'deterministic', 'model'] as const;
type CompactionMode = typeof COMPACTION_MODES[number];

const QUICK_SLASH_COMMANDS = [
  { cmd: '/vplan', desc: 'Plan & implement feature' },
  { cmd: '/review', desc: 'Fresh-eyes code review' },
  { cmd: '/land', desc: 'Push side-branch & open PR' },
  { cmd: '/icm-init', desc: 'Initialize ICM workspace' },
  { cmd: '/icm-validate', desc: 'Validate ICM architecture' },
  { cmd: '/speckit.specify', desc: 'Start Spec-Kit specification' },
  { cmd: '/compact', desc: 'Compact conversation context' },
];

export interface OrchestratorStreamEvent {
  type?: string;
  accumulated?: string;
  delta?: string;
  text?: string;
  content?: string;
  error?: string;
  message?: string;
  sessionId?: string;
  toolName?: string;
  toolCall?: { id?: string; toolId?: string; input?: unknown };
  result?: { success?: boolean; output?: string; error?: string };
  data?: Record<string, unknown>;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    contextLimit?: number;
    readTokensPerSec?: number;
    writeTokensPerSec?: number;
    tokensPerSec?: number;
  };
  metrics?: {
    readTokensPerSec?: number;
    writeTokensPerSec?: number;
    tokensPerSec?: number;
  };
  contextTokens?: number;
  contextLimit?: number;
}

// ─── Component ─────────────────────────────────────────────────────

export function AgentPanel() {
  const { host, apiPort, useSSL, token } = useConnectionStore((s) => s.connection);
  const [agents, setAgents] = useState<AgentDef[]>(AGENTS);
  const [selectedAgent, setSelectedAgent] = useState<string>('sisyphus');
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [input, setInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [cwd, setCwd] = useState<string>('');
  const [error, setError] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const streamingTextRef = useRef('');
  const listRef = useRef<FlatList>(null);

  // Desktop parity execution controls
  const [engine, setEngine] = useState<EngineId>('pi');
  const [planMode, setPlanMode] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);
  const [compactionMode, setCompactionMode] = useState<CompactionMode>('hybrid');
  const [maxIterations, setMaxIterations] = useState<number>(500);
  const [iterInput, setIterInput] = useState('500');
  const [showIterEditor, setShowIterEditor] = useState(false);

  // Drawers / Modals
  const [showAgentPicker, setShowAgentPicker] = useState(false);
  const [showBgDrawer, setShowBgDrawer] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [sessions, setSessions] = useState<RemoteSessionSummary[]>([]);

  // Live Approvals, Background Activities, and MCP Elicitation
  const [pendingApprovals, setPendingApprovals] = useState<RemoteApprovalRequest[]>([]);
  const [selectedApprovalOptions, setSelectedApprovalOptions] = useState<Record<string, string>>({});
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [bgActivities, setBgActivities] = useState<RemoteBackgroundActivity[]>([]);
  const [passiveOptEnabled, setPassiveOptEnabled] = useState(false);
  const [llmMemoryEnabled, setLlmMemoryEnabled] = useState(false);
  const [bgPrefError, setBgPrefError] = useState<string | null>(null);
  const [elicitation, setElicitation] = useState<RemoteMcpElicitationRequest | null>(null);
  const [elicitationAnswer, setElicitationAnswer] = useState('');

  // Live Context & Tokens/sec telemetry
  const [contextUsed, setContextUsed] = useState<number>(0);
  const [contextLimit, setContextLimit] = useState<number>(0);
  const [readTps, setReadTps] = useState<number | null>(null);
  const [writeTps, setWriteTps] = useState<number | null>(null);

  const addMessage = useCallback((msg: Omit<AgentMessage, 'id' | 'timestamp'>) => {
    const newMsg: AgentMessage = {
      ...msg,
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, newMsg]);
  }, []);

  // Hydrate desktop state, full agent list (+ custom personas), and background activities
  const hydrateDesktopState = useCallback(async () => {
    const [stateRes, agentsRes, personasRes, bgRes] = await Promise.all([
      vibeApi.getOrchestratorState(),
      vibeApi.listAgents(),
      vibeApi.listCustomPersonas(),
      vibeApi.listBackgroundActivities(),
    ]);

    if (stateRes.success && stateRes.result?.state) {
      const st = stateRes.result.state;
      if (st.cwd) setCwd(st.cwd);
      if (st.activeAgent) setSelectedAgent(st.activeAgent);
      if (st.sessionId) setSessionId(st.sessionId);
      if (typeof st.isRunning === 'boolean') setIsRunning(st.isRunning);
      if (st.engine && ENGINES.includes(st.engine as EngineId)) setEngine(st.engine as EngineId);
      if (typeof st.autoApprove === 'boolean') setAutoApprove(st.autoApprove);
      if (st.compactionMode && COMPACTION_MODES.includes(st.compactionMode)) setCompactionMode(st.compactionMode);
      if (typeof st.passiveOptimizationEnabled === 'boolean') setPassiveOptEnabled(st.passiveOptimizationEnabled);
      if (typeof st.llmMemoryExtractionEnabled === 'boolean') setLlmMemoryEnabled(st.llmMemoryExtractionEnabled);
    }

    const remoteAgents: AgentDef[] = [];
    const seen = new Set<string>();
    const rawAgents = agentsRes.result?.agents ?? [];
    for (const a of rawAgents) {
      if (!a?.id || seen.has(a.id)) continue;
      seen.add(a.id);
      const fallback = AGENTS.find((x) => x.id === a.id);
      remoteAgents.push({
        id: a.id,
        name: a.name || a.id,
        icon: a.icon || fallback?.icon || '🤖',
        description: a.description || fallback?.description || 'Orchestrator agent',
      });
    }
    const rawPersonas = personasRes.result?.personas ?? [];
    for (const p of rawPersonas) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      remoteAgents.push({
        id: p.id,
        name: `${p.name || p.id} (Custom)`,
        icon: p.icon || '✨',
        description: p.description || 'Custom persona',
      });
    }
    if (remoteAgents.length > 0) {
      setAgents(remoteAgents);
    }

    if (bgRes.success && bgRes.result) {
      if (Array.isArray(bgRes.result.activities)) {
        setBgActivities(bgRes.result.activities);
      }
      if (bgRes.result.preferences) {
        if (typeof bgRes.result.preferences.passiveOptimizationEnabled === 'boolean') {
          setPassiveOptEnabled(bgRes.result.preferences.passiveOptimizationEnabled);
        }
        if (typeof bgRes.result.preferences.llmMemoryExtractionEnabled === 'boolean') {
          setLlmMemoryEnabled(bgRes.result.preferences.llmMemoryExtractionEnabled);
        }
      }
    }
  }, []);

  useEffect(() => {
    void hydrateDesktopState();
  }, [hydrateDesktopState, host, apiPort, useSSL, token]);

  // Subscribe to ALL relevant desktop push events via /api/events SSE
  useEffect(() => {
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleStreamFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        setStreamingText(streamingTextRef.current);
      }, 60);
    };
    const clearStreamFlush = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    };

    const off = subscribeEvents((e) => {
      if (e.channel === 'orchestrator:background-activities') {
        const list = e.args[0];
        if (Array.isArray(list)) {
          setBgActivities(list as RemoteBackgroundActivity[]);
        }
        return;
      }

      if (e.channel === 'orchestrator:approval_request') {
        const req = e.args[0] as RemoteApprovalRequest | undefined;
        if (req?.approvalId) {
          setPendingApprovals((prev) =>
            prev.some((p) => p.approvalId === req.approvalId) ? prev : [...prev, req],
          );
        }
        return;
      }

      if (e.channel === 'mcp:elicitation-request') {
        const req = e.args[0] as RemoteMcpElicitationRequest | undefined;
        if (req?.requestId) {
          setElicitation(req);
          setElicitationAnswer('');
        }
        return;
      }

      if (e.channel !== 'orchestrator:stream') return;
      const ev = e.args[0] as OrchestratorStreamEvent | undefined;
      if (!ev) return;

      // Capture context & tok/s metrics from any event carrying them
      if (typeof ev.contextTokens === 'number') setContextUsed(ev.contextTokens);
      if (typeof ev.contextLimit === 'number') setContextLimit(ev.contextLimit);
      if (ev.usage) {
        if (typeof ev.usage.promptTokens === 'number') setContextUsed(ev.usage.promptTokens);
        if (typeof ev.usage.contextLimit === 'number') setContextLimit(ev.usage.contextLimit);
        if (typeof ev.usage.readTokensPerSec === 'number') setReadTps(ev.usage.readTokensPerSec);
        if (typeof ev.usage.writeTokensPerSec === 'number') setWriteTps(ev.usage.writeTokensPerSec);
        else if (typeof ev.usage.tokensPerSec === 'number') setWriteTps(ev.usage.tokensPerSec);
      }
      if (ev.metrics) {
        if (typeof ev.metrics.readTokensPerSec === 'number') setReadTps(ev.metrics.readTokensPerSec);
        if (typeof ev.metrics.writeTokensPerSec === 'number') setWriteTps(ev.metrics.writeTokensPerSec);
        else if (typeof ev.metrics.tokensPerSec === 'number') setWriteTps(ev.metrics.tokensPerSec);
      }

      // Desktop approval-gate emits approvals as custom stream events
      if (ev.type === 'custom' && ev.data) {
        const subType = ev.data.subType;
        if (subType === 'approval_request' && typeof ev.data.approvalId === 'string') {
          const req: RemoteApprovalRequest = {
            approvalId: ev.data.approvalId,
            toolId: typeof ev.data.toolId === 'string' ? ev.data.toolId : (typeof ev.data.toolName === 'string' ? ev.data.toolName : 'tool'),
            toolName: typeof ev.data.toolName === 'string' ? ev.data.toolName : undefined,
            description: typeof ev.data.description === 'string' ? ev.data.description : undefined,
            args: (ev.data.args && typeof ev.data.args === 'object') ? (ev.data.args as Record<string, unknown>) : undefined,
            reason: typeof ev.data.reason === 'string' ? ev.data.reason : undefined,
            kind: typeof ev.data.kind === 'string' ? (ev.data.kind as RemoteApprovalRequest['kind']) : undefined,
            targetPath: typeof ev.data.targetPath === 'string' ? ev.data.targetPath : undefined,
            options: Array.isArray(ev.data.options) ? (ev.data.options as RemoteApprovalRequest['options']) : undefined,
          };
          setPendingApprovals((prev) =>
            prev.some((p) => p.approvalId === req.approvalId) ? prev : [...prev, req],
          );
          return;
        }
        if (subType === 'approval_cancelled' && typeof ev.data.approvalId === 'string') {
          const cancelledId = ev.data.approvalId;
          setPendingApprovals((prev) => prev.filter((p) => p.approvalId !== cancelledId));
          setSelectedApprovalOptions((prev) => {
            if (!(cancelledId in prev)) return prev;
            const next = { ...prev };
            delete next[cancelledId];
            return next;
          });
          return;
        }
      }

      if (ev.type === 'done') {
        clearStreamFlush();
        if (ev.sessionId) setSessionId(ev.sessionId);
        const finalContent = streamingTextRef.current.trim();
        if (finalContent) {
          addMessage({ role: 'assistant', content: finalContent });
        }
        streamingTextRef.current = '';
        setStreamingText('');
        setIsRunning(false);
        return;
      }

      if (ev.type === 'error') {
        clearStreamFlush();
        const errText = ev.error || ev.message || 'Orchestrator error';
        setError(errText);
        addMessage({ role: 'system', content: `Error: ${errText}` });
        streamingTextRef.current = '';
        setStreamingText('');
        setIsRunning(false);
        return;
      }

      if (ev.type === 'tool_call_start') {
        const toolName = ev.toolCall?.toolId || ev.toolName || 'tool';
        const argsPreview = ev.toolCall?.input ? ` ${JSON.stringify(ev.toolCall.input).slice(0, 140)}` : '';
        addMessage({ role: 'tool', toolName, content: `${toolName}${argsPreview}` });
        return;
      }

      if (ev.type === 'tool_call_end' || ev.type === 'tool_call_result' || ev.type === 'tool_result') {
        const toolName = ev.toolCall?.toolId || ev.toolName || 'tool';
        const out = ev.result?.output ?? ev.result?.error ?? ev.content ?? '';
        addMessage({
          role: 'tool_result',
          toolName,
          success: ev.result?.success !== false,
          content: String(out).slice(0, 400) || '(no output)',
        });
        return;
      }

      if (typeof ev.accumulated === 'string') {
        streamingTextRef.current = ev.accumulated;
        scheduleStreamFlush();
      } else if (ev.type === 'text') {
        const delta = ev.delta ?? ev.text ?? ev.content ?? '';
        if (delta) {
          streamingTextRef.current += delta;
          scheduleStreamFlush();
        }
      }
    });
    return () => {
      clearStreamFlush();
      streamingTextRef.current = '';
      setStreamingText('');
      off();
    };
  }, [addMessage, host, apiPort, useSSL, token]);

  const sendPrompt = useCallback(async () => {
    const text = input.trim();
    if (!text || isRunning) return;

    if (text === '/compact') {
      setInput('');
      const res = await vibeApi.compactContext();
      addMessage({
        role: 'system',
        content: res.success && res.result?.success ? 'Context compacted.' : `Compact failed: ${res.error || res.result?.error || 'unknown'}`,
      });
      return;
    }

    setInput('');
    setError('');
    addMessage({ role: 'user', content: text });
    setIsRunning(true);
    streamingTextRef.current = '';
    setStreamingText('');

    const res = await vibeApi.sendPrompt(text, {
      agentId: selectedAgent,
      maxIterations,
      autoApprove,
      engine,
      planMode,
    });

    if (!res.success || res.result?.error) {
      const errMsg = res.error || res.result?.error || 'Failed to reach desktop orchestrator';
      setError(errMsg);
      addMessage({ role: 'system', content: `Error: ${errMsg}` });
      setIsRunning(false);
    } else if (res.result?.sessionId) {
      setSessionId(res.result.sessionId);
    }
  }, [input, isRunning, selectedAgent, maxIterations, autoApprove, engine, planMode, addMessage]);

  const handleApprovalDecision = useCallback(
    async (req: RemoteApprovalRequest, approved: boolean, scope?: 'once' | 'run' | 'always', optionId?: string) => {
      const isScoped = approved && (scope === 'run' || scope === 'always');
      if (isScoped && !optionId) {
        setError('Select a rule option before choosing Run or Always.');
        return;
      }
      const res = await vibeApi.respondApproval(req.approvalId, approved, scope, isScoped ? optionId : undefined);
      if (res.success) {
        setPendingApprovals((prev) => prev.filter((p) => p.approvalId !== req.approvalId));
        setSelectedApprovalOptions((prev) => {
          if (!(req.approvalId in prev)) return prev;
          const next = { ...prev };
          delete next[req.approvalId];
          return next;
        });
        addMessage({
          role: 'system',
          content: `${approved ? 'Approved' : 'Denied'} ${req.toolName || req.toolId}${scope ? ` (${scope})` : ''}`,
        });
      } else {
        setError(res.error || 'Failed to deliver approval response');
      }
    },
    [addMessage],
  );

  const handleElicitationResponse = useCallback(
    async (action: 'accept' | 'decline' | 'cancel') => {
      if (!elicitation) return;
      const content = action === 'accept' ? { response: elicitationAnswer } : undefined;
      await vibeApi.respondMcpElicitation(elicitation.requestId, { action, content });
      setElicitation(null);
      setElicitationAnswer('');
    },
    [elicitation, elicitationAnswer],
  );

  const handleToggleAutoApprove = useCallback(async () => {
    const next = !autoApprove;
    setAutoApprove(next);
    const res = await vibeApi.setAutoApprove(next);
    if (!res.success) setAutoApprove(!next);
  }, [autoApprove]);

  const handleCycleCompaction = useCallback(async () => {
    const idx = COMPACTION_MODES.indexOf(compactionMode);
    const next = COMPACTION_MODES[(idx + 1) % COMPACTION_MODES.length];
    setCompactionMode(next);
    await vibeApi.setCompactionMode(next);
  }, [compactionMode]);

  const handleCycleEngine = useCallback(() => {
    const idx = ENGINES.indexOf(engine);
    setEngine(ENGINES[(idx + 1) % ENGINES.length]);
  }, [engine]);

  const handleToggleBgPref = useCallback(
    async (key: 'passiveOptimizationEnabled' | 'llmMemoryExtractionEnabled', next: boolean) => {
      setBgPrefError(null);
      const res = await vibeApi.setBackgroundPreferences({ [key]: next });
      if (!res.success || res.result?.success === false) {
        setBgPrefError(res.error || res.result?.error || 'Failed to persist preference');
        return;
      }
      if (key === 'passiveOptimizationEnabled') setPassiveOptEnabled(next);
      else setLlmMemoryEnabled(next);
    },
    [],
  );

  const openSessionDrawer = useCallback(async () => {
    setShowSessions((v) => !v);
    const res = await vibeApi.listSessions();
    if (res.success && Array.isArray(res.result?.sessions)) {
      setSessions(res.result.sessions);
    }
  }, []);

  const handleRewindLast = useCallback(async () => {
    const turnsRes = await vibeApi.listUndoTurns();
    const turns = turnsRes.result?.turns ?? [];
    if (turns.length === 0) {
      addMessage({ role: 'system', content: 'No turns available to rewind.' });
      return;
    }
    // Desktop undoManager.getUndoableTurns() returns most-recent turn first with `turnEntryId`
    const turnId = selectLatestRewindTurnId(turns);
    if (!turnId) {
      addMessage({ role: 'system', content: 'Rewind failed: missing turn identifier.' });
      return;
    }
    const res = await vibeApi.undoTurn(turnId, 'conversation');
    addMessage({
      role: 'system',
      content: res.success && res.result?.success ? `Rewound turn ${turnId.slice(0, 8)}.` : `Rewind failed: ${res.error || res.result?.error || 'unknown'}`,
    });
  }, [addMessage]);

  // Throttle scroll-to-end without resetting an active timer during fast token streaming
  useEffect(() => {
    if (messages.length > 0 && scrollTimerRef.current === null) {
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        listRef.current?.scrollToEnd({ animated: true });
      }, 80);
    }
  }, [messages.length, streamingText]);

  // Separate unmount cleanup for the throttled scroll timer
  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
    };
  }, []);

  const currentAgent = agents.find((a) => a.id === selectedAgent) ?? AGENTS[0];
  const showSlashChips = input.startsWith('/');
  const matchingSlash = showSlashChips
    ? QUICK_SLASH_COMMANDS.filter((s) => s.cmd.startsWith(input.trim().toLowerCase()))
    : [];
  const ctxPct = contextLimit > 0 ? Math.min(100, Math.round((contextUsed / contextLimit) * 100)) : null;

  return (
    <View style={styles.container}>
      {/* Top Header */}
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.agentSelector}
          onPress={() => setShowAgentPicker((v) => !v)}
        >
          <Text style={styles.agentIcon}>{currentAgent.icon}</Text>
          <View style={{ maxWidth: 130 }}>
            <Text style={styles.agentName} numberOfLines={1}>{currentAgent.name}</Text>
            <Text style={styles.agentSub} numberOfLines={1}>{host}:{apiPort}</Text>
          </View>
          <Text style={styles.chevron}>{showAgentPicker ? '▲' : '▼'}</Text>
        </TouchableOpacity>

        <View style={styles.headerActions}>
          <TouchableOpacity
            style={[styles.pillBtn, bgActivities.length > 0 && styles.pillBtnActive]}
            onPress={() => setShowBgDrawer((v) => !v)}
          >
            <Text style={styles.pillBtnText}>⚙ {bgActivities.length}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.pillBtn} onPress={openSessionDrawer}>
            <Text style={styles.pillBtnText}>🗂</Text>
          </TouchableOpacity>
          {isRunning && (
            <TouchableOpacity
              style={[styles.pillBtn, styles.abortBtn]}
              onPress={() => void vibeApi.abortRun()}
            >
              <Text style={[styles.pillBtnText, { color: colors.red }]}>■ Stop</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>

      {/* Execution Controls Strip */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.controlsBar}
        contentContainerStyle={styles.controlsContent}
      >
        <TouchableOpacity style={styles.chip} onPress={handleCycleEngine}>
          <Text style={styles.chipText}>Engine: {engine}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.chip, planMode && styles.chipOnBlue]}
          onPress={() => setPlanMode((v) => !v)}
        >
          <Text style={[styles.chipText, planMode && { color: colors.blue }]}>
            {planMode ? 'Plan: ON' : 'Plan: OFF'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.chip, autoApprove && styles.chipOnWarn]}
          onPress={handleToggleAutoApprove}
        >
          <Text style={[styles.chipText, autoApprove && { color: colors.yellow }]}>
            {autoApprove ? 'Auto-Approve' : 'Ask Risky'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.chip} onPress={handleCycleCompaction}>
          <Text style={styles.chipText}>Compact: {compactionMode}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.chip}
          onPress={() => setShowIterEditor((v) => !v)}
        >
          <Text style={styles.chipText}>
            Steps: {maxIterations === 0 ? '∞' : maxIterations}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.chip} onPress={() => void vibeApi.compactContext()}>
          <Text style={styles.chipText}>🗜 Compact Now</Text>
        </TouchableOpacity>
      </ScrollView>

      {showIterEditor && (
        <View style={styles.iterRow}>
          <Text style={styles.iterLabel}>Max Steps (0 = unlimited):</Text>
          <TextInput
            value={iterInput}
            onChangeText={setIterInput}
            keyboardType="numeric"
            style={styles.iterInput}
          />
          <TouchableOpacity
            style={styles.smallActionBtn}
            onPress={() => {
              const parsed = parseInt(iterInput, 10);
              const val = Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
              setMaxIterations(val);
              setIterInput(String(val));
              setShowIterEditor(false);
            }}
          >
            <Text style={styles.smallActionText}>Apply</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.smallActionBtn}
            onPress={() => {
              setMaxIterations(0);
              setIterInput('0');
              setShowIterEditor(false);
            }}
          >
            <Text style={styles.smallActionText}>∞ (0)</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Agent Picker Drawer */}
      {showAgentPicker && (
        <ScrollView style={styles.dropdown} nestedScrollEnabled>
          {agents.map((a) => (
            <TouchableOpacity
              key={a.id}
              style={[styles.dropdownItem, a.id === selectedAgent && styles.dropdownItemActive]}
              onPress={() => {
                setSelectedAgent(a.id);
                setShowAgentPicker(false);
                void vibeApi.switchAgent(a.id);
              }}
            >
              <Text style={styles.dropdownIcon}>{a.icon}</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.dropdownTitle}>{a.name}</Text>
                <Text style={styles.dropdownDesc} numberOfLines={1}>{a.description}</Text>
              </View>
            </TouchableOpacity>
          ))}
        </ScrollView>
      )}

      {/* Sessions Drawer */}
      {showSessions && (
        <View style={styles.drawer}>
          <View style={styles.drawerHeader}>
            <Text style={styles.drawerTitle}>Sessions ({sessions.length})</Text>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TouchableOpacity
                style={styles.smallActionBtn}
                onPress={async () => {
                  await vibeApi.newSession(cwd || undefined);
                  setMessages([]);
                  setSessionId(null);
                  setShowSessions(false);
                }}
              >
                <Text style={styles.smallActionText}>+ New</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.smallActionBtn}
                onPress={async () => {
                  const res = await vibeApi.forkSession();
                  if (res.result?.sessionId) setSessionId(res.result.sessionId);
                  addMessage({ role: 'system', content: 'Forked current session.' });
                  setShowSessions(false);
                }}
              >
                <Text style={styles.smallActionText}>⑂ Fork</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.smallActionBtn} onPress={handleRewindLast}>
                <Text style={styles.smallActionText}>↶ Rewind</Text>
              </TouchableOpacity>
            </View>
          </View>
          <ScrollView style={{ maxHeight: 150 }}>
            {sessions.slice(0, 12).map((s) => (
              <TouchableOpacity
                key={s.id}
                style={[styles.sessionRow, s.id === sessionId && styles.dropdownItemActive]}
                onPress={async () => {
                  await vibeApi.loadSession(s.id);
                  setSessionId(s.id);
                  setShowSessions(false);
                  addMessage({ role: 'system', content: `Loaded session ${s.title || s.id.slice(0, 8)}` });
                }}
              >
                <Text style={styles.sessionTitle} numberOfLines={1}>{s.title || s.id.slice(0, 12)}</Text>
                <Text style={styles.sessionMeta}>{s.messageCount ?? 0} msgs</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      {/* Background Activity Monitor Drawer */}
      {showBgDrawer && (
        <View style={styles.drawer}>
          <View style={styles.drawerHeader}>
            <Text style={styles.drawerTitle}>Background Agents ({bgActivities.length})</Text>
            {bgActivities.length > 0 && (
              <TouchableOpacity
                style={[styles.smallActionBtn, { borderColor: colors.red }]}
                onPress={() => void vibeApi.stopAllBackgroundActivities()}
              >
                <Text style={[styles.smallActionText, { color: colors.red }]}>Stop All</Text>
              </TouchableOpacity>
            )}
          </View>
          {bgActivities.length === 0 ? (
            <Text style={styles.emptySubText}>No background LLM tasks running.</Text>
          ) : (
            bgActivities.map((act) => (
              <View key={act.id} style={styles.bgRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.bgLabel} numberOfLines={1}>
                    {act.label} ({act.kind})
                  </Text>
                  <Text style={styles.bgMeta}>
                    {act.status}{act.model ? ` · ${act.model}` : ''}
                    {act.lastError ? ` · ${act.lastError}` : ''}
                  </Text>
                </View>
                <TouchableOpacity
                  style={[styles.smallActionBtn, { borderColor: colors.red }]}
                  onPress={() => void vibeApi.stopBackgroundActivity(act.id)}
                >
                  <Text style={[styles.smallActionText, { color: colors.red }]}>
                    {act.status === 'failed-stop' ? 'Retry' : 'Stop'}
                  </Text>
                </TouchableOpacity>
              </View>
            ))
          )}
          <View style={styles.bgPrefs}>
            <TouchableOpacity
              style={styles.prefToggleRow}
              onPress={() => void handleToggleBgPref('passiveOptimizationEnabled', !passiveOptEnabled)}
            >
              <Text style={styles.prefLabel}>Background Optimization</Text>
              <Text style={[styles.prefBadge, passiveOptEnabled && { color: colors.green }]}>
                {passiveOptEnabled ? 'ON' : 'OFF'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.prefToggleRow}
              onPress={() => void handleToggleBgPref('llmMemoryExtractionEnabled', !llmMemoryEnabled)}
            >
              <Text style={styles.prefLabel}>LLM Memory Extraction (opt-in)</Text>
              <Text style={[styles.prefBadge, llmMemoryEnabled && { color: colors.green }]}>
                {llmMemoryEnabled ? 'ON' : 'OFF'}
              </Text>
            </TouchableOpacity>
            {bgPrefError && <Text style={styles.errInline}>{bgPrefError}</Text>}
          </View>
        </View>
      )}

      {/* Live Tool Approval Cards */}
      {pendingApprovals.map((req) => {
        const offeredOptions = Array.isArray(req.options) ? req.options : [];
        const selectedOptionId = selectedApprovalOptions[req.approvalId];
        const canSendScoped = offeredOptions.length > 0 && Boolean(selectedOptionId);
        return (
          <View key={req.approvalId} style={styles.approvalCard}>
            <View style={styles.approvalHeader}>
              <Text style={styles.approvalTitle}>
                🔐 Approval Required: {req.toolName || req.toolId}
              </Text>
              {req.kind && <Text style={styles.approvalBadge}>{req.kind.toUpperCase()}</Text>}
            </View>
            {req.reason && <Text style={styles.approvalReason}>{req.reason}</Text>}
            {req.targetPath && <Text style={styles.approvalPath}>{req.targetPath}</Text>}
            {req.args && (
              <Text style={styles.approvalArgs} numberOfLines={4}>
                {JSON.stringify(req.args, null, 2)}
              </Text>
            )}
            {offeredOptions.length > 0 && (
              <View style={styles.approvalOptionsWrap}>
                <Text style={styles.approvalOptionHint}>Select rule for Run / Always:</Text>
                <View style={styles.approvalOptionList}>
                  {offeredOptions.map((opt) => {
                    const active = selectedOptionId === opt.id;
                    return (
                      <TouchableOpacity
                        key={opt.id}
                        style={[styles.approvalOptionChip, active && styles.approvalOptionChipActive]}
                        onPress={() =>
                          setSelectedApprovalOptions((prev) => ({ ...prev, [req.approvalId]: opt.id }))
                        }
                      >
                        <Text
                          style={[styles.approvalOptionText, active && styles.approvalOptionTextActive]}
                          numberOfLines={1}
                        >
                          {opt.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}
            <View style={styles.approvalActions}>
              <TouchableOpacity
                style={[styles.approvalBtn, styles.denyBtn]}
                onPress={() => void handleApprovalDecision(req, false)}
              >
                <Text style={styles.denyBtnText}>Deny</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.approvalBtn, styles.allowBtn]}
                onPress={() => void handleApprovalDecision(req, true, 'once')}
              >
                <Text style={styles.allowBtnText}>Once</Text>
              </TouchableOpacity>
              {offeredOptions.length > 0 && (
                <>
                  <TouchableOpacity
                    style={[styles.approvalBtn, styles.allowBtn, !canSendScoped && styles.approvalBtnDisabled]}
                    disabled={!canSendScoped}
                    onPress={() => void handleApprovalDecision(req, true, 'run', selectedOptionId)}
                  >
                    <Text style={styles.allowBtnText}>Run</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.approvalBtn, styles.alwaysBtn, !canSendScoped && styles.approvalBtnDisabled]}
                    disabled={!canSendScoped}
                    onPress={() => void handleApprovalDecision(req, true, 'always', selectedOptionId)}
                  >
                    <Text style={styles.alwaysBtnText}>Always</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </View>
        );
      })}

      {/* Messages Transcript */}
      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={(m) => m.id}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyIcon}>{currentAgent.icon}</Text>
            <Text style={styles.emptyTitle}>{currentAgent.name} Orchestrator</Text>
            <Text style={styles.emptySub}>
              Full remote desktop control — approvals, sessions, background agents, and streaming tool calls.
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <View
            style={[
              styles.msgBubble,
              item.role === 'user' && styles.userBubble,
              item.role === 'assistant' && styles.assistantBubble,
              item.role === 'tool' && styles.toolCallBubble,
              item.role === 'tool_result' && styles.toolResultBubble,
              item.role === 'system' && styles.systemBubble,
            ]}
          >
            {item.role === 'tool' && (
              <Text style={styles.toolCallLabel}>⚡ {item.toolName || 'tool'}</Text>
            )}
            {item.role === 'tool_result' && (
              <Text style={[styles.toolResultLabel, item.success === false && { color: colors.red }]}>
                {item.success === false ? '✗' : '✓'} {item.toolName || 'result'}
              </Text>
            )}
            <Text
              style={[
                styles.msgText,
                (item.role === 'tool' || item.role === 'tool_result') && styles.monoText,
                item.role === 'system' && { color: colors.subtext0, fontSize: 12 },
              ]}
            >
              {item.content}
            </Text>
          </View>
        )}
        ListFooterComponent={
          streamingText ? (
            <View style={[styles.msgBubble, styles.assistantBubble]}>
              <Text style={styles.msgText}>{streamingText}</Text>
            </View>
          ) : isRunning ? (
            <View style={styles.runningRow}>
              <ActivityIndicator size="small" color={colors.mauve} />
              <Text style={styles.runningText}>Running on desktop…</Text>
            </View>
          ) : null
        }
      />

      {error ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText} numberOfLines={2}>{error}</Text>
          <TouchableOpacity onPress={() => setError('')}>
            <Text style={styles.errorDismiss}>✕</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Slash Command Autocomplete Chips */}
      {matchingSlash.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.slashBar}>
          {matchingSlash.map((s) => (
            <TouchableOpacity
              key={s.cmd}
              style={styles.slashChip}
              onPress={() => setInput(`${s.cmd} `)}
            >
              <Text style={styles.slashCmd}>{s.cmd}</Text>
              <Text style={styles.slashDesc}>{s.desc}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      )}

      {/* Telemetry Footer Bar (CWD, Context %, Read/Write tok/s) */}
      <View style={styles.telemetryBar}>
        <Text style={styles.telemetryText} numberOfLines={1}>
          📁 {cwd ? cwd.split('/').filter(Boolean).pop() : 'no cwd'}
        </Text>
        <View style={styles.telemetryRight}>
          {ctxPct !== null && (
            <Text style={[styles.telemetryMetric, ctxPct >= 85 && { color: colors.yellow }]}>
              Ctx {ctxPct}%
            </Text>
          )}
          {(readTps !== null || writeTps !== null) && (
            <Text style={styles.telemetryMetric}>
              {readTps !== null ? `R ${readTps.toFixed(0)}` : ''}
              {readTps !== null && writeTps !== null ? ' / ' : ''}
              {writeTps !== null ? `W ${writeTps.toFixed(1)}` : ''} tok/s
            </Text>
          )}
        </View>
      </View>

      {/* Prompt Input Bar */}
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder={`Prompt ${currentAgent.name} (or /command)…`}
          placeholderTextColor={colors.overlay0}
          multiline
          maxLength={8000}
          onSubmitEditing={sendPrompt}
        />
        <TouchableOpacity
          style={[styles.sendBtn, (!input.trim() || isRunning) && styles.sendBtnDisabled]}
          onPress={sendPrompt}
          disabled={!input.trim() || isRunning}
        >
          <Text style={styles.sendBtnText}>↑</Text>
        </TouchableOpacity>
      </View>

      {/* MCP Elicitation Modal */}
      <Modal visible={Boolean(elicitation)} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>MCP Input Request ({elicitation?.serverId})</Text>
            <Text style={styles.modalBody}>{elicitation?.message}</Text>
            <TextInput
              value={elicitationAnswer}
              onChangeText={setElicitationAnswer}
              placeholder="Enter response…"
              placeholderTextColor={colors.overlay0}
              style={styles.modalInput}
            />
            <View style={styles.approvalActions}>
              <TouchableOpacity
                style={[styles.approvalBtn, styles.denyBtn]}
                onPress={() => void handleElicitationResponse('decline')}
              >
                <Text style={styles.denyBtnText}>Decline</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.approvalBtn, styles.allowBtn]}
                onPress={() => void handleElicitationResponse('accept')}
              >
                <Text style={styles.allowBtnText}>Accept</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 10, paddingVertical: 8, backgroundColor: colors.mantle,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  agentSelector: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  agentIcon: { fontSize: 18 },
  agentName: { color: colors.text, fontSize: 14, fontWeight: '700' },
  agentSub: { color: colors.overlay1, fontSize: 10 },
  chevron: { color: colors.subtext0, fontSize: 10 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pillBtn: {
    paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6,
    backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1,
  },
  pillBtnActive: { borderColor: colors.mauve, backgroundColor: 'rgba(203,166,247,0.16)' },
  abortBtn: { borderColor: colors.red, backgroundColor: 'rgba(243,139,168,0.12)' },
  pillBtnText: { color: colors.text, fontSize: 11, fontWeight: '600' },
  controlsBar: { maxHeight: 38, backgroundColor: colors.crust, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  controlsContent: { alignItems: 'center', paddingHorizontal: 8, gap: 6 },
  chip: {
    paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12,
    backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1,
  },
  chipOnBlue: { borderColor: colors.blue, backgroundColor: 'rgba(137,180,250,0.15)' },
  chipOnWarn: { borderColor: colors.yellow, backgroundColor: 'rgba(249,226,175,0.15)' },
  chipText: { color: colors.subtext1, fontSize: 11, fontWeight: '600' },
  iterRow: {
    flexDirection: 'row', alignItems: 'center', gap: 6, padding: 8,
    backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  iterLabel: { color: colors.subtext0, fontSize: 11 },
  iterInput: {
    width: 64, paddingHorizontal: 6, paddingVertical: 2, backgroundColor: colors.base,
    color: colors.text, borderRadius: 4, borderWidth: 1, borderColor: colors.surface1, fontSize: 12,
  },
  dropdown: {
    maxHeight: 240, backgroundColor: colors.mantle,
    borderBottomWidth: 1, borderBottomColor: colors.surface1,
  },
  dropdownItem: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  dropdownItemActive: { backgroundColor: 'rgba(137,180,250,0.14)' },
  dropdownIcon: { fontSize: 16 },
  dropdownTitle: { color: colors.text, fontSize: 13, fontWeight: '600' },
  dropdownDesc: { color: colors.subtext0, fontSize: 11 },
  drawer: {
    padding: 10, backgroundColor: colors.mantle,
    borderBottomWidth: 1, borderBottomColor: colors.surface1,
  },
  drawerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  drawerTitle: { color: colors.text, fontSize: 12, fontWeight: '700' },
  smallActionBtn: {
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: 5,
    backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1,
  },
  smallActionText: { color: colors.text, fontSize: 11, fontWeight: '600' },
  sessionRow: {
    flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, paddingHorizontal: 8,
    borderRadius: 6,
  },
  sessionTitle: { color: colors.text, fontSize: 12, flex: 1 },
  sessionMeta: { color: colors.overlay1, fontSize: 11 },
  bgRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.surface0,
  },
  bgLabel: { color: colors.text, fontSize: 12, fontWeight: '600' },
  bgMeta: { color: colors.subtext0, fontSize: 10 },
  bgPrefs: {
    marginTop: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.surface0, gap: 6,
  },
  prefToggleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  prefLabel: { color: colors.subtext1, fontSize: 11 },
  prefBadge: { color: colors.overlay1, fontSize: 11, fontWeight: '700' },
  errInline: { color: colors.red, fontSize: 11 },
  emptySubText: { color: colors.subtext0, fontSize: 11 },
  approvalCard: {
    margin: 8, padding: 10, borderRadius: 10, backgroundColor: 'rgba(249,226,175,0.12)',
    borderWidth: 1, borderColor: colors.yellow, gap: 6,
  },
  approvalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  approvalTitle: { color: colors.yellow, fontSize: 12, fontWeight: '700', flex: 1 },
  approvalBadge: { color: colors.peach, fontSize: 10, fontWeight: '700' },
  approvalReason: { color: colors.text, fontSize: 11 },
  approvalPath: { color: colors.blue, fontSize: 11, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  approvalArgs: {
    color: colors.subtext1, fontSize: 10, backgroundColor: colors.crust,
    padding: 6, borderRadius: 6, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  approvalOptionsWrap: { gap: 4, marginTop: 2 },
  approvalOptionHint: { color: colors.subtext0, fontSize: 10 },
  approvalOptionList: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  approvalOptionChip: {
    paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6,
    backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1,
  },
  approvalOptionChipActive: {
    backgroundColor: 'rgba(137,180,250,0.2)', borderColor: colors.blue,
  },
  approvalOptionText: { color: colors.subtext1, fontSize: 10 },
  approvalOptionTextActive: { color: colors.blue, fontWeight: '700' },
  approvalBtnDisabled: { opacity: 0.4 },
  approvalActions: { flexDirection: 'row', gap: 6, marginTop: 4 },
  approvalBtn: { flex: 1, paddingVertical: 7, borderRadius: 6, alignItems: 'center', borderWidth: 1 },
  denyBtn: { backgroundColor: 'rgba(243,139,168,0.14)', borderColor: colors.red },
  denyBtnText: { color: colors.red, fontSize: 11, fontWeight: '700' },
  allowBtn: { backgroundColor: 'rgba(166,227,161,0.14)', borderColor: colors.green },
  allowBtnText: { color: colors.green, fontSize: 11, fontWeight: '700' },
  alwaysBtn: { backgroundColor: 'rgba(137,180,250,0.14)', borderColor: colors.blue },
  alwaysBtnText: { color: colors.blue, fontSize: 11, fontWeight: '700' },
  list: { flex: 1 },
  listContent: { padding: 10, gap: 8 },
  empty: { alignItems: 'center', paddingVertical: 48, paddingHorizontal: 20, gap: 6 },
  emptyIcon: { fontSize: 36 },
  emptyTitle: { color: colors.text, fontSize: 16, fontWeight: '700' },
  emptySub: { color: colors.subtext0, fontSize: 12, textAlign: 'center' },
  msgBubble: { padding: 10, borderRadius: 10, maxWidth: '94%' },
  userBubble: { alignSelf: 'flex-end', backgroundColor: colors.surface1 },
  assistantBubble: { alignSelf: 'flex-start', backgroundColor: colors.mantle, borderWidth: 1, borderColor: colors.surface0 },
  // Gold/yellow tool call visual identity matching desktop OpenMythos/Orchestrator
  toolCallBubble: {
    alignSelf: 'stretch', backgroundColor: 'rgba(249,226,175,0.11)',
    borderLeftWidth: 3, borderLeftColor: colors.yellow, borderRadius: 6,
  },
  toolCallLabel: { color: colors.yellow, fontSize: 11, fontWeight: '700', marginBottom: 2 },
  // Green tool result visual identity matching desktop
  toolResultBubble: {
    alignSelf: 'stretch', backgroundColor: 'rgba(166,227,161,0.09)',
    borderLeftWidth: 3, borderLeftColor: colors.green, borderRadius: 6,
  },
  toolResultLabel: { color: colors.green, fontSize: 11, fontWeight: '700', marginBottom: 2 },
  systemBubble: { alignSelf: 'center', backgroundColor: colors.crust, paddingVertical: 5, paddingHorizontal: 10 },
  msgText: { color: colors.text, fontSize: 13, lineHeight: 19 },
  monoText: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 11 },
  runningRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  runningText: { color: colors.subtext0, fontSize: 12 },
  errorBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 10, paddingVertical: 6, backgroundColor: 'rgba(243,139,168,0.16)',
  },
  errorText: { color: colors.red, fontSize: 11, flex: 1 },
  errorDismiss: { color: colors.red, fontSize: 14, paddingLeft: 8 },
  slashBar: {
    maxHeight: 44, backgroundColor: colors.mantle,
    borderTopWidth: 1, borderTopColor: colors.surface0, paddingHorizontal: 8, paddingVertical: 4,
  },
  slashChip: {
    marginRight: 8, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8,
    backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.mauve,
  },
  slashCmd: { color: colors.mauve, fontSize: 11, fontWeight: '700' },
  slashDesc: { color: colors.subtext0, fontSize: 9 },
  telemetryBar: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 10, paddingVertical: 4, backgroundColor: colors.crust,
    borderTopWidth: 1, borderTopColor: colors.surface0,
  },
  telemetryText: { color: colors.subtext0, fontSize: 10, flex: 1 },
  telemetryRight: { flexDirection: 'row', gap: 10 },
  telemetryMetric: { color: colors.blue, fontSize: 10, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  inputRow: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 8,
    backgroundColor: colors.mantle, borderTopWidth: 1, borderTopColor: colors.surface0,
  },
  input: {
    flex: 1, maxHeight: 110, paddingHorizontal: 10, paddingVertical: 8,
    backgroundColor: colors.base, color: colors.text, borderRadius: 10,
    borderWidth: 1, borderColor: colors.surface1, fontSize: 13,
  },
  sendBtn: {
    width: 36, height: 36, borderRadius: 18, backgroundColor: colors.mauve,
    alignItems: 'center', justifyContent: 'center',
  },
  sendBtnDisabled: { opacity: 0.4 },
  sendBtnText: { color: colors.crust, fontSize: 18, fontWeight: '800' },
  modalBackdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'center', padding: 20,
  },
  modalCard: {
    backgroundColor: colors.mantle, borderRadius: 12, padding: 14,
    borderWidth: 1, borderColor: colors.mauve, gap: 10,
  },
  modalTitle: { color: colors.mauve, fontSize: 14, fontWeight: '700' },
  modalBody: { color: colors.text, fontSize: 12 },
  modalInput: {
    backgroundColor: colors.base, color: colors.text, borderRadius: 8,
    borderWidth: 1, borderColor: colors.surface1, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13,
  },
});
