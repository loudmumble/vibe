/**
 * LlamaServerPresets.tsx
 *
 * In-app viewer for optimized llama-server startup commands.
 * Accessible via ? button in the Models/Provider settings panel.
 */

import React, { useState } from 'react';
import {
  LLAMA_SERVER_PRESETS,
  PARAMETER_REFERENCE,
  estimateVRAM,
  type LlamaServerPreset,
} from '../../data/llama-server-presets';

interface LlamaServerPresetsProps {
  onClose?: () => void;
}

const CATEGORY_ICONS: Record<string, string> = {
  coding: '</> ',
  agentic: '🤖',
  reasoning: '🧠',
  general: '💬',
  embedding: '📊',
  vision: '👁️',
};

const CATEGORY_COLORS: Record<string, string> = {
  coding: 'text-green bg-green/20',
  agentic: 'text-blue bg-blue/20',
  reasoning: 'text-purple bg-purple/20',
  general: 'text-text1 bg-surface2',
  embedding: 'text-yellow bg-yellow/20',
  vision: 'text-pink bg-pink/20',
};

export const LlamaServerPresets: React.FC<LlamaServerPresetsProps> = ({ onClose }) => {
  const [selectedPreset, setSelectedPreset] = useState<LlamaServerPreset | null>(null);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [showParams, setShowParams] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filteredPresets: LlamaServerPreset[] = activeCategory
    ? LLAMA_SERVER_PRESETS.filter((p: LlamaServerPreset) => p.category === activeCategory)
    : LLAMA_SERVER_PRESETS;

  const copyToClipboard = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // Fallback: select text for manual copy
    }
  };

  const categories: string[] = [...new Set(LLAMA_SERVER_PRESETS.map((p: LlamaServerPreset) => p.category))];

  return (
    <div className="flex flex-col h-full bg-base text-text1">
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b border-surface2">
        <div>
          <h2 className="text-lg font-bold">llama-server Presets</h2>
          <p className="text-xs text-subtext0">
            Optimized startup commands for different use cases
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setShowParams(!showParams)}
            className="text-xs px-3 py-1 rounded bg-surface1 hover:bg-surface2"
          >
            {showParams ? '← Presets' : '📖 Parameters'}
          </button>
          {onClose && (
            <button
              onClick={onClose}
              className="text-xs px-3 py-1 rounded bg-surface1 hover:bg-surface2"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {showParams ? (
        /* Parameter Reference View */
        <div className="flex-1 overflow-auto p-4">
          <h3 className="text-sm font-semibold mb-3">Parameter Reference</h3>
          <div className="space-y-3">
            {PARAMETER_REFERENCE.map((param: { param: string; description: string; impact: string; recommendation: string }) => (
              <div key={param.param} className="bg-surface1 rounded p-3">
                <div className="flex items-center gap-2 mb-1">
                  <code className="text-sm text-sky font-mono">{param.param}</code>
                </div>
                <p className="text-xs text-text1 mb-1">{param.description}</p>
                <p className="text-xs text-subtext0 mb-1">
                  <span className="text-yellow">Impact:</span> {param.impact}
                </p>
                <p className="text-xs text-green">
                  <span className="font-semibold">Tip:</span> {param.recommendation}
                </p>
              </div>
            ))}
          </div>

          {/* VRAM Calculator */}
          <div className="mt-6 p-4 bg-surface1 rounded">
            <h4 className="text-sm font-semibold mb-2">VRAM Estimator</h4>
            <p className="text-xs text-subtext0 mb-2">
              Rough estimates for Q8_0 quantization with q8_0 KV cache
            </p>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2 bg-surface2 rounded">
                <span className="text-subtext0">4B model, 8K ctx:</span>
                <span className="ml-2 text-green">{estimateVRAM(4, 8192)}</span>
              </div>
              <div className="p-2 bg-surface2 rounded">
                <span className="text-subtext0">9B model, 32K ctx:</span>
                <span className="ml-2 text-green">{estimateVRAM(9, 32768)}</span>
              </div>
              <div className="p-2 bg-surface2 rounded">
                <span className="text-subtext0">35B model, 32K ctx:</span>
                <span className="ml-2 text-green">{estimateVRAM(35, 32768)}</span>
              </div>
              <div className="p-2 bg-surface2 rounded">
                <span className="text-subtext0">35B model, 256K ctx:</span>
                <span className="ml-2 text-green">{estimateVRAM(35, 262144)}</span>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Category Filter */}
          <div className="flex gap-2 p-4 border-b border-surface2 overflow-x-auto">
            <button
              onClick={() => setActiveCategory(null)}
              className={`text-xs px-3 py-1 rounded whitespace-nowrap ${
                activeCategory === null ? 'bg-sky/30 text-sky' : 'bg-surface1 hover:bg-surface2'
              }`}
            >
              All
            </button>
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat)}
                className={`text-xs px-3 py-1 rounded whitespace-nowrap ${
                  activeCategory === cat ? 'bg-sky/30 text-sky' : 'bg-surface1 hover:bg-surface2'
                }`}
              >
                {CATEGORY_ICONS[cat]} {cat.charAt(0).toUpperCase() + cat.slice(1)}
              </button>
            ))}
          </div>

          {/* Preset List / Detail */}
          <div className="flex-1 overflow-auto">
            {selectedPreset ? (
              /* Detail View */
              <div className="p-4">
                <button
                  onClick={() => setSelectedPreset(null)}
                  className="text-xs text-subtext0 hover:text-text1 mb-4"
                >
                  ← Back to list
                </button>

                <div className="mb-4">
                  <div className="flex items-center gap-2 mb-2">
                    <span className={`text-xs px-2 py-0.5 rounded ${CATEGORY_COLORS[selectedPreset.category]}`}>
                      {CATEGORY_ICONS[selectedPreset.category]} {selectedPreset.category}
                    </span>
                    <span className={`text-xs px-2 py-0.5 rounded ${
                      selectedPreset.thinking === 'on' ? 'bg-green/20 text-green' :
                      selectedPreset.thinking === 'off' ? 'bg-red/20 text-red' :
                      'bg-yellow/20 text-yellow'
                    }`}>
                      thinking: {selectedPreset.thinking}
                    </span>
                  </div>
                  <h3 className="text-lg font-bold">{selectedPreset.name}</h3>
                  <p className="text-sm text-subtext0">{selectedPreset.description}</p>
                </div>

                {/* Command */}
                <div className="mb-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-semibold">Startup Command</span>
                    <button
                      onClick={() => copyToClipboard(selectedPreset.command, selectedPreset.id)}
                      className={`text-xs px-3 py-1 rounded ${
                        copiedId === selectedPreset.id
                          ? 'bg-green/20 text-green'
                          : 'bg-surface1 hover:bg-surface2'
                      }`}
                    >
                      {copiedId === selectedPreset.id ? '✓ Copied!' : '📋 Copy'}
                    </button>
                  </div>
                  <pre className="bg-surface0 p-4 rounded text-xs font-mono overflow-x-auto text-green">
                    {selectedPreset.command}
                  </pre>
                </div>

                {/* Notes */}
                <div className="mb-4">
                  <span className="text-sm font-semibold">Notes</span>
                  <ul className="mt-2 space-y-1">
                    {selectedPreset.notes.map((note, i) => (
                      <li key={i} className="text-xs text-text1 flex gap-2">
                        <span className="text-sky">•</span>
                        {note}
                      </li>
                    ))}
                  </ul>
                </div>

                {/* VRAM & Models */}
                <div className="grid grid-cols-2 gap-4">
                  <div className="bg-surface1 rounded p-3">
                    <span className="text-xs text-subtext0">VRAM Requirement</span>
                    <p className="text-sm text-yellow font-semibold">{selectedPreset.vramRequirement}</p>
                  </div>
                  <div className="bg-surface1 rounded p-3">
                    <span className="text-xs text-subtext0">Recommended Models</span>
                    <ul className="mt-1">
                      {selectedPreset.recommendedModels.map((model, i) => (
                        <li key={i} className="text-xs text-sky font-mono truncate">
                          {model}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            ) : (
              /* List View */
              <div className="p-4 space-y-3">
                {filteredPresets.map((preset) => (
                  <button
                    key={preset.id}
                    onClick={() => setSelectedPreset(preset)}
                    className="w-full text-left bg-surface1 hover:bg-surface2 rounded p-4 transition-colors"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className={`text-xs px-2 py-0.5 rounded ${CATEGORY_COLORS[preset.category]}`}>
                        {CATEGORY_ICONS[preset.category]} {preset.category}
                      </span>
                      <span className={`text-xs px-2 py-0.5 rounded ${
                        preset.thinking === 'on' ? 'bg-green/20 text-green' :
                        preset.thinking === 'off' ? 'bg-red/20 text-red' :
                        'bg-yellow/20 text-yellow'
                      }`}>
                        thinking: {preset.thinking}
                      </span>
                    </div>
                    <h4 className="font-semibold text-sm mb-1">{preset.name}</h4>
                    <p className="text-xs text-subtext0 line-clamp-2">{preset.description}</p>
                    <div className="flex items-center gap-3 mt-2 text-xs text-subtext0">
                      <span>💾 {preset.vramRequirement}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default LlamaServerPresets;
