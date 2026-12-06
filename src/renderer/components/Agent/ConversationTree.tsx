import React, { useRef, useEffect, useState, useCallback, memo } from 'react';

// ─── Types ───────────────────────────────────────────────────────────────────

interface TreeMessage {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  agentId?: string;
  timestamp: number;
  entryId?: string;
}

interface ConversationTreeProps {
  messages: TreeMessage[];
  onFork?: (entryId: string) => void;
  onMessageClick?: (messageId: string) => void;
  compact?: boolean;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatRelativeTime(timestamp: number): string {
  const now = Date.now();
  const diff = Math.max(0, now - timestamp);

  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;

  const date = new Date(timestamp);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function truncateContent(content: string, maxLen: number): string {
  const trimmed = content.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen).trimEnd() + '…';
}

function getRoleIcon(role: TreeMessage['role']): string {
  switch (role) {
    case 'user': return '👤';
    case 'assistant': return '🤖';
    case 'tool': return '🔧';
    case 'system': return '⚙️';
  }
}

function getRoleLabel(role: TreeMessage['role']): string {
  switch (role) {
    case 'user': return 'User';
    case 'assistant': return 'Assistant';
    case 'tool': return 'Tool';
    case 'system': return 'System';
  }
}

// ─── MessageNode ─────────────────────────────────────────────────────────────

interface MessageNodeProps {
  message: TreeMessage;
  isActive: boolean;
  isLast: boolean;
  compact: boolean;
  onFork?: (entryId: string) => void;
  onMessageClick?: (messageId: string) => void;
  isBranchPoint: boolean;
}

const MessageNode = memo(function MessageNode({
  message,
  isActive,
  isLast,
  compact,
  onFork,
  onMessageClick,
  isBranchPoint,
}: MessageNodeProps) {
  const [hovered, setHovered] = useState(false);
  const truncLen = compact ? 40 : 80;
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const isTool = message.role === 'tool';
  const isSystem = message.role === 'system';

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onMessageClick?.(message.id);
      }
    },
    [message.id, onMessageClick],
  );

  const handleForkKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (message.entryId) onFork?.(message.entryId);
      }
    },
    [message.entryId, onFork],
  );

  // Tool and system in compact mode are hidden
  if (compact && (isTool || isSystem)) return null;

  // ── Tool call: compact inline block ──────────────────────────────────────
  if (isTool) {
    return (
      <div className="relative flex items-start gap-2 py-1 group">
        {/* Timeline connector */}
        <div className="flex flex-col items-center shrink-0" style={{ width: 32 }}>
          <div
            className="w-2 h-2 rounded-full shrink-0 mt-1"
            style={{ backgroundColor: 'var(--ctp-overlay0, #6c7086)' }}
          />
          {!isLast && (
            <div
              className="flex-1 w-px mt-1"
              style={{ background: 'var(--ctp-surface1, #313244)', minHeight: 8 }}
            />
          )}
        </div>

        {/* Tool block */}
        <div
          className="flex-1 mb-1 rounded px-2 py-1 font-mono"
          style={{
            backgroundColor: 'var(--ctp-mantle, #181825)',
            color: 'var(--ctp-subtext0, #a6adc8)',
            fontSize: 11,
            border: '1px solid var(--ctp-surface0, #313244)',
          }}
          role="listitem"
          tabIndex={0}
          aria-label={`Tool call: ${truncateContent(message.content, truncLen)}`}
          onClick={() => onMessageClick?.(message.id)}
          onKeyDown={handleKeyDown}
        >
          <span style={{ opacity: 0.6, marginRight: 4 }}>🔧</span>
          <span>{truncateContent(message.content, truncLen)}</span>
          <span
            style={{
              marginLeft: 8,
              color: 'var(--ctp-overlay0, #6c7086)',
              fontSize: 10,
            }}
          >
            {formatRelativeTime(message.timestamp)}
          </span>
        </div>
      </div>
    );
  }

  // ── System message ────────────────────────────────────────────────────────
  if (isSystem) {
    return (
      <div className="relative flex items-start gap-2 py-1 group">
        <div className="flex flex-col items-center shrink-0" style={{ width: 32 }}>
          <div
            className="w-2 h-2 rounded-full shrink-0 mt-1"
            style={{ backgroundColor: 'var(--ctp-overlay0, #6c7086)' }}
          />
          {!isLast && (
            <div
              className="flex-1 w-px mt-1"
              style={{ background: 'var(--ctp-surface1, #313244)', minHeight: 8 }}
            />
          )}
        </div>

        <div
          className="flex-1 mb-1 rounded px-2 py-1 italic"
          style={{
            backgroundColor: 'var(--ctp-mantle, #181825)',
            color: 'var(--ctp-overlay0, #6c7086)',
            fontSize: 11,
            border: '1px solid var(--ctp-surface0, #313244)',
          }}
          role="listitem"
          tabIndex={0}
          aria-label={`System: ${truncateContent(message.content, truncLen)}`}
          onClick={() => onMessageClick?.(message.id)}
          onKeyDown={handleKeyDown}
        >
          <span style={{ marginRight: 4 }}>⚙️</span>
          <span>{truncateContent(message.content, truncLen)}</span>
        </div>
      </div>
    );
  }

  // ── User / Assistant: chat bubbles ────────────────────────────────────────
  const bubbleAlign = isUser ? 'flex-row' : 'flex-row-reverse';
  const bubbleBorderColor = isUser
    ? 'var(--ctp-blue, #89b4fa)'
    : 'var(--ctp-mauve, #cba6f7)';
  const activeBorderColor = isActive ? bubbleBorderColor : 'transparent';

  return (
    <div
      className={`relative flex ${bubbleAlign} items-start gap-2 py-1.5 group`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Fork indicator: shown left of user, right of assistant */}
      {isBranchPoint && !compact && (
        <div
          className="absolute top-2 flex items-center gap-1 z-10"
          style={isUser ? { left: 32, top: 6 } : { right: 0, top: 6 }}
        >
          <div
            className="text-xs px-1 rounded"
            style={{
              backgroundColor: 'var(--ctp-mauve, #cba6f7)',
              color: 'var(--ctp-base, #1e1e2e)',
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: '0.05em',
            }}
          >
            FORK POINT
          </div>
        </div>
      )}

      {/* Timeline spine + dot */}
      <div className="flex flex-col items-center shrink-0" style={{ width: 32 }}>
        <div
          className="shrink-0 rounded-full flex items-center justify-center font-mono"
          style={{
            width: 26,
            height: 26,
            backgroundColor: isActive
              ? (isUser ? 'var(--ctp-blue, #89b4fa)' : 'var(--ctp-mauve, #cba6f7)')
              : 'var(--ctp-surface1, #313244)',
            color: isActive ? 'var(--ctp-base, #1e1e2e)' : 'var(--ctp-subtext1, #bac2de)',
            fontSize: 13,
            transition: 'background-color 0.2s, color 0.2s',
            boxShadow: isActive
              ? `0 0 0 2px ${isUser ? 'var(--ctp-blue, #89b4fa)' : 'var(--ctp-mauve, #cba6f7)'}44`
              : 'none',
          }}
          title={getRoleLabel(message.role)}
        >
          {getRoleIcon(message.role)}
        </div>

        {!isLast && (
          <div
            className="w-px mt-1"
            style={{
              flex: '1 0 8px',
              background: isActive
                ? `linear-gradient(to bottom, ${isUser ? 'var(--ctp-blue, #89b4fa)' : 'var(--ctp-mauve, #cba6f7)'}44, var(--ctp-surface1, #313244))`
                : 'var(--ctp-surface1, #313244)',
              minHeight: 12,
            }}
          />
        )}
      </div>

      {/* Bubble content */}
      <div
        className={`flex-1 flex flex-col ${isUser ? 'items-start' : 'items-end'} min-w-0`}
        style={{ maxWidth: 'calc(100% - 40px)' }}
      >
        {/* Meta row */}
        <div
          className={`flex items-center gap-1.5 mb-1 ${isUser ? '' : 'flex-row-reverse'}`}
          style={{ fontSize: compact ? 10 : 11 }}
        >
          {/* Agent badge */}
          {message.agentId && !compact && (
            <span
              className="px-1.5 rounded-full font-medium"
              style={{
                backgroundColor: 'var(--ctp-mauve, #cba6f7)33',
                color: 'var(--ctp-mauve, #cba6f7)',
                fontSize: 10,
                lineHeight: '1.6',
              }}
            >
              {message.agentId}
            </span>
          )}

          {/* Timestamp */}
          <span
            style={{
              color: 'var(--ctp-overlay0, #6c7086)',
              fontSize: compact ? 10 : 11,
            }}
          >
            {formatRelativeTime(message.timestamp)}
          </span>

          {/* Fork button */}
          {!compact && message.entryId && onFork && (hovered || isBranchPoint) && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onFork(message.entryId!);
              }}
              onKeyDown={handleForkKeyDown}
              className="rounded px-1 flex items-center gap-0.5 transition-colors"
              style={{
                color: hovered ? 'var(--ctp-mauve, #cba6f7)' : 'var(--ctp-subtext0, #a6adc8)',
                fontSize: 10,
                backgroundColor: hovered ? 'var(--ctp-mauve, #cba6f7)18' : 'transparent',
                border: 'none',
                cursor: 'pointer',
                transition: 'color 0.15s, background-color 0.15s',
              }}
              title="Fork session from here"
              aria-label="Fork session from this message"
            >
              🔀 fork
            </button>
          )}
        </div>

        {/* Message bubble */}
        <div
          className="rounded-lg cursor-pointer transition-all duration-150 break-words"
          style={{
            padding: compact ? '4px 8px' : '6px 10px',
            backgroundColor: 'var(--ctp-surface0, #313244)',
            borderLeft: isUser ? `2px solid ${bubbleBorderColor}` : 'none',
            borderRight: isAssistant ? `2px solid ${bubbleBorderColor}` : 'none',
            outlineOffset: 2,
            maxWidth: '92%',
            fontSize: compact ? 11 : 12,
            lineHeight: 1.5,
            color: 'var(--ctp-text, #cdd6f4)',
            boxShadow: isActive
              ? `0 0 0 1px ${activeBorderColor}22, 0 2px 8px ${activeBorderColor}18`
              : 'none',
            transition: 'box-shadow 0.2s',
          }}
          role="listitem"
          tabIndex={0}
          aria-label={`${getRoleLabel(message.role)}: ${truncateContent(message.content, truncLen)}`}
          onClick={() => onMessageClick?.(message.id)}
          onKeyDown={handleKeyDown}
        >
          <p
            className="m-0"
            style={{
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
            }}
          >
            {truncateContent(message.content, truncLen)}
          </p>
        </div>
      </div>
    </div>
  );
});

