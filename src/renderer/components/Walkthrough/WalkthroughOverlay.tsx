import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';

const STORAGE_KEY = 'vibe_walkthrough_v1';

interface Step {
  icon: string;
  title: string;
  body: string;
  hint?: string;
}

const STEPS: Step[] = [
  {
    icon: '🧬',
    title: 'Welcome to Vibe',
    body: 'Your local-model-first AI coding IDE — no subscriptions required. Everything runs on your hardware via Ollama. This quick tour covers the essentials.',
    hint: 'Press → or Enter to advance, Esc to skip',
  },
  {
    icon: '🧭',
    title: 'Tool Navigation Bar',
    body: 'The bar across the top is your command center. Tabs are grouped by domain: AI tools on the left (Agent, Chat, Benchmark), Dev tools in the middle (Git, Search, Config), and Security tools on the right (CTF, Exploit, Network, JWT, and more).',
    hint: 'Click any tab to open that panel instantly',
  },
  {
    icon: '🤖',
    title: 'The Orchestrator',
    body: 'The Agent panel runs Sisyphus — your default AI agent. Give it a task, a file path, or a question. It will use your local Ollama models to plan, code, and iterate autonomously. Switch agents from the dropdown in the Agent panel header.',
    hint: 'Sisyphus is optimised for local 3B–8B parameter models',
  },
  {
    icon: '⚙️',
    title: 'Connect Your Ollama Models',
    body: 'Open the Config tab from the top nav bar and set your Ollama URL. Vibe will auto-discover all running models and assign them to the right agents. Smaller models for speed, larger models for quality — automatically.',
    hint: 'Default URL: http://localhost:11434',
  },
  {
    icon: '📁',
    title: 'File Explorer & Editor',
    body: 'Browse your filesystem in the left sidebar. The Monaco-powered editor supports 40+ languages with full syntax highlighting. Right-click any selected code to send it directly to the Agent.',
    hint: 'Ctrl+Shift+P opens the command palette',
  },
  {
    icon: '⌨️',
    title: 'Bottom Panel Tools',
    body: 'Click any button below the editor to open integrated tools: Terminal, Decompiler, GDB Debugger, Hex Viewer, ROP Chain Builder, Shellcode Launcher, Heap Visualizer, and Call Graph viewer.',
    hint: 'These panels support a full binary exploitation workflow',
  },
  {
    icon: '🎮',
    title: 'Gamification & CTF',
    body: 'Earn XP and unlock achievements as you code and use security tools. The CTF and Challenges panels give you hands-on practice with real exploitation techniques — all scored and tracked.',
    hint: 'Check the Skills tab to see your progress tree',
  },
  {
    icon: '🚀',
    title: "You're Ready!",
    body: "That's everything. Open a project folder from the sidebar, point Vibe at your Ollama instance in Config, and give the Orchestrator your first task. It will take it from there.",
    hint: 'Ctrl+Shift+P · Ctrl+Shift+G to toggle AI panel',
  },
];

interface WalkthroughOverlayProps {
  enabled?: boolean;
}

const WalkthroughOverlay: React.FC<WalkthroughOverlayProps> = ({ enabled = true }) => {
  const [step, setStep]       = useState(0);
  const [visible, setVisible] = useState(false);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    if (!localStorage.getItem(STORAGE_KEY)) {
      // Small delay so the app fully renders before the overlay appears
      const t = setTimeout(() => setVisible(true), 900);
      return () => clearTimeout(t);
    }
  }, [enabled]);

  const dismiss = useCallback(() => {
    setExiting(true);
    localStorage.setItem(STORAGE_KEY, '1');
    setTimeout(() => setVisible(false), 280);
  }, []);

  const next = useCallback(() => {
    if (step >= STEPS.length - 1) { dismiss(); return; }
    setStep(s => s + 1);
  }, [step, dismiss]);

  const prev = useCallback(() => {
    if (step > 0) setStep(s => s - 1);
  }, [step]);

  useEffect(() => {
    if (!visible) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape')                         dismiss();
      if (e.key === 'ArrowRight' || e.key === 'Enter') next();
      if (e.key === 'ArrowLeft')                      prev();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [visible, next, prev, dismiss]);

  if (!visible) return null;

  const current = STEPS[step];
  const isLast  = step === STEPS.length - 1;

  return createPortal(
    <div
      className={`fixed inset-0 flex items-center justify-center transition-opacity duration-300 ${exiting ? 'opacity-0' : 'opacity-100'}`}
      style={{ backgroundColor: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(3px)', zIndex: 10000 }}
      onClick={(e) => { if (e.target === e.currentTarget) dismiss(); }}
    >
      <div className="relative bg-mantle border border-surface1 rounded-2xl shadow-2xl w-[500px] max-w-[92vw] p-8 flex flex-col gap-5 select-text">

        {/* Step counter + close */}
        <div className="flex items-center justify-between">
          <span className="text-xs text-subtext0 font-mono">
            Step {step + 1} of {STEPS.length}
          </span>
          <button
            onClick={dismiss}
            className="text-subtext0 hover:text-text text-xl leading-none transition-colors"
            title="Skip tour (Esc)"
          >
            ×
          </button>
        </div>

        {/* Icon */}
        <div className="text-6xl text-center select-none">{current.icon}</div>

        {/* Title */}
        <h2 className="text-xl font-bold text-text text-center leading-snug">
          {current.title}
        </h2>

        {/* Body */}
        <p className="text-sm text-subtext1 text-center leading-relaxed">
          {current.body}
        </p>

        {/* Hint pill */}
        {current.hint && (
          <div className="bg-surface0 border border-surface1 rounded-lg px-4 py-2 text-xs text-subtext0 text-center">
            💡 {current.hint}
          </div>
        )}

        {/* Progress dots */}
        <div className="flex items-center justify-center gap-2">
          {STEPS.map((_, i) => (
            <button
              key={i}
              onClick={() => setStep(i)}
              className={`rounded-full transition-all duration-200 ${
                i === step
                  ? 'w-5 h-1.5 bg-mauve'
                  : i < step
                    ? 'w-1.5 h-1.5 bg-mauve/40 hover:bg-mauve/60'
                    : 'w-1.5 h-1.5 bg-surface1 hover:bg-surface2'
              }`}
              title={STEPS[i].title}
            />
          ))}
        </div>

        {/* Nav buttons */}
        <div className="flex items-center justify-between mt-1">
          <button
            onClick={dismiss}
            className="text-xs text-subtext0 hover:text-text transition-colors"
          >
            Skip tour
          </button>
          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                onClick={prev}
                className="px-4 py-1.5 text-sm text-subtext0 hover:text-text bg-surface0 hover:bg-surface1 rounded-lg transition-colors"
              >
                ← Back
              </button>
            )}
            <button
              onClick={next}
              className="px-5 py-1.5 text-sm font-semibold bg-mauve text-base hover:bg-mauve/90 rounded-lg transition-colors"
            >
              {isLast ? "Let's go 🚀" : 'Next →'}
            </button>
          </div>
        </div>

      </div>
    </div>,
    document.body
  );
};

export default WalkthroughOverlay;
