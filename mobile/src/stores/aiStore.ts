import { create } from 'zustand';
import { Paths, File } from 'expo-file-system';
import { rpc } from '../services/transport';
import type { AIMessage, ConnectionConfig } from '../types/editor';

let msgId = 1;

const CHAT_HISTORY_PATH = `${Paths.document.uri}/.vibe-chat-history.json`;
const MAX_PERSISTED_MESSAGES = 500;

/** Load persisted chat messages from local storage */
async function loadPersistedMessages(): Promise<AIMessage[]> {
  try {
    const file = new File(CHAT_HISTORY_PATH);
    if (!file.exists) return [];
    const raw = await file.text();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      // Restore msgId counter from persisted data
      for (const m of parsed) {
        const num = parseInt(m.id?.replace('msg-', '') || '0', 10);
        if (num >= msgId) msgId = num + 1;
      }
      return parsed;
    }
    return [];
  } catch (err) {
    console.warn('Failed to load chat history:', err);
    return [];
  }
}

/** Save current messages to local storage */
async function persistMessages(messages: AIMessage[]): Promise<void> {
  try {
    const toSave = messages.slice(-MAX_PERSISTED_MESSAGES);
    const file = new File(CHAT_HISTORY_PATH);
    file.write(JSON.stringify(toSave));
  } catch (err) {
    console.warn('Failed to persist chat history:', err);
  }
}

interface QueuedMessage {
  id: string;
  text: string;
  timestamp: number;
}

interface AIState {
  messages: AIMessage[];
  isStreaming: boolean;
  connection: ConnectionConfig;
  model: string;
  provider: 'ollama' | 'anthropic' | 'openai' | 'openrouter' | 'google' | 'llamacpp';
  isLoaded: boolean;
  offlineQueue: QueuedMessage[];

  loadHistory: () => Promise<void>;
  addMessage: (role: AIMessage['role'], content: string) => void;
  clearMessages: () => void;
  setStreaming: (v: boolean) => void;
  setConnection: (cfg: Partial<ConnectionConfig>) => void;
  setModel: (model: string) => void;
  setProvider: (provider: AIState['provider']) => void;

  sendMessage: (text: string, options?: { skipUserMessage?: boolean }) => Promise<void>;
  queueMessage: (text: string) => void;
  flushQueue: () => Promise<void>;
}

export const useAIStore = create<AIState>()((set, get) => ({
  messages: [],
  isStreaming: false,
  connection: {
    host: '127.0.0.1',
    port: 11434,
    useSSL: false,
  },
  model: 'llama3:8b',
  provider: 'ollama',
  isLoaded: false,
  offlineQueue: [],

  loadHistory: async () => {
    if (get().isLoaded) return;
    const messages = await loadPersistedMessages();
    set({ messages, isLoaded: true });
  },

  addMessage: (role, content) => {
    const msg: AIMessage = { id: `msg-${msgId++}`, role, content, timestamp: Date.now() };
    set((s) => {
      const updated = [...s.messages, msg];
      persistMessages(updated);
      return { messages: updated };
    });
  },

  clearMessages: () => {
    set({ messages: [] });
    persistMessages([]);
  },

  setStreaming: (v) => set({ isStreaming: v }),
  setConnection: (cfg) => set((s) => ({ connection: { ...s.connection, ...cfg } })),
  setModel: (model) => set({ model }),
  setProvider: (provider) => set({ provider }),

  queueMessage: (text: string) => {
    const queued: QueuedMessage = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text,
      timestamp: Date.now(),
    };
    const { addMessage } = get();
    addMessage('user', text);
    addMessage('system', 'Offline — message queued. Will send when connection resumes.');
    set((s) => ({ offlineQueue: [...s.offlineQueue, queued] }));
  },

  flushQueue: async () => {
    const { offlineQueue, sendMessage } = get();
    if (offlineQueue.length === 0) return;

    const queue = [...offlineQueue];
    set({ offlineQueue: [] });

    for (const item of queue) {
      // queueMessage() already appended the user message when offline; do not duplicate it.
      await sendMessage(item.text, { skipUserMessage: true });
    }
  },

  sendMessage: async (text: string, options?: { skipUserMessage?: boolean }) => {
    const { model, provider, addMessage, setStreaming } = get();
    if (!options?.skipUserMessage) {
      addMessage('user', text);
    }
    setStreaming(true);

    try {
      // Filter out transient local system notices (e.g. "Offline — message queued")
      const chatMessages = get().messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role, content: m.content }));

      if (provider === 'ollama') {
        const res = await rpc<{ success: boolean; response?: string; error?: string }>(
          'ai:chat-ollama',
          [chatMessages, model],
        );
        if (!res.success || !res.result?.success) {
          addMessage('assistant', `Error: ${res.error || res.result?.error || 'Ollama chat failed'}`);
        } else {
          addMessage('assistant', res.result.response || 'No response');
        }
      } else {
        const res = await rpc<{ success: boolean; text?: string; error?: string }>(
          'ai:chat-cloud-stream',
          [provider, chatMessages, model],
        );
        if (!res.success || !res.result?.success) {
          addMessage('assistant', `Error: ${res.error || res.result?.error || `${provider} chat failed`}`);
        } else {
          addMessage('assistant', res.result.text || 'No response');
        }
      }
    } catch (err) {
      addMessage('assistant', `Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStreaming(false);
    }
  },
}));