// ─── Branch Divider ───────────────────────────────────────────────────────────

const BranchDivider = memo(function BranchDivider() {
  return (
    <div className="flex items-center gap-2 py-1.5 pl-8">
      <div className="h-px flex-1" style={{ background: 'var(--ctp-surface1, #313244)' }} />
      <span
        className="text-xs font-mono shrink-0"
        style={{ color: 'var(--ctp-overlay0, #6c7086)', fontSize: 10 }}
      >
        ─ branch ─
      </span>
      <div className="h-px flex-1" style={{ background: 'var(--ctp-surface1, #313244)' }} />
    </div>
  );
});

// ─── Empty State ─────────────────────────────────────────────────────────────

const EmptyState = memo(function EmptyState({ compact }: { compact: boolean }) {
  return (
    <div
      className="flex flex-col items-center justify-center h-full gap-2"
      style={{ minHeight: compact ? 60 : 120 }}
    >
      <div
        style={{
          fontSize: compact ? 20 : 28,
          opacity: 0.3,
        }}
      >
        🌳
      </div>
      <p
        className="m-0 text-center"
        style={{
          color: 'var(--ctp-overlay0, #6c7086)',
          fontSize: compact ? 11 : 12,
          fontFamily: "'JetBrains Mono', monospace",
        }}
      >
        No messages yet
      </p>
    </div>
  );
});

