import React, { useState } from 'react';

const WORKFLOW_STEPS = [
  {
    id: 'constitution',
    name: 'Constitution',
    icon: '📜',
    command: '/speckit.constitution',
    description: 'Define project principles, constraints, and governance rules that gate all future work.',
    prompt: 'Create a project constitution with my core principles:',
  },
  {
    id: 'specify',
    name: 'Specify',
    icon: '📝',
    command: '/speckit.specify',
    description: 'Generate a structured spec with user stories (P1/P2/P3), requirements (FR-NNN), and acceptance criteria.',
    prompt: 'Create a spec for this feature:',
  },
  {
    id: 'clarify',
    name: 'Clarify',
    icon: '❓',
    command: '/speckit.clarify',
    description: 'Resolve ambiguities in the spec through targeted Q&A (max 5 questions).',
    prompt: '/speckit.clarify',
  },
  {
    id: 'plan',
    name: 'Plan',
    icon: '🗺️',
    command: '/speckit.plan',
    description: 'Generate implementation plan: research, data model, API contracts, quickstart validation.',
    prompt: 'Plan the implementation with this tech stack:',
  },
  {
    id: 'tasks',
    name: 'Tasks',
    icon: '✅',
    command: '/speckit.tasks',
    description: 'Break the plan into ordered, parallelizable tasks with checkboxes.',
    prompt: '/speckit.tasks',
  },
  {
    id: 'implement',
    name: 'Implement',
    icon: '🚀',
    command: '/speckit.implement',
    description: 'Execute tasks phase by phase, marking checkboxes as complete. Checklist gate enforced.',
    prompt: '/speckit.implement',
  },
];

function setTextareaValue(el: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.focus();
  el.scrollIntoView({ block: 'nearest' });
}

function tryInjectIntoChat(text: string): boolean {
  const inputEl = document.querySelector<HTMLTextAreaElement>('textarea[data-agent-input]');
  if (inputEl) {
    setTextareaValue(inputEl, text);
    return true;
  }

  const fallbackEl = document.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder*="message"], textarea[placeholder*="task"], textarea[placeholder*="Ask"]',
  );
  if (fallbackEl) {
    setTextareaValue(fallbackEl, text);
    return true;
  }
  return false;
}

function injectIntoChat(text: string): void {
  window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
  if (tryInjectIntoChat(text)) return;
  // Retry briefly in case Agent panel is mounting or becoming visible
  let attempts = 0;
  const retry = () => {
    if (tryInjectIntoChat(text) || ++attempts >= 10) return;
    setTimeout(retry, 50);
  };
  setTimeout(retry, 50);
}

const SpecKitPanel: React.FC = () => {
  const [activeStep, setActiveStep] = useState<string | null>(null);
  const [userInput, setUserInput] = useState('');
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  const handleImportAsTickets = async () => {
    setImporting(true);
    setImportStatus(null);
    try {
      const specTasks = [
        { title: 'Define project constitution', description: 'Establish project principles and constraints', priority: 1 },
        { title: 'Create feature specification', description: 'Write user stories and acceptance criteria', priority: 2 },
        { title: 'Clarify spec ambiguities', description: 'Resolve questions and edge cases', priority: 3 },
        { title: 'Generate implementation plan', description: 'Create technical plan with data models and APIs', priority: 2 },
        { title: 'Break down into tasks', description: 'Create ordered, parallelizable task list', priority: 2 },
        { title: 'Execute implementation', description: 'Implement tasks phase by phase', priority: 1 },
      ];

      const result = await window.electronAPI.ticketImportSpec(specTasks);
      if (result.success) {
        setImportStatus({ kind: 'success', message: `Imported ${result.count ?? specTasks.length} workflow tasks as tickets.` });
      } else {
        setImportStatus({ kind: 'error', message: 'Failed to import workflow tasks as tickets.' });
      }
    } catch (err) {
      console.error('Failed to import spec as tickets:', err);
      setImportStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Failed to import tickets.' });
    } finally {
      setImporting(false);
    }
  };

  const handleUse = (step: typeof WORKFLOW_STEPS[0]) => {
    const needsInput = step.prompt.endsWith(':');
    if (needsInput && !userInput.trim()) {
      setActiveStep(step.id);
      return;
    }
    const text = needsInput ? step.command + ' ' + userInput.trim() : step.command;
    injectIntoChat(text);
    setUserInput('');
    setActiveStep(null);
  };

  return (
    <div className="flex flex-col h-full bg-base text-text">
      <div className="flex items-center gap-2 px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <span className="text-sm font-semibold text-mauve">📋 Spec-Kit</span>
        <span className="text-[10px] text-subtext0">Spec-Driven Development workflow</span>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        <p className="text-[11px] text-subtext0 leading-relaxed">
          Ensure your prompts have complete scope for high-quality code generation.
          Work through the steps in order, or jump to any step.
        </p>

        <button
          onClick={handleImportAsTickets}
          disabled={importing}
          className="w-full text-xs px-3 py-2 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors disabled:opacity-40 mb-2"
        >
          {importing ? 'Importing...' : '📋 Import Workflow as Tickets'}
        </button>

        {importStatus && (
          <div
            className={`flex items-center justify-between text-xs px-2.5 py-1.5 rounded border mb-2 ${
              importStatus.kind === 'success'
                ? 'bg-green/15 text-green border-green/30'
                : 'bg-red/15 text-red border-red/30'
            }`}
          >
            <span>{importStatus.message}</span>
            <button onClick={() => setImportStatus(null)} className="ml-2 opacity-75 hover:opacity-100">{'\u00D7'}</button>
          </div>
        )}

        {WORKFLOW_STEPS.map((step, i) => {
          const isActive = activeStep === step.id;
          return (
            <div
              key={step.id}
              className={`border rounded-lg transition-all ${isActive ? 'border-mauve/50 bg-mauve/5' : 'border-surface1 bg-surface0'}`}
            >
              <button
                onClick={() => setActiveStep(isActive ? null : step.id)}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-left"
              >
                <span className="text-base flex-shrink-0">{step.icon}</span>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-text">{i + 1}. {step.name}</span>
                    <span className="text-[9px] text-subtext0 font-mono">{step.command}</span>
                  </div>
                  <p className="text-[10px] text-subtext0 mt-0.5 leading-snug">{step.description}</p>
                </div>
                <span className="text-subtext0 text-xs flex-shrink-0">{isActive ? '▾' : '▸'}</span>
              </button>

              {isActive && (
                <div className="px-3 pb-2.5 pt-0.5 border-t border-surface1/50">
                  {step.prompt.endsWith(':') ? (
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={userInput}
                        onChange={e => setUserInput(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleUse(step); }}
                        placeholder={step.prompt}
                        className="flex-1 text-xs bg-base border border-surface1 rounded px-2 py-1.5 text-text placeholder-subtext0 focus:border-mauve focus:outline-none"
                        autoFocus
                      />
                      <button
                        onClick={() => handleUse(step)}
                        disabled={!userInput.trim()}
                        className="text-xs px-3 py-1.5 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors disabled:opacity-40"
                      >
                        Send →
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => handleUse(step)}
                      className="text-xs px-3 py-1.5 bg-mauve/20 text-mauve border border-mauve/30 rounded hover:bg-mauve/30 transition-colors"
                    >
                      Run {step.command} →
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default SpecKitPanel;
