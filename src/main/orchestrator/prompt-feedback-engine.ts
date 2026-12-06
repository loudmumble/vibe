/**
 * PromptFeedbackEngine — Analyzes user prompts and provides optimization
 * suggestions based on framework-specific best practices.
 *
 * The engine:
 * 1. Parses prompt structure and intent
 * 2. Evaluates against framework-specific patterns
 * 3. Identifies improvement opportunities
 * 4. Generates optimized preset prompts
 * 5. Tracks prompt effectiveness over time
 *
 * Each framework (Orchestrator, ClaudeCode, QwenCode, HermesAgent, Classic)
 * has different strengths and prompt patterns. This engine provides
 * tailored advice for each.
 */

import log from 'electron-log';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Framework types for targeted feedback */
export type FrameworkType = 'orchestrator' | 'claudecode' | 'qwencode' | 'hermesagent' | 'classic' | 'unknown';

/** Prompt analysis categories */
export type PromptCategory =
  | 'task_execution'     // "Do X to Y"
  | 'code_generation'    // "Write code for..."
  | 'analysis'          // "Analyze X"
  | 'refactor'          // "Refactor/improve..."
  | 'debugging'         // "Fix error X"
  | 'research'          // "Find/explain..."
  | 'planning'          // "Plan/design..."
  | 'ambiguous';        // Unclear intent

/** Prompt quality score breakdown */
export interface PromptQualityScore {
  overall: number;        // 0-100
  specificity: number;    // 0-100 - How specific are the instructions?
  context: number;        // 0-100 - Is sufficient context provided?
  structure: number;      // 0-100 - Is the prompt well-structured?
  actionable: number;     // 0-100 - Are actions clearly defined?
}

/** A single feedback item with suggestion */
export interface PromptFeedbackItem {
  type: 'improvement' | 'warning' | 'info' | 'success';
  category: string;
  message: string;
  suggestion?: string;
  original?: string;
  improved?: string;
}

/** Optimized preset prompt based on user's attempt */
export interface PromptPreset {
  id: string;
  name: string;
  description: string;
  originalPrompt: string;
  optimizedPrompt: string;
  framework: FrameworkType;
  category: PromptCategory;
  tags: string[];
  effectivenessScore: number;  // Predicted improvement (0-100)
  createdAt: number;
}

/** Full feedback result for a prompt */
export interface PromptFeedbackResult {
  id: string;
  timestamp: number;
  framework: FrameworkType;
  originalPrompt: string;
  category: PromptCategory;
  qualityScore: PromptQualityScore;
  feedbackItems: PromptFeedbackItem[];
  optimizedPrompt: string;
  frameworkAdvice: string[];
  presetSuggestions: PromptPreset[];
}

/** Session prompt tracking for pattern analysis */
export interface PromptSession {
  id: string;
  framework: FrameworkType;
  startedAt: number;
  prompts: Array<{
    prompt: string;
    category: PromptCategory;
    qualityScore: number;
    feedbackGiven: boolean;
    userAppliedSuggestion: boolean;
  }>;
  improvementTrend: number[];  // Quality scores over time
}

// ─── Pattern Definitions ─────────────────────────────────────────────────────

