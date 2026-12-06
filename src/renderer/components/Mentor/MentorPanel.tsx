import { logger } from '../../utils/logger';
const log = logger;
import React, { useState, useCallback, useRef, useEffect } from 'react';
import MonacoEditor, { OnMount } from '@monaco-editor/react';
import { useChatSession, ChatTranscript } from '../shared/useChatSession';
// Mentor runs as an isolated, read-capable senior-engineer persona via chat-once —
// NOT the orchestrator (which leaked into the Orchestrator UI, fired Ralph, and used
// the 'sisyphus' system prompt). The base agent 'oracle' is read-only + senior-tier.
const MENTOR_SYSTEM_PROMPT = `You are Mentor — a patient, senior software-engineering teacher.
Your job is to TEACH and ADVISE, not to take over a project. Explain reasoning, surface
trade-offs, point to concepts, and encourage the developer. You may read files to ground
your answers, but do not make sweeping changes. Match your depth to the developer's stated
experience level. Be conversational but precise.`;
import { useEditorStore } from '../../stores/editorStore';
import { useGameStore } from '../../stores/gameStore';
import { SCAFFOLDING_LIBRARY, CATEGORIES, type ScaffoldingItem } from '../../data/scaffoldingData';

// ─── Types ─────────────────────────────────────────────────────────────────────

type MentorMode = 'scaffold' | 'explain' | 'reference' | 'guide';
type ExperienceLevel = 'beginner' | 'intermediate' | 'advanced';

interface ScaffoldTemplate {
  id: string;
  name: string;
  language: string;
  framework?: string;
  description: string;
  icon: string;
  files: Array<{ name: string; purpose: string }>;
}

interface ReferenceSource {
  type: 'github' | 'url' | 'code' | 'screenshot';
  content: string;
  label?: string;
}

interface ExplanationResult {
  summary: string;
  breakdown: Array<{ concept: string; explanation: string; importance: 'high' | 'medium' | 'low' }>;
  suggestions: string[];
  relatedPatterns: string[];
}

// ─── Scaffold Templates ────────────────────────────────────────────────────────

const SCAFFOLD_TEMPLATES: ScaffoldTemplate[] = [
  {
    id: 'go-cli',
    name: 'Go CLI App',
    language: 'go',
    framework: 'cobra',
    description: 'Command-line application with subcommands, flags, and config',
    icon: '🔷',
    files: [
      { name: 'main.go', purpose: 'Entry point with root command' },
      { name: 'cmd/root.go', purpose: 'Root command setup' },
      { name: 'cmd/start.go', purpose: 'Example subcommand' },
      { name: 'internal/config/config.go', purpose: 'Configuration management' },
      { name: 'internal/core/core.go', purpose: 'Business logic' },
      { name: 'go.mod', purpose: 'Module dependencies' },
      { name: 'Makefile', purpose: 'Build automation' },
    ],
  },
  {
    id: 'go-api',
    name: 'Go REST API',
    language: 'go',
    framework: 'gin',
    description: 'RESTful API with routing, middleware, and database',
    icon: '🌐',
    files: [
      { name: 'main.go', purpose: 'Server entry point' },
      { name: 'handlers/handlers.go', purpose: 'HTTP request handlers' },
      { name: 'models/models.go', purpose: 'Data models' },
      { name: 'middleware/auth.go', purpose: 'Authentication middleware' },
      { name: 'routes/routes.go', purpose: 'Route definitions' },
      { name: 'database/database.go', purpose: 'Database connection' },
    ],
  },
  {
    id: 'python-cli',
    name: 'Python CLI',
    language: 'python',
    framework: 'click',
    description: 'Command-line tool with arguments, config, and logging',
    icon: '🐍',
    files: [
      { name: 'main.py', purpose: 'Entry point' },
      { name: 'cli.py', purpose: 'CLI argument parsing' },
      { name: 'core.py', purpose: 'Core logic' },
      { name: 'config.py', purpose: 'Configuration handling' },
      { name: 'requirements.txt', purpose: 'Dependencies' },
      { name: 'setup.py', purpose: 'Package configuration' },
    ],
  },
  {
    id: 'python-fastapi',
    name: 'Python FastAPI',
    language: 'python',
    framework: 'fastapi',
    description: 'Modern async API with automatic docs and validation',
    icon: '⚡',
    files: [
      { name: 'main.py', purpose: 'FastAPI app entry' },
      { name: 'routers/users.py', purpose: 'User endpoints' },
      { name: 'models/schemas.py', purpose: 'Pydantic models' },
      { name: 'core/config.py', purpose: 'App configuration' },
      { name: 'requirements.txt', purpose: 'Dependencies' },
    ],
  },
  {
    id: 'rust-cli',
    name: 'Rust CLI',
    language: 'rust',
    framework: 'clap',
    description: 'Fast, safe command-line application',
    icon: '🦀',
    files: [
      { name: 'src/main.rs', purpose: 'Entry point' },
      { name: 'src/cli.rs', purpose: 'CLI argument definitions' },
      { name: 'src/lib.rs', purpose: 'Core library' },
      { name: 'Cargo.toml', purpose: 'Dependencies' },
    ],
  },
  {
    id: 'ts-express',
    name: 'TypeScript Express API',
    language: 'typescript',
    framework: 'express',
    description: 'Type-safe REST API with middleware and validation',
    icon: '📘',
    files: [
      { name: 'src/index.ts', purpose: 'Server entry point' },
      { name: 'src/routes/index.ts', purpose: 'Route definitions' },
      { name: 'src/middleware/auth.ts', purpose: 'Auth middleware' },
      { name: 'src/types/index.ts', purpose: 'Type definitions' },
      { name: 'tsconfig.json', purpose: 'TypeScript config' },
      { name: 'package.json', purpose: 'Dependencies' },
    ],
  },
  {
    id: 'ts-react',
    name: 'TypeScript React App',
    language: 'typescript',
    framework: 'react',
    description: 'Modern React app with routing and state management',
    icon: '⚛️',
    files: [
      { name: 'src/App.tsx', purpose: 'Root component' },
      { name: 'src/components/Layout.tsx', purpose: 'Layout wrapper' },
      { name: 'src/pages/Home.tsx', purpose: 'Home page' },
      { name: 'src/hooks/useAuth.ts', purpose: 'Custom hook example' },
      { name: 'src/types/index.ts', purpose: 'Type definitions' },
    ],
  },
  {
    id: 'c-shared-lib',
    name: 'C Shared Library',
    language: 'c',
    description: 'Reusable library with headers, tests, and build system',
    icon: '🔧',
    files: [
      { name: 'include/mylib.h', purpose: 'Public header' },
      { name: 'src/mylib.c', purpose: 'Implementation' },
      { name: 'tests/test_mylib.c', purpose: 'Unit tests' },
      { name: 'Makefile', purpose: 'Build configuration' },
    ],
  },
];

