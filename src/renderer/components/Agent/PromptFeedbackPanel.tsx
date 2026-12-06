import React, { useState, useEffect, useCallback } from 'react';

// ─── Types ────────────────────────────────────────────────────────────────────

interface QualityScore {
  specificity: number;
  context: number;
  structure: number;
  actionable: number;
  overall: number;
}

interface FeedbackItem {
  type: 'strength' | 'warning' | 'weakness' | 'suggestion';
  message: string;
  suggestion?: string;
}

interface PromptFeedbackResult {
  originalPrompt: string;
  optimizedPrompt: string;
  category: string;
  framework: string;
  qualityScore: QualityScore;
  feedbackItems: FeedbackItem[];
  suggestions: string[];
  timestamp: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const getScoreColor = (score: number): string => {
  if (score >= 75) return 'bg-emerald-500';
  if (score >= 50) return 'bg-yellow-500';
  return 'bg-red-500';
};

const getScoreLabel = (score: number): string => {
  if (score >= 75) return 'Good';
  if (score >= 50) return 'Fair';
  return 'Needs Work';
};

const FEEDBACK_TYPE_ICONS: Record<FeedbackItem['type'], string> = {
  strength: '✓',
  warning: '⚠',
  weakness: '✗',
  suggestion: '💡',
};

const FEEDBACK_TYPE_COLORS: Record<FeedbackItem['type'], string> = {
  strength: 'text-emerald-400',
  warning: 'text-yellow-400',
  weakness: 'text-red-400',
  suggestion: 'text-blue-400',
};

// ─── Types for History ─────────────────────────────────────────────────────────

interface HistoryEntry {
  id: string;
  prompt: string;
  framework: string;
  score: number;
  category: string;
  timestamp: number;
  isFavorite: boolean;
}

// ─── Component ────────────────────────────────────────────────────────────────

export const PromptFeedbackPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'analyze' | 'guide' | 'history'>('analyze');
  const [currentPrompt, setCurrentPrompt] = useState('');
  const [selectedFramework, setSelectedFramework] = useState<string>('orchestrator');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [feedback, setFeedback] = useState<PromptFeedbackResult | null>(null);
  const [guide, setGuide] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>(() => {
    try {
      const saved = localStorage.getItem('vibe_prompt_history');
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });

  const frameworks = [
    { id: 'orchestrator', label: 'Orchestrator' },
    { id: 'claudecode', label: 'ClaudeCode' },
    { id: 'qwencode', label: 'QwenCode' },
    { id: 'hermesagent', label: 'HermesAgent' },
    { id: 'classic', label: 'Classic' },
  ];

  // Persist history to localStorage
  useEffect(() => {
    localStorage.setItem('vibe_prompt_history', JSON.stringify(history.slice(0, 100)));
  }, [history]);

  const addToHistory = (prompt: string, framework: string, score: number, category: string) => {
    const entry: HistoryEntry = {
      id: `hist_${Date.now().toString(36)}`,
      prompt,
      framework,
      score,
      category,
      timestamp: Date.now(),
      isFavorite: false,
    };
    setHistory(prev => [entry, ...prev].slice(0, 100));
  };

  const toggleFavorite = (id: string) => {
    setHistory(prev => prev.map(h => h.id === id ? { ...h, isFavorite: !h.isFavorite } : h));
  };

  const deleteHistoryEntry = (id: string) => {
    setHistory(prev => prev.filter(h => h.id !== id));
  };

  const loadFromHistory = (entry: HistoryEntry) => {
    setCurrentPrompt(entry.prompt);
    setSelectedFramework(entry.framework);
    setActiveTab('analyze');
  };

  const analyzePrompt = async () => {
    if (!currentPrompt.trim()) return;

    setIsAnalyzing(true);
    setFeedback(null);

    try {
      const result = await window.electronAPI.promptFeedbackAnalyze(
        currentPrompt,
        selectedFramework
      );

      if (result.success && result.feedback) {
        setFeedback(result.feedback);
        // Auto-save to history
        addToHistory(
          currentPrompt,
          selectedFramework,
          result.feedback.qualityScore.overall,
          result.feedback.category
        );
      }
    } catch (err) {
      console.error('Failed to analyze prompt:', err);
    } finally {
      setIsAnalyzing(false);
    }
  };

  const generateGuide = async () => {
    setIsGenerating(true);
    setGuide(null);

    try {
      const result = await window.electronAPI.promptFeedbackGuide(
        selectedFramework === 'orchestrator' ? undefined : selectedFramework
      );

      if (result.success && result.guide) {
        setGuide(result.guide);
      }
    } catch (err) {
      console.error('Failed to generate guide:', err);
    } finally {
      setIsGenerating(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  const downloadGuide = useCallback(() => {
    if (!guide) return;

    const blob = new Blob([guide], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `prompt-optimization-guide-${selectedFramework || 'all'}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [guide, selectedFramework]);

  const renderAnalyzeTab = () => (
    <div className="flex flex-col gap-4 p-3">
      {/* Framework selector */}
      <div className="flex items-center gap-3">
        <label className="text-xs text-[var(--text-secondary)]">Framework:</label>
        <select
          value={selectedFramework}
          onChange={(e) => setSelectedFramework(e.target.value)}
          className="bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
        >
          {frameworks.map((fw) => (
            <option key={fw.id} value={fw.id}>{fw.label}</option>
          ))}
        </select>
      </div>

      {/* Prompt input */}
      <div className="flex flex-col gap-1">
        <label className="text-xs text-[var(--text-secondary)]">Enter your prompt:</label>
        <textarea
          value={currentPrompt}
          onChange={(e) => setCurrentPrompt(e.target.value)}
          placeholder="Type or paste your prompt here to analyze..."
          className="w-full h-28 bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded p-2 text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] resize-y focus:outline-none"
        />
      </div>

      {/* Analyze button */}
      <button
        onClick={analyzePrompt}
        disabled={!currentPrompt.trim() || isAnalyzing}
        className="self-start px-3 py-1.5 bg-[var(--accent-primary)] text-white text-xs rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isAnalyzing ? 'Analyzing...' : 'Analyze Prompt'}
      </button>

      {/* Feedback display */}
      {feedback && (
        <div className="flex flex-col gap-3 p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded text-xs">
          {/* Quality score */}
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-secondary)]">Score:</span>
            <div className="w-20 h-2 bg-[var(--bg-tertiary)] rounded-full overflow-hidden">
              <div
                className={`h-full ${getScoreColor(feedback.qualityScore.overall)}`}
                style={{ width: `${feedback.qualityScore.overall}%` }}
              />
            </div>
            <span className="font-medium text-[var(--text-primary)]">
              {feedback.qualityScore.overall}/100 ({getScoreLabel(feedback.qualityScore.overall)})
            </span>
          </div>

          {/* Score breakdown */}
          <div className="grid grid-cols-2 gap-1">
            {(['specificity', 'context', 'structure', 'actionable'] as const).map((key) => (
              <div key={key} className="flex items-center justify-between p-1.5 bg-[var(--bg-tertiary)] rounded">
                <span className="capitalize text-[var(--text-muted)]">{key}</span>
                <span className="text-[var(--text-primary)]">{feedback.qualityScore[key]}</span>
              </div>
            ))}
          </div>

          {/* Feedback items */}
          {feedback.feedbackItems.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {feedback.feedbackItems.map((item, idx) => (
                <div key={idx} className="flex gap-2 p-1.5 bg-[var(--bg-tertiary)] rounded">
                  <span className={`shrink-0 ${FEEDBACK_TYPE_COLORS[item.type]}`}>
                    {FEEDBACK_TYPE_ICONS[item.type]}
                  </span>
                  <div className="flex flex-col">
                    <span className="text-[var(--text-primary)]">{item.message}</span>
                    {item.suggestion && (
                      <span className="text-[var(--text-muted)]">→ {item.suggestion}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Optimized prompt */}
          {feedback.optimizedPrompt && feedback.optimizedPrompt !== feedback.originalPrompt && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">Optimized:</span>
                <button
                  onClick={() => copyToClipboard(feedback.optimizedPrompt)}
                  className="text-[var(--accent-primary)] hover:underline"
                >
                  {copied ? '✓' : 'Copy'}
                </button>
              </div>
              <pre className="p-2 bg-[var(--bg-tertiary)] rounded text-[var(--text-primary)] overflow-auto max-h-32 whitespace-pre-wrap">
                {feedback.optimizedPrompt}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderHistoryTab = () => (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-[var(--text-secondary)]">
          {history.length} analyzed prompts ({history.filter(h => h.isFavorite).length} favorites)
        </span>
        {history.length > 0 && (
          <button
            onClick={() => setHistory([])}
            className="text-[10px] text-[var(--text-muted)] hover:text-red"
          >
            Clear All
          </button>
        )}
      </div>

      {history.length === 0 ? (
        <div className="text-xs text-[var(--text-muted)] text-center py-4">
          No history yet. Analyze prompts to build your history.
        </div>
      ) : (
        <div className="flex flex-col gap-2 overflow-y-auto max-h-[500px]">
          {history.map((entry) => (
            <div
              key={entry.id}
              className={`p-2 rounded border text-xs ${
                entry.isFavorite
                  ? 'bg-yellow/5 border-yellow/20'
                  : 'bg-[var(--bg-secondary)] border-[var(--border-primary)]'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => toggleFavorite(entry.id)}
                    className="text-[10px] hover:scale-110 transition-transform"
                    title={entry.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                  >
                    {entry.isFavorite ? '★' : '☆'}
                  </button>
                  <span className={`px-1.5 py-0.5 rounded text-[9px] ${
                    entry.score >= 75 ? 'bg-emerald-500/20 text-emerald-400' :
                    entry.score >= 50 ? 'bg-yellow-500/20 text-yellow-400' :
                    'bg-red-500/20 text-red-400'
                  }`}>{entry.score}</span>
                  <span className="text-[var(--text-muted)]">{entry.framework}</span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => loadFromHistory(entry)}
                    className="text-[var(--accent-primary)] hover:underline"
                  >
                    Load
                  </button>
                  <button
                    onClick={() => deleteHistoryEntry(entry.id)}
                    className="text-[var(--text-muted)] hover:text-red"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="text-[var(--text-primary)] truncate">{entry.prompt}</div>
              <div className="text-[9px] text-[var(--text-muted)] mt-1">
                {new Date(entry.timestamp).toLocaleDateString()} — {entry.category}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderGuideTab = () => (
    <div className="flex flex-col gap-3 p-3">
      {/* Framework selector */}
      <div className="flex items-center gap-3">
        <label className="text-xs text-[var(--text-secondary)]">Framework:</label>
        <select
          value={selectedFramework}
          onChange={(e) => setSelectedFramework(e.target.value)}
          className="bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
        >
          <option value="">All Frameworks</option>
          {frameworks.map((fw) => (
            <option key={fw.id} value={fw.id}>{fw.label}</option>
          ))}
        </select>
      </div>

      {/* Generate button */}
      <div className="flex gap-2">
        <button
          onClick={generateGuide}
          disabled={isGenerating}
          className="px-3 py-1.5 bg-[var(--accent-primary)] text-white text-xs rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
        >
          {isGenerating ? 'Generating...' : 'Generate Guide'}
        </button>

        {guide && (
          <>
            <button
              onClick={() => copyToClipboard(guide)}
              className="px-3 py-1.5 bg-[var(--bg-tertiary)] text-[var(--text-primary)] text-xs rounded hover:bg-[var(--border-primary)]"
            >
              {copied ? '✓ Copied' : 'Copy'}
            </button>
            <button
              onClick={downloadGuide}
              className="px-3 py-1.5 bg-[var(--bg-tertiary)] text-[var(--text-primary)] text-xs rounded hover:bg-[var(--border-primary)]"
            >
              Download .md
            </button>
          </>
        )}
      </div>

      {/* Guide preview */}
      {guide && (
        <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded text-xs overflow-auto max-h-[500px]">
          <pre className="whitespace-pre-wrap text-[var(--text-primary)] font-mono text-[11px] leading-relaxed">
            {guide}
          </pre>
        </div>
      )}

      {!guide && !isGenerating && (
        <div className="p-3 text-xs text-[var(--text-muted)] text-center">
          Generate a comprehensive prompt optimization guide based on best practices for all frameworks or a specific one.
        </div>
      )}
    </div>
  );

  return (
    <div className="flex flex-col h-full bg-[var(--bg-primary)]">
      {/* Header */}
      <div className="flex items-center px-3 py-2 border-b border-[var(--border-primary)]">
        <h2 className="text-xs font-medium text-[var(--text-primary)]">Prompt Feedback</h2>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-[var(--border-primary)]">
        {(['analyze', 'guide', 'history'] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-3 py-1.5 text-[10px] capitalize transition-colors ${
              activeTab === tab
                ? 'text-[var(--accent-primary)] border-b-2 border-[var(--accent-primary)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-auto">
        {activeTab === 'analyze' && renderAnalyzeTab()}
        {activeTab === 'guide' && renderGuideTab()}
        {activeTab === 'history' && renderHistoryTab()}
      </div>
    </div>
  );
};

export default PromptFeedbackPanel;
