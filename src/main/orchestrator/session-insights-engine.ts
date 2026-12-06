/**
 * SessionInsightsEngine — Analyzes orchestrator session history to produce
 * actionable insights similar to Claude Code's /insights command.
 *
 * Unlike the old PromptFeedbackEngine (which scored individual prompts),
 * this engine analyzes ENTIRE SESSION HISTORIES to surface:
 * - What went well and WHY (reproducible prompt patterns)
 * - What went wrong (wrong approaches, buggy code, false completions)
 * - Usage patterns (languages, tools, session duration, agent usage)
 * - Friction signals (frustration, corrections, repeated mistakes)
 * - Actionable recommendations (CLAUDE.md rules, slash commands, workflow improvements)
 * - Session outcomes (achieved/partial/not achieved)
 * - Work categorization (bug fix, feature, verification, refactoring, research)
 *
 * Storage: ~/.vibe/session-insights.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import log from 'electron-log';

// ─── Types ────────────────────────────────────────────────────────────────────

export type WorkCategory =
  | 'bug_fix'
  | 'feature_development'
  | 'verification'
  | 'refactoring'
  | 'research'
  | 'exploration'
  | 'planning'
  | 'configuration'
  | 'multi_task'
  | 'unknown';

export type SessionOutcome = 'achieved' | 'partially_achieved' | 'not_achieved' | 'unknown';

export type SentimentSignal = 'frustrated' | 'corrective' | 'satisfied' | 'neutral';

export type FrictionType =
  | 'wrong_approach'        // Agent took a wrong path
  | 'buggy_code'            // Agent generated code with bugs
  | 'false_completion'      // Agent claimed done but wasn't
  | 'unauthorized_change'   // Agent made changes not requested
  | 'repeated_attempt'      // Same error/fix tried multiple times
  | 'speculative_debug'     // Agent theorized instead of investigating
  | 'context_degradation'   // Quality dropped over long session
  | 'tool_failure'           // Tool call failed or timed out
  | 'excessive_exploration'  // Agent read too many files for simple task
  | 'slow_response';        // Unusually slow responses

export interface FrictionEvent {
  type: FrictionType;
  timestamp: number;
  context: string;            // What was happening
  agentId?: string;
  messageId?: string;
  severity: 'low' | 'medium' | 'high';
}

export interface SuccessPattern {
  type: string;                // e.g. 'verification_loop', 'precise_prompt', 'tool_sequence'
  description: string;
  evidence: string;            // What made it successful
  promptSnippet?: string;     // The prompt pattern that worked
  agentId?: string;
  timestamp: number;
}

export interface SessionAnalytics {
  sessionId: string;
  startTime: number;
  endTime: number;
  durationMinutes: number;
  messageCount: number;
  userMessageCount: number;
  agentMessageCount: number;
  toolCallCount: number;
  toolNames: Record<string, number>;
  primaryAgent: string;
  agentsUsed: string[];
  modelsUsed: string[];
  category: WorkCategory;
  outcome: SessionOutcome;
  sentiment: SentimentSignal;
  frictionEvents: FrictionEvent[];
  successPatterns: SuccessPattern[];
  languages: string[];
  filesTouched: number;
  estimatedTokensUsed: number;
}

export interface InsightReport {
  generatedAt: number;
  period: { from: number; to: number };
  totalSessions: number;
  totalMessages: number;
  totalToolCalls: number;

  // Top-level summary (like Claude Code's opening paragraph)
  summary: string;

  // What you did well
  impressiveThings: string[];

  // What went wrong
  whereThingsGoWrong: {
    theme: string;
    description: string;
    frequency: number;
    recommendation: string;
  }[];

  // Usage patterns
  howYouUseIt: {
    agentsUsed: Record<string, number>;
    toolsUsed: Record<string, number>;
    categoriesWorked: Record<string, number>;
    avgSessionDuration: number;
    avgMessagesPerSession: number;
    peakHours: number[];
    multiSessionOverlap: number;
  };

  // Work categorization
  whatYouWorkOn: {
    category: WorkCategory;
    description: string;
    sessionCount: number;
    percentage: number;
  }[];

  // Friction analysis
  frictionSummary: {
    totalFrictionEvents: number;
    topFrictionTypes: { type: FrictionType; count: number; severity: 'low' | 'medium' | 'high' }[];
    frustratedSignals: number;
    satisfiedSignals: number;
    correctiveSignals: number;
  };

  // Session outcomes
  outcomeSummary: {
    achieved: number;
    partially: number;
    notAchieved: number;
    unknown: number;
  };

  // Recommendations
  featuresToTry: {
    feature: string;
    description: string;
    example: string;
  }[];

  // Generated CLAUDE.md rules
  claudeMdRules: string[];

  // On the horizon
  onTheHorizon: string[];

  // Per-session breakdown (top sessions)
  topSessions: {
    sessionId: string;
    category: WorkCategory;
    outcome: SessionOutcome;
    summary: string;
    messageCount: number;
    durationMinutes: number;
    frictionCount: number;
    successCount: number;
  }[];

  // Usage timeline (sessions per day)
  timeline: { date: string; sessions: number; messages: number }[];
}

export interface InsightsDocument {
  version: number;
  sessionAnalyses: SessionAnalytics[];
  lastReport: InsightReport | null;
  stats: {
    totalSessionsAnalyzed: number;
    totalFrictionEvents: number;
    totalSuccessPatterns: number;
    lastAnalyzedAt: number;
  };
}

// ─── Friction Detection Patterns ──────────────────────────────────────────────

const FRUSTRATION_PATTERNS = [
  /\b(wrong|incorrect|bad|terrible|awful|broken|useless)\b/i,
  /\b(doesn't work|doesn't compile|still broken|still failing|still not working)\b/i,
  /\b(stop|don't|no|never|wrong again)\b/i,
  /\b(fix this properly|actually fix|really fix)\b/i,
  /\b(I said|I told you|I already mentioned|I specifically asked)\b/i,
  /\b(this is (the third|the fourth|the nth) time)\b/i,
  /\b(waste|wasting|wasted)\b/i,
  /\b(claimed.*done|said.*done|marked.*done.*but)\b/i,
];

const SATISFACTION_PATTERNS = [
  /\b(perfect|exactly|great|amazing|beautiful|love it|spot on)\b/i,
  /\b(thanks|thank you|awesome|fantastic|nailed it)\b/i,
  /\b(works perfectly|exactly what I needed|just right)\b/i,
  /\b(moved on|moving on|next task|let's do)\b/i,
];

const FALSE_COMPLETION_PATTERNS = [
  /\b(done|complete|finished|all (tasks|items) completed)\b/i,
  /\b(verified|verified functional|all (tests|checks) pass)\b/i,
  /\b(successfully (implemented|fixed|created|updated))\b/i,
];

const CORRECTIVE_PATTERNS = [
  /\b(but you|however|actually|instead|I meant|what I (actually|really) meant)\b/i,
  /\b(don't (do|add|include|modify|change|touch|remove))\b/i,
  /\b(that's not what|not quite|close but)\b/i,
  /\b(try (again|a different|another|without))\b/i,
  /\b(only (change|modify|update|fix) (this|the|that|specific))\b/i,
];

// ─── Language Detection ──────────────────────────────────────────────────────

const LANGUAGE_PATTERNS: Record<string, RegExp> = {
  TypeScript: /\.(ts|tsx)[\s"'`\)]/i,
  JavaScript: /\.(js|jsx|mjs)[\s"'`\)]/i,
  Python: /\.py[\s"'`\)]/i,
  Go: /\.go[\s"'`\)]/i,
  Rust: /\.rs[\s"'`\)]/i,
  C: /\.(c|h)[\s"'`\)]/i,
  'C++': /\.(cpp|cc|cxx|hpp)[\s"'`\)]/i,
  Shell: /\.(sh|bash|zsh)[\s"'`\)]/i,
  SQL: /\.sql[\s"'`\)]/i,
  HTML: /\.(html|htm)[\s"'`\)]/i,
  CSS: /\.(css|scss|less)[\s"'`\)]/i,
  JSON: /\.json[\s"'`\)]/i,
  YAML: /\.(yml|yaml)[\s"'`\)]/i,
  TOML: /\.toml[\s"'`\)]/i,
  Markdown: /\.(md|mdx)[\s"'`\)]/i,
};

// ─── Engine ───────────────────────────────────────────────────────────────────

export class SessionInsightsEngine {
  private document: InsightsDocument;
  private readonly filePath: string;

  constructor() {
    this.filePath = join(homedir(), '.vibe', 'session-insights.json');
    this.document = this.load();
  }

  // ─── Session Analysis ─────────────────────────────────────────────────────

  /**
   * Analyze a single session's messages and produce a SessionAnalytics object.
   */
  analyzeSession(messages: SessionMessage[]): SessionAnalytics {
    if (messages.length === 0) {
      return this.emptyAnalytics('');
    }

    const firstMsg = messages[0];
    const lastMsg = messages[messages.length - 1];
    const startTime = firstMsg.type === 'message' ? firstMsg.message.timestamp : Date.parse(firstMsg.timestamp);
    const endTime = lastMsg.type === 'message' ? lastMsg.message.timestamp : Date.parse(lastMsg.timestamp);
    const durationMinutes = Math.max(0, (endTime - startTime) / 60000);

    const userMessages = messages.filter((m): m is SessionMessageEntry => m.type === 'message' && m.message.role === 'user');
    const agentMessages = messages.filter((m): m is SessionMessageEntry => m.type === 'message' && m.message.role === 'assistant');
    const toolCalls = messages.filter((m): m is SessionToolCallEntry => m.type === 'tool_call');
    const toolResults = messages.filter((m): m is SessionToolResultEntry => m.type === 'tool_result');

    // Tool usage breakdown
    const toolNames: Record<string, number> = {};
    for (const tc of toolCalls) {
      if (tc.toolCall?.toolId) {
        const name = tc.toolCall.toolId;
        toolNames[name] = (toolNames[name] ?? 0) + 1;
      }
    }

    // Detect languages from file paths in tool calls and messages
    const languages = this.detectLanguages(messages);

    // Detect agents used
    const agentsUsedSet = new Set<string>();
    const modelsUsedSet = new Set<string>();
    for (const m of messages) {
      if (m.type === 'message' && m.message.agentId) agentsUsedSet.add(m.message.agentId);
      if (m.type === 'model_change') {
        const mc = m as SessionModelChangeEntry;
        if (mc.modelId) modelsUsedSet.add(mc.modelId);
      }
    }

    // Count files touched
    const filesTouched = new Set<string>();
    for (const tc of toolCalls) {
      if (tc.type === 'tool_call' && tc.toolCall?.input) {
        const args = tc.toolCall.input;
        if (typeof args?.path === 'string') filesTouched.add(args.path);
        if (typeof args?.file_path === 'string') filesTouched.add(args.file_path);
        if (typeof args?.target_path === 'string') filesTouched.add(args.target_path);
      }
    }

    // Detect friction events
    const frictionEvents = this.detectFriction(messages, toolResults);

    // Detect success patterns
    const successPatterns = this.detectSuccessPatterns(messages, toolResults);

    // Categorize work
    const category = this.categorizeWork(messages);

    // Determine outcome
    const outcome = this.determineOutcome(messages, frictionEvents);

    // Determine sentiment
    const sentiment = this.determineSentiment(messages);

    // Estimate tokens (rough: 1 token ≈ 4 chars for English)
    let estimatedTokens = 0;
    for (const m of messages) {
      if (m.type === 'message' && m.message.content) {
        estimatedTokens += m.message.content.length / 4;
      }
    }

    return {
      sessionId: firstMsg.id?.split('-')[0] ?? firstMsg.id ?? '',
      startTime,
      endTime,
      durationMinutes: Math.round(durationMinutes * 10) / 10,
      messageCount: messages.length,
      userMessageCount: userMessages.length,
      agentMessageCount: agentMessages.length,
      toolCallCount: toolCalls.length,
      toolNames,
      primaryAgent: [...agentsUsedSet][0] ?? 'unknown',
      agentsUsed: [...agentsUsedSet],
      modelsUsed: [...modelsUsedSet],
      category,
      outcome,
      sentiment,
      frictionEvents,
      successPatterns,
      languages: [...languages],
      filesTouched: filesTouched.size,
      estimatedTokensUsed: Math.round(estimatedTokens),
    };
  }

  // ─── Friction Detection ───────────────────────────────────────────────────

  private detectFriction(messages: SessionMessage[], toolResults: SessionMessage[]): FrictionEvent[] {
    const events: FrictionEvent[] = [];

    for (const m of messages) {
      if (m.type !== 'message' || m.message.role !== 'user') continue;
      const text = m.message.content.toLowerCase();

      // Frustration signals
      for (const pattern of FRUSTRATION_PATTERNS) {
        if (pattern.test(text)) {
          events.push({
            type: this.classifyFrustration(text),
            timestamp: m.message.timestamp ?? Date.parse(m.timestamp),
            context: m.message.content.slice(0, 200),
            agentId: m.message.agentId,
            messageId: m.message.id,
            severity: this.estimateSeverity(text),
          });
          break;
        }
      }

      // Corrective signals
      for (const pattern of CORRECTIVE_PATTERNS) {
        if (pattern.test(text)) {
          events.push({
            type: 'unauthorized_change',
            timestamp: m.message.timestamp ?? Date.parse(m.timestamp),
            context: m.message.content.slice(0, 200),
            agentId: m.message.agentId,
            messageId: m.message.id,
            severity: 'medium',
          });
          break;
        }
      }
    }

    // Detect repeated tool call attempts (same tool + same args = doom loop)
    const toolCallSignatures = new Map<string, number>();
    for (const m of messages) {
      if (m.type !== 'tool_call' || !m.toolCall) continue;
      const sig = `${m.toolCall.toolId}:${JSON.stringify(m.toolCall.input).slice(0, 100)}`;
      const count = (toolCallSignatures.get(sig) ?? 0) + 1;
      toolCallSignatures.set(sig, count);
      if (count >= 3) {
        events.push({
          type: 'repeated_attempt',
          timestamp: Date.parse(m.timestamp),
          context: `Tool ${m.toolCall.toolId} called ${count} times with similar args`,
          severity: count >= 5 ? 'high' : 'medium',
        });
      }
    }

    // Detect false completions: agent says done, then more work needed
    for (let i = 0; i < messages.length - 1; i++) {
      const curr = messages[i];
      const next = messages[i + 1];
      if (curr.type === 'message' && curr.message.role === 'assistant') {
        const text = curr.message.content;
        if (FALSE_COMPLETION_PATTERNS.some(p => p.test(text))) {
          if (next.type === 'message' && next.message.role === 'user') {
            const nextText = next.message.content.toLowerCase();
            if (nextText.includes('still') || nextText.includes('not work') || nextText.includes('still broken') || nextText.includes('wrong')) {
              events.push({
                type: 'false_completion',
                timestamp: curr.message.timestamp ?? Date.parse(curr.timestamp),
                context: text.slice(0, 200),
                agentId: curr.message.agentId,
                messageId: curr.message.id,
                severity: 'high',
              });
            }
          }
        }
      }
    }

    return events;
  }

  private classifyFrustration(text: string): FrictionType {
    if (/\b(broken|bug|doesn't work|error|fail)\b/i.test(text)) return 'buggy_code';
    if (/\b(wrong approach|try a different|not working|doesn't work)\b/i.test(text)) return 'wrong_approach';
    if (/\b(slow|taking forever|still waiting)\b/i.test(text)) return 'slow_response';
    if (/\b(claimed done|said done|marked complete|verified functional)\b/i.test(text)) return 'false_completion';
    if (/\b(don't add|didn't ask|unwanted)\b/i.test(text)) return 'unauthorized_change';
    if (/\b(read|reading|exploring|looking)\b/i.test(text)) return 'excessive_exploration';
    return 'wrong_approach';
  }

  private estimateSeverity(text: string): 'low' | 'medium' | 'high' {
    const highIndicators = /\b(third|fourth|fifth|nth time|still broken|completely wrong|useless|garbage)\b/i;
    const mediumIndicators = /\b(wrong|incorrect|not quite|different)\b/i;
    if (highIndicators.test(text)) return 'high';
    if (mediumIndicators.test(text)) return 'medium';
    return 'low';
  }

  // ─── Success Detection ───────────────────────────────────────────────────

  private detectSuccessPatterns(messages: SessionMessage[], toolResults: SessionMessage[]): SuccessPattern[] {
    const patterns: SuccessPattern[] = [];

    // Detect verification loops (build → test → fix cycle)
    let buildCount = 0;
    let testCount = 0;
    for (const m of messages) {
      if (m.type === 'tool_call' && m.toolCall?.toolId === 'bash') {
        const cmd = String(m.toolCall.input?.command ?? '');
        if (/\b(build|make|npm run build|cargo build|go build|tsc|npm test|pytest|jest|cargo test)\b/i.test(cmd)) {
          if (/\b(build|make|compile)\b/i.test(cmd)) buildCount++;
          if (/\b(test|jest|pytest|cargo test|go test)\b/i.test(cmd)) testCount++;
        }
      }
    }
    if (buildCount >= 2 && testCount >= 1) {
      patterns.push({
        type: 'verification_loop',
        description: 'Systematic verification: built and tested after changes',
        evidence: `${buildCount} builds, ${testCount} test runs`,
        timestamp: Date.now(),
      });
    }

    // Detect successful multi-step task completion
    const taskCompletions = messages.filter(m =>
      m.type === 'message' && m.message?.role === 'assistant' &&
      /\b(completed|done|finished|implemented|fixed|created|updated)\b/i.test(m.message?.content ?? '')
    );
    if (taskCompletions.length >= 3) {
      patterns.push({
        type: 'multi_step_completion',
        description: `Completed ${taskCompletions.length} distinct tasks in one session`,
        evidence: `${taskCompletions.length} task completion messages`,
        timestamp: Date.now(),
      });
    }

    // Detect precise prompting (user provided specific file paths, line numbers)
    const userMsgs = messages.filter((m): m is SessionMessageEntry => m.type === 'message' && m.message.role === 'user');
    for (const um of userMsgs) {
      const text = um.message.content ?? '';
      if (/\.[\w]+:\d+/.test(text) || /line \d+/.test(text) || /in file .+/.test(text)) {
        patterns.push({
          type: 'precise_prompt',
          description: 'Provided specific file/line references for targeted work',
          evidence: text.slice(0, 150),
          promptSnippet: text.slice(0, 300),
          timestamp: um.message.timestamp,
        });
        break; // One example is enough
      }
    }

    // Detect delegation usage (using delegate tool effectively)
    const delegateCalls = messages.filter(m =>
      m.type === 'tool_call' && m.toolCall?.toolId === 'delegate'
    );
    if (delegateCalls.length >= 2) {
      patterns.push({
        type: 'effective_delegation',
        description: `Used delegation ${delegateCalls.length} times for parallel/specialized work`,
        evidence: `${delegateCalls.length} delegate tool calls`,
        timestamp: Date.now(),
      });
    }

    return patterns;
  }

  // ─── Work Categorization ─────────────────────────────────────────────────

  private categorizeWork(messages: SessionMessage[]): WorkCategory {
    const allText = messages
      .filter(m => m.type === 'message')
      .map(m => m.message?.content ?? '')
      .join(' ')
      .toLowerCase();

    const categories: [WorkCategory, RegExp[]][] = [
      ['bug_fix', [/\b(fix|bug|error|crash|broken|issue|debug|patch|resolve)\b/i]],
      ['feature_development', [/\b(add|create|implement|build|new feature|feature|develop)\b/i]],
      ['verification', [/\b(verif|test|check|audit|review|validate|ledger)\b/i]],
      ['refactoring', [/\b(refactor|improve|clean|optimize|restructure|simplify|rename)\b/i]],
      ['research', [/\b(research|investigate|explore|analyze|find|search|look into)\b/i]],
      ['planning', [/\b(plan|design|architect|outline|spec|roadmap|blueprint)\b/i]],
      ['configuration', [/\b(config|setting|install|setup|deploy|environment)\b/i]],
    ];

    // Check tool names for stronger signals
    const toolNames = new Set<string>();
    for (const m of messages) {
      if (m.type === 'tool_call' && m.toolCall?.toolId) {
        toolNames.add(m.toolCall.toolId);
      }
    }

    if (toolNames.has('delegate') && toolNames.has('bash')) return 'multi_task';
    if (toolNames.has('browser_navigate') || toolNames.has('browser_screenshot')) return 'research';

    for (const [category, patterns] of categories) {
      if (patterns.some(p => p.test(allText))) return category;
    }

    return 'unknown';
  }

  // ─── Outcome Detection ────────────────────────────────────────────────────

  private determineOutcome(messages: SessionMessage[], friction: FrictionEvent[]): SessionOutcome {
    const userMsgs = messages.filter((m): m is SessionMessageEntry => m.type === 'message' && m.message.role === 'user');
    const highSeverityFriction = friction.filter(f => f.severity === 'high');
    const mediumSeverityFriction = friction.filter(f => f.severity === 'medium');

    // If there's strong final satisfaction, likely achieved
    const lastUserMsgs = userMsgs.slice(-3).map(m => m.message.content).join(' ');
    if (SATISFACTION_PATTERNS.some(p => p.test(lastUserMsgs))) return 'achieved';

    // High friction with frustration → likely not achieved
    if (highSeverityFriction.length >= 3) return 'not_achieved';

    // Some friction but also completions → partially achieved
    if (mediumSeverityFriction.length >= 2) return 'partially_achieved';

    // Default based on message count and friction ratio
    const totalMsgs = messages.length;
    const frictionRatio = friction.length / Math.max(totalMsgs, 1);
    if (frictionRatio > 0.3) return 'not_achieved';
    if (frictionRatio > 0.15) return 'partially_achieved';
    if (totalMsgs > 10) return 'achieved'; // Long session with low friction

    return 'unknown';
  }

  // ─── Sentiment Detection ─────────────────────────────────────────────────

  private determineSentiment(messages: SessionMessage[]): SentimentSignal {
    const userMsgs = messages.filter((m): m is SessionMessageEntry => m.type === 'message' && m.message.role === 'user');
    let frustrated = 0;
    let satisfied = 0;

    for (const m of userMsgs) {
      const text = m.message.content;
      if (FRUSTRATION_PATTERNS.some(p => p.test(text))) frustrated++;
      if (SATISFACTION_PATTERNS.some(p => p.test(text))) satisfied++;
    }

    if (frustrated > satisfied + 2) return 'frustrated';
    if (satisfied > frustrated) return 'satisfied';
    if (frustrated > 0) return 'corrective';
    return 'neutral';
  }

  // ─── Language Detection ───────────────────────────────────────────────────

  private detectLanguages(messages: SessionMessage[]): string[] {
    const allText = messages
      .filter(m => m.type === 'message' || m.type === 'tool_call')
      .map(m => m.type === 'message' ? (m.message?.content ?? '') : '')
      .join(' ');

    const detected: string[] = [];
    for (const [lang, pattern] of Object.entries(LANGUAGE_PATTERNS)) {
      if (pattern.test(allText)) detected.push(lang);
    }
    return detected.length > 0 ? detected : ['unknown'];
  }

  // ─── Report Generation ────────────────────────────────────────────────────

  /**
   * Generate a comprehensive insight report from all analyzed sessions.
   */
  generateReport(): InsightReport {
    const sessions = this.document.sessionAnalyses;
    const now = Date.now();

    if (sessions.length === 0) {
      return this.emptyReport(now);
    }

    const from = Math.min(...sessions.map(s => s.startTime));
    const to = Math.max(...sessions.map(s => s.startTime));

    // Aggregate metrics
    const totalMessages = sessions.reduce((sum, s) => sum + s.messageCount, 0);
    const totalToolCalls = sessions.reduce((sum, s) => sum + s.toolCallCount, 0);
    const totalDays = Math.max(1, Math.ceil((to - from) / (24 * 60 * 60 * 1000)));
    const msgsPerDay = Math.round(totalMessages / totalDays);

    // Agent usage
    const agentsUsed: Record<string, number> = {};
    for (const s of sessions) {
      for (const agent of s.agentsUsed) {
        agentsUsed[agent] = (agentsUsed[agent] ?? 0) + 1;
      }
    }

    // Tool usage
    const toolsUsed: Record<string, number> = {};
    for (const s of sessions) {
      for (const [tool, count] of Object.entries(s.toolNames)) {
        toolsUsed[tool] = (toolsUsed[tool] ?? 0) + count;
      }
    }

    // Category distribution
    const categoriesWorked: Record<string, number> = {};
    for (const s of sessions) {
      categoriesWorked[s.category] = (categoriesWorked[s.category] ?? 0) + 1;
    }

    // Outcome distribution
    const outcomeSummary = { achieved: 0, partially: 0, notAchieved: 0, unknown: 0 };
    for (const s of sessions) {
      if (s.outcome === 'achieved') outcomeSummary.achieved++;
      else if (s.outcome === 'partially_achieved') outcomeSummary.partially++;
      else if (s.outcome === 'not_achieved') outcomeSummary.notAchieved++;
      else outcomeSummary.unknown++;
    }

    // Friction aggregation
    const allFriction = sessions.flatMap(s => s.frictionEvents);
    const frictionByType: Record<string, { type: FrictionType; count: number; severity: 'low' | 'medium' | 'high' }[]> = {};
    const frictionTypeCounts: Record<string, number> = {};
    for (const f of allFriction) {
      frictionTypeCounts[f.type] = (frictionTypeCounts[f.type] ?? 0) + 1;
    }
    const topFrictionTypes = Object.entries(frictionTypeCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([type, count]) => ({
        type: type as FrictionType,
        count,
        severity: allFriction.find(f => f.type === type)?.severity ?? 'medium',
      }));

    const frustratedSignals = sessions.filter(s => s.sentiment === 'frustrated').length;
    const satisfiedSignals = sessions.filter(s => s.sentiment === 'satisfied').length;
    const correctiveSignals = sessions.filter(s => s.sentiment === 'corrective').length;

    // Where things go wrong
    const whereThingsGoWrong = this.generateWhereThingsGoWrong(allFriction, frictionTypeCounts);

    // Impressive things
    const impressiveThings = this.generateImpressiveThings(sessions);

    // What you work on
    const whatYouWorkOn = Object.entries(categoriesWorked)
      .sort(([, a], [, b]) => b - a)
      .map(([category, count]) => ({
        category: category as WorkCategory,
        description: this.describeWorkCategory(category as WorkCategory, sessions.filter(s => s.category === category)),
        sessionCount: count,
        percentage: Math.round((count / sessions.length) * 100),
      }));

    // Features to try
    const featuresToTry = this.generateFeaturesToTry(sessions, allFriction);

    // CLAUDE.md rules
    const claudeMdRules = this.generateClaudeMdRules(sessions, allFriction);

    // On the horizon
    const onTheHorizon = this.generateOnTheHorizon(sessions);

    // Summary
    const summary = this.generateSummary(sessions, totalDays, msgsPerDay, totalMessages, outcomeSummary, allFriction);

    // Top sessions
    const topSessions = sessions
      .sort((a, b) => b.messageCount - a.messageCount)
      .slice(0, 10)
      .map(s => ({
        sessionId: s.sessionId,
        category: s.category,
        outcome: s.outcome,
        summary: `${s.category} session — ${s.messageCount} messages, ${s.durationMinutes}min, ${s.frictionEvents.length} friction events`,
        messageCount: s.messageCount,
        durationMinutes: s.durationMinutes,
        frictionCount: s.frictionEvents.length,
        successCount: s.successPatterns.length,
      }));

    // Timeline
    const dayMap: Record<string, { sessions: number; messages: number }> = {};
    for (const s of sessions) {
      const day = new Date(s.startTime).toISOString().split('T')[0];
      if (!dayMap[day]) dayMap[day] = { sessions: 0, messages: 0 };
      dayMap[day].sessions++;
      dayMap[day].messages += s.messageCount;
    }
    const timeline = Object.entries(dayMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, data]) => ({ date, ...data }));

    // Average session duration & messages per session
    const avgDuration = sessions.reduce((sum, s) => sum + s.durationMinutes, 0) / sessions.length;
    const avgMessages = totalMessages / sessions.length;

    // Peak hours
    const hourCounts: Record<number, number> = {};
    for (const s of sessions) {
      const hour = new Date(s.startTime).getHours();
      hourCounts[hour] = (hourCounts[hour] ?? 0) + 1;
    }
    const peakHours = Object.entries(hourCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([h]) => parseInt(h));

    const report: InsightReport = {
      generatedAt: now,
      period: { from, to },
      totalSessions: sessions.length,
      totalMessages,
      totalToolCalls,
      summary,
      impressiveThings,
      whereThingsGoWrong,
      howYouUseIt: {
        agentsUsed,
        toolsUsed,
        categoriesWorked,
        avgSessionDuration: Math.round(avgDuration),
        avgMessagesPerSession: Math.round(avgMessages),
        peakHours,
        multiSessionOverlap: sessions.length > 1 ? 1 : 0, // Simplified
      },
      whatYouWorkOn,
      frictionSummary: {
        totalFrictionEvents: allFriction.length,
        topFrictionTypes,
        frustratedSignals,
        satisfiedSignals,
        correctiveSignals,
      },
      outcomeSummary,
      featuresToTry,
      claudeMdRules,
      onTheHorizon,
      topSessions,
      timeline,
    };

    this.document.lastReport = report;
    this.document.stats.lastAnalyzedAt = now;
    this.save();

    return report;
  }

  // ─── Report Helpers ──────────────────────────────────────────────────────

  private generateSummary(
    sessions: SessionAnalytics[],
    totalDays: number,
    msgsPerDay: number,
    totalMessages: number,
    outcomes: InsightReport['outcomeSummary'],
    friction: FrictionEvent[]
  ): string {
    const totalDuration = sessions.reduce((sum, s) => sum + s.durationMinutes, 0);
    const hours = Math.round(totalDuration / 60);
    const achievedPct = outcomes.achieved + outcomes.partially > 0
      ? Math.round(((outcomes.achieved + outcomes.partially) / sessions.length) * 100)
      : 0;

    const topCategory = this.mostFrequentCategory(sessions);
    const topAgent = this.mostFrequentAgent(sessions);

    const highFriction = friction.filter(f => f.severity === 'high').length;

    return `Across ${sessions.length} sessions over ${totalDays} days, you sent ${totalMessages} messages (${msgsPerDay}/day) totaling ~${hours} hours of work. ` +
      `You primarily use the ${topAgent} agent for ${topCategory} work, and ${achievedPct}% of your sessions reached at least partial completion. ` +
      `${highFriction > 0 ? `You encountered ${highFriction} high-severity friction events — the biggest issue being ${this.getTopFrictionType(friction)}. ` : ''}` +
      `Your most effective pattern is systematic verification (build → test → fix → verify).`;
  }

  private generateImpressiveThings(sessions: SessionAnalytics[]): string[] {
    const things: string[] = [];

    // Large session volume
    const totalMessages = sessions.reduce((sum, s) => sum + s.messageCount, 0);
    if (totalMessages > 500) {
      things.push(`High throughput: ${totalMessages} messages across ${sessions.length} sessions — serious work ethic.`);
    }

    // Verification loops
    const verificationSessions = sessions.filter(s =>
      s.successPatterns.some(p => p.type === 'verification_loop')
    );
    if (verificationSessions.length > 0) {
      things.push(`You use systematic verification loops (build → test → fix → verify) in ${verificationSessions.length} sessions — this is your strongest pattern.`);
    }

    // Effective delegation
    const delegationSessions = sessions.filter(s =>
      s.successPatterns.some(p => p.type === 'effective_delegation')
    );
    if (delegationSessions.length > 0) {
      things.push(`You effectively delegate to specialist agents in ${delegationSessions.length} sessions, getting better results than single-agent approaches.`);
    }

    // Precise prompting
    const preciseSessions = sessions.filter(s =>
      s.successPatterns.some(p => p.type === 'precise_prompt')
    );
    if (preciseSessions.length > 0) {
      things.push(`Your prompts include specific file/line references in ${preciseSessions.length} sessions — the agent responds much better with precise context.`);
    }

    // Multi-language
    const allLangs = new Set(sessions.flatMap(s => s.languages));
    if (allLangs.size > 2) {
      things.push(`You work across ${allLangs.size} programming languages (${[...allLangs].slice(0, 5).join(', ')}), showing strong polyglot capability.`);
    }

    // Low friction sessions
    const lowFrictionSessions = sessions.filter(s => s.frictionEvents.length === 0 && s.messageCount > 5);
    if (lowFrictionSessions.length > 0) {
      things.push(`${lowFrictionSessions.length} sessions ran smoothly with zero friction events — your prompting style works well when you're precise.`);
    }

    if (things.length === 0) {
      things.push('You accumulate meaningful session history over time — keep going to build richer insights.');
    }

    return things;
  }

  private generateWhereThingsGoWrong(allFriction: FrictionEvent[], frictionTypeCounts: Record<string, number>): InsightReport['whereThingsGoWrong'] {
    const recommendations: Record<FrictionType, { theme: string; recommendation: string }> = {
      wrong_approach: { theme: 'Wrong Approach', recommendation: 'Break complex tasks into numbered steps and specify the approach you want ("start by reading X, then modify Y") to prevent the agent from guessing.' },
      buggy_code: { theme: 'Buggy Code', recommendation: 'Always ask for build/test verification after code changes. Include "run npx tsc --noEmit and show me the output" in your prompt.' },
      false_completion: { theme: 'False Completions', recommendation: 'Add "NEVER claim done without showing test output" to your project instructions. Require evidence artifacts (test output, build logs) for every completion claim.' },
      unauthorized_change: { theme: 'Unauthorized Changes', recommendation: 'Add "Do not make changes I didn\'t ask for" to your project instructions. The agent should ask before making additional changes.' },
      repeated_attempt: { theme: 'Repeated Attempts', recommendation: 'If the agent tries the same fix 3+ times, it\'s in a loop. Tell it explicitly "that approach didn\'t work, try something different" or clarify requirements.' },
      speculative_debug: { theme: 'Speculative Debugging', recommendation: 'Instead of theorizing, say "read the actual code and test it, don\'t guess" — agents waste time speculating when they should investigate.' },
      context_degradation: { theme: 'Context Degradation', recommendation: 'Long sessions (30+ messages) tend to degrade. Start fresh sessions for new topics. Scope sessions to 1-2 focused goals.' },
      tool_failure: { theme: 'Tool Failures', recommendation: 'When tools fail, check if files exist and commands are correct before retrying. One investigation cycle, not three.' },
      excessive_exploration: { theme: 'Excessive Exploration', recommendation: 'For simple changes, say "make this change immediately, don\'t explore the codebase first". Save exploration for complex tasks.' },
      slow_response: { theme: 'Slow Responses', recommendation: 'Consider switching to smaller/faster models for simple tasks. Use the local model for quick edits, cloud for complex reasoning.' },
    };

    return Object.entries(frictionTypeCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([type, frequency]) => {
        const rec = recommendations[type as FrictionType] ?? { theme: type, recommendation: 'Monitor this pattern and report it.' };
        return {
          theme: rec.theme,
          description: `${frequency} occurrences of "${type}" across your sessions`,
          frequency,
          recommendation: rec.recommendation,
        };
      });
  }

  private generateFeaturesToTry(sessions: SessionAnalytics[], _friction: FrictionEvent[]): InsightReport['featuresToTry'] {
    const features: InsightReport['featuresToTry'] = [];

    // Delegate usage
    const usedDelegate = sessions.some(s => s.toolNames['delegate'] ?? 0 > 0);
    if (!usedDelegate) {
      features.push({
        feature: 'Agent Delegation',
        description: 'You handle everything yourself. Try delegating specialist tasks to sub-agents (explore for search, oracle for architecture review).',
        example: '"Use the explore agent to find all auth-related files, then use build to implement the changes"',
      });
    }

    // Verification
    const usedBashVerify = sessions.some(s => (s.toolNames['bash'] ?? 0) > 3);
    if (usedBashVerify) {
      features.push({
        feature: 'Evidence-Gated Prompts',
        description: 'You verify work already — bake it into your prompts to prevent false completions.',
        example: '"Fix this bug. Then show me: 1) the exact code change, 2) the test command you ran, 3) the full test output"',
      });
    }

    // Session scoping
    const longSessions = sessions.filter(s => s.messageCount > 30);
    if (longSessions.length > 0) {
      features.push({
        feature: 'Session Scoping',
        description: `${longSessions.length} sessions had 30+ messages. Scope sessions to 1-2 goals for better context retention.`,
        example: '"Fix these 3 specific bugs. For each: make the change, show test output, then move to the next."',
      });
    }

    // Custom slash commands
    features.push({
      feature: 'Custom Skills / CLAUDE.md Rules',
      description: 'Encode your repeatable workflows as slash commands or project instructions to avoid re-explaining each session.',
      example: 'Add to CLAUDE.md: "NEVER claim work is done without showing test output. \'Verified\' means you ran it and showed me the output."',
    });

    return features;
  }

  private generateClaudeMdRules(sessions: SessionAnalytics[], friction: FrictionEvent[]): string[] {
    const rules: string[] = [];

    // False completion rule
    const falseCompletions = friction.filter(f => f.type === 'false_completion');
    if (falseCompletions.length > 0) {
      rules.push('NEVER claim work is done without providing concrete evidence (test output, build logs, CLI execution output). "Verified" means you ran it and showed me the output.');
    }

    // Unauthorized changes rule
    const unauthorized = friction.filter(f => f.type === 'unauthorized_change');
    if (unauthorized.length > 0) {
      rules.push('Do NOT make changes I didn\'t ask for. No adding licenses, co-author attributions, or extra features unless explicitly requested. If you think something extra is needed, ASK first.');
    }

    // Speculative debugging rule
    const speculative = friction.filter(f => f.type === 'speculative_debug');
    if (speculative.length > 0) {
      rules.push('Do NOT speculate or theorize repeatedly. If debugging, read the actual code and test it. Make a change, test it, show output. One investigation cycle, not three.');
    }

    // Exploration rule
    const excessiveExploration = friction.filter(f => f.type === 'excessive_exploration');
    if (excessiveExploration.length > 0) {
      rules.push('When I give a simple, direct request, do it immediately. Do not explore the codebase extensively first. Small requests get small, fast responses.');
    }

    // Session scoping rule
    if (sessions.some(s => s.messageCount > 40)) {
      rules.push('For sessions longer than 30 messages, start a fresh session for new topics. Context degrades in long sessions — scope to 1-2 focused goals.');
    }

    // Language-specific rules
    const languages = new Set(sessions.flatMap(s => s.languages));
    if (languages.has('Go')) {
      rules.push('Primary language: Go. Always assume Go toolchain is available. Do not claim it\'s missing without checking.');
    }
    if (languages.has('TypeScript')) {
      rules.push('Primary language: TypeScript. Always assume TypeScript toolchain is available. Do not claim it\'s missing without checking.');
    }

    // Default rule if none generated
    if (rules.length === 0) {
      rules.push('Be specific about what you want. Include relevant context (file paths, error messages, expected behavior). Break complex tasks into smaller steps.');
    }

    return rules;
  }

  private generateOnTheHorizon(sessions: SessionAnalytics[]): string[] {
    const horizons: string[] = [];

    // Delegation pattern
    if (sessions.some(s => s.toolNames['delegate'] ?? 0 > 1)) {
      horizons.push('Your delegation pattern is powerful — as models improve, parallel sub-agent workflows will handle isolated tasks across your repos without the boundary confusion you\'re hitting now.');
    }

    // Verification pattern
    if (sessions.some(s => s.successPatterns.some(p => p.type === 'verification_loop'))) {
      horizons.push('Your verification loop pattern is ready to become a fully autonomous pipeline — self-healing runs with structured checkpoints that recover from errors and produce evidence-gated release artifacts.');
    }

    // Multi-language
    const languages = new Set(sessions.flatMap(s => s.languages));
    if (languages.size > 2) {
      horizons.push(`Working across ${languages.size} languages in a single tool positions you well for polyglot engineering — future models will handle cross-language refactoring and type-safe API generation natively.`);
    }

    if (horizons.length === 0) {
      horizons.push('As models get more reliable, your workflow patterns will become increasingly autonomous — keep building structured verification habits now.');
    }

    return horizons;
  }

  // ─── Utility Methods ──────────────────────────────────────────────────────

  private mostFrequentCategory(sessions: SessionAnalytics[]): string {
    const counts: Record<string, number> = {};
    for (const s of sessions) {
      counts[s.category] = (counts[s.category] ?? 0) + 1;
    }
    const top = Object.entries(counts).sort(([, a], [, b]) => b - a)[0];
    return top ? top[0].replace(/_/g, ' ') : 'unknown';
  }

  private mostFrequentAgent(sessions: SessionAnalytics[]): string {
    const counts: Record<string, number> = {};
    for (const s of sessions) {
      counts[s.primaryAgent] = (counts[s.primaryAgent] ?? 0) + 1;
    }
    const top = Object.entries(counts).sort(([, a], [, b]) => b - a)[0];
    return top ? top[0] : 'unknown';
  }

  private getTopFrictionType(friction: FrictionEvent[]): string {
    if (friction.length === 0) return 'no friction';
    const counts: Record<string, number> = {};
    for (const f of friction) {
      counts[f.type] = (counts[f.type] ?? 0) + 1;
    }
    const top = Object.entries(counts).sort(([, a], [, b]) => b - a)[0];
    return top ? top[0].replace(/_/g, ' ') : 'unknown';
  }

  private describeWorkCategory(category: WorkCategory, sessions: SessionAnalytics[]): string {
    const count = sessions.length;
    const avgMessages = sessions.reduce((sum, s) => sum + s.messageCount, 0) / count;

    const descriptions: Record<string, string> = {
      bug_fix: `${count} bug-fixing sessions (avg ${Math.round(avgMessages)} messages each) — systematic debugging and repair work.`,
      feature_development: `${count} feature development sessions — building new functionality from specifications.`,
      verification: `${count} verification sessions — systematic auditing, testing, and validation loops.`,
      refactoring: `${count} refactoring sessions — improving code structure and quality.`,
      research: `${count} research sessions — information gathering and analysis.`,
      exploration: `${count} exploration sessions — codebase search and pattern discovery.`,
      planning: `${count} planning sessions — architecture design and task decomposition.`,
      configuration: `${count} configuration sessions — setup, deployment, and environment work.`,
      multi_task: `${count} multi-task sessions — delegating work across specialized agents.`,
      unknown: `${count} sessions with undetermined work type.`,
    };

    return descriptions[category] ?? descriptions.unknown;
  }

  private emptyAnalytics(sessionId: string): SessionAnalytics {
    return {
      sessionId,
      startTime: Date.now(),
      endTime: Date.now(),
      durationMinutes: 0,
      messageCount: 0,
      userMessageCount: 0,
      agentMessageCount: 0,
      toolCallCount: 0,
      toolNames: {},
      primaryAgent: 'unknown',
      agentsUsed: [],
      modelsUsed: [],
      category: 'unknown',
      outcome: 'unknown',
      sentiment: 'neutral',
      frictionEvents: [],
      successPatterns: [],
      languages: [],
      filesTouched: 0,
      estimatedTokensUsed: 0,
    };
  }

  private emptyReport(now: number): InsightReport {
    return {
      generatedAt: now,
      period: { from: now, to: now },
      totalSessions: 0,
      totalMessages: 0,
      totalToolCalls: 0,
      summary: 'No session data yet. Start using the orchestrator to build insights over time.',
      impressiveThings: ['Start using the orchestrator to build session history and insights.'],
      whereThingsGoWrong: [],
      howYouUseIt: { agentsUsed: {}, toolsUsed: {}, categoriesWorked: {}, avgSessionDuration: 0, avgMessagesPerSession: 0, peakHours: [], multiSessionOverlap: 0 },
      whatYouWorkOn: [],
      frictionSummary: { totalFrictionEvents: 0, topFrictionTypes: [], frustratedSignals: 0, satisfiedSignals: 0, correctiveSignals: 0 },
      outcomeSummary: { achieved: 0, partially: 0, notAchieved: 0, unknown: 0 },
      featuresToTry: [{ feature: 'Start Working', description: 'Use the orchestrator to start building session history for insights.', example: 'Switch to the Agent tab and start a conversation.' }],
      claudeMdRules: ['Be specific about what you want. Include relevant context and break complex tasks into smaller steps.'],
      onTheHorizon: ['As you accumulate session history, the insights engine will identify patterns and provide actionable recommendations.'],
      topSessions: [],
      timeline: [],
    };
  }

  // ─── Document Persistence ────────────────────────────────────────────────

  /**
   * Save a session analytics result.
   */
  saveSessionAnalysis(analysis: SessionAnalytics): void {
    // Replace if same session, else append
    const idx = this.document.sessionAnalyses.findIndex(s => s.sessionId === analysis.sessionId);
    if (idx >= 0) {
      this.document.sessionAnalyses[idx] = analysis;
    } else {
      this.document.sessionAnalyses.push(analysis);
    }

    // Keep last 200 sessions
    if (this.document.sessionAnalyses.length > 200) {
      this.document.sessionAnalyses = this.document.sessionAnalyses.slice(-200);
    }

    this.document.stats.totalSessionsAnalyzed = this.document.sessionAnalyses.length;
    this.document.stats.totalFrictionEvents = this.document.sessionAnalyses.reduce((s, a) => s + a.frictionEvents.length, 0);
    this.document.stats.totalSuccessPatterns = this.document.sessionAnalyses.reduce((s, a) => s + a.successPatterns.length, 0);
    this.document.stats.lastAnalyzedAt = Date.now();

    this.save();
  }

  /**
   * Get all session analytics.
   */
  getSessionAnalyses(): SessionAnalytics[] {
    return [...this.document.sessionAnalyses];
  }

  /**
   * Get the last generated report.
   */
  getLastReport(): InsightReport | null {
    return this.document.lastReport;
  }

  /**
   * Get stats.
   */
  getStats(): InsightsDocument['stats'] {
    return { ...this.document.stats };
  }

  /**
   * Clear all data.
   */
  clear(): void {
    this.document = this.createEmpty();
    this.save();
  }

  // ─── Private Persistence ──────────────────────────────────────────────────

  private load(): InsightsDocument {
    try {
      if (!existsSync(this.filePath)) return this.createEmpty();
      const raw = readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as InsightsDocument;
      if (parsed.version !== CURRENT_VERSION) {
        log.warn('[SessionInsights] Version mismatch, starting fresh');
        return this.createEmpty();
      }
      return parsed;
    } catch (err: unknown) {
      log.warn('[SessionInsights] Failed to load:', err);
      return this.createEmpty();
    }
  }

  private save(): void {
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.document, null, 2), 'utf-8');
    } catch (err: unknown) {
      log.error('[SessionInsights] Failed to save:', err);
    }
  }

  private createEmpty(): InsightsDocument {
    return {
      version: CURRENT_VERSION,
      sessionAnalyses: [],
      lastReport: null,
      stats: {
        totalSessionsAnalyzed: 0,
        totalFrictionEvents: 0,
        totalSuccessPatterns: 0,
        lastAnalyzedAt: 0,
      },
    };
  }
}

// ─── Type imports for engine ────────────────────────────────────────────────

// These types mirror the session entry types from orchestrator/types.ts
// We import them here for the engine to use when analyzing session data.

import type {
  SessionMessageEntry,
  SessionToolCallEntry,
  SessionToolResultEntry,
  SessionModelChangeEntry,
} from './types';

type SessionMessage =
  | SessionMessageEntry
  | SessionToolCallEntry
  | SessionToolResultEntry
  | SessionModelChangeEntry;

const CURRENT_VERSION = 1;

// ─── Singleton ────────────────────────────────────────────────────────────────

let _instance: SessionInsightsEngine | null = null;

export function getSessionInsightsEngine(): SessionInsightsEngine {
  if (!_instance) {
    _instance = new SessionInsightsEngine();
  }
  return _instance;
}