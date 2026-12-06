import React, { useMemo } from 'react';
import type { DebugLogEntry } from '../../stores/orchestratorStore';

interface AutoDiagnosticProps {
  logs: DebugLogEntry[];
  onClose: () => void;
}

interface DiagnosticIssue {
  severity: 'error' | 'warning' | 'info';
  category: string;
  message: string;
  suggestion: string;
}

/**
 * Auto-diagnostic mode that analyzes debug logs and suggests fixes.
 * Triggered when a session fails or encounters issues.
 */
export const AutoDiagnostic: React.FC<AutoDiagnosticProps> = ({ logs, onClose }) => {
  const issues = useMemo(() => {
    const found: DiagnosticIssue[] = [];

    // Check for doom loops
    const doomLoops = logs.filter(l => l.message.includes('Doom loop'));
    if (doomLoops.length > 0) {
      found.push({
        severity: 'error',
        category: 'Doom Loop',
        message: `Detected ${doomLoops.length} doom loop(s) in this session.`,
        suggestion: 'The agent got stuck repeating the same tool call. Try:\n- Breaking the task into smaller steps\n- Providing more context about what NOT to do\n- Using a different model with better reasoning',
      });
    }

    // Check for consecutive errors
    const consecutiveErrors = logs.filter(l =>
      l.message.includes('Consecutive') && l.message.includes('error')
    );
    if (consecutiveErrors.length > 0) {
      found.push({
        severity: 'error',
        category: 'Consecutive Errors',
        message: `Agent hit ${consecutiveErrors.length} consecutive error threshold(s).`,
        suggestion: 'The model is struggling with valid tool calls. Try:\n- Using a more capable model (Opus/Sonnet)\n- Simplifying the task\n- Checking if tools are properly configured',
      });
    }

    // Check for empty responses
    const emptyResponses = logs.filter(l =>
      l.message.includes('empty response') || l.message.includes('Empty response')
    );
    if (emptyResponses.length > 2) {
      found.push({
        severity: 'warning',
        category: 'Empty Responses',
        message: `Model returned ${emptyResponses.length} empty responses.`,
        suggestion: 'The model may be hitting context limits or be overloaded. Try:\n- Reducing context budget\n- Starting a new session\n- Checking Ollama server status',
      });
    }

    // Check for too many model changes (unstable tier routing)
    const modelChanges = logs.filter(l =>
      l.category === 'session' && l.message.includes('MODEL CHANGE')
    );
    if (modelChanges.length > 5) {
      found.push({
        severity: 'warning',
        category: 'Frequent Model Switching',
        message: `Model changed ${modelChanges.length} times during the session.`,
        suggestion: 'Tier routing switched models frequently, which may cause inconsistent behavior. Try:\n- Disabling tier routing for more predictable results\n- Using a single model that handles all phases well',
      });
    }

    // Check for high iteration count without completion
    const iterations = logs.filter(l =>
      l.message.includes('Iteration') && l.message.includes('agent=')
    );
    if (iterations.length > 20) {
      found.push({
        severity: 'info',
        category: 'High Iteration Count',
        message: `Session ran ${iterations.length} iterations without completing.`,
        suggestion: 'The task may be too complex for a single session. Try:\n- Breaking into smaller tasks\n- Using a longer timeout\n- Manually guiding the agent with intermediate results',
      });
    }

    // Check for missing session start (persistence issue)
    const sessionStarts = logs.filter(l =>
      l.category === 'session' && l.message.includes('SESSION START')
    );
    if (sessionStarts.length === 0 && logs.length > 10) {
      found.push({
        severity: 'warning',
        category: 'No Session Banner',
        message: 'No session start banner detected despite having log entries.',
        suggestion: 'Debug logging may have started mid-session. Enable debug mode before starting the agent for complete logs.',
      });
    }

    // If no issues found
    if (found.length === 0) {
      found.push({
        severity: 'info',
        category: 'All Clear',
        message: 'No significant issues detected in the debug logs.',
        suggestion: 'The session appears to have run normally. Check the Timeline view for detailed event history.',
      });
    }

    return found;
  }, [logs]);

  const getSeverityIcon = (severity: string): string => {
    switch (severity) {
      case 'error': return '🔴';
      case 'warning': return '🟡';
      default: return '🟢';
    }
  };

  const getSeverityColor = (severity: string): string => {
    switch (severity) {
      case 'error': return 'border-red text-red';
      case 'warning': return 'border-yellow text-yellow';
      default: return 'border-green text-green';
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-base border border-surface1 rounded-lg shadow-2xl w-full max-w-2xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface0">
          <div>
            <h2 className="text-lg font-semibold text-text">Auto-Diagnostic</h2>
            <p className="text-xs text-subtext0">
              Analysis of {logs.length} log entries • {issues.filter(i => i.severity === 'error').length} errors • {issues.filter(i => i.severity === 'warning').length} warnings
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-subtext0 hover:text-text transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Issues */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {issues.map((issue, idx) => (
            <div
              key={idx}
              className={`rounded-lg border ${getSeverityColor(issue.severity)} bg-current/5 p-3`}
            >
              <div className="flex items-start gap-2">
                <span className="text-lg">{getSeverityIcon(issue.severity)}</span>
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-sm font-semibold">{issue.category}</span>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded ${getSeverityColor(issue.severity)} bg-current/10`}>
                      {issue.severity}
                    </span>
                  </div>
                  <p className="text-xs text-text mb-2">{issue.message}</p>
                  <div className="bg-surface0/50 rounded p-2">
                    <p className="text-[11px] text-subtext0 font-medium mb-1">💡 Suggestion:</p>
                    <p className="text-[11px] text-text whitespace-pre-wrap">{issue.suggestion}</p>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-surface0 flex justify-between items-center">
          <span className="text-[10px] text-subtext0">
            Based on {logs.length} debug log entries
          </span>
          <button
            onClick={onClose}
            className="px-3 py-1 bg-surface0 rounded hover:bg-surface1 transition-colors text-xs"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

export default AutoDiagnostic;
