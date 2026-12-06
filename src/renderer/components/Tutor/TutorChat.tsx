/**
 * TutorChat — Embedded AI conversation panel for the Tutor section.
 *
 * Provides contextual, multi-turn Socratic dialogue with the tutor agent.
 * Auto-injects lesson context (theory, challenge, student code, test results)
 * so the tutor always knows what the student is working on.
 */
import React, { useState, useRef, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import { SyntaxHighlighter } from '../../utils/prismLight';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { AssistantContent } from '../shared/MarkdownMessage';
import { useChatSession, ChatTranscript } from '../shared/useChatSession';
import { useTutorStore } from '../../stores/tutorStore';
import type { TutorChatMessage, TestResultSnapshot } from '../../stores/tutorStore';
import type { Lesson } from '../../data/courseData';

// ── Quick action chip definitions ─────────────────────────────────────────────

interface QuickAction {
  id: string;
  label: string;
  icon: string;
  /** Build the prompt from current lesson context */
  buildPrompt: (ctx: LessonContext) => string;
}

interface LessonContext {
  lesson: Lesson;
  code: string;
  testResults?: TestResultSnapshot[];
  language: string;
}

const QUICK_ACTIONS: QuickAction[] = [
  {
    id: 'explain',
    label: 'Explain concept',
    icon: '💡',
    buildPrompt: (ctx) =>
      `I'm studying the lesson "${ctx.lesson.title}" (${ctx.language}). ` +
      `Can you explain the core concept in more depth? Here's the theory I just read:\n\n` +
      `${ctx.lesson.theory.slice(0, 1500)}`,
  },
  {
    id: 'debug',
    label: 'Debug my code',
    icon: '🐛',
    buildPrompt: (ctx) =>
      `I'm stuck on the challenge "${ctx.lesson.challenge?.description ?? ctx.lesson.title}". ` +
      `Here's my current code:\n\n\`\`\`${ctx.language}\n${ctx.code}\n\`\`\`\n\n` +
      `Can you help me figure out what's wrong? Don't give me the answer — guide me to find it.`,
  },
  {
    id: 'test-fail',
    label: 'Why did tests fail?',
    icon: '❌',
    buildPrompt: (ctx) => {
      const failures = (ctx.testResults ?? []).filter((t) => !t.passed);
      const failText = failures.length > 0
        ? failures.map((t) =>
          `- **${t.name}**: expected \`${t.expected}\`, got \`${t.actual}\``
        ).join('\n')
        : 'No test results available yet.';
      return (
        `My tests are failing for "${ctx.lesson.challenge?.description ?? ctx.lesson.title}".\n\n` +
        `**Failed tests:**\n${failText}\n\n` +
        `**My code:**\n\`\`\`${ctx.language}\n${ctx.code}\n\`\`\`\n\n` +
        `Help me understand why these tests fail. Ask me guiding questions instead of giving the answer.`
      );
    },
  },
  {
    id: 'hint',
    label: 'Next hint',
    icon: '🔑',
    buildPrompt: (ctx) =>
      `I need a hint for the challenge: "${ctx.lesson.challenge?.description ?? ctx.lesson.title}" (${ctx.language}). ` +
      `Here's what I have so far:\n\n\`\`\`${ctx.language}\n${ctx.code}\n\`\`\`\n\n` +
      `Give me a subtle hint — one targeted question that points me in the right direction.`,
  },
];

// ── Markdown components for chat bubbles ──────────────────────────────────────

const markdownComponents: Record<string, React.FC<Record<string, unknown>>> = {
  code({ className, children, ...props }: Record<string, unknown>) {
    const match = /language-(\w+)/.exec(String(className ?? ''));
    const codeStr = String(children ?? '').replace(/\n$/, '');
    if (match) {
      return (
        <SyntaxHighlighter
          style={oneDark}
          language={match[1]}
          PreTag="div"
          customStyle={{ margin: '8px 0', borderRadius: 6, fontSize: 12, padding: 10 }}
        >
          {codeStr}
        </SyntaxHighlighter>
      );
    }
    return (
      <code className="bg-surface1 text-mauve px-1 py-0.5 rounded text-xs" {...props}>
        {children as React.ReactNode}
      </code>
    );
  },
  p({ children }: Record<string, unknown>) {
    return <p className="mb-2 last:mb-0 leading-relaxed">{children as React.ReactNode}</p>;
  },
  ul({ children }: Record<string, unknown>) {
    return <ul className="list-disc pl-4 mb-2 space-y-1">{children as React.ReactNode}</ul>;
  },
  ol({ children }: Record<string, unknown>) {
    return <ol className="list-decimal pl-4 mb-2 space-y-1">{children as React.ReactNode}</ol>;
  },
  strong({ children }: Record<string, unknown>) {
    return <strong className="font-bold text-mauve">{children as React.ReactNode}</strong>;
  },
};

// ── Main component ────────────────────────────────────────────────────────────

interface TutorChatProps {
  lesson: Lesson;
  language: string;
  /** Current code in the challenge editor */
  currentCode: string;
}

export const TutorChat: React.FC<TutorChatProps> = ({ lesson, language, currentCode }) => {
  const [input, setInput] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const chatHistory = useTutorStore((s) => s.chatHistory);
  const saveChatTranscript = useTutorStore((s) => s.saveChatTranscript);
  const testResults = chatHistory[lesson.id]?.lastTestResults;

  // Shared transcript hook — identical rich rendering to Manus/Mentor (tool blocks, TODOs,
  // cleaned text). Keyed per lesson so each lesson gets its own transcript.
  const chatId = `tutor-${lesson.id}`;
  const { entries, todos, busy, streamingText, send, hydrate } = useChatSession(chatId, 'tutor', { maxIterations: 30 });

  // Skip the persist effect on the render right after a hydrate, so we never
  // write one lesson's entries under the next lesson's key during a switch.
  const skipNextSave = useRef(false);

  // On lesson switch, restore that lesson's persisted transcript (or start empty).
  useEffect(() => {
    const saved = useTutorStore.getState().chatHistory[lesson.id];
    skipNextSave.current = true;
    hydrate(saved?.transcript ?? [], saved?.transcriptTodos ?? []);
  }, [lesson.id, hydrate]);

  // Persist the rich transcript per lesson once a run settles (not mid-stream).
  useEffect(() => {
    if (skipNextSave.current) { skipNextSave.current = false; return; }
    if (busy) return;
    saveChatTranscript(lesson.id, entries, todos);
  }, [entries, todos, busy, lesson.id, saveChatTranscript]);

  // Auto-scroll on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries.length, streamingText, todos]);

  const buildContextPrefix = useCallback((): string => {
    const parts: string[] = [];
    parts.push(`[CONTEXT] Student is on lesson "${lesson.title}" (${language}).`);
    if (lesson.challenge) {
      parts.push(`Challenge: ${lesson.challenge.description}`);
    }
    if (currentCode.trim()) {
      parts.push(`Student's current code:\n\`\`\`${language}\n${currentCode}\n\`\`\``);
    }
    if (testResults && testResults.length > 0) {
      const resultLines = testResults.map(
        (t) => `${t.passed ? '✓' : '✗'} ${t.name}: expected="${t.expected}" got="${t.actual}"`
      );
      parts.push(`Test results:\n${resultLines.join('\n')}`);
    }
    return parts.join('\n\n');
  }, [lesson, language, currentCode, testResults]);

  const sendMessage = useCallback((text: string) => {
    if (busy) return;
    const contextPrefix = buildContextPrefix();
    const recentHistory = entries
      .filter(e => e.role !== 'tool')
      .slice(-6)
      .map(e => `${e.role === 'user' ? 'Student' : 'Tutor'}: ${e.text ?? ''}`)
      .join('\n\n');
    const fullPrompt = [
      contextPrefix,
      recentHistory ? `\n[CONVERSATION HISTORY]\n${recentHistory}` : '',
      `\nStudent: ${text}`,
    ].filter(Boolean).join('\n\n');
    void send(fullPrompt, text);
  }, [busy, entries, buildContextPrefix, send]);

  const handleQuickAction = useCallback((action: QuickAction) => {
    const ctx: LessonContext = {
      lesson,
      code: currentCode,
      testResults,
      language,
    };
    sendMessage(action.buildPrompt(ctx));
  }, [lesson, currentCode, testResults, language, sendMessage]);

  const handleSubmit = useCallback((e?: React.FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text) return;
    setInput('');
    sendMessage(text);
  }, [input, sendMessage]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }, [handleSubmit]);

  // Filter quick actions based on context
  const availableActions = QUICK_ACTIONS.filter((a) => {
    if (a.id === 'test-fail') return testResults && testResults.some((t) => !t.passed);
    if (a.id === 'debug' || a.id === 'hint') return currentCode.trim().length > 0;
    return true;
  });

  return (
    <div className="flex flex-col h-full bg-mantle">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 flex-shrink-0">
        <span className="text-sm">🤖</span>
        <span className="text-xs font-bold text-mauve">Tutor Chat</span>
        <span className="text-xs text-overlay0 ml-auto">{entries.length} msgs</span>
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-3">
        {entries.length === 0 && !busy && (
          <div className="flex flex-col items-center justify-center h-full text-center px-4 gap-3">
            <div className="text-3xl">🎓</div>
            <p className="text-subtext0 text-xs leading-relaxed">
              Ask me anything about <span className="text-mauve font-medium">{lesson.title}</span>.
              I'll guide you through the concept — no spoilers, just the right questions.
            </p>
            <div className="flex flex-wrap gap-1.5 justify-center mt-1">
              {availableActions.map((a) => (
                <button
                  key={a.id}
                  onClick={() => handleQuickAction(a)}
                  className="px-2 py-1 text-xs bg-surface0 hover:bg-surface1 text-text rounded-md
                    transition-colors border border-surface1 hover:border-mauve/30 cursor-pointer"
                >
                  {a.icon} {a.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {entries.length > 0 && (
          <ChatTranscript entries={entries} todos={todos} streamingText={streamingText} busy={busy} />
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Quick actions (shown when messages exist) */}
      {entries.length > 0 && !busy && (
        <div className="flex gap-1.5 px-3 py-1.5 border-t border-surface0/50 overflow-x-auto flex-shrink-0">
          {availableActions.map((a) => (
            <button
              key={a.id}
              onClick={() => handleQuickAction(a)}
              className="px-2 py-0.5 text-[10px] bg-surface0 hover:bg-surface1 text-subtext0
                rounded transition-colors whitespace-nowrap cursor-pointer border border-transparent
                hover:border-mauve/20"
            >
              {a.icon} {a.label}
            </button>
          ))}
        </div>
      )}

      {/* Input */}
      <form onSubmit={handleSubmit} className="flex gap-2 px-3 py-2 border-t border-surface0 flex-shrink-0">
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask the tutor anything..."
          disabled={busy}
          rows={1}
          className="flex-1 bg-surface0 text-text text-xs rounded-md px-3 py-2 resize-none
            placeholder:text-overlay0 border border-surface1 focus:border-mauve/40 focus:outline-none
            disabled:opacity-50 transition-colors"
          style={{ maxHeight: 80 }}
        />
        <button
          type="submit"
          disabled={busy || !input.trim()}
          className="px-3 py-2 bg-mauve/20 text-mauve text-xs rounded-md font-medium
            hover:bg-mauve/30 disabled:opacity-30 disabled:cursor-not-allowed
            transition-colors cursor-pointer border border-mauve/20"
        >
          Send
        </button>
      </form>
    </div>
  );
};