const LEVEL_DESCRIPTIONS = {
  beginner: {
    label: '🌱 Beginner',
    title: 'New to Programming',
    description: "You're learning the fundamentals. You'll get step-by-step explanations, real-world analogies, glossary terms, and extra comments explaining WHY things work.",
    features: ['Glossary tooltips for technical terms', 'Step-by-step breakdowns of complex logic', 'Real-world analogies for abstract concepts', 'Extra comments explaining the "why" behind code', 'Simplified scaffolds with educational annotations']
  },
  intermediate: {
    label: '🌿 Intermediate',
    title: 'Comfortable with Basics',
    description: "You know the fundamentals and want to level up. You'll get design patterns, code variations, trade-off explanations, and best practice recommendations.",
    features: ['Design patterns and when to use them', 'Multiple implementation variations', 'Trade-off analysis for different approaches', 'Best practice recommendations', 'Intermediate-level scaffolds with pattern annotations']
  },
  advanced: {
    label: '🌳 Advanced',
    title: 'Experienced Developer',
    description: "You're production-ready and want expert insights. You'll get security implications, performance bottlenecks, edge cases, and architecture considerations.",
    features: ['Security implications and vulnerability analysis', 'Performance bottlenecks and optimization opportunities', 'Edge cases and failure modes', 'Architecture and design considerations', 'Advanced scaffolds with production-grade patterns']
  }
};

// ─── Main Component ────────────────────────────────────────────────────────────

