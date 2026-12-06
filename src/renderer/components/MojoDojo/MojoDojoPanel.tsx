import React, { useState, useEffect, useCallback } from 'react';
import { useMojoDojoStore } from '../../stores/mojoDojoStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type {
  MojoDojoConnectionStatus,
  MojoDojoCalibrationData,
  MojoDojoBenchmarkResultData,
  MojoDojoProfileResultData,
  MojoDojoCompareResultData,
  MojoDojoCalibrationStatusType,
  MojoDojoPhaseCalibrationData,
} from '../../types/electron';

// ─── MojoDojoPanel ──────────────────────────────────────────────────────────

export const MojoDojoPanel: React.FC = () => {
  const {
    status,
    calibrations,
    isLoading,
    error,
    lastBenchmark,
    lastProfile,
    lastCompare,
    calibrationStatus,
    lastCalibrationTime,
    phaseCalibrations,
    isRecalibrating,
    fetchStatus,
    checkHealth,
    runBenchmark,
    runProfile,
    runCompare,
    runCalibrate,
    recalibrateNow,
    clearError,
  } = useMojoDojoStore();

  const { availableModels } = useOrchestratorStore();

  const [selectedModel, setSelectedModel] = useState('');
  const [selectedSuite, setSelectedSuite] = useState<'standard' | 'code' | 'reasoning' | 'pentest'>('standard');
  const [comparePrompt, setComparePrompt] = useState('');
  const [compareModels, setCompareModels] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState<'status' | 'benchmark' | 'profile' | 'compare' | 'calibrations'>('status');

  // Fetch status on mount
  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const handleHealthCheck = useCallback(async () => {
    await checkHealth();
  }, [checkHealth]);

  const handleBenchmark = useCallback(async () => {
    if (!selectedModel) return;
    await runBenchmark(selectedModel, selectedSuite);
  }, [selectedModel, selectedSuite, runBenchmark]);

  const handleProfile = useCallback(async () => {
    if (!selectedModel) return;
    await runProfile(selectedModel);
  }, [selectedModel, runProfile]);

  const handleCompare = useCallback(async () => {
    if (compareModels.length < 2 || !comparePrompt.trim()) return;
    await runCompare(compareModels, comparePrompt);
  }, [compareModels, comparePrompt, runCompare]);

  const handleCalibrate = useCallback(async () => {
    if (!selectedModel) return;
    await runCalibrate(selectedModel, selectedSuite);
  }, [selectedModel, selectedSuite, runCalibrate]);

  const handleRecalibrate = useCallback(async () => {
    if (!selectedModel) return;
    await recalibrateNow(selectedModel, selectedSuite);
  }, [selectedModel, selectedSuite, recalibrateNow]);

  const toggleCompareModel = useCallback((model: string) => {
    setCompareModels((prev) =>
      prev.includes(model) ? prev.filter((m) => m !== model) : [...prev, model],
    );
  }, []);

  const isConnected = status?.isConnected ?? false;
  const modelNames = availableModels.map((m) => m.name);

  return (
    <div className="flex flex-col h-full bg-base text-text overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 bg-mantle border-b border-surface0">
        <div className="flex items-center gap-2">
          <span className="text-lg font-bold text-mauve">MojoDojo</span>
          <span
            className={
              'inline-block w-2 h-2 rounded-full ' +
              (isConnected ? 'bg-green' : 'bg-red')
            }
            title={isConnected ? 'Connected' : 'Disconnected'}
          />
          {status?.serverVersion && (
            <span className="text-xs text-subtext0">v{status.serverVersion}</span>
          )}
        </div>
        <button
          onClick={handleHealthCheck}
          disabled={isLoading}
          className="px-3 py-1 text-xs rounded bg-surface0 hover:bg-surface1 text-subtext1 disabled:opacity-50"
        >
          {isLoading ? 'Checking...' : 'Check Connection'}
        </button>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="flex items-center justify-between px-4 py-2 bg-red/10 text-red text-sm">
          <span>{error}</span>
          <button onClick={clearError} className="text-xs underline hover:no-underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Disconnected notice — external server required */}
      {!isConnected && (
        <div className="px-4 py-3 bg-surface0/60 border-b border-surface1 text-xs text-subtext1 space-y-0.5">
          <div className="font-semibold text-yellow">External Server Required</div>
          <div>MojoDojo requires a separate MojoDojo benchmark server running at <span className="text-text font-mono">{status?.baseUrl || 'http://localhost:8420'}</span>.</div>
          <div className="text-overlay0">This is not part of Mojo/Modular — it is an independent benchmarking server. Start it separately, then click "Check Connection".</div>
        </div>
      )}

      {/* Tabs */}
      <div className="flex border-b border-surface0 bg-mantle">
        {(['status', 'benchmark', 'profile', 'compare', 'calibrations'] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={
              'px-4 py-2 text-sm capitalize transition-colors ' +
              (activeTab === tab
                ? 'text-mauve border-b-2 border-mauve'
                : 'text-subtext0 hover:text-text')
            }
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div className="flex-1 overflow-y-auto p-4">
        {activeTab === 'status' && (
          <StatusTab
            status={status}
            calibrations={calibrations}
            calibrationStatus={calibrationStatus}
            lastCalibrationTime={lastCalibrationTime}
            phaseCalibrations={phaseCalibrations}
          />
        )}

        {activeTab === 'benchmark' && (
          <BenchmarkTab
            modelNames={modelNames}
            selectedModel={selectedModel}
            selectedSuite={selectedSuite}
            onModelChange={setSelectedModel}
            onSuiteChange={setSelectedSuite}
            onRun={handleBenchmark}
            isLoading={isLoading}
            isConnected={isConnected}
            result={lastBenchmark}
          />
        )}

        {activeTab === 'profile' && (
          <ProfileTab
            modelNames={modelNames}
            selectedModel={selectedModel}
            onModelChange={setSelectedModel}
            onRun={handleProfile}
            isLoading={isLoading}
            isConnected={isConnected}
            result={lastProfile}
          />
        )}

        {activeTab === 'compare' && (
          <CompareTab
            modelNames={modelNames}
            compareModels={compareModels}
            comparePrompt={comparePrompt}
            onToggleModel={toggleCompareModel}
            onPromptChange={setComparePrompt}
            onRun={handleCompare}
            isLoading={isLoading}
            isConnected={isConnected}
            result={lastCompare}
          />
        )}

        {activeTab === 'calibrations' && (
          <CalibrationsTab
            calibrations={calibrations}
            modelNames={modelNames}
            selectedModel={selectedModel}
            selectedSuite={selectedSuite}
            onModelChange={setSelectedModel}
            onSuiteChange={setSelectedSuite}
            onCalibrate={handleCalibrate}
            onRecalibrate={handleRecalibrate}
            isLoading={isLoading}
            isRecalibrating={isRecalibrating}
            isConnected={isConnected}
            calibrationStatus={calibrationStatus}
            lastCalibrationTime={lastCalibrationTime}
            phaseCalibrations={phaseCalibrations}
          />
        )}
      </div>
    </div>
  );
};

// ─── Sub-Components ─────────────────────────────────────────────────────────

interface StatusTabProps {
  status: MojoDojoConnectionStatus | null;
  calibrations: Record<string, MojoDojoCalibrationData>;
  calibrationStatus: MojoDojoCalibrationStatusType;
  lastCalibrationTime: string | null;
  phaseCalibrations: MojoDojoPhaseCalibrationData[];
}

const StatusTab: React.FC<StatusTabProps> = ({ status, calibrations, calibrationStatus, lastCalibrationTime, phaseCalibrations }) => {
  const calEntries = Object.values(calibrations);
  const isConnected = status?.isConnected ?? false;
  // When the server is unreachable, persisted calibration data is cached, not live —
  // don't present a green "Active" that implies routing is currently in effect.
  const statusColor = !isConnected ? 'text-subtext0'
    : calibrationStatus === 'fresh' ? 'text-green' : calibrationStatus === 'stale' ? 'text-yellow' : 'text-subtext0';
  const statusLabel = !isConnected
    ? (calibrationStatus === 'none' ? 'No Calibration' : 'Cached (server offline)')
    : calibrationStatus === 'fresh' ? 'Active' : calibrationStatus === 'stale' ? 'Stale (>24h)' : 'No Calibration';
  return (
    <div className="space-y-4">
      <div className="bg-mantle rounded-lg p-4">
        <h3 className="text-sm font-semibold text-subtext1 mb-2">Connection</h3>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <span className="text-subtext0">Status:</span>
          <span className={status?.isConnected ? 'text-green' : 'text-red'}>
            {status?.isConnected ? 'Connected' : 'Disconnected'}
          </span>
          <span className="text-subtext0">URL:</span>
          <span className="text-text">{status?.baseUrl || 'http://localhost:8420'}</span>
          <span className="text-subtext0">Version:</span>
          <span className="text-text">{status?.serverVersion || 'N/A'}</span>
          <span className="text-subtext0">Last Checked:</span>
          <span className="text-text">
            {status?.lastChecked ? new Date(status.lastChecked).toLocaleTimeString() : 'Never'}
          </span>
        </div>
        {status?.error && (
          <p className="mt-2 text-xs text-red">{status.error}</p>
        )}
      </div>

      {/* Calibration Status (RC4-3) */}
      <div className="bg-mantle rounded-lg p-4">
        <h3 className="text-sm font-semibold text-subtext1 mb-2">Routing Calibration</h3>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <span className="text-subtext0">Status:</span>
          <span className={statusColor}>{statusLabel}</span>
          <span className="text-subtext0">Last Calibrated:</span>
          <span className="text-text">
            {lastCalibrationTime ? new Date(lastCalibrationTime).toLocaleString() : 'Never'}
          </span>
        </div>
        {calibrationStatus === 'stale' && (
          <p className="mt-2 text-xs text-yellow">
            Calibration data is older than 24 hours. Run a new benchmark to update routing recommendations.
          </p>
        )}
        {phaseCalibrations.length > 0 && (
          <div className="mt-3">
            <h4 className="text-xs font-semibold text-subtext0 mb-1">Phase Recommendations</h4>
            <div className="space-y-1">
              {phaseCalibrations.map((pc) => (
                <div key={pc.phase} className="flex items-center justify-between bg-surface0 rounded px-3 py-1.5 text-sm">
                  <span className="text-text capitalize">{pc.phase}</span>
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-subtext0">{pc.recommendedModel || 'N/A'}</span>
                    <span className="font-mono text-mauve">{pc.score}%</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="bg-mantle rounded-lg p-4">
        <h3 className="text-sm font-semibold text-subtext1 mb-2">
          Calibrated Models ({calEntries.length})
        </h3>
        {calEntries.length === 0 ? (
          <p className="text-sm text-subtext0">No models calibrated yet.</p>
        ) : (
          <div className="space-y-2">
            {calEntries.map((cal) => (
              <div key={cal.model} className="flex items-center justify-between bg-surface0 rounded px-3 py-2">
                <span className="text-sm text-text">{cal.model}</span>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-subtext0">{cal.suggestedRole}</span>
                  <span className="text-sm font-mono text-mauve">{cal.overallScore}%</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

interface BenchmarkTabProps {
  modelNames: string[];
  selectedModel: string;
  selectedSuite: string;
  onModelChange: (model: string) => void;
  onSuiteChange: (suite: 'standard' | 'code' | 'reasoning' | 'pentest') => void;
  onRun: () => void;
  isLoading: boolean;
  isConnected: boolean;
  result: MojoDojoBenchmarkResultData | null;
}

const BenchmarkTab: React.FC<BenchmarkTabProps> = ({
  modelNames, selectedModel, selectedSuite, onModelChange, onSuiteChange,
  onRun, isLoading, isConnected, result,
}) => (
  <div className="space-y-4">
    <div className="flex gap-3">
      <select
        value={selectedModel}
        onChange={(e) => onModelChange(e.target.value)}
        className="flex-1 bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1"
      >
        <option value="">Select model...</option>
        {modelNames.map((m) => (
          <option key={m} value={m}>{m}</option>
        ))}
      </select>
      <select
        value={selectedSuite}
        onChange={(e) => onSuiteChange(e.target.value as 'standard' | 'code' | 'reasoning' | 'pentest')}
        className="bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1"
      >
        <option value="standard">Standard</option>
        <option value="code">Code</option>
        <option value="reasoning">Reasoning</option>
        <option value="pentest">Pentest</option>
      </select>
      <button
        onClick={onRun}
        disabled={!selectedModel || !isConnected || isLoading}
        className="px-4 py-2 text-sm rounded bg-mauve text-base font-medium hover:bg-mauve/80 disabled:opacity-50"
      >
        {isLoading ? 'Running...' : 'Run Benchmark'}
      </button>
    </div>

    {result && (
      <div className="bg-mantle rounded-lg p-4">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-subtext1">
            {result.model} — {result.suite}
          </h3>
          <span className="text-lg font-mono text-mauve">{result.percentage.toFixed(1)}%</span>
        </div>
        <div className="space-y-1">
          {result.results.map((r: { name: string; score: number; maxScore: number; latencyMs: number; response: string }, i: number) => (
            <div key={i} className="flex items-center justify-between bg-surface0 rounded px-3 py-1.5 text-sm">
              <span className="text-text">{r.name}</span>
              <div className="flex items-center gap-3">
                <span className="text-xs text-subtext0">{r.latencyMs}ms</span>
                <span className="font-mono text-mauve">
                  {r.score}/{r.maxScore}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    )}
  </div>
);

interface ProfileTabProps {
  modelNames: string[];
  selectedModel: string;
  onModelChange: (model: string) => void;
  onRun: () => void;
  isLoading: boolean;
  isConnected: boolean;
  result: MojoDojoProfileResultData | null;
}

const ProfileTab: React.FC<ProfileTabProps> = ({
  modelNames, selectedModel, onModelChange, onRun, isLoading, isConnected, result,
}) => (
  <div className="space-y-4">
    <div className="flex gap-3">
      <select
        value={selectedModel}
        onChange={(e) => onModelChange(e.target.value)}
        className="flex-1 bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1"
      >
        <option value="">Select model...</option>
        {modelNames.map((m) => (
          <option key={m} value={m}>{m}</option>
        ))}
      </select>
      <button
        onClick={onRun}
        disabled={!selectedModel || !isConnected || isLoading}
        className="px-4 py-2 text-sm rounded bg-mauve text-base font-medium hover:bg-mauve/80 disabled:opacity-50"
      >
        {isLoading ? 'Profiling...' : 'Run Profile'}
      </button>
    </div>

    {result && (
      <div className="bg-mantle rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-subtext1">{result.model}</h3>
          <span className="text-lg font-mono text-mauve">{result.overallRating}/10</span>
        </div>

        {Object.keys(result.categories).length > 0 && (
          <div>
            <h4 className="text-xs font-semibold text-subtext0 mb-1">Categories</h4>
            <div className="grid grid-cols-2 gap-1">
              {(Object.entries(result.categories) as Array<[string, number]>).map(([cat, score]) => (
                <div key={cat} className="flex justify-between bg-surface0 rounded px-2 py-1 text-sm">
                  <span className="text-text capitalize">{cat}</span>
                  <span className="font-mono text-mauve">{score}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {result.strengths.length > 0 && (
          <div>
            <h4 className="text-xs font-semibold text-green mb-1">Strengths</h4>
            <ul className="list-disc list-inside text-sm text-text">
              {result.strengths.map((s: string, i: number) => <li key={i}>{s}</li>)}
            </ul>
          </div>
        )}

        {result.weaknesses.length > 0 && (
          <div>
            <h4 className="text-xs font-semibold text-red mb-1">Weaknesses</h4>
            <ul className="list-disc list-inside text-sm text-text">
              {result.weaknesses.map((w: string, i: number) => <li key={i}>{w}</li>)}
            </ul>
          </div>
        )}
      </div>
    )}
  </div>
);

interface CompareTabProps {
  modelNames: string[];
  compareModels: string[];
  comparePrompt: string;
  onToggleModel: (model: string) => void;
  onPromptChange: (prompt: string) => void;
  onRun: () => void;
  isLoading: boolean;
  isConnected: boolean;
  result: MojoDojoCompareResultData | null;
}

const CompareTab: React.FC<CompareTabProps> = ({
  modelNames, compareModels, comparePrompt, onToggleModel, onPromptChange,
  onRun, isLoading, isConnected, result,
}) => (
  <div className="space-y-4">
    <div>
      <label className="text-xs font-semibold text-subtext0 mb-1 block">Select Models (2+)</label>
      <div className="flex flex-wrap gap-2">
        {modelNames.map((m) => (
          <button
            key={m}
            onClick={() => onToggleModel(m)}
            className={
              'px-2 py-1 text-xs rounded border transition-colors ' +
              (compareModels.includes(m)
                ? 'bg-mauve/20 border-mauve text-mauve'
                : 'bg-surface0 border-surface1 text-subtext0 hover:text-text')
            }
          >
            {m}
          </button>
        ))}
      </div>
    </div>

    <div>
      <label className="text-xs font-semibold text-subtext0 mb-1 block">Prompt</label>
      <textarea
        value={comparePrompt}
        onChange={(e) => onPromptChange(e.target.value)}
        placeholder="Enter a prompt to compare models..."
        className="w-full bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1 resize-none h-20"
      />
    </div>

    <button
      onClick={onRun}
      disabled={compareModels.length < 2 || !comparePrompt.trim() || !isConnected || isLoading}
      className="px-4 py-2 text-sm rounded bg-mauve text-base font-medium hover:bg-mauve/80 disabled:opacity-50"
    >
      {isLoading ? 'Comparing...' : 'Compare Models'}
    </button>

    {result && (
      <div className="bg-mantle rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-subtext1">Results</h3>
          <span className="text-sm text-green">Winner: {result.winner}</span>
        </div>
        <p className="text-xs text-subtext0">{result.reasoning}</p>
        <div className="space-y-2">
          {result.results.map((r: { model: string; response: string; latencyMs: number; tokenCount: number }, i: number) => (
            <div key={i} className="bg-surface0 rounded p-3">
              <div className="flex items-center justify-between mb-1">
                <span className={'text-sm font-medium ' + (r.model === result.winner ? 'text-green' : 'text-text')}>
                  {r.model}
                </span>
                <div className="flex items-center gap-2 text-xs text-subtext0">
                  <span>{r.latencyMs}ms</span>
                  <span>{r.tokenCount} tokens</span>
                </div>
              </div>
              <p className="text-xs text-subtext1 line-clamp-3">{r.response}</p>
            </div>
          ))}
        </div>
      </div>
    )}
  </div>
);

interface CalibrationsTabProps {
  calibrations: Record<string, MojoDojoCalibrationData>;
  modelNames: string[];
  selectedModel: string;
  selectedSuite: string;
  onModelChange: (model: string) => void;
  onSuiteChange: (suite: 'standard' | 'code' | 'reasoning' | 'pentest') => void;
  onCalibrate: () => void;
  onRecalibrate: () => void;
  isLoading: boolean;
  isRecalibrating: boolean;
  isConnected: boolean;
  calibrationStatus: MojoDojoCalibrationStatusType;
  lastCalibrationTime: string | null;
  phaseCalibrations: MojoDojoPhaseCalibrationData[];
}

const CalibrationsTab: React.FC<CalibrationsTabProps> = ({
  calibrations, modelNames, selectedModel, selectedSuite, onModelChange,
  onSuiteChange, onCalibrate, onRecalibrate, isLoading, isRecalibrating, isConnected,
  calibrationStatus, lastCalibrationTime, phaseCalibrations,
}) => {
  const calEntries = Object.values(calibrations);
  return (
    <div className="space-y-4">
      <div className="flex gap-3">
        <select
          value={selectedModel}
          onChange={(e) => onModelChange(e.target.value)}
          className="flex-1 bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1"
        >
          <option value="">Select model to calibrate...</option>
          {modelNames.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <select
          value={selectedSuite}
          onChange={(e) => onSuiteChange(e.target.value as 'standard' | 'code' | 'reasoning' | 'pentest')}
          className="bg-surface0 text-text rounded px-3 py-2 text-sm border border-surface1"
        >
          <option value="standard">Standard</option>
          <option value="code">Code</option>
          <option value="reasoning">Reasoning</option>
          <option value="pentest">Pentest</option>
        </select>
        <button
          onClick={onCalibrate}
          disabled={!selectedModel || !isConnected || isLoading}
          className="px-4 py-2 text-sm rounded bg-mauve text-base font-medium hover:bg-mauve/80 disabled:opacity-50"
        >
          {isLoading ? 'Calibrating...' : 'Calibrate'}
        </button>
        <button
          onClick={onRecalibrate}
          disabled={!selectedModel || isRecalibrating}
          className="px-4 py-2 text-sm rounded bg-green text-base font-medium hover:bg-green/80 disabled:opacity-50"
        >
          {isRecalibrating ? 'Recalibrating...' : 'Recalibrate Now'}
        </button>
      </div>

      <p className="text-xs text-subtext0">
        Calibration runs a MojoDojo benchmark and stores the results for tier routing optimization.
      </p>

      {/* Calibration Status */}
      <div className="bg-mantle rounded-lg p-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-subtext0">Routing Calibration:</span>
          <span className={
            'text-xs font-medium px-2 py-0.5 rounded ' +
            (!isConnected ? 'bg-surface0 text-subtext0' :
             calibrationStatus === 'fresh' ? 'bg-green/20 text-green' :
             calibrationStatus === 'stale' ? 'bg-yellow/20 text-yellow' :
             'bg-surface0 text-subtext0')
          }>
            {!isConnected
              ? (calibrationStatus === 'none' ? 'None' : 'Cached (offline)')
              : calibrationStatus === 'fresh' ? 'Active' : calibrationStatus === 'stale' ? 'Stale' : 'None'}
          </span>
        </div>
        <span className="text-xs text-subtext0">
          {lastCalibrationTime ? `Last: ${new Date(lastCalibrationTime).toLocaleString()}` : 'Never calibrated'}
        </span>
      </div>

      {calibrationStatus === 'stale' && (
        <div className="bg-yellow/10 text-yellow text-xs rounded px-3 py-2">
          Calibration data is older than 24 hours. Recalibrate for optimal model routing.
        </div>
      )}

      {/* Phase Recommendations */}
      {phaseCalibrations.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-semibold text-subtext1 uppercase tracking-wide">Phase Recommendations</h4>
          <div className="grid grid-cols-2 gap-1">
            {phaseCalibrations.map((pc) => (
              <div key={pc.phase} className="flex justify-between bg-surface0 rounded px-2 py-1 text-xs">
                <span className="text-subtext0 capitalize">{pc.phase}</span>
                <span className="font-mono text-mauve">{pc.recommendedModel}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {calEntries.length > 0 && (
        <div className="space-y-3">
          {calEntries.map((cal) => (
            <div key={cal.model} className="bg-mantle rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-semibold text-text">{cal.model}</span>
                <div className="flex items-center gap-3">
                  <span className="text-xs px-2 py-0.5 rounded bg-surface0 text-subtext0">
                    {cal.suggestedRole}
                  </span>
                  <span className="text-lg font-mono text-mauve">{cal.overallScore}%</span>
                </div>
              </div>

              {Object.keys(cal.suiteScores).length > 0 && (
                <div className="grid grid-cols-3 gap-1 mb-2">
                  {(Object.entries(cal.suiteScores) as Array<[string, number]>).map(([name, score]) => (
                    <div key={name} className="flex justify-between bg-surface0 rounded px-2 py-1 text-xs">
                      <span className="text-subtext0 truncate">{name}</span>
                      <span className="font-mono text-mauve">{score}%</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="text-xs text-subtext0">
                Calibrated: {new Date(cal.calibratedAt).toLocaleString()}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default MojoDojoPanel;
