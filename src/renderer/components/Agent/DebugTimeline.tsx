import React from 'react';
import type { DebugLogEntry } from '../../stores/orchestratorStore';

interface DebugTimelineProps {
  logs: DebugLogEntry[];
  onClose: () => void;
}

/**
 * Visual timeline view of debug logs showing session events,
 * model changes, and task updates in chronological order.
 */
export const DebugTimeline: React.FC<DebugTimelineProps> = ({ logs, onClose }) => {
  // Group logs by session (separated by session banners)
  const sessions: DebugLogEntry[][] = [];
  let currentSession: DebugLogEntry[] = [];

  for (const log of logs) {
    if (log.category === 'session' && log.message.includes('SESSION START')) {
      if (currentSession.length > 0) {
        sessions.push(currentSession);
      }
      currentSession = [log];
    } else {
      currentSession.push(log);
    }
  }
  if (currentSession.length > 0) {
    sessions.push(currentSession);
  }

  const getCategoryIcon = (category: string): string => {
    switch (category) {
      case 'session': return '🎯';
      case 'task_list': return '📋';
      case 'request_id': return '🔑';
      case 'stream': return '📡';
      case 'config': return '⚙️';
      default: return '📝';
    }
  };

  const getCategoryColor = (category: string): string => {
    switch (category) {
      case 'session': return 'border-teal text-teal';
      case 'task_list': return 'border-mauve text-mauve';
      case 'request_id': return 'border-blue text-blue';
      case 'stream': return 'border-yellow text-yellow';
      case 'config': return 'border-peach text-peach';
      default: return 'border-surface1 text-subtext0';
    }
  };

  const isModelChange = (log: DebugLogEntry): boolean =>
    log.category === 'session' && log.message.includes('MODEL CHANGE');

  const isSessionStart = (log: DebugLogEntry): boolean =>
    log.category === 'session' && log.message.includes('SESSION START');

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-base border border-surface1 rounded-lg shadow-2xl w-full max-w-4xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface0">
          <div>
            <h2 className="text-lg font-semibold text-text">Debug Timeline</h2>
            <p className="text-xs text-subtext0">{logs.length} events across {sessions.length} session(s)</p>
          </div>
          <button
            onClick={onClose}
            className="text-subtext0 hover:text-text transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Timeline */}
        <div className="flex-1 overflow-y-auto p-4">
          {sessions.length === 0 ? (
            <div className="text-center text-subtext0 py-8">
              No session data available
            </div>
          ) : (
            sessions.map((session, sessionIdx) => (
              <div key={sessionIdx} className="mb-6 last:mb-0">
                {/* Session header */}
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-3 h-3 rounded-full bg-teal" />
                  <span className="text-sm font-semibold text-teal">
                    Session {sessionIdx + 1}
                  </span>
                  {session[0]?.data && 'timestamp' in session[0].data && typeof session[0].data.timestamp === 'string' && (
                    <span className="text-xs text-subtext0">
                      {new Date(session[0].data.timestamp as string).toLocaleString()}
                    </span>
                  )}
                </div>

                {/* Timeline entries */}
                <div className="ml-1.5 border-l-2 border-surface1 pl-4 space-y-2">
                  {session.map((log, logIdx) => (
                    <div
                      key={logIdx}
                      className={`relative ${
                        isModelChange(log) ? 'bg-peach/10 border border-peach/30 rounded p-2' : ''
                      }`}
                    >
                      {/* Timeline dot */}
                      <div
                        className={`absolute -left-[21px] top-1.5 w-2.5 h-2.5 rounded-full border-2 bg-base ${
                          getCategoryColor(log.category).split(' ')[0]
                        }`}
                      />

                      {/* Content */}
                      <div className="flex items-start gap-2">
                        <span className="text-sm flex-shrink-0">{getCategoryIcon(log.category)}</span>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className={`text-[10px] font-mono px-1 rounded ${getCategoryColor(log.category)} bg-current/10`}>
                              {log.category}
                            </span>
                            <span className="text-[10px] text-overlay0">
                              {new Date(log.timestamp).toLocaleTimeString()}
                            </span>
                          </div>
                          <p className={`text-xs mt-0.5 ${isModelChange(log) ? 'text-peach font-semibold' : 'text-text'}`}>
                            {log.message}
                          </p>
                          {log.data && Object.keys(log.data).length > 0 && (
                            <details className="mt-1">
                              <summary className="text-[10px] text-subtext0 cursor-pointer hover:text-text">
                                Details
                              </summary>
                              <pre className="text-[10px] font-mono text-subtext1 mt-1 bg-surface0 rounded p-1.5 overflow-x-auto">
                                {JSON.stringify(log.data, null, 2)}
                              </pre>
                            </details>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-surface0 flex items-center justify-between text-[10px] text-subtext0">
          <div className="flex items-center gap-4">
            <span>🎯 Session</span>
            <span>📋 Tasks</span>
            <span>🔑 Request</span>
            <span>📡 Stream</span>
            <span>⚙️ Config</span>
          </div>
          <button
            onClick={onClose}
            className="px-3 py-1 bg-surface0 rounded hover:bg-surface1 transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

export default DebugTimeline;
