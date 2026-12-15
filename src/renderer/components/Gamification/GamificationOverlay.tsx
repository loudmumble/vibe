import React, { useEffect, useState, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useGameStore, calculateLevel } from '../../stores/gameStore';
import { useAIStore } from '../../stores/aiStore';
import { useEditorStore } from '../../stores/editorStore';
import { useOrchestratorStore, selectIsOrchestratorActive } from '../../stores/orchestratorStore';
import type { SystemResourcesData } from '../../types/electron';

export const GamificationOverlay: React.FC = () => {
  const { stats, recentXPGain, showLevelUp, levelUpLevel, setShowLevelUp, newAchievement, setNewAchievement } = useGameStore(
    useShallow((s) => ({
      stats: s.stats,
      recentXPGain: s.recentXPGain,
      showLevelUp: s.showLevelUp,
      levelUpLevel: s.levelUpLevel,
      setShowLevelUp: s.setShowLevelUp,
      newAchievement: s.newAchievement,
      setNewAchievement: s.setNewAchievement,
    })),
  );
  const [showXP, setShowXP] = useState(false);

  useEffect(() => {
    if (recentXPGain) {
      setShowXP(true);
      const t = setTimeout(() => setShowXP(false), 1500);
      return () => clearTimeout(t);
    }
  }, [recentXPGain]);

  useEffect(() => {
    if (showLevelUp) {
      const t = setTimeout(() => setShowLevelUp(false), 3000);
      return () => clearTimeout(t);
    }
  }, [showLevelUp, setShowLevelUp]);

  useEffect(() => {
    if (newAchievement) {
      const t = setTimeout(() => setNewAchievement(null), 5000);
      return () => clearTimeout(t);
    }
  }, [newAchievement, setNewAchievement]);

  // Persist stats periodically using a stable interval (reading latest state via getState()
  // so active XP gains do not continuously reset the 30s timer) plus a beforeunload flush.
  useEffect(() => {
    const saveNow = () => {
      const latest = useGameStore.getState().stats;
      void window.electronAPI?.saveStats(latest as unknown as Record<string, unknown>).catch((_saveErr: unknown) => {
        console.warn('Failed to persist stats:', _saveErr);
      });
    };
    const interval = setInterval(saveNow, 30000);
    window.addEventListener('beforeunload', saveNow);
    return () => {
      clearInterval(interval);
      window.removeEventListener('beforeunload', saveNow);
    };
  }, []);

  return (
    <>
      {showXP && recentXPGain && (
        <div className="floating-xp pointer-events-none">+{recentXPGain.amount} XP</div>
      )}
      {showLevelUp && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className="bg-mantle border-2 border-mauve rounded-2xl p-8 text-center level-up-glow animate-level-up shadow-2xl">
            <div className="text-6xl mb-4">🎉</div>
            <h2 className="text-3xl font-bold text-mauve mb-2">LEVEL UP!</h2>
            <p className="text-xl text-text mb-4">You reached Level {levelUpLevel}</p>
            <div className="flex justify-center gap-4 flex-wrap">
              <span className="badge badge-xp">XP: {stats.totalXpEarned.toLocaleString()}</span>
              <span className="badge badge-achievement">
                🏆 {stats.achievements.filter(a => a.unlocked).length}/{stats.achievements.length}
              </span>
            </div>
          </div>
        </div>
      )}
      {newAchievement && (
        <div className="achievement-toast">
          <div className="flex items-center gap-3">
            <span className="text-3xl">{newAchievement.icon}</span>
            <div>
              <p className="text-yellow font-semibold text-sm">Achievement Unlocked!</p>
              <p className="text-text text-sm font-medium">{newAchievement.name}</p>
              <p className="text-xs text-subtext0">{newAchievement.description}</p>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

interface StatusBarProps {
  onTogglePanel?: (panel: string) => void;
}

export const StatusBar: React.FC<StatusBarProps> = ({ onTogglePanel }) => {
  const stats = useGameStore((s) => s.stats);
  const { level, progress, xpForNext: _ } = calculateLevel(stats.xp);
  const { ollamaStatus, anthropicConfigured, provider, model: aiModel } = useAIStore(
    useShallow((s) => ({
      ollamaStatus: s.ollamaStatus,
      anthropicConfigured: s.anthropicConfigured,
      provider: s.provider,
      model: s.model,
    })),
  );
  const {
    contextUsage,
    contextLimit,
    throughput,
    cacheClock,
    defaultModel: orchModel,
    providers: orchProviders,
  } = useOrchestratorStore(
    useShallow((s) => ({
      contextUsage: s.contextUsage,
      contextLimit: s.contextLimit,
      throughput: s.throughput,
      cacheClock: s.cacheClock,
      defaultModel: s.defaultModel,
      providers: s.providers,
    })),
  );
  const orchActive = useOrchestratorStore(selectIsOrchestratorActive);
  const orchConnected = orchProviders.some(p => p.isConfigured) || ollamaStatus === 'connected';
  const autocompleteEnabled = useEditorStore((s) => s.autocompleteEnabled);
  const toggleAutocomplete = useEditorStore((s) => s.toggleAutocomplete);
  const [resources, setResources] = useState<SystemResourcesData | null>(null);
  const [ccRunning, setCcRunning] = useState(false);
  const [ccAvailable, setCcAvailable] = useState(false);
  const [cacheNow, setCacheNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!cacheClock || cacheClock.status !== 'warm' || !cacheClock.expiresAt) return;
    setCacheNow(Date.now());
    const id = setInterval(() => setCacheNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [cacheClock?.status, cacheClock?.expiresAt]);

  const pollResources = useCallback(async () => {
    try {
      const data = await window.electronAPI.getGPUStats();
      setResources(data);
    } catch (_gpuErr: unknown) { void _gpuErr; }
  }, []);

  useEffect(() => {
    pollResources();
    const interval = setInterval(pollResources, 5000);
    return () => clearInterval(interval);
  }, [pollResources]);

  // Track ClaudeCode running state and availability via IPC
  useEffect(() => {
    window.electronAPI.claudeCodeGetConfig()
      .then(() => setCcAvailable(true))
      .catch(() => setCcAvailable(false));

    window.electronAPI.claudeCodeStatus().then(s => setCcRunning(s.running)).catch(() => {});
    const unsub = window.electronAPI.onClaudeCodeStatus((s) => {
      if (typeof (s as { running?: boolean }).running === 'boolean') {
        setCcRunning((s as { running: boolean }).running);
      }
    });
    return unsub;
  }, []);

  const model = orchModel || aiModel;

  const chatConnected = (
    (provider === 'ollama' && ollamaStatus === 'connected') ||
    (provider === 'anthropic' && anthropicConfigured) ||
    provider === 'openai'
  );

  const usagePercent = contextLimit > 0 ? Math.min(100, Math.round((contextUsage / contextLimit) * 100)) : 0;
  const usageColor = usagePercent > 90 ? 'text-red' : usagePercent > 70 ? 'text-orange-400' : 'text-green';

  return (
    <div className="h-6 bg-crust border-t border-surface0 flex items-center justify-between px-3 text-xs flex-shrink-0 select-none">
      {/* Left */}
      <div className="flex items-center gap-3">
        <span className="text-mauve font-bold tracking-tight">Vibe</span>
        <div className="h-3 w-px bg-surface1 mx-1" />
        <span className="text-subtext0 font-mono opacity-80">{model}</span>
        <span className={`flex items-center gap-1 text-[10px] font-bold ml-1 transition-opacity duration-150 ${orchActive ? 'text-mauve animate-pulse opacity-100' : 'opacity-0 pointer-events-none'}`}>
          <span className="w-1 h-1 rounded-full bg-mauve" />
          ORCHESTRATING
        </span>
      </div>

      {/* Center - RPG Stats */}
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2 group cursor-help" title={`Level ${level}: ${stats.xp.toLocaleString()} XP`}>
          <span className="badge bg-mauve/20 text-mauve px-1.5 py-0.5 rounded text-[10px] font-bold border border-mauve/30 indicator-level-badge">Lv.{level}</span>
          <div className="w-24 h-1.5 bg-surface0 rounded-full overflow-hidden border border-surface1/30">
            <div
              className="h-full xp-shimmer transition-all duration-700"
              style={{
                width: `${progress}%`,
                background: 'linear-gradient(90deg, #cba6f7, #f5c2e7, #89b4fa, #cba6f7)',
                backgroundSize: '200% auto',
              }}
            />
          </div>
          <span className="text-subtext0 font-medium tabular-nums">{stats.xp.toLocaleString()} XP</span>
        </div>

        <div className="flex items-center gap-2 group cursor-default" title="Gems - Earned by leveling up and challenges">
          <span className="text-yellow text-sm">💎</span>
          <span className="text-yellow font-bold tabular-nums">{(stats.gems || 0).toLocaleString()}</span>
        </div>

        <div className="flex items-center gap-1.5 group cursor-default" title="Daily Streak">
          <span className="text-orange-400 text-sm animate-pulse">🔥</span>
          <span className="text-orange-400 font-bold tabular-nums">{stats.streak}</span>
        </div>
      </div>

      {/* Right - AI & Engine Stats */}
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2 border-x border-surface0 px-4 group cursor-help" title={`Orchestrator Context: ${contextUsage.toLocaleString()} / ${contextLimit.toLocaleString()} tokens (${usagePercent}% filled)`}>
          <span className="text-subtext0 opacity-70 text-[10px] uppercase font-bold tracking-tighter">Context</span>
          <div className="flex flex-col items-end">
            <span className={`${usageColor} font-mono leading-none tracking-tighter tabular-nums text-[11px]`}>
              {contextUsage.toLocaleString()} / {contextLimit.toLocaleString()}
            </span>
            <div className="w-24 h-1 bg-surface1 rounded-full mt-1 overflow-hidden border border-surface2/20">
              <div className={`h-full transition-all duration-300 ${usagePercent > 90 ? 'bg-red' : usagePercent > 70 ? 'bg-orange-400' : 'bg-green'}`}
                style={{ width: `${usagePercent}%` }} />
            </div>
          </div>
          <span className={`${usageColor} font-bold ml-1 w-8 text-right tabular-nums`}>{usagePercent}%</span>
        </div>

        {(() => {
          const fmtRate = (v: number): string => (v >= 100 ? Math.round(v).toString() : v.toFixed(1));
          const readTps = throughput?.readTokensPerSecond;
          const writeTps = throughput?.writeTokensPerSecond;
          const hasRead = typeof readTps === 'number' && readTps > 0;
          const hasWrite = typeof writeTps === 'number' && writeTps > 0;
          const tooltipLines: string[] = [];
          if (!hasRead && !hasWrite) {
            tooltipLines.push('Model throughput (read / write tok/s) — populates after the first model turn');
          } else {
            tooltipLines.push(
              `Model Throughput (${throughput?.source === 'server' ? 'server hardware timings' : 'client wall-clock estimate'})` +
              (throughput?.model ? ` — ${throughput.model}` : ''),
            );
            if (hasRead) {
              const cacheNote = throughput?.cacheReadTokens ? `, ${throughput.cacheReadTokens.toLocaleString()} cached` : '';
              const promptNote = throughput?.promptTokens ? ` (${throughput.promptTokens.toLocaleString()} prompt tok${cacheNote})` : '';
              tooltipLines.push(`Read (prefill): ${readTps.toFixed(1)} tok/s${promptNote}`);
            }
            if (hasWrite) {
              const outNote = throughput?.completionTokens ? ` (${throughput.completionTokens.toLocaleString()} output tok)` : '';
              tooltipLines.push(`Write (decode): ${writeTps.toFixed(1)} tok/s${outNote}`);
            }
          }
          return (
            <div
              className="flex items-center gap-2 border-r border-surface0 pr-4 cursor-help"
              title={tooltipLines.join('\n')}
              data-testid="statusbar-throughput"
            >
              <span className="text-subtext0 opacity-70 text-[10px] uppercase font-bold tracking-tighter">Speed</span>
              {hasRead || hasWrite ? (
                <div className="flex items-center gap-1.5 font-mono text-[11px] leading-none tabular-nums">
                  {hasRead && (
                    <span className="text-sky">
                      <span className="text-[9px] text-subtext0 opacity-70 mr-0.5">R</span>
                      {fmtRate(readTps)}
                    </span>
                  )}
                  {hasRead && hasWrite && <span className="text-overlay0">·</span>}
                  {hasWrite && (
                    <span className="text-green">
                      <span className="text-[9px] text-subtext0 opacity-70 mr-0.5">W</span>
                      {fmtRate(writeTps)}
                    </span>
                  )}
                  <span className="text-[9px] text-subtext0 opacity-70">tok/s</span>
                </div>
              ) : (
                <span className="text-overlay0 font-mono text-[11px] leading-none tabular-nums">— tok/s</span>
              )}
            </div>
          );
        })()}

        {cacheClock && cacheClock.status !== 'unknown' && (() => {
          const isLocal = cacheClock.status === 'local_kv';
          const remainingMs = cacheClock.expiresAt ? Math.max(0, cacheClock.expiresAt - cacheNow) : 0;
          const isWarm = !isLocal && remainingMs > 0;
          const mins = Math.floor(remainingMs / 60000);
          const secs = Math.floor((remainingMs % 60000) / 1000);
          const countdown = mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
          const label = isLocal
            ? 'Local KV'
            : isWarm
              ? `Cache live · ${countdown}`
              : 'Cache cold';
          const color = isLocal ? 'text-sky' : isWarm ? 'text-green' : 'text-yellow';
          const dotColor = isLocal ? 'bg-sky' : isWarm ? 'bg-green' : 'bg-yellow';
          const tooltip = [
            `Prompt Cache: ${label}`,
            cacheClock.providerId ? `Provider: ${cacheClock.providerId}${cacheClock.model ? ` (${cacheClock.model})` : ''}` : '',
            cacheClock.cacheReadTokens > 0 ? `Last cache hit: ${cacheClock.cacheReadTokens.toLocaleString()} tokens` : '',
          ].filter(Boolean).join('\n');
          return (
            <div
              className="flex items-center gap-1.5 border-r border-surface0 pr-4 cursor-help tabular-nums"
              title={tooltip}
              data-testid="statusbar-cache-clock"
            >
              <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
              <span className={`${color} text-[10px] font-semibold`}>{label}</span>
            </div>
          );
        })()}

        {resources && (
          <div className="flex items-center gap-2 border-r border-surface0 pr-3 mr-1">
            {(resources.gpus ?? []).map(gpu => {
              const pct = gpu.memTotalMB > 0 ? Math.round((gpu.memUsedMB / gpu.memTotalMB) * 100) : 0;
              const color = pct > 90 ? 'bg-red' : pct > 70 ? 'bg-yellow' : 'bg-green';
              const tColor = gpu.tempC >= 80 ? 'text-red' : gpu.tempC >= 60 ? 'text-yellow' : 'text-subtext0';
              return (
                <div key={gpu.index} className="flex items-center gap-1.5 cursor-help" title={`${gpu.name}: ${gpu.memUsedMB}/${gpu.memTotalMB}MB VRAM (${pct}%), ${gpu.utilizationPct}% util, ${gpu.tempC}°C`}>
                  <span className="text-[9px] text-subtext0 font-bold">GPU</span>
                  <div className="w-14 h-1.5 bg-surface1 rounded-full overflow-hidden">
                    <div className={`h-full rounded-full ${color}`} style={{ width: pct + '%' }} />
                  </div>
                  <span className="text-[9px] text-subtext0 tabular-nums w-7 text-right">{pct}%</span>
                  <span className={`text-[9px] ${tColor} tabular-nums`}>{gpu.tempC}°</span>
                </div>
              );
            })}
            {resources.ramTotalMB > 0 && (() => {
              const ramPct = Math.round((resources.ramUsedMB / resources.ramTotalMB) * 100);
              const ramColor = ramPct > 90 ? 'bg-red' : ramPct > 70 ? 'bg-yellow' : 'bg-blue';
              const ramGB = (resources.ramUsedMB / 1024).toFixed(1);
              const ramTotalGB = (resources.ramTotalMB / 1024).toFixed(0);
              return (
                <div className="flex items-center gap-1 cursor-help" title={`RAM: ${resources.ramUsedMB.toLocaleString()}/${resources.ramTotalMB.toLocaleString()}MB (${ramPct}%)`}>
                  <span className="text-[9px] text-subtext0 font-bold">RAM</span>
                  <div className="w-14 h-1.5 bg-surface1 rounded-full overflow-hidden">
                    <div className={`h-full rounded-full ${ramColor}`} style={{ width: ramPct + '%' }} />
                  </div>
                  <span className="text-[9px] text-subtext0 tabular-nums">{ramGB}/{ramTotalGB}G</span>
                </div>
              );
            })()}
          </div>
        )}

        <div className="flex items-center gap-1">
          {/* Orchestrator indicator */}
          <button onClick={() => onTogglePanel?.('agent')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-all border ${
              orchActive
                ? 'bg-mauve/10 text-mauve border-mauve/30 hover:bg-mauve/20 indicator-orch-active'
                : orchConnected
                  ? 'bg-green/10 text-green border-green/30 hover:bg-green/20'
                  : 'bg-surface0 text-subtext0 border-surface1 hover:bg-surface1'
            }`}
            title={`Orchestrator: ${orchActive ? 'Running' : orchConnected ? 'Ready' : 'No providers configured'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${
              orchActive ? 'bg-mauve animate-pulse' : orchConnected ? 'bg-green' : 'bg-surface2'
            }`} />
            ORCH
          </button>

          {/* Classic Chat AI indicator */}
          <button onClick={() => onTogglePanel?.('ai')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-all border ${chatConnected ? 'bg-green/10 text-green border-green/30 hover:bg-green/20 indicator-chat-active' : 'bg-red/10 text-red border-red/30 hover:bg-red/20'}`}
            title={`Classic Chat AI: ${chatConnected ? 'Connected' : 'Offline'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${chatConnected ? 'bg-green animate-pulse' : 'bg-red'}`} />
            CHAT
          </button>

          {/* ClaudeCode indicator */}
          <button onClick={() => onTogglePanel?.('agent')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-all border ${
              ccRunning
                ? 'bg-blue/10 text-blue border-blue/30 hover:bg-blue/20 indicator-cc-active'
                : ccAvailable
                  ? 'bg-green/10 text-green border-green/30 hover:bg-green/20'
                  : 'bg-surface0 text-subtext0 border-surface1 hover:bg-surface1'
            }`}
            title={`Claude Code: ${ccRunning ? 'Running' : ccAvailable ? 'Available' : 'Not installed'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${
              ccRunning ? 'bg-blue animate-pulse' : ccAvailable ? 'bg-green' : 'bg-surface2'
            }`} />
            CC
          </button>

          <button onClick={toggleAutocomplete}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-all border ${autocompleteEnabled ? 'bg-blue/10 text-blue border-blue/30 hover:bg-blue/20' : 'bg-surface0 text-subtext0 border-surface1 hover:bg-surface1'}`}
            title="Inline Ghost Text (LSP)">
            ✨ {autocompleteEnabled ? 'GHOST' : 'OFF'}
          </button>
        </div>
      </div>
    </div>
  );
};