export const MentorPanel: React.FC = () => {
  const [mode, setMode] = useState<MentorMode>('scaffold');
  const [experienceLevel, setExperienceLevel] = useState<ExperienceLevel>('beginner');
  const [selectedTemplate, setSelectedTemplate] = useState<ScaffoldTemplate | null>(null);
  const [customRequest, setCustomRequest] = useState('');
  const [codeToExplain, setCodeToExplain] = useState('');
  const [explanation, setExplanation] = useState<ExplanationResult | null>(null);
  const [references, setReferences] = useState<ReferenceSource[]>([]);
  const [generatedCode, setGeneratedCode] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<'PROJECTS' | 'BLOCKS'>('PROJECTS');
  const [scaffoldSearch, setScaffoldSearch] = useState('');
  const [selectedBlockCategory, setSelectedBlockCategory] = useState<string | null>(null);
  const [showLevelInfo, setShowLevelInfo] = useState(false);

  const { addXP } = useGameStore();

  const chatEndRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const chatIdRef = useRef<string>(`mentor-${crypto.randomUUID().slice(0, 8)}`);

  // Isolated, read-capable mentor persona with rich transcript (tool calls + TODOs persist).
  const { entries, todos, busy: mentorBusy, streamingText, send } = useChatSession(
    chatIdRef.current, 'oracle', { systemPromptOverride: MENTOR_SYSTEM_PROMPT, maxIterations: 30 },
  );
  // Run the mentor; returns the final text (callers may also use it, e.g. scaffold code).
  const runMentor = useCallback((prompt: string, label: string): Promise<string> => send(prompt, label), [send]);

  // Auto-scroll chat
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries, streamingText, todos]);

  const getLevelInstructions = useCallback((level: ExperienceLevel): string => {
    switch (level) {
      case 'beginner':
        return "## BEGINNER MODE INSTRUCTIONS:\n- Use real-world analogies to explain abstract concepts\n- Include a GLOSSARY section defining all technical terms used\n- Break down complex logic into STEP-BY-STEP numbered explanations\n- Explain WHY each piece of code exists\n- Include 'Beginner Tip:' callouts for common mistakes";
      case 'intermediate':
        return "## INTERMEDIATE MODE INSTRUCTIONS:\n- Focus on DESIGN PATTERNS and when to use them\n- Show 2-3 VARIATIONS of each approach with trade-off analysis\n- Include BEST PRACTICES section for each major component\n- Mention common ANTI-PATTERNS to avoid\n- Discuss how this code fits into larger system architecture";
      case 'advanced':
        return "## ADVANCED MODE INSTRUCTIONS:\n- Analyze SECURITY IMPLICATIONS: input validation, injection risks\n- Identify PERFORMANCE BOTTLENECKS: O(n) complexity, memory allocation\n- Document EDGE CASES and failure modes with handling strategies\n- Discuss PRODUCTION CONSIDERATIONS: logging, monitoring, graceful degradation\n- Include CODE REVIEW checklist: potential issues, improvements";
    }
  }, []);

  const difficultyForLevel: Record<ExperienceLevel, string[]> = {
    beginner: ['beginner'],
    intermediate: ['beginner', 'intermediate'],
    advanced: ['beginner', 'intermediate', 'advanced']
  };

  // ─── Scaffolding ─────────────────────────────────────────────────────────────

  const generateScaffold = useCallback(async (template: ScaffoldTemplate) => {
    setIsGenerating(true);
    setSelectedTemplate(template);

    const prompt = `You are a senior software engineer mentoring a ${experienceLevel} developer.

Generate a complete project scaffold for: ${template.name}
Language: ${template.language}
${template.framework ? `Framework: ${template.framework}` : ''}
Experience Level: ${experienceLevel}

Custom requirements: ${customRequest || 'None specified'}

${getLevelInstructions(experienceLevel)}

Files to generate:
${template.files.map(f => `- ${f.name}: ${f.purpose}`).join('\n')}

Format your response as:
## Project Overview
[Brief explanation of what this project does and its structure]

## File: filename.go
\`\`\`language
[complete code with educational comments]
\`\`\`

## Key Concepts Explained
[Explain 3-5 important concepts a ${experienceLevel} developer should understand]
${experienceLevel === 'beginner' ? '## Glossary\n[Define all technical terms used in the code]' : ''}
${experienceLevel === 'intermediate' ? '## Design Patterns Used\n[List patterns with when to use them]' : ''}
${experienceLevel === 'advanced' ? '## Security & Performance Notes\n[Analyze implications and edge cases]' : ''}

## Next Steps
[Suggest 3-5 things to try after understanding the scaffold]`;

    try {
      setMode('guide');
      const text = await runMentor(prompt, '[Generate scaffold]');
      setGeneratedCode(text);
      addXP(15, 'Generated project scaffold');
    } catch (err) {
      log.error('Scaffold generation failed:', err);
    }
    setIsGenerating(false);
  }, [experienceLevel, customRequest, addXP, getLevelInstructions, runMentor]);

  // ─── Code Explanation ────────────────────────────────────────────────────────

  const explainCode = useCallback(async (code: string) => {
    if (!code.trim()) return;
    setIsGenerating(true);
    setCodeToExplain(code);

    const prompt = `You are a patient coding mentor explaining code to a ${experienceLevel} developer.

Analyze and explain this code:

\`\`\`
${code}
\`\`\`

${getLevelInstructions(experienceLevel)}

Provide your analysis in this EXACT format (must be parseable):

## SUMMARY
[2-3 sentence overview of what this code does]

## BREAKDOWN
### [Concept/Section 1]
[Detailed explanation appropriate for ${experienceLevel} level]
Importance: high/medium/low

(Continue for each significant concept...)

${experienceLevel === 'beginner' ? "## GLOSSARY\n- **Term 1**: Definition in simple language\n- **Term 2**: Definition in simple language" : ''}
${experienceLevel === 'intermediate' ? "## PATTERNS & VARIATIONS\n- **Pattern 1**: Description + when to use alternatives\n- **Pattern 2**: Description + trade-offs" : ''}
${experienceLevel === 'advanced' ? "## SECURITY & PERFORMANCE\n- **Vulnerability/Risk**: Description + mitigation\n- **Bottleneck**: Description + optimization strategy\n- **Edge Cases**: Scenarios that could cause issues" : ''}

## SUGGESTIONS
${experienceLevel === 'beginner' ? '- [Simple improvement with step-by-step instructions]' : experienceLevel === 'intermediate' ? '- [Best practice recommendation with rationale]' : '- [Production-ready improvement with security/performance impact]'}

## RELATED PATTERNS
- [Related pattern 1 with brief description]`;

    try {
      await runMentor(prompt, '[Explain code]');
      addXP(10, 'Analyzed code snippet');
    } catch (err) {
      log.error('Code explanation failed:', err);
    }
    setIsGenerating(false);
  }, [experienceLevel, addXP, getLevelInstructions, runMentor]);

  // ─── Chat with Mentor ────────────────────────────────────────────────────────

  const sendChatMessage = useCallback(async () => {
    if (!chatInput.trim()) return;

    const userMsg = chatInput.trim();
    setChatInput('');

    const context = generatedCode ? `\n\nCurrent code context:\n\`\`\`\n${generatedCode.slice(0, 2000)}\n\`\`\`` : '';
    const refs = references.length > 0 ? `\n\nReference materials:\n${references.map(r => `- ${r.type}: ${r.content.slice(0, 200)}`).join('\n')}` : '';

    const prompt = `You are a patient, encouraging coding mentor working with a ${experienceLevel} developer.

${context}${refs}

User's question/message:
${userMsg}

Guidelines for your response:
1. Be encouraging and supportive
2. ${experienceLevel === 'beginner' ? 'Use simple analogies, avoid jargon' : experienceLevel === 'intermediate' ? 'Balance explanation with code examples' : 'Be concise, focus on best practices'}
3. If the user is stuck, help them understand WHY something doesn't work, not just HOW to fix it
4. When appropriate, suggest exercises or experiments
5. Reference their code when relevant

Respond in a conversational but educational tone.`;

    try {
      await runMentor(prompt, userMsg);
    } catch (err) {
      log.error('Mentor chat failed:', err);
    }
  }, [chatInput, experienceLevel, generatedCode, references, runMentor]);

  // ─── Reference Management ────────────────────────────────────────────────────

  const addReference = useCallback((type: ReferenceSource['type'], content: string, label?: string) => {
    setReferences(prev => [...prev, { type, content, label }]);
  }, []);

  const removeReference = useCallback((index: number) => {
    setReferences(prev => prev.filter((_, i) => i !== index));
  }, []);

  const filteredBlocks = React.useMemo(() => {
    let blocks = SCAFFOLDING_LIBRARY;
    if (selectedBlockCategory) {
      blocks = blocks.filter(b => b.category === selectedBlockCategory);
    }
    if (scaffoldSearch.trim()) {
      const search = scaffoldSearch.toLowerCase();
      blocks = blocks.filter(b =>
        b.name.toLowerCase().includes(search) ||
        b.description.toLowerCase().includes(search) ||
        b.concepts.some(c => c.toLowerCase().includes(search))
      );
    }
    const allowedDifficulties = difficultyForLevel[experienceLevel];
    return blocks.sort((a, b) => {
      const aMatches = allowedDifficulties.includes(a.difficulty) ? 0 : 1;
      const bMatches = allowedDifficulties.includes(b.difficulty) ? 0 : 1;
      if (aMatches !== bMatches) return aMatches - bMatches;
      const diffOrder: Record<string, number> = { beginner: 0, intermediate: 1, advanced: 2 };
      return (diffOrder[a.difficulty] ?? 0) - (diffOrder[b.difficulty] ?? 0);
    });
  }, [selectedBlockCategory, scaffoldSearch, experienceLevel]);

  const insertScaffold = useCallback(async (block: ScaffoldingItem) => {
    const prompt = `Generate a code scaffold for: ${block.name}\nLanguage: ${block.language}\nCategory: ${block.category}\n\n${getLevelInstructions(experienceLevel)}\n\nInclude complete working code with educational comments.`;
    try {
      const text = await runMentor(prompt, '[Insert scaffold]');
      setGeneratedCode(text);
      addXP(5, `Generated ${block.name} scaffold`);
    } catch (err) {
      log.error('Scaffold insertion failed:', err);
    }
  }, [experienceLevel, addXP, getLevelInstructions, runMentor]);

  // ─── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {/* ── Header ──────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-4 py-2 bg-mantle border-b border-surface0">
        <div className="flex items-center gap-3">
          <span className="text-xl">🎓</span>
          <div>
            <h1 className="text-sm font-semibold text-text">Mentor Mode</h1>
            <p className="text-[10px] text-subtext0">Learn by doing • Guided coding • Real understanding</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <div className="flex items-center gap-1">
              <select
                value={experienceLevel}
                onChange={(e) => setExperienceLevel(e.target.value as ExperienceLevel)}
                className="text-[10px] bg-surface0 border border-surface1 rounded px-2 py-1 text-text"
              >
                <option value="beginner">🌱 Beginner</option>
                <option value="intermediate">🌿 Intermediate</option>
                <option value="advanced">🌳 Advanced</option>
              </select>
              <button
                onClick={() => setShowLevelInfo(!showLevelInfo)}
                className="w-4 h-4 rounded-full bg-surface1 text-subtext0 hover:text-text hover:bg-surface2 text-[9px] flex items-center justify-center"
              >
                ?
              </button>
            </div>
            {showLevelInfo && (
              <div className="absolute right-0 top-8 w-72 bg-crust border border-surface1 rounded-lg shadow-xl z-50 p-3">
                <div className="space-y-3">
                  {(Object.entries(LEVEL_DESCRIPTIONS) as Array<[ExperienceLevel, typeof LEVEL_DESCRIPTIONS['beginner']]>).map(([level, info]) => (
                    <div
                      key={level}
                      className={`p-2 rounded cursor-pointer transition-colors ${experienceLevel === level ? 'bg-mauve/10 border border-mauve/30' : 'hover:bg-surface0'}`}
                      onClick={() => { setExperienceLevel(level); setShowLevelInfo(false); }}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-sm font-semibold text-text">{info.label}</span>
                        {experienceLevel === level && <span className="text-[8px] px-1.5 py-0.5 rounded bg-mauve/20 text-mauve">Current</span>}
                      </div>
                      <p className="text-[10px] text-subtext0 mb-1">{info.description}</p>
                      <ul className="text-[9px] text-overlay0 space-y-0.5">
                        {info.features.slice(0, 3).map(f => <li key={f}>• {f}</li>)}
                      </ul>
                    </div>
                  ))}
                </div>
                <button onClick={() => setShowLevelInfo(false)} className="w-full text-[10px] text-subtext0 hover:text-text py-1 mt-2 pt-2 border-t border-surface1">Close</button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Mode Tabs ───────────────────────────────────────────────────────── */}
      <div className="flex border-b border-surface0 bg-mantle/50">
        {[
          { id: 'scaffold' as const, icon: '🏗️', label: 'Project Scaffolding' },
          { id: 'explain' as const, icon: '🔍', label: 'Code Explainer' },
          { id: 'reference' as const, icon: '📚', label: 'Reference Builder' },
          { id: 'guide' as const, icon: '💬', label: 'Mentor Chat' },
        ].map(tab => (
          <button
            key={tab.id}
            onClick={() => setMode(tab.id)}
            className={`flex items-center gap-1.5 px-4 py-2 text-xs transition-colors ${
              mode === tab.id
                ? 'text-mauve border-b-2 border-mauve bg-surface0/30'
                : 'text-subtext0 hover:text-text hover:bg-surface0/20'
            }`}
          >
            <span>{tab.icon}</span>
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      {/* ── Content Area ────────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-hidden">
        {/* Scaffolding Mode */}
        {mode === 'scaffold' && (
          <div className="h-full flex flex-col">
            <div className="p-4 border-b border-surface0">
              <h2 className="text-sm font-semibold mb-2">🏗️ Build Scaffolding</h2>
              <p className="text-xs text-subtext0 mb-3">
                Generate project templates or individual code building blocks with educational comments.
              </p>
              <div className="flex gap-2 mb-3">
                <button onClick={() => setSelectedCategory('PROJECTS')} className={`px-3 py-1 text-[10px] rounded transition-colors ${selectedCategory === 'PROJECTS' ? 'bg-mauve/20 text-mauve' : 'bg-surface1 text-subtext0 hover:text-text'}`}>📦 Project Templates</button>
                <button onClick={() => setSelectedCategory('BLOCKS')} className={`px-3 py-1 text-[10px] rounded transition-colors ${selectedCategory === 'BLOCKS' ? 'bg-mauve/20 text-mauve' : 'bg-surface1 text-subtext0 hover:text-text'}`}>🧱 Building Blocks</button>
              </div>
              <input type="text" value={scaffoldSearch} onChange={(e) => setScaffoldSearch(e.target.value)} placeholder="Search scaffolds..." className="w-full bg-surface0 border border-surface1 rounded px-3 py-1.5 text-xs text-text placeholder-overlay0" />
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {selectedCategory === 'PROJECTS' && (
                <>
                  <div className="text-[10px] text-subtext0 mb-3">Templates will generate with <span className="text-mauve font-semibold">{experienceLevel}</span> level comments and explanations</div>
                  <div className="grid grid-cols-2 gap-3">
                    {SCAFFOLD_TEMPLATES.map(template => (
                      <button key={template.id} onClick={() => generateScaffold(template)} disabled={isGenerating} className={`text-left p-3 rounded-lg border transition-all ${selectedTemplate?.id === template.id ? 'border-mauve bg-mauve/10' : 'border-surface1 hover:border-mauve/50 hover:bg-surface0/50'} ${isGenerating ? 'opacity-50 cursor-not-allowed' : ''}`}>
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-lg">{template.icon}</span>
                          <span className="text-sm font-semibold text-text">{template.name}</span>
                        </div>
                        <p className="text-[10px] text-subtext0 mb-2">{template.description}</p>
                        <div className="flex flex-wrap gap-1">
                          <span className="text-[9px] px-1.5 py-0.5 rounded bg-surface1 text-subtext0">{template.language}</span>
                          {template.framework && <span className="text-[9px] px-1.5 py-0.5 rounded bg-mauve/20 text-mauve">{template.framework}</span>}
                          <span className="text-[9px] px-1.5 py-0.5 rounded bg-surface1 text-subtext0">{template.files.length} files</span>
                          <span className={`text-[9px] px-1.5 py-0.5 rounded ${experienceLevel === 'beginner' ? 'bg-green/20 text-green' : experienceLevel === 'intermediate' ? 'bg-yellow/20 text-yellow' : 'bg-red/20 text-red'}`}>{experienceLevel}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </>
              )}

              {selectedCategory === 'BLOCKS' && (
                <div className="space-y-4">
                  <div className="flex flex-wrap gap-1 mb-3">
                    <button onClick={() => setSelectedBlockCategory(null)} className={`px-2 py-0.5 text-[9px] rounded transition-colors ${!selectedBlockCategory ? 'bg-mauve/20 text-mauve' : 'bg-surface1 text-subtext0 hover:text-text'}`}>All</button>
                    {CATEGORIES.map(cat => (
                      <button key={cat} onClick={() => setSelectedBlockCategory(cat)} className={`px-2 py-0.5 text-[9px] rounded transition-colors ${selectedBlockCategory === cat ? 'bg-mauve/20 text-mauve' : 'bg-surface1 text-subtext0 hover:text-text'}`}>{cat}</button>
                    ))}
                  </div>
                  <div className="text-[10px] text-subtext0 mb-2">Showing scaffolds for <span className="text-mauve font-semibold">{experienceLevel}</span> level{experienceLevel !== 'advanced' && <span className="text-overlay0"> (includes easier levels)</span>}</div>
                  <div className="grid grid-cols-1 gap-2">
                    {filteredBlocks.map(block => {
                      const isMatchingLevel = difficultyForLevel[experienceLevel].includes(block.difficulty);
                      const isPrimaryMatch = block.difficulty === experienceLevel || (experienceLevel === 'advanced' && block.difficulty === 'advanced') || (experienceLevel === 'intermediate' && block.difficulty === 'intermediate');
                      return (
                        <button key={block.id} onClick={() => insertScaffold(block)} className={`text-left p-3 rounded-lg border transition-all ${isMatchingLevel ? isPrimaryMatch ? 'border-mauve/50 bg-mauve/5 hover:border-mauve hover:bg-mauve/10' : 'border-surface1 hover:border-mauve/30 hover:bg-surface0/50' : 'border-surface0 opacity-50 hover:opacity-75 hover:border-surface1'}`}>
                          <div className="flex items-center justify-between mb-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-text">{block.name}</span>
                              {isPrimaryMatch && <span className="text-[8px] px-1 py-0.5 rounded bg-mauve/20 text-mauve">Recommended</span>}
                            </div>
                            <div className="flex items-center gap-1">
                              <span className={`text-[9px] px-1.5 py-0.5 rounded ${block.difficulty === 'beginner' ? 'bg-green/20 text-green' : block.difficulty === 'intermediate' ? 'bg-yellow/20 text-yellow' : 'bg-red/20 text-red'}`}>{block.difficulty}</span>
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-surface1 text-subtext0">{block.language}</span>
                            </div>
                          </div>
                          <p className="text-[10px] text-subtext0 mb-1">{block.description}</p>
                          <div className="flex flex-wrap gap-1">
                            {block.concepts.slice(0, 3).map(concept => <span key={concept} className="text-[8px] px-1 py-0.5 rounded bg-mauve/10 text-mauve">{concept}</span>)}
                            {block.concepts.length > 3 && <span className="text-[8px] text-subtext0">+{block.concepts.length - 3} more</span>}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="mt-4 p-4 rounded-lg border border-dashed border-surface1">
                <h3 className="text-xs font-semibold mb-2">🎨 Custom Project</h3>
                <p className="text-[10px] text-subtext0 mb-2">Describe any project structure and I'll generate a scaffold for you.</p>
                <button onClick={() => { setChatInput(`Generate a project scaffold for: ${customRequest || 'a custom project'}\nExperience level: ${experienceLevel}`); setMode('guide'); }} disabled={!customRequest} className="px-3 py-1.5 text-xs rounded bg-mauve/20 text-mauve hover:bg-mauve/30 transition-colors disabled:opacity-50">Describe Custom Project →</button>
              </div>
            </div>
          </div>
        )}

        {/* Code Explainer Mode */}
        {mode === 'explain' && (
          <div className="h-full flex flex-col">
            <div className="p-4 border-b border-surface0">
              <h2 className="text-sm font-semibold mb-2">🔍 Code Explainer</h2>
              <p className="text-xs text-subtext0 mb-3">
                Paste code or select it from the editor. Get a detailed explanation
                tailored to your experience level.
              </p>
            </div>

            <div className="flex-1 flex flex-col p-4">
              {/* Code Input */}
              <div className="mb-3">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[10px] text-subtext0">Code to Explain</label>
                  <button
                  onClick={() => {
                    const sel = editorRef.current?.getSelection();
                    if (sel) {
                      const selection = editorRef.current?.getModel()?.getValueInRange(sel);
                      if (selection) setCodeToExplain(selection);
                    }
                  }}
                    className="text-[10px] text-mauve hover:text-mauve/80"
                  >
                    📋 Paste from Editor
                  </button>
                </div>
                <textarea
                  value={codeToExplain}
                  onChange={(e) => setCodeToExplain(e.target.value)}
                  placeholder="Paste code here..."
                  className="w-full h-40 bg-surface0 border border-surface1 rounded p-2 text-xs font-mono text-text placeholder-overlay0 resize-none"
                />
              </div>

              <button
                onClick={() => explainCode(codeToExplain)}
                disabled={!codeToExplain.trim() || isGenerating}
                className="mb-4 px-4 py-2 rounded text-sm font-medium bg-mauve text-base hover:bg-mauve/80 disabled:opacity-50 transition-colors"
              >
                {isGenerating ? '🔄 Analyzing...' : '🔍 Explain This Code'}
              </button>

              {/* Explanation Result */}
              {explanation && (
                <div className="flex-1 overflow-y-auto space-y-3">
                  <div className="p-3 rounded-lg bg-surface0 border border-surface1">
                    <h3 className="text-xs font-semibold text-mauve mb-1">Summary</h3>
                    <p className="text-xs text-text">{explanation.summary}</p>
                  </div>

                  <div className="p-3 rounded-lg bg-surface0 border border-surface1">
                    <h3 className="text-xs font-semibold text-mauve mb-2">Breakdown</h3>
                    {explanation.breakdown.map((item, idx) => (
                      <div key={idx} className="mb-2 last:mb-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-text">{item.concept}</span>
                          <span className={`text-[9px] px-1 rounded ${
                            item.importance === 'high' ? 'bg-red/20 text-red' :
                            item.importance === 'medium' ? 'bg-yellow/20 text-yellow' :
                            'bg-surface1 text-subtext0'
                          }`}>
                            {item.importance}
                          </span>
                        </div>
                        <p className="text-[11px] text-subtext0 mt-0.5">{item.explanation}</p>
                      </div>
                    ))}
                  </div>

                  {explanation.suggestions.length > 0 && (
                    <div className="p-3 rounded-lg bg-green/5 border border-green/20">
                      <h3 className="text-xs font-semibold text-green mb-1">💡 Suggestions</h3>
                      <ul className="text-[11px] text-text space-y-1">
                        {explanation.suggestions.map((s, i) => (
                          <li key={i}>• {s}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Reference Builder Mode */}
        {mode === 'reference' && (
          <div className="h-full flex flex-col">
            <div className="p-4 border-b border-surface0">
              <h2 className="text-sm font-semibold mb-2">📚 Reference Builder</h2>
              <p className="text-xs text-subtext0 mb-3">
                Add references from GitHub, URLs, code snippets, or screenshots.
                The mentor will use these to provide better guidance.
              </p>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {/* Add Reference Options */}
              <div className="grid grid-cols-2 gap-2 mb-4">
                <button
                  onClick={() => {
                    const url = prompt('Enter GitHub URL:');
                    if (url) addReference('github', url, 'GitHub Reference');
                  }}
                  className="p-3 rounded-lg border border-surface1 hover:border-mauve/50 text-left"
                >
                  <span className="text-lg">🐙</span>
                  <div className="text-xs font-semibold text-text mt-1">GitHub</div>
                  <div className="text-[10px] text-subtext0">Import from repo</div>
                </button>
                <button
                  onClick={() => {
                    const url = prompt('Enter URL:');
                    if (url) addReference('url', url, 'Web Reference');
                  }}
                  className="p-3 rounded-lg border border-surface1 hover:border-mauve/50 text-left"
                >
                  <span className="text-lg">🔗</span>
                  <div className="text-xs font-semibold text-text mt-1">URL</div>
                  <div className="text-[10px] text-subtext0">Link to article/doc</div>
                </button>
                <button
                  onClick={() => {
                    const code = prompt('Paste code snippet:');
                    if (code) addReference('code', code, 'Code Snippet');
                  }}
                  className="p-3 rounded-lg border border-surface1 hover:border-mauve/50 text-left"
                >
                  <span className="text-lg">📝</span>
                  <div className="text-xs font-semibold text-text mt-1">Code Snippet</div>
                  <div className="text-[10px] text-subtext0">Paste example code</div>
                </button>
                <button
                  onClick={() => {
                    const desc = prompt('Describe what you want to build:');
                    if (desc) {
                      setChatInput(`Help me understand how to build: ${desc}`);
                      setMode('guide');
                    }
                  }}
                  className="p-3 rounded-lg border border-surface1 hover:border-mauve/50 text-left"
                >
                  <span className="text-lg">💬</span>
                  <div className="text-xs font-semibold text-text mt-1">Describe</div>
                  <div className="text-[10px] text-subtext0">Tell mentor what you want</div>
                </button>
              </div>

              {/* Current References */}
              {references.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-text">Active References ({references.length})</h3>
                  {references.map((ref, idx) => (
                    <div key={idx} className="flex items-start gap-2 p-2 rounded bg-surface0 border border-surface1">
                      <span className="text-sm">
                        {ref.type === 'github' ? '🐙' :
                         ref.type === 'url' ? '🔗' :
                         ref.type === 'code' ? '📝' : '📸'}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="text-xs font-semibold text-text">{ref.label || ref.type}</div>
                        <div className="text-[10px] text-subtext0 truncate">{ref.content}</div>
                      </div>
                      <button
                        onClick={() => removeReference(idx)}
                        className="text-subtext0 hover:text-red text-xs"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={() => setMode('guide')}
                    className="w-full mt-2 px-3 py-2 rounded text-xs bg-mauve/20 text-mauve hover:bg-mauve/30 transition-colors"
                  >
                    Start Mentored Session with These References →
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Mentor Chat Mode */}
        {mode === 'guide' && (
          <div className="h-full flex flex-col">
            <div className="p-3 border-b border-surface0">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-lg">🎓</span>
                  <span className="text-xs font-semibold text-text">Mentor Chat</span>
                </div>
                {references.length > 0 && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-mauve/20 text-mauve">
                    {references.length} reference{references.length > 1 ? 's' : ''}
                  </span>
                )}
              </div>
            </div>

            {/* Chat Messages */}
            <div className="flex-1 overflow-y-auto p-3 space-y-3">
              {entries.length === 0 && (
                <div className="text-center py-8">
                  <div className="text-4xl mb-3">🎓</div>
                  <h3 className="text-sm font-semibold text-text mb-1">Welcome to Mentor Mode!</h3>
                  <p className="text-xs text-subtext0 mb-4">
                    I'm here to help you understand code, not just write it.
                    Ask me anything about programming, and I'll explain it at your level.
                  </p>
                  <div className="space-y-2">
                    <button
                      onClick={() => setChatInput("I'm new to coding. Can you explain what a function is and why we use them?")}
                      className="w-full text-left p-2 rounded bg-surface0 border border-surface1 text-xs hover:border-mauve/50 transition-colors"
                    >
                      💡 "Explain functions to me"
                    </button>
                    <button
                      onClick={() => setChatInput("I have this code that isn't working. Can you help me understand why?")}
                      className="w-full text-left p-2 rounded bg-surface0 border border-surface1 text-xs hover:border-mauve/50 transition-colors"
                    >
                      🐛 "Help me debug my code"
                    </button>
                    <button
                      onClick={() => setMode('scaffold')}
                      className="w-full text-left p-2 rounded bg-surface0 border border-surface1 text-xs hover:border-mauve/50 transition-colors"
                    >
                      🏗️ "I want to start a new project"
                    </button>
                  </div>
                </div>
              )}

              <ChatTranscript entries={entries} todos={todos} streamingText={streamingText} busy={mentorBusy} />
              <div ref={chatEndRef} />
            </div>

            {/* Chat Input */}
            <div className="p-3 border-t border-surface0">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && sendChatMessage()}
                  placeholder="Ask the mentor anything..."
                  className="flex-1 bg-surface0 border border-surface1 rounded px-3 py-2 text-xs text-text placeholder-overlay0"
                />
                <button
                  onClick={sendChatMessage}
                  disabled={!chatInput.trim() || mentorBusy}
                  className="px-3 py-2 rounded bg-mauve text-base text-xs font-medium hover:bg-mauve/80 disabled:opacity-50 transition-colors"
                >
                  Send
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default MentorPanel;