// ─── ConversationTree ─────────────────────────────────────────────────────────

export default function ConversationTree({
  messages,
  onFork,
  onMessageClick,
  compact = false,
}: ConversationTreeProps): React.ReactElement {
  const bottomRef = useRef<HTMLDivElement>(null);
  const prevLengthRef = useRef(messages.length);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    if (messages.length !== prevLengthRef.current) {
      prevLengthRef.current = messages.length;
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length]);

  // Scroll to bottom on first mount if there are messages
  useEffect(() => {
    if (messages.length > 0) {
      bottomRef.current?.scrollIntoView({ behavior: 'instant', block: 'end' });
    }
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps

  // Detect which messages are branch points (have entryId and appear near forks)
  // For simplicity, any message with an entryId can be forked.
  // We track IDs that have appeared multiple times (role change after tool, etc.)
  // to mark visual branch dividers.
  const branchPointIds = new Set<string>();
  const seenEntryIds = new Set<string>();
  for (const msg of messages) {
    if (msg.entryId) {
      if (seenEntryIds.has(msg.entryId)) {
        branchPointIds.add(msg.id);
      }
      seenEntryIds.add(msg.entryId);
    }
  }

  // Detect "fork transition" moments: when assistant → user with gap suggests branching
  const forkTransitionIndices = new Set<number>();
  for (let i = 1; i < messages.length; i++) {
    const prev = messages[i - 1];
    const curr = messages[i];
    if (
      prev.role === 'assistant' &&
      curr.role === 'user' &&
      curr.timestamp - prev.timestamp < 500 // very rapid transition = fork replay
    ) {
      forkTransitionIndices.add(i);
    }
  }

  // The "active path" is always the last visible run — highlight the last
  // assistant/user sequence after the most recent user message.
  const lastUserIdx = messages.reduceRight(
    (acc, m, i) => (acc === -1 && m.role === 'user' ? i : acc),
    -1,
  );
  const activeIds = new Set<string>();
  for (let i = lastUserIdx; i < messages.length; i++) {
    if (i >= 0) activeIds.add(messages[i].id);
  }

  // Filtered view for compact mode
  const visibleMessages = compact
    ? messages.filter((m) => m.role === 'user' || m.role === 'assistant')
    : messages;

  if (visibleMessages.length === 0) {
    return (
      <div
        className="flex flex-col h-full overflow-hidden"
        style={{
          fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
        }}
      >
        <EmptyState compact={compact} />
      </div>
    );
  }

  return (
    <div
      className="flex flex-col h-full overflow-y-auto overflow-x-hidden"
      style={{
        padding: compact ? '8px 8px' : '12px 12px',
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
        // Subtle scrollbar styling via CSS vars
        scrollbarWidth: 'thin',
        scrollbarColor: 'var(--ctp-surface2, #585b70) transparent',
      }}
      role="list"
      aria-label="Conversation tree"
    >
      {visibleMessages.map((message, idx) => {
        // Compute original index for fork detection (compact mode may skip some)
        const origIdx = messages.indexOf(message);
        const isBranchPoint = branchPointIds.has(message.id);
        const showForkDivider = forkTransitionIndices.has(origIdx) && !compact;
        const isLast = idx === visibleMessages.length - 1;
        const isActive = activeIds.has(message.id);

        return (
          <React.Fragment key={message.id}>
            {showForkDivider && <BranchDivider />}
            <MessageNode
              message={message}
              isActive={isActive}
              isLast={isLast}
              compact={compact}
              onFork={onFork}
              onMessageClick={onMessageClick}
              isBranchPoint={isBranchPoint}
            />
          </React.Fragment>
        );
      })}

      {/* Auto-scroll anchor */}
      <div ref={bottomRef} style={{ height: 1, flexShrink: 0 }} aria-hidden="true" />
    </div>
  );
}
