import React, { useMemo } from 'react';
import type { DebugLogEntry } from '../../stores/orchestratorStore';

interface ModelPerformanceProps {
  logs: DebugLogEntry[];
  onClose: () => void;
}

interface ModelStats {
  model: string;
  iterations: number;
  errors: number;
  doomLoops: number;
  avgIterationsPerSession: number;
}

/**
 * Track model performance metrics across sessions.
 * Shows which models are being used and their success rates.
 */
export const ModelPerformance: React.FC<ModelPerformanceProps> = ({ logs, onClose }) => {
  const modelStats = useMemo(() => {
    const models = new Map<string, ModelStats>();
    let currentModel = 'unknown';
    let sessionIterations = 0;

    for (const log of logs) {
      // Track model changes
      if (log.category === 'session' && log.message.includes('MODEL CHANGE')) {
        const match = log.message.match(/→\s*(\S+)/);
        if (match) {
          currentModel = match[1];
          if (!models.has(currentModel)) {
            models.set(currentModel, {
              model: currentModel,
              iterations: 0,
              errors: 0,
              doomLoops: 0,
              avgIterationsPerSession: 0,
            });
          }
        }
      }

      // Track initial model from session start
      if (log.category === 'session' && log.message.includes('SESSION START')) {
        const modelMatch = log.message.match(/Model=([^\s,]+)/);
        if (modelMatch) {
          currentModel = modelMatch[1];
          if (!models.has(currentModel)) {
            models.set(currentModel, {
              model: currentModel,
              iterations: 0,
              errors: 0,
              doomLoops: 0,
              avgIterationsPerSession: 0,
            });
          }
        }
        sessionIterations = 0;
      }

      // Track iterations
      if (log.message.includes('Iteration') && log.message.includes('model=')) {
        sessionIterations++;
        const stats = models.get(currentModel);
        if (stats) {
          stats.iterations++;
        }
      }

      // Track errors per model
      if (log.message.includes('error') || log.message.includes('Error')) {
        const stats = models.get(currentModel);
        if (stats) {
          stats.errors++;
        }
      }

      // Track doom loops per model
      if (log.message.includes('Doom loop')) {
        const stats = models.get(currentModel);
        if (stats) {
          stats.doomLoops++;
        }
      }
    }

    return Array.from(models.values());
  }, [logs]);

  const getSuccessRate = (stats: ModelStats): number => {
    if (stats.iterations === 0) return 100;
    const errorRate = (stats.errors / stats.iterations) * 100;
    return Math.max(0, Math.round(100 - errorRate));
  };

  const getSuccessColor = (rate: number): string => {
    if (rate >= 90) return 'text-green';
    if (rate >= 70) return 'text-yellow';
    return 'text-red';
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-base border border-surface1 rounded-lg shadow-2xl w-full max-w-2xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-surface0">
          <div>
            <h2 className="text-lg font-semibold text-text">Model Performance</h2>
            <p className="text-xs text-subtext0">
              Performance metrics for {modelStats.length} model(s) used in these logs
            </p>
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
          {modelStats.length === 0 ? (
            <div className="text-center text-subtext0 py-8">
              No model data available in the logs
            </div>
          ) : (
            <div className="space-y-3">
              {modelStats.map((stats, idx) => (
                <div
                  key={idx}
                  className="bg-surface0 rounded-lg p-3 border border-surface1"
                >
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-mono text-mauve">{stats.model}</span>
                    </div>
                    <span className={`text-lg font-bold ${getSuccessColor(getSuccessRate(stats))}`}>
                      {getSuccessRate(stats)}%
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="bg-surface1/30 rounded p-2">
                      <div className="text-lg font-bold text-text">{stats.iterations}</div>
                      <div className="text-[10px] text-subtext0">Iterations</div>
                    </div>
                    <div className="bg-surface1/30 rounded p-2">
                      <div className={`text-lg font-bold ${stats.errors > 0 ? 'text-red' : 'text-green'}`}>
                        {stats.errors}
                      </div>
                      <div className="text-[10px] text-subtext0">Errors</div>
                    </div>
                    <div className="bg-surface1/30 rounded p-2">
                      <div className={`text-lg font-bold ${stats.doomLoops > 0 ? 'text-red' : 'text-green'}`}>
                        {stats.doomLoops}
                      </div>
                      <div className="text-[10px] text-subtext0">Doom Loops</div>
                    </div>
                  </div>

                  {/* Success rate bar */}
                  <div className="mt-2 h-1.5 bg-surface1 rounded-full overflow-hidden">
                    <div
                      className={`h-full transition-all ${
                        getSuccessRate(stats) >= 90 ? 'bg-green' :
                        getSuccessRate(stats) >= 70 ? 'bg-yellow' : 'bg-red'
                      }`}
                      style={{ width: `${getSuccessRate(stats)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-surface0 flex justify-between items-center">
          <span className="text-[10px] text-subtext0">
            Success rate = 100% - (errors/iterations × 100)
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

export default ModelPerformance;
