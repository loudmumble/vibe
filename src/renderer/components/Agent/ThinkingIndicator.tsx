import React from 'react';
import './ThinkingIndicator.css';

// ── Types ────────────────────────────────────────────────────────────────────

export type ThinkingStatus = 'thinking' | 'generating' | 'tool_running' | 'planning';

export interface ThinkingIndicatorProps {
  /** Whether the indicator is shown. When false, renders nothing. */
  isActive: boolean;
  /** The current processing state determines the status label. */
  status: ThinkingStatus;
  /** Tool name to display when status is 'tool_running'. */
  toolName?: string;
  /** Current iteration number (shown when > 0). */
  iterCount?: number;
  /** Maximum iteration count — paired with iterCount. */
  maxIter?: number;
  /** Agent identifier shown as a badge (orchestrator mode only). */
  currentAgent?: string;
}

// ── Constants ────────────────────────────────────────────────────────────────

const STATUS_LABELS: Record<ThinkingStatus, string> = {
  thinking:    'thinking',
  generating:  'generating',
  tool_running: 'running tool',
  planning:    'planning',
};

/** Staggered animation-delay values for the five neural dots. */
const DOT_DELAYS: string[] = ['0ms', '135ms', '270ms', '405ms', '540ms'];

// ── Component ────────────────────────────────────────────────────────────────

const ThinkingIndicator: React.FC<ThinkingIndicatorProps> = ({
  isActive,
  status,
  toolName,
  iterCount,
  maxIter,
  currentAgent,
}) => {
  if (!isActive) return null;

  const statusText =
    status === 'tool_running' && toolName
      ? `running ${toolName}`
      : STATUS_LABELS[status];

  const showIter =
    iterCount !== undefined &&
    maxIter !== undefined &&
    iterCount > 0;

  return (
    <div className="ti-root" role="status" aria-label={`AI is ${statusText}`}>

      {/* Row: neural dots · status label · optional badges */}
      <div className="ti-row">

        {/* Neural dots — five circles with staggered pulse */}
        <div className="ti-dots" aria-hidden="true">
          {DOT_DELAYS.map((delay, i) => (
            <div
              key={i}
              className="ti-dot"
              style={{ animationDelay: delay }}
            />
          ))}
        </div>

        {/* Status text */}
        <span className="ti-text">{statusText}…</span>

        {/* Tool name badge (when running a tool) */}
        {status === 'tool_running' && toolName && (
          <span className="ti-tool-badge" title={`Executing: ${toolName}`}>
            {toolName}
          </span>
        )}

        {/* Agent badge (orchestrator mode) */}
        {currentAgent && (
          <span className="ti-agent-badge">
            [{currentAgent}]
          </span>
        )}

        {/* Iteration counter */}
        {showIter && (
          <span className="ti-iter">
            {iterCount}/{maxIter === 0 ? '∞' : maxIter}
          </span>
        )}

      </div>

      {/* Shimmer bar — the signature "electrical current" effect */}
      <div className="ti-bar" aria-hidden="true" />

    </div>
  );
};

export default ThinkingIndicator;
