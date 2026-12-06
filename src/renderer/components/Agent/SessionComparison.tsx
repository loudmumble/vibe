import React, { useState } from 'react';
import type { DebugLogEntry } from '../../stores/orchestratorStore';

interface SessionComparisonProps {
  currentLogs: DebugLogEntry[];
  onClose: () => void;
}

interface ComparisonStats {
  sessionStarts: number;
  modelChanges: number;
  errors: number;
  taskUpdates: number;
  totalEntries: number;
}

/**
 * Compare two debug log sessions side-by-side.
 * Load a previous session from an exported debug log file.
 */
export const SessionComparison: React.FC<SessionComparisonProps> = ({ currentLogs, onClose }) => {
  const [previousLogs, setPreviousLogs] = useState<DebugLogEntry[] | null>(null);
  const [previousFileName, setPreviousFileName] = useState<string>('');

  const parseDebugLog = (content: string): DebugLogEntry[] => {
    const logs: DebugLogEntry[] = [];
    const lines = content.split('\n');

    for (const line of lines) {
      // Match format: [ISO_TIMESTAMP] [category] message {data}
      const match = line.match(/^\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.+?)(\s+\{.*\})?$/);
      if (match) {
        const [, timestamp, category, message, dataStr] = match;
        logs.push({
          timestamp: new Date(timestamp).getTime(),
          category: category as DebugLogEntry['category'],
          message,
          data: dataStr ? JSON.parse(dataStr.trim()) : undefined,
        });
      }
    }
    return logs;
  };

  const handleLoadPrevious = async () => {
    try {
      const result = await window.electronAPI.openFileDialog({
        title: 'Load Previous Debug Log',
        filters: [{ name: 'Text files', extensions: ['txt', 'log'] }],
      });
      if (result.canceled || !result.filePaths?.[0]) return;

      const filePath = result.filePaths[0];
      const fileResult = await window.electronAPI.readFile(filePath);
      if (!fileResult.success || !fileResult.content) return;

      const parsed = parseDebugLog(fileResult.content);
      setPreviousLogs(parsed);
      setPreviousFileName(filePath.split('/').pop() || 'unknown');
    } catch (err) {
      console.error('Failed to load debug log:', err);
    }
  };

  const analyzeLogs = (logs: DebugLogEntry[]): ComparisonStats => ({
    sessionStarts: logs.filter(l => l.category === 'session' && l.message.includes('SESSION START')).length,
    modelChanges: logs.filter(l => l.category === 'session' && l.message.includes('MODEL CHANGE')).length,
    errors: logs.filter(l => l.category === 'general' || l.message.toLowerCase().includes('error')).length,
    taskUpdates: logs.filter(l => l.category === 'task_list').length,
    totalEntries: logs.length,
  });

  const currentStats = analyzeLogs(currentLogs);
  const previousStats = previousLogs ? analyzeLogs(previousLogs) : null;

  const diffValue = (current: number, previous: number): string => {
    const diff = current - previous;
    if (diff === 0) return '';
    return diff > 0 ? `(+${diff})` : `(${diff})`;
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-base border border-surface1 rounded-lg shadow-2xl w-full max-w-5xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface0">
          <div>
            <h2 className="text-lg font-semibold text-text">Session Comparison</h2>
            <p className="text-xs text-subtext0">Compare debug logs from different sessions</p>
          </div>
          <button
            onClick={onClose}
            className="text-subtext0 hover:text-text transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4">
          {/* Load previous */}
          {!previousLogs && (
            <div className="text-center py-8">
              <p className="text-subtext0 mb-4">
                Load a previously exported debug log to compare with the current session.
              </p>
              <button
                onClick={handleLoadPrevious}
                className="px-4 py-2 bg-mauve/20 text-mauve rounded hover:bg-mauve/30 transition-colors"
              >
                📂 Load Previous Debug Log
              </button>
            </div>
          )}

          {/* Comparison view */}
          {previousLogs && (
            <div className="space-y-4">
              {/* Stats comparison table */}
              <div className="bg-surface0 rounded-lg overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-surface1">
                      <th className="text-left px-4 py-2 text-subtext0">Metric</th>
                      <th className="text-right px-4 py-2 text-peach">Previous ({previousFileName})</th>
                      <th className="text-right px-4 py-2 text-green">Current Session</th>
                      <th className="text-right px-4 py-2 text-subtext0">Diff</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-surface1/50">
                      <td className="px-4 py-2">Total Entries</td>
                      <td className="text-right px-4 py-2 font-mono">{previousStats?.totalEntries ?? 0}</td>
                      <td className="text-right px-4 py-2 font-mono">{currentStats.totalEntries}</td>
                      <td className="text-right px-4 py-2 font-mono text-subtext0">
                        {diffValue(currentStats.totalEntries, previousStats?.totalEntries ?? 0)}
                      </td>
                    </tr>
                    <tr className="border-b border-surface1/50">
                      <td className="px-4 py-2">Session Starts</td>
                      <td className="text-right px-4 py-2 font-mono">{previousStats?.sessionStarts ?? 0}</td>
                      <td className="text-right px-4 py-2 font-mono">{currentStats.sessionStarts}</td>
                      <td className="text-right px-4 py-2 font-mono text-subtext0">
                        {diffValue(currentStats.sessionStarts, previousStats?.sessionStarts ?? 0)}
                      </td>
                    </tr>
                    <tr className="border-b border-surface1/50">
                      <td className="px-4 py-2">Model Changes</td>
                      <td className="text-right px-4 py-2 font-mono">{previousStats?.modelChanges ?? 0}</td>
                      <td className="text-right px-4 py-2 font-mono">{currentStats.modelChanges}</td>
                      <td className="text-right px-4 py-2 font-mono text-subtext0">
                        {diffValue(currentStats.modelChanges, previousStats?.modelChanges ?? 0)}
                      </td>
                    </tr>
                    <tr className="border-b border-surface1/50">
                      <td className="px-4 py-2">Errors</td>
                      <td className="text-right px-4 py-2 font-mono">{previousStats?.errors ?? 0}</td>
                      <td className="text-right px-4 py-2 font-mono">{currentStats.errors}</td>
                      <td className="text-right px-4 py-2 font-mono text-subtext0">
                        {diffValue(currentStats.errors, previousStats?.errors ?? 0)}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2">Task Updates</td>
                      <td className="text-right px-4 py-2 font-mono">{previousStats?.taskUpdates ?? 0}</td>
                      <td className="text-right px-4 py-2 font-mono">{currentStats.taskUpdates}</td>
                      <td className="text-right px-4 py-2 font-mono text-subtext0">
                        {diffValue(currentStats.taskUpdates, previousStats?.taskUpdates ?? 0)}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* Load different file */}
              <div className="flex justify-center">
                <button
                  onClick={handleLoadPrevious}
                  className="text-xs text-subtext0 hover:text-text transition-colors"
                >
                  📂 Load Different Log
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-surface0 flex justify-end">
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

export default SessionComparison;