/** Patterns for categorizing prompts */
const CATEGORY_PATTERNS: Record<PromptCategory, RegExp[]> = {
  task_execution: [
    /^(do|perform|execute|run|make|build|create|implement)\s/i,
    /\b(do this|complete this|finish)\b/i,
    /\b(add|include|insert|put)\s+(a |the )?\w+\b/i,
  ],
  code_generation: [
    /^(write|generate|create|implement|code)\s+(a |the |some )?(function|class|module|script|program)/i,
    /\b(writing|coding|implementing)\s+(a |the )?\w+/i,
    /\b(Hello World|example|sample|template)\b/i,
  ],
  analysis: [
    /^(analyze|analyse|examine|inspect|review|evaluate|assess)\s/i,
    /\b(what (is|does|happens)|how (does|do|is))\b/i,
    /\b(explain|describe|summarize)\s/i,
  ],
  refactor: [
    /^(refactor|improve|optimize|clean|reorganize|restructure|simplify)\s/i,
    /\b(make (better|cleaner|faster|more efficient))\b/i,
    /\b(don't like|hate|ugly|messy|spaghetti)\b/i,
  ],
  debugging: [
    /^(fix|debug|resolve|solve|repair|patch)\s/i,
    /\b(error|bug|issue|problem|crash|fail(ure|ed)?)\b/i,
    /\b(not (working|compiling|running))\b/i,
    /\b(throws?|throws?\s+exception)\b/i,
  ],
  research: [
    /^(find|search|look|research|investigate|explore)\s/i,
    /\b(what (is|are)|who (is|are)|where (is|are))\b/i,
    /\b(tell me|show me|list|explain)\s/i,
  ],
  planning: [
    /^(plan|design|architect|structure|outline|design)\s/i,
    /\b(how (should|would|could) (I|we))\b/i,
    /\b(best (way|practice|approach|pattern))\b/i,
    /\b(strategy|roadmap|blueprint)\b/i,
  ],
  ambiguous: [],  // Catch-all
};

/** Common prompt weaknesses and their fixes */
const PROMPT_WEAKNESSES = [
  {
    pattern: /^(do this|fix this|make this work)/i,
    issue: 'Vague action without context',
    suggestion: 'Specify what "this" refers to and what "working" means',
    template: '[Action verb] + [specific target] + [expected outcome]',
  },
  {
    pattern: /(.{0,20})\?\s*$/i,
    issue: 'Single question without context',
    suggestion: 'Add context about what you tried and what you expected',
    template: '[Context about what you tried] + [Question] + [Expected behavior]',
  },
  {
    pattern: /^(code|write|create)\s+(a |the )?$/i,
    issue: 'Incomplete request',
    suggestion: 'Specify what type of code and its purpose',
    template: '[Action] + [Type: function/class/module] + [Purpose/requirements]',
  },
  {
    pattern: /\b(do it|handle it|take care of it)\b/i,
    issue: 'Delegated without clarity',
    suggestion: 'Break down what "it" means into specific steps',
    template: 'Break into: 1) [step] 2) [step] 3) [step]',
  },
  {
    pattern: /\b(somehow|somehow|maybe|I guess)\b/i,
    issue: 'Uncertain framing reduces confidence',
    suggestion: 'State requirements clearly and directly',
    template: 'Replace uncertainty with specific requirements',
  },
  {
    pattern: /^(ok|sure|yes|go|proceed)\s*$/i,
    issue: 'Empty affirmation - no action defined',
    suggestion: 'Follow with the actual task or question',
    template: '[Affirmation] + [Specific next action or question]',
  },
];

/** Framework-specific best practices */
const FRAMEWORK_ADVICE: Record<FrameworkType, string[]> = {
  orchestrator: [
    'Use <task_list> XML blocks for multi-step tasks — the UI displays task progress automatically',
    'Include @file to inject current file context into your prompt',
    'Specify the agent you want (sisyphus, atlas, junior) for specialized behavior',
    'Break complex tasks into 3-7 atomic steps for better execution',
    'For code generation, include language, framework, and style preferences',
    'The orchestrator handles tool execution — just describe what you want accomplished',
    'Use /plan prefix for planning-only mode (no implementation)',
    'For refactoring, describe the target state, not just "make it better"',
  ],
  claudecode: [
    'ClaudeCode runs in your project directory — reference files by relative path',
    'Use --approval-mode for workflow: "plan" (review first), "auto-edit" (edit without approval), "yolo" (full autonomy)',
    'Include CLAUDE.md in your project for persistent instructions',
    'ClaudeCode has direct file access — be specific about file paths',
    'For multi-file changes, describe the pattern or convention to follow',
    'ClaudeCode supports /clear, /compact, /cost commands for session management',
  ],
  qwencode: [
    'QwenCode works with Qwen models — be explicit about formatting requirements',
    'Use structured output requests (tables, lists, code blocks) for predictable results',
    'Specify file paths relative to project root',
    'QwenCode has tool support — you can request file operations, command execution',
    'For complex tasks, break into numbered steps',
  ],
  hermesagent: [
    'HermesAgent is Nous Research\'s self-improving agent — it learns from interactions',
    'Use --approval-mode for workflow control: "default", "plan", "auto-edit", "yolo"',
    'HermesAgent supports thinking mode — enable it for complex reasoning tasks',
    'Be specific about success criteria so HermesAgent knows when it\'s done',
    'For multi-step tasks, describe the final state clearly',
    'HermesAgent can delegate to sub-agents — mention if parallelism is desired',
  ],
  classic: [
    'Classic mode is a single-turn or limited-turn agent — be self-contained',
    'Include all necessary context in the first message',
    'Specify the exact tools you want used (read_file, run_command, etc.)',
    'For code tasks, specify language, framework, and any constraints upfront',
    'Classic mode shows tool calls — you can review and approve before execution',
    'Use @file to inject the current editor file as context',
  ],
  unknown: [
    'Be specific about what you want to accomplish',
    'Include relevant context (file paths, error messages, expected behavior)',
    'Break complex tasks into smaller steps',
    'State success criteria so the agent knows when it\'s done',
    'Specify any constraints or requirements upfront',
  ],
};

/** Optimized preset templates for common tasks */
const PRESET_TEMPLATES: PromptPreset[] = [
  // Code Generation
  {
    id: 'codegen-function',
    name: 'Generate Function',
    description: 'Create a single function with clear specifications',
    originalPrompt: 'write a function that does X',
    optimizedPrompt: 'Write a [language] function called [functionName] that:\n- Takes [parameters with types]\n- Returns [return type]\n- Handles [edge cases]\n- Follows [style/conventions]\n\nExample usage:\n```[language]\n[example call]\n```',
    framework: 'orchestrator',
    category: 'code_generation',
    tags: ['function', 'code', 'specification'],
    effectivenessScore: 85,
    createdAt: Date.now(),
  },
  {
    id: 'codegen-component',
    name: 'Generate Component',
    description: 'Create a UI component with props and styling',
    originalPrompt: 'create a component for X',
    optimizedPrompt: 'Create a React/TypeScript component called [ComponentName] with:\n\nProps:\n- [propName]: [type] — [description]\n\nFeatures:\n- [feature 1]\n- [feature 2]\n\nStyling:\n- Use [Tailwind/CSS/styled-components]\n- Theme: [colors, spacing]\n\nRequirements:\n- Accessible (ARIA labels)\n- Responsive design\n- Error boundaries where appropriate',
    framework: 'classic',
    category: 'code_generation',
    tags: ['component', 'react', 'ui'],
    effectivenessScore: 90,
    createdAt: Date.now(),
  },
  // Debugging
  {
    id: 'debug-error',
    name: 'Debug Error',
    description: 'Systematic debugging of an error',
    originalPrompt: 'fix this error: [error message]',
    optimizedPrompt: 'I\'m getting this error:\n```\n[full error message + stack trace]\n```\n\nWhen I run: [command/action]\nIn file: [file path]\n\nWhat I\'ve tried:\n1. [attempt 1 and result]\n2. [attempt 2 and result]\n\nExpected behavior: [what should happen]\nActual behavior: [what actually happens]\n\nPlease diagnose the root cause and suggest a fix.',
    framework: 'orchestrator',
    category: 'debugging',
    tags: ['debug', 'error', 'troubleshoot'],
    effectivenessScore: 95,
    createdAt: Date.now(),
  },
  // Analysis
  {
    id: 'analysis-security',
    name: 'Security Analysis',
    description: 'Analyze code for security vulnerabilities',
    originalPrompt: 'check this for vulnerabilities',
    optimizedPrompt: 'Perform a security audit on [file/component/system].\n\nFocus areas:\n- Input validation\n- Authentication/Authorization\n- Data exposure\n- Injection vulnerabilities\n- Dependency risks\n\nFor each finding, provide:\n1. Vulnerability type\n2. Severity (Critical/High/Medium/Low)\n3. Affected code location\n4. Exploitation scenario\n5. Remediation with code example',
    framework: 'orchestrator',
    category: 'analysis',
    tags: ['security', 'audit', 'vulnerability'],
    effectivenessScore: 92,
    createdAt: Date.now(),
  },
  // Refactoring
  {
    id: 'refactor-pattern',
    name: 'Refactor with Pattern',
    description: 'Refactor code to follow a specific pattern',
    originalPrompt: 'refactor this to be better',
    optimizedPrompt: 'Refactor [file/component] to:\n\n1. Apply [specific pattern: SOLID/DRY/KISS/Observer/etc.]\n2. Target improvements:\n   - [specific improvement 1]\n   - [specific improvement 2]\n   - [specific improvement 3]\n\nConstraints:\n- Maintain existing public API\n- Preserve all current behavior\n- Add/update tests for changed behavior\n- Keep changes minimal and reviewable\n\nOutput: Show the refactored code with brief explanations of key changes.',
    framework: 'orchestrator',
    category: 'refactor',
    tags: ['refactor', 'pattern', 'clean'],
    effectivenessScore: 88,
    createdAt: Date.now(),
  },
  // Planning
  {
    id: 'plan-feature',
    name: 'Plan Feature Implementation',
    description: 'Plan a new feature with architecture decisions',
    originalPrompt: 'I want to add X to my app',
    optimizedPrompt: 'I want to implement [feature name] in my [app type] built with [tech stack].\n\nRequirements:\n- [requirement 1]\n- [requirement 2]\n- [requirement 3]\n\nConstraints:\n- [constraint 1: performance, compatibility, etc.]\n- [constraint 2]\n\nCurrent architecture:\n- [relevant existing components/services]\n- [data flow relevant to this feature]\n\nPlease provide:\n1. Implementation plan with phases\n2. Files to create/modify\n3. Key decisions and trade-offs\n4. Risk areas to watch',
    framework: 'orchestrator',
    category: 'planning',
    tags: ['plan', 'architecture', 'feature'],
    effectivenessScore: 93,
    createdAt: Date.now(),
  },
];

// ─── Engine ───────────────────────────────────────────────────────────────────

export class PromptFeedbackEngine {
  private sessions: Map<string, PromptSession> = new Map();

  /**
   * Analyze a prompt and return comprehensive feedback.
   */
  analyzePrompt(
    prompt: string,
    framework: FrameworkType,
    sessionId?: string,
  ): PromptFeedbackResult {
    const category = this.categorizePrompt(prompt);
    const qualityScore = this.scorePromptQuality(prompt, category);
    const feedbackItems = this.generateFeedback(prompt, category, qualityScore);
    const frameworkAdvice = FRAMEWORK_ADVICE[framework] || FRAMEWORK_ADVICE.unknown;
    const presetSuggestions = this.findRelevantPresets(prompt, category, framework);

    const optimizedPrompt = this.generateOptimizedPrompt(prompt, category, feedbackItems);

    const result: PromptFeedbackResult = {
      id: this.generateId(),
      timestamp: Date.now(),
      framework,
      originalPrompt: prompt,
      category,
      qualityScore,
      feedbackItems,
      optimizedPrompt,
      frameworkAdvice: frameworkAdvice.slice(0, 5),  // Top 5 tips
      presetSuggestions,
    };

    // Track in session if provided
    if (sessionId) {
      this.trackPromptInSession(sessionId, framework, prompt, category, qualityScore.overall);
    }

    log.debug('[PromptFeedback] Analyzed prompt:', {
      category,
      overallScore: qualityScore.overall,
      feedbackCount: feedbackItems.length,
    });

    return result;
  }

  /**
   * Categorize a prompt based on intent patterns.
   */
  categorizePrompt(prompt: string): PromptCategory {
    const normalizedPrompt = prompt.trim().toLowerCase();

    for (const [category, patterns] of Object.entries(CATEGORY_PATTERNS)) {
      for (const pattern of patterns) {
        if (pattern.test(normalizedPrompt)) {
          return category as PromptCategory;
        }
      }
    }

    return 'ambiguous';
  }

  /**
   * Score prompt quality across multiple dimensions.
   */
  scorePromptQuality(prompt: string, category: PromptCategory): PromptQualityScore {
    const words = prompt.trim().split(/\s+/);
    const wordCount = words.length;
    const hasCode = /```\w*[\s\S]*?```/.test(prompt);
    const hasFilePaths = /[/\\][\w/\\]+\.\w+/.test(prompt);
    const hasSpecificTerms = /\b(error|bug|issue|function|class|method|API|endpoint)\b/i.test(prompt);
    const hasContext = /\b(because|since|when|if|given|assuming)\b/i.test(prompt);
    const hasExpectedOutcome = /\b(should|expect|want|need|result|output)\b/i.test(prompt);

    // Specificity: How specific are the instructions?
    let specificity = 30;  // Base
    if (wordCount > 10) specificity += 10;
    if (wordCount > 30) specificity += 15;
    if (wordCount > 50) specificity += 10;
    if (hasCode) specificity += 15;
    if (hasFilePaths) specificity += 15;
    if (hasSpecificTerms) specificity += 10;
    specificity = Math.min(100, specificity);

    // Context: Is sufficient context provided?
    let context = 20;  // Base
    if (hasContext) context += 25;
    if (hasFilePaths) context += 20;
    if (hasCode) context += 15;
    if (wordCount > 30) context += 10;
    if (/\b(I have|I'm working on|my project|this codebase)\b/i.test(prompt)) context += 15;
    context = Math.min(100, context);

    // Structure: Is the prompt well-structured?
    let structure = 30;  // Base
    const hasBullets = /[-•*]\s+/m.test(prompt) || /^\d+\./m.test(prompt);
    const hasSections = /\n\n/.test(prompt);
    const hasNumberedSteps = /\d+\.\s/m.test(prompt);
    if (hasBullets) structure += 20;
    if (hasSections) structure += 15;
    if (hasNumberedSteps) structure += 15;
    if (hasCode) structure += 10;
    structure = Math.min(100, structure);

    // Actionable: Are actions clearly defined?
    let actionable = 20;  // Base
    if (hasExpectedOutcome) actionable += 25;
    if (/\b(implement|create|fix|add|remove|change|update|refactor)\b/i.test(prompt)) actionable += 20;
    if (hasSpecificTerms) actionable += 15;
    if (hasFilePaths) actionable += 10;
    if (/\b(use|follow|apply|ensure)\b/i.test(prompt)) actionable += 10;
    actionable = Math.min(100, actionable);

    // Overall weighted average
    const overall = Math.round(
      specificity * 0.3 +
      context * 0.25 +
      structure * 0.2 +
      actionable * 0.25
    );

    return { overall, specificity, context, structure, actionable };
  }

  /**
   * Generate specific feedback items based on prompt analysis.
   */
  generateFeedback(
    prompt: string,
    category: PromptCategory,
    score: PromptQualityScore,
  ): PromptFeedbackItem[] {
    const feedback: PromptFeedbackItem[] = [];

    // Check for known weaknesses
    for (const weakness of PROMPT_WEAKNESSES) {
      if (weakness.pattern.test(prompt)) {
        feedback.push({
          type: 'improvement',
          category: 'clarity',
          message: weakness.issue,
          suggestion: weakness.suggestion,
        });
      }
    }

    // Score-based feedback
    if (score.specificity < 40) {
      feedback.push({
        type: 'improvement',
        category: 'specificity',
        message: 'Prompt lacks specificity — the agent may guess at your intent',
        suggestion: 'Add specific file paths, function names, error messages, or expected behaviors',
      });
    }

    if (score.context < 40) {
      feedback.push({
        type: 'improvement',
        category: 'context',
        message: 'Insufficient context provided',
        suggestion: 'Include: what you tried, what you expected, relevant file paths, and any error messages',
      });
    }

    if (score.structure < 40) {
      feedback.push({
        type: 'info',
        category: 'structure',
        message: 'Unstructured prompt may lead to incomplete responses',
        suggestion: 'Use bullet points, numbered steps, or sections to organize requirements',
      });
    }

    if (score.actionable < 40) {
      feedback.push({
        type: 'improvement',
        category: 'actionability',
        message: 'Actions are not clearly defined',
        suggestion: 'Start with a clear action verb (create, fix, analyze) and specify the expected outcome',
      });
    }

    // Category-specific tips
    if (category === 'debugging') {
      if (!prompt.includes('error') && !prompt.includes('Error')) {
        feedback.push({
          type: 'warning',
          category: 'debugging',
          message: 'No error message included',
          suggestion: 'Always include the full error message and stack trace for accurate diagnosis',
        });
      }
    }

    if (category === 'code_generation') {
      if (!/\b(function|class|component|module|API|endpoint)\b/i.test(prompt)) {
        feedback.push({
          type: 'info',
          category: 'code_generation',
          message: 'Consider specifying the code structure type',
          suggestion: 'Specify if you need a function, class, component, API endpoint, etc.',
        });
      }
    }

    if (category === 'refactor') {
      if (!/\b(follow|use|apply)\s+\w+/i.test(prompt)) {
        feedback.push({
          type: 'info',
          category: 'refactor',
          message: 'No specific pattern/design mentioned',
          suggestion: 'Mention a specific pattern (SOLID, DRY, MVC, Observer) for targeted refactoring',
        });
      }
    }

    // Positive feedback for good prompts
    if (score.overall >= 80) {
      feedback.push({
        type: 'success',
        category: 'overall',
        message: 'Well-structured prompt with good specificity and context',
        suggestion: 'This prompt should produce high-quality results',
      });
    }

    return feedback;
  }

  /**
   * Generate an optimized version of the prompt.
   */
  generateOptimizedPrompt(
    prompt: string,
    category: PromptCategory,
    feedback: PromptFeedbackItem[],
  ): string {
    // If prompt is already good, return with minor improvements
    const hasWeakness = feedback.some(f => f.type === 'improvement' || f.type === 'warning');
    if (!hasWeakness) {
      return prompt;  // Already good
    }

    // Build optimized version based on category
    const template = PRESET_TEMPLATES.find(p => p.category === category);
    if (template) {
      return `// Optimized version based on your prompt:\n\n${template.optimizedPrompt}\n\n// Original prompt:\n// ${prompt}`;
    }

    // Generic optimization
    let optimized = prompt;

    // Add structure hints
    if (!/\n\n/.test(prompt)) {
      optimized = `${optimized}\n\nContext:\n- File/Location: [specify]\n- What I've tried: [list attempts]\n- Expected outcome: [describe]`;
    }

    return optimized;
  }

  /**
   * Find relevant preset templates for the prompt.
   */
  findRelevantPresets(
    prompt: string,
    category: PromptCategory,
    framework: FrameworkType,
  ): PromptPreset[] {
    // Return presets matching category and/or framework
    const relevant = PRESET_TEMPLATES.filter(p =>
      p.category === category ||
      p.framework === framework ||
      p.framework === 'orchestrator'  // Universal presets
    );

    return relevant.slice(0, 3);  // Top 3
  }

  /**
   * Track prompt in session for trend analysis.
   */
  trackPromptInSession(
    sessionId: string,
    framework: FrameworkType,
    prompt: string,
    category: PromptCategory,
    qualityScore: number,
  ): void {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        framework,
        startedAt: Date.now(),
        prompts: [],
        improvementTrend: [],
      };
      this.sessions.set(sessionId, session);
    }

    session.prompts.push({
      prompt,
      category,
      qualityScore,
      feedbackGiven: true,
      userAppliedSuggestion: false,  // Updated when user applies
    });

    session.improvementTrend.push(qualityScore);

    // Keep only last 50 prompts per session
    if (session.prompts.length > 50) {
      session.prompts = session.prompts.slice(-50);
      session.improvementTrend = session.improvementTrend.slice(-50);
    }
  }

  /**
   * Get session improvement trend.
   */
  getSessionTrend(sessionId: string): PromptSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  /**
   * Get all available preset templates.
   */
  getAllPresets(): PromptPreset[] {
    return [...PRESET_TEMPLATES];
  }

  /**
   * Get presets filtered by category or framework.
   */
  getPresets(filter?: { category?: PromptCategory; framework?: FrameworkType }): PromptPreset[] {
    let presets = [...PRESET_TEMPLATES];

    if (filter?.category) {
      presets = presets.filter(p => p.category === filter.category);
    }
    if (filter?.framework) {
      presets = presets.filter(p => p.framework === filter.framework || p.framework === 'orchestrator');
    }

    return presets;
  }

  /**
   * Get framework-specific advice.
   */
  getFrameworkAdvice(framework: FrameworkType): string[] {
    return FRAMEWORK_ADVICE[framework] || FRAMEWORK_ADVICE.unknown;
  }

  /** Generate unique ID */
  private generateId(): string {
    return `pf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  /**
   * Generate a comprehensive prompt optimization guide document.
   * This is the main "insight" output that users can reference.
   */
  generateGuideDocument(framework?: FrameworkType): string {
    const frameworks = framework ? [framework] : (Object.keys(FRAMEWORK_ADVICE) as FrameworkType[]);
    const timestamp = new Date().toISOString();

    const sections: string[] = [
      '# Prompt Optimization Guide',
      '',
      `*Generated: ${timestamp}*`,
      '',
      'This guide helps you write more effective prompts for Vibe\'s AI agents.',
      '',
      '---',
      '',
      '## Table of Contents',
      '',
      '1. [Quick Tips](#quick-tips)',
      '2. [Framework-Specific Guidance](#framework-specific-guidance)',
      '3. [Common Patterns & Presets](#common-patterns--presets)',
      '4. [Quality Checklist](#quality-checklist)',
      '',
      '---',
      '',
      '## Quick Tips',
      '',
      '### Be Specific',
      '- Instead of: "Fix this code"',
      '- Try: "Fix the TypeError on line 42 where we access `user.name` but `user` is undefined"',
      '',
      '### Provide Context',
      '- Include relevant file paths, error messages, and what you\'ve already tried',
      '- Mention the tech stack (e.g., "React 18 with TypeScript", "Go 1.21")',
      '',
      '### Break Down Complex Tasks',
      '- Instead of one large request, split into smaller steps',
      '- Example: "1. Create the API endpoint, 2. Add validation, 3. Write tests"',
      '',
      '### State the Expected Outcome',
      '- Describe what success looks like',
      '- Example: "After this change, the user should be able to upload files up to 10MB"',
      '',
      '---',
      '',
      '## Framework-Specific Guidance',
      '',
    ];

    // Add framework-specific sections
    for (const fw of frameworks) {
      const advice = FRAMEWORK_ADVICE[fw];
      if (!advice) continue;

      const title = fw === 'unknown' ? 'General Advice' : `${fw.charAt(0).toUpperCase() + fw.slice(1)} Framework`;
      sections.push(`### ${title}`);
      sections.push('');

      for (const tip of advice) {
        sections.push(`- ${tip}`);
      }
      sections.push('');
    }

    sections.push('---');
    sections.push('');
    sections.push('## Common Patterns & Presets');
    sections.push('');
    sections.push('Copy these templates and customize for your needs:');
    sections.push('');

    // Add presets organized by category
    const presetsByCategory = new Map<PromptCategory, PromptPreset[]>();
    for (const preset of PRESET_TEMPLATES) {
      if (!presetsByCategory.has(preset.category)) {
        presetsByCategory.set(preset.category, []);
      }
      presetsByCategory.get(preset.category)!.push(preset);
    }

    const categoryLabels: Record<PromptCategory, string> = {
      task_execution: 'Task Execution',
      code_generation: 'Code Generation',
      analysis: 'Analysis',
      refactor: 'Refactoring',
      debugging: 'Debugging',
      research: 'Research',
      planning: 'Planning',
      ambiguous: 'General',
    };

    for (const [category, presets] of presetsByCategory) {
      sections.push(`### ${categoryLabels[category]}`);
      sections.push('');

      for (const preset of presets) {
        sections.push(`#### ${preset.name}`);
        sections.push(`*${preset.framework === 'orchestrator' ? 'Universal' : preset.framework}*`);
        sections.push('');
        sections.push('```');
        sections.push(preset.optimizedPrompt);
        sections.push('```');
        sections.push('');
      }
    }

    sections.push('---');
    sections.push('');
    sections.push('## Quality Checklist');
    sections.push('');
    sections.push('Before sending a prompt, check:');
    sections.push('');
    sections.push('- [ ] **Specific**: Is the request precise and unambiguous?');
    sections.push('- [ ] **Context**: Have I provided relevant background information?');
    sections.push('- [ ] **Structure**: Is the prompt well-organized (steps, examples)?');
    sections.push('- [ ] **Actionable**: Can the agent act on this immediately?');
    sections.push('- [ ] **Scope**: Is the task appropriately sized for one response?');
    sections.push('- [ ] **Examples**: Have I included examples when helpful?');
    sections.push('');
    sections.push('---');
    sections.push('');
    sections.push('## Prompt Quality Scoring');
    sections.push('');
    sections.push('Vibe scores prompts on four dimensions (0-100 each):');
    sections.push('');
    sections.push('| Dimension | What It Measures |');
    sections.push('|-----------|------------------|');
    sections.push('| Specificity | How precise and unambiguous is the request? |');
    sections.push('| Context | Is sufficient background provided? |');
    sections.push('| Structure | Is the prompt well-organized? |');
    sections.push('| Actionability | Can the agent act without guessing? |');
    sections.push('');
    sections.push('Aim for **75+** overall score for best results.');
    sections.push('');
    sections.push('---');
    sections.push('');
    sections.push('*Generated by Vibe Prompt Feedback Engine*');
    sections.push('');

    return sections.join('\n');
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _instance: PromptFeedbackEngine | null = null;

export function getPromptFeedbackEngine(): PromptFeedbackEngine {
  if (!_instance) {
    _instance = new PromptFeedbackEngine();
  }
  return _instance;
}
