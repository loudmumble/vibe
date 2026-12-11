import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { apiFetch, rpc, subscribeEvents } from '../../services/transport';
import { useConnectionStore } from '../../stores/connectionStore';
import { colors } from '../../theme/colors';

// ─── Types ─────────────────────────────────────────────────────────

interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  toolName?: string;
  timestamp: number;
}

interface AgentDef {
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

export interface OrchestratorStreamEvent {
  type?: string;
  accumulated?: string;
  text?: string;
  content?: string;
  error?: string;
  message?: string;
  sessionId?: string;
  toolName?: string;
  toolCall?: { id?: string; toolId?: string; input?: unknown };
}

// ─── Remote API ────────────────────────────────────────────────────

async function agentAPI(
  endpoint: string,
  body?: Record<string, unknown>,
): Promise<{ success: boolean; status?: number; data?: unknown; error?: string }> {
  try {
    const res = await apiFetch(`/api/orchestrator/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = (data as { error?: string })?.error;
      return { success: false, status: res.status, error: errMsg || `HTTP ${res.status}` };
    }
    return { success: true, status: res.status, data };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Component ─────────────────────────────────────────────────────

export function AgentPanel() {
  const { host, apiPort } = useConnectionStore((s) => s.connection);
  const [selectedAgent, setSelectedAgent] = useState<string>('sisyphus');
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [input, setInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [showAgentPicker, setShowAgentPicker] = useState(false);
  const [error, setError] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const streamingTextRef = useRef('');
  const listRef = useRef<FlatList>(null);


  const addMessage = useCallback((msg: Omit<AgentMessage, 'id' | 'timestamp'>) => {
    const newMsg: AgentMessage = {
      ...msg,
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
    };
    setMessages(prev => [...prev, newMsg]);
  }, []);

  // Live transcript over the bridge SSE events. POST /api/orchestrator/run returns HTTP 202
  // fire-and-forget, so SSE drives streaming text, tool events, errors, and finalization on `done`.
  useEffect(() => {
    const off = subscribeEvents((e) => {
      if (e.channel !== 'orchestrator:stream') return;
      const ev = e.args[0] as OrchestratorStreamEvent | undefined;
      if (!ev) return;

      if (ev.type === 'done') {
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
        addMessage({ role: 'tool', toolName, content: `Running ${toolName}...` });
        return;
      }

      if (typeof ev.accumulated === 'string') {
        streamingTextRef.current = ev.accumulated;
        setStreamingText(ev.accumulated);
      } else if (ev.type === 'text') {
        const delta = ev.text ?? ev.content ?? '';
        if (delta) {
          streamingTextRef.current += delta;
          setStreamingText(streamingTextRef.current);
        }
      }
    });
    return off;
  }, [addMessage]);

  const sendPrompt = useCallback(async () => {
    const text = input.trim();
    if (!text || isRunning) return;

    setInput('');
    setError('');
    addMessage({ role: 'user', content: text });
    setIsRunning(true);
    streamingTextRef.current = '';
    setStreamingText('');

    const result = await agentAPI('run', {
      agentId: selectedAgent,
      sessionId,
      prompt: text,
    });

    if (result.success && result.data) {
      const data = result.data as {
        success?: boolean;
        sessionId?: string;
        messages?: Array<{ role: string; content: string; toolName?: string }>;
        error?: string;
      };
      if (data.sessionId) setSessionId(data.sessionId);
      if (data.error || data.success === false) {
        const errMsg = data.error || 'Orchestrator rejected prompt';
        setError(errMsg);
        addMessage({ role: 'system', content: `Error: ${errMsg}` });
        setIsRunning(false);
        return;
      }
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        // Synchronous response payload (e.g. non-streaming server/mock)
        for (const msg of data.messages) {
          addMessage({
            role: msg.role as AgentMessage['role'],
            content: msg.content,
            toolName: msg.toolName,
          });
        }
        setIsRunning(false);
        streamingTextRef.current = '';
        setStreamingText('');
      }
      // For HTTP 202 async runs, keep isRunning: true until SSE emits `done` or `error`.
    } else {
      setError(result.error || 'Failed to connect to orchestrator');
      addMessage({
        role: 'system',
        content: `Connection error: ${result.error || 'Unable to reach desktop Vibe'}`,
      });
      setIsRunning(false);
      streamingTextRef.current = '';
      setStreamingText('');
    }
  }, [input, isRunning, selectedAgent, sessionId, addMessage]);

  const abortRun = useCallback(async () => {
    await rpc('orchestrator:abort');
  }, []);

  const clearSession = useCallback(() => {
    setMessages([]);
    setSessionId(null);
    setError('');
    streamingTextRef.current = '';
    setStreamingText('');
  }, []);

  // Auto-scroll on new messages
  useEffect(() => {
    if (messages.length > 0) {
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 100);
    }
  }, [messages.length]);

  const currentAgent = AGENTS.find(a => a.id === selectedAgent) || AGENTS[0];

  const renderMessage = ({ item }: { item: AgentMessage }) => {
    const isUser = item.role === 'user';
    const isTool = item.role === 'tool';
    const isSystem = item.role === 'system';

    return (
      <View style={[
        styles.messageBubble,
        isUser ? styles.userBubble : isTool ? styles.toolBubble : isSystem ? styles.systemBubble : styles.assistantBubble,
      ]}>
        {isTool && item.toolName && (
          <Text style={styles.toolLabel}>{'🔧 ' + item.toolName}</Text>
        )}
        {isSystem && <Text style={styles.systemLabel}>System</Text>}
        <Text style={[
          styles.messageText,
          isUser && styles.userText,
          isSystem && styles.systemText,
        ]} selectable>
          {item.content}
        </Text>
      </View>
    );
  };

  return (
    <View style={styles.container}>
      {/* Header with agent selector */}
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.agentSelector}
          onPress={() => setShowAgentPicker(p => !p)}
        >
          <Text style={styles.agentIcon}>{currentAgent.icon}</Text>
          <Text style={styles.agentName}>{currentAgent.name}</Text>
          <Text style={styles.chevron}>{showAgentPicker ? '▲' : '▼'}</Text>
        </TouchableOpacity>
        <View style={styles.headerActions}>
          {sessionId && (
            <Text style={styles.sessionBadge}>
              {sessionId.slice(0, 8)}
            </Text>
          )}
          <TouchableOpacity onPress={clearSession}>
            <Text style={styles.clearBtn}>Clear</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Agent picker dropdown */}
      {showAgentPicker && (
        <View style={styles.agentDropdown}>
          {AGENTS.map(agent => (
            <TouchableOpacity
              key={agent.id}
              style={[styles.agentOption, agent.id === selectedAgent && styles.agentOptionActive]}
              onPress={() => { setSelectedAgent(agent.id); setShowAgentPicker(false); }}
            >
              <Text style={styles.agentOptionIcon}>{agent.icon}</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.agentOptionName}>{agent.name}</Text>
                <Text style={styles.agentOptionDesc}>{agent.description}</Text>
              </View>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Error bar */}
      {error ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {/* Messages */}
      <FlatList
        ref={listRef}
        data={messages}
        keyExtractor={item => item.id}
        renderItem={renderMessage}
        style={styles.messagesList}
        contentContainerStyle={styles.messagesContent}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          <View style={styles.emptyContainer}>
            <Text style={styles.emptyIcon}>{currentAgent.icon}</Text>
            <Text style={styles.emptyTitle}>{currentAgent.name}</Text>
            <Text style={styles.emptyDesc}>{currentAgent.description}</Text>
            <Text style={styles.emptyHint}>
              Connects to desktop Vibe orchestrator at {host}:{apiPort}
            </Text>
          </View>
        }
        ListFooterComponent={
          isRunning ? (
            <View style={styles.streamingBubble}>
              {streamingText ? (
                <Text style={styles.streamingText}>{streamingText}</Text>
              ) : (
                <Text style={styles.streamingText}>Thinking...</Text>
              )}
              <ActivityIndicator size="small" color={colors.mauve} style={{ marginTop: 6 }} />
            </View>
          ) : null
        }
      />

      {/* Input */}
      <View style={styles.inputBar}>
        <TextInput
          style={styles.textInput}
          value={input}
          onChangeText={setInput}
          onSubmitEditing={sendPrompt}
          placeholder={`Ask ${currentAgent.name}...`}
          placeholderTextColor={colors.overlay0}
          multiline
          maxLength={4096}
          editable={!isRunning}
        />
        <TouchableOpacity
          style={[styles.sendBtn, isRunning && { backgroundColor: colors.red }]}
          onPress={isRunning ? abortRun : sendPrompt}
          accessibilityLabel={isRunning ? 'Stop agent' : 'Send prompt'}
        >
          <Text style={styles.sendBtnText}>{isRunning ? '■' : '▶'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 12, paddingVertical: 8,
    backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  agentSelector: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
  },
  agentIcon: { fontSize: 16 },
  agentName: { color: colors.text, fontSize: 14, fontWeight: '700' },
  chevron: { color: colors.overlay0, fontSize: 10 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sessionBadge: {
    color: colors.overlay0, fontSize: 9, fontWeight: '600',
    backgroundColor: colors.surface0, paddingHorizontal: 6, paddingVertical: 2,
    borderRadius: 4, overflow: 'hidden',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  clearBtn: { color: colors.red, fontSize: 12, fontWeight: '600' },
  agentDropdown: {
    backgroundColor: colors.crust, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  agentOption: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  agentOptionActive: { backgroundColor: colors.surface0 },
  agentOptionIcon: { fontSize: 16, width: 24, textAlign: 'center' },
  agentOptionName: { color: colors.text, fontSize: 12, fontWeight: '600' },
  agentOptionDesc: { color: colors.overlay0, fontSize: 10 },
  errorBar: {
    paddingHorizontal: 12, paddingVertical: 6,
    backgroundColor: colors.red + '22',
  },
  errorText: { color: colors.red, fontSize: 11 },
  messagesList: { flex: 1 },
  messagesContent: { padding: 12, gap: 8 },
  streamingBubble: { alignSelf: 'flex-start', maxWidth: '90%', backgroundColor: colors.surface0, borderColor: colors.surface1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 10, marginTop: 4 },
  streamingText: { color: colors.text, fontSize: 13, lineHeight: 19 },
  messageBubble: {
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, maxWidth: '85%',
  },
  userBubble: {
    backgroundColor: colors.mauve + '22', alignSelf: 'flex-end',
    borderWidth: 1, borderColor: colors.mauve + '40',
  },
  assistantBubble: {
    backgroundColor: colors.surface0, alignSelf: 'flex-start',
  },
  toolBubble: {
    backgroundColor: colors.blue + '15', alignSelf: 'flex-start',
    borderWidth: 1, borderColor: colors.blue + '30', borderRadius: 6,
  },
  systemBubble: {
    backgroundColor: colors.yellow + '15', alignSelf: 'center',
    borderWidth: 1, borderColor: colors.yellow + '30',
  },
  toolLabel: {
    color: colors.blue, fontSize: 10, fontWeight: '700', marginBottom: 2,
  },
  systemLabel: {
    color: colors.yellow, fontSize: 10, fontWeight: '700', marginBottom: 2,
  },
  messageText: {
    color: colors.text, fontSize: 13, lineHeight: 18,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  userText: { color: colors.text },
  systemText: { color: colors.yellow, fontStyle: 'italic' },
  emptyContainer: { alignItems: 'center', paddingTop: 60, gap: 6 },
  emptyIcon: { fontSize: 32 },
  emptyTitle: { color: colors.text, fontSize: 16, fontWeight: '700' },
  emptyDesc: { color: colors.subtext0, fontSize: 12 },
  emptyHint: { color: colors.overlay0, fontSize: 10, marginTop: 12 },
  inputBar: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8,
    paddingHorizontal: 12, paddingVertical: 8,
    backgroundColor: colors.mantle, borderTopWidth: 1, borderTopColor: colors.surface0,
  },
  textInput: {
    flex: 1, color: colors.text, fontSize: 13, maxHeight: 100,
    paddingHorizontal: 12, paddingVertical: 8,
    backgroundColor: colors.surface0, borderRadius: 8,
  },
  sendBtn: {
    width: 36, height: 36, borderRadius: 18,
    backgroundColor: colors.mauve, justifyContent: 'center', alignItems: 'center',
  },
  sendBtnDisabled: { backgroundColor: colors.surface1 },
  sendBtnText: { color: colors.crust, fontSize: 14 },
});
