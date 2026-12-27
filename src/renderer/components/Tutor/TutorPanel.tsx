import React, { useState, useEffect, useRef, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import { AssistantContent } from '../shared/MarkdownMessage';
import { cleanAssistantText } from '../shared/useChatSession';
import { SyntaxHighlighter } from '../../utils/prismLight';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import MonacoEditor, { OnMount } from '@monaco-editor/react';
import { TRACKS } from '../../data/courseData';
import type { Track, QuizQuestion, LessonChallenge } from '../../data/courseData';
import { useTutorStore } from '../../stores/tutorStore';
import type { HistoryEntry } from '../../stores/tutorStore';
import { useGameStore, calculateLevel } from '../../stores/gameStore';
import { useEditorStore } from '../../stores/editorStore';
import { TutorChat } from './TutorChat';
import { CodePlayground } from './CodePlayground';
import { ProgressDashboard } from './ProgressDashboard';
import { ReferenceCards } from './ReferenceCards';

function toMonacoLanguage(lang: string): string {
  const map: Record<string, string> = {
    python: 'python',
    javascript: 'javascript',
    typescript: 'typescript',
    go: 'go',
    rust: 'rust',
    c: 'c',
    cpp: 'cpp',
    sql: 'sql',
    bash: 'shell',
    assembly: 'plaintext',
  };
  return map[lang.toLowerCase()] ?? 'plaintext';
}

function getRankName(level: number): string {
  if (level <= 5)  return 'Novice';
  if (level <= 10) return 'Apprentice';
  if (level <= 20) return 'Developer';
  if (level <= 35) return 'Engineer';
  if (level <= 50) return 'Senior Engineer';
  if (level <= 75) return 'Architect';
  if (level <= 90) return 'Principal';
  return 'Grandmaster';
}

function getTrackProgress(track: Track, completedLessons: string[]): number {
  const total = track.modules.reduce((s, m) => s + m.lessons.length, 0);
  if (total === 0) return 0;
  const done = track.modules.reduce(
    (s, m) => s + m.lessons.filter(l => completedLessons.includes(l.id)).length,
    0
  );
  return (done / total) * 100;
}

function isLessonLocked(
  trackIndex: number,
  moduleIndex: number,
  lessonIndex: number,
  tracks: Track[],
  completedLessons: string[]
): boolean {
  if (lessonIndex === 0) return false;
  const prevLesson = tracks[trackIndex].modules[moduleIndex].lessons[lessonIndex - 1];
  return !completedLessons.includes(prevLesson.id);
}

interface QuizSectionProps {
  quiz: QuizQuestion;
  lessonId: string;
  onPass: () => void;
}

const QuizSection: React.FC<QuizSectionProps> = ({ quiz, lessonId, onPass }) => {
  const { quizPassed, passQuiz } = useTutorStore();
  const [selected, setSelected]   = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [attempts, setAttempts]   = useState(0);
  const alreadyPassed = quizPassed[lessonId] === true;

  const isWrong = submitted && selected !== quiz.correct;
  const revealAnswer = isWrong && attempts >= 2;

  const handleSubmit = () => {
    if (selected === null) return;
    setSubmitted(true);
    setAttempts(prev => prev + 1);
    if (selected === quiz.correct) {
      passQuiz(lessonId);
      onPass();
    }
  };

  const handleRetry = () => {
    setSelected(null);
    setSubmitted(false);
  };

  if (alreadyPassed) {
    return (
      <div className="rounded-lg border border-green/30 bg-green/5 p-4 mb-4">
        <div className="flex items-center gap-2 text-green text-sm font-semibold">
          <span>✓</span>
          <span>Quiz complete</span>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-surface1 bg-surface0 p-4 mb-4">
      <h3 className="text-text font-semibold text-sm mb-3 flex items-center gap-2">
        <span className="text-yellow">❓</span>
        <span>Knowledge Check</span>
      </h3>
      <p className="text-text text-sm mb-4 leading-relaxed">{quiz.question}</p>
      <div className="space-y-2 mb-4">
        {quiz.options.map((option, idx) => {
          let cls =
            'border-surface1 bg-surface1/30 text-text hover:border-mauve/50 hover:bg-mauve/5';
          if (submitted) {
            if (idx === quiz.correct && (selected === quiz.correct || revealAnswer))
              cls = 'border-green/50 bg-green/10 text-green';
            else if (idx === selected && selected !== quiz.correct)
              cls = 'border-red/50 bg-red/10 text-red';
            else
              cls = 'border-surface1 bg-surface1/20 text-overlay0';
          } else if (selected === idx) {
            cls = 'border-mauve bg-mauve/10 text-mauve';
          }
          return (
            <label
              key={idx}
              className={`flex items-center gap-3 p-3 rounded-md border transition-all select-none
                ${submitted ? 'cursor-default' : 'cursor-pointer'} ${cls}`}
            >
              <input
                type="radio"
                name={`quiz-${lessonId}`}
                checked={selected === idx}
                onChange={() => { if (!submitted) setSelected(idx); }}
                className="sr-only"
                disabled={submitted}
                readOnly={submitted}
              />
              <span className="w-5 h-5 rounded-full border-2 flex-shrink-0 flex items-center justify-center border-current">
                {selected === idx && (
                  <span className="w-2.5 h-2.5 rounded-full bg-current" />
                )}
              </span>
              <span className="text-sm flex-1">{option}</span>
              {submitted && idx === quiz.correct && (selected === quiz.correct || revealAnswer) && <span className="ml-auto">✓</span>}
              {submitted && idx === selected && idx !== quiz.correct && (
                <span className="ml-auto">✗</span>
              )}
            </label>
          );
        })}
      </div>
      {submitted && (
        <div
          className={`rounded-md p-3 mb-3 text-xs leading-relaxed ${
            selected === quiz.correct
              ? 'bg-green/10 border border-green/30 text-green'
              : 'bg-red/10 border border-red/30 text-red'
          }`}
        >
          <span className="font-semibold">
            {selected === quiz.correct
              ? '🎉 Correct! '
              : revealAnswer
                ? `❌ Incorrect. The correct answer is: ${quiz.options[quiz.correct]}. `
                : '❌ Incorrect — Try Again. '}
          </span>
          {(selected === quiz.correct || revealAnswer) && (
            <span className="text-subtext0">{quiz.explanation}</span>
          )}
        </div>
      )}
      <div className="flex gap-2">
        {!submitted ? (
          <button
            onClick={handleSubmit}
            disabled={selected === null}
            className="px-4 py-1.5 rounded-md bg-mauve text-base text-sm font-medium
              disabled:opacity-40 disabled:cursor-not-allowed hover:bg-mauve/90 transition-colors"
          >
            Submit Answer
          </button>
        ) : selected !== quiz.correct ? (
          <button
            onClick={handleRetry}
            className="px-4 py-1.5 rounded-md bg-surface0 border border-surface1 text-text
              text-sm hover:border-mauve/50 transition-colors"
          >
            Try Again
          </button>
        ) : null}
      </div>
    </div>
  );
};

interface ChallengeSectionProps {
  challenge: LessonChallenge;
  lessonId: string;
}

interface TestResult {
  name:     string;
  passed:   boolean;
  expected: string;
  actual:   string;
  error?:   string;
}

const ChallengeSection: React.FC<ChallengeSectionProps> = ({ challenge, lessonId }) => {
  const { addXP }     = useGameStore();
  const { challengePassed, passChallenge, recordAttempt, recordHint, updateChatTestResults, updateChatCode,
    instructorMode, instructorState, setInstructorMode, setInstructorState } = useTutorStore();
  const [aiStreamText, setAiStreamText] = useState('');
  const chatId = useRef<string>(`tutorp-${crypto.randomUUID().slice(0, 8)}`);

  const alreadyPassed = challengePassed?.[lessonId] === true;
  const scaffold = instructorState?.[lessonId];
  const [isGenerating, setIsGenerating] = useState(false);

  const [userCode,      setUserCode]      = useState(
    instructorMode && scaffold ? scaffold.scaffoldedCode : challenge.starterCode
  );
  const [revealedCount, setRevealedCount] = useState(0);
  const [aiResponse,    setAiResponse]    = useState('');
  const [isAiLoading,   setIsAiLoading]   = useState(false);
  const [submitMode,    setSubmitMode]    = useState<'hint' | 'submit' | null>(null);
  const [testResults,   setTestResults]   = useState<TestResult[] | null>(null);
  const [isTestRunning, setIsTestRunning] = useState(false);

  const aiActiveRef    = useRef(false);
  const accTextRef     = useRef('');
  const monacoEditorRef = useRef<Parameters<OnMount>[0] | null>(null);

  const hasTestCases = (challenge.testCases?.length ?? 0) > 0;

  // Compute instructor tier from total completed instructor exercises
  const instructorTier = (() => {
    const completed = Object.values(instructorState ?? {}).filter(
      s => s.completedBlanks.length === s.blanks.length && s.blanks.length > 0
    ).length;
    return completed >= 15 ? 'independent' as const : completed >= 5 ? 'supported' as const : 'guided' as const;
  })();

  // Generate scaffolded exercise via tutor agent
  const generateScaffold = async () => {
    setIsGenerating(true);
    try {
      const prompt =
        `[INSTRUCTOR MODE] Generate a guided exercise for this challenge.\n\n` +
        `Challenge: ${challenge.description}\n` +
        `Language: ${challenge.language}\n` +
        `Starter code:\n\`\`\`${challenge.language}\n${challenge.starterCode}\n\`\`\`\n` +
        `Tier: ${instructorTier}\n` +
        `Test cases: ${JSON.stringify(challenge.testCases ?? [])}\n\n` +
        `Generate scaffolded code with YOUR_TURN blanks and the instructor-meta JSON block.`;

      aiActiveRef.current = true;
      accTextRef.current = '';
      setAiStreamText('');
      setIsAiLoading(true);
      const r = await window.electronAPI.orchestratorChatOnce(chatId.current, prompt, 'tutor', { maxIterations: 30 });
      finalizeTutor(r.success ? (r.text ?? '') : `Error: ${r.error ?? 'Request failed'}`);
    } catch {
      setIsGenerating(false);
      setIsAiLoading(false);
      aiActiveRef.current = false;
      setAiStreamText('');
    }
  };

  // Parse scaffold response from AI
  const parseScaffoldResponse = (text: string) => {
    // Extract code block
    const codeMatch = text.match(/```(?:\w+)?\n([\s\S]*?)```/);
    const code = codeMatch?.[1]?.trim() ?? '';

    // Extract instructor-meta JSON block
    const metaMatch = text.match(/```instructor-meta\n([\s\S]*?)```/);
    let blanks: import('../../stores/tutorStore').InstructorBlank[] = [];
    if (metaMatch) {
      try { blanks = JSON.parse(metaMatch[1].trim()); } catch { /* parsing failed, blanks stay empty */ }
    }

    // Everything outside code blocks is explanation
    const explanation = text
      .replace(/```[\s\S]*?```/g, '')
      .trim();

    if (code) {
      setInstructorState(lessonId, {
        scaffoldedCode: code,
        explanation,
        blanks,
        completedBlanks: [],
        tier: instructorTier,
      });
      setUserCode(code);
      if (monacoEditorRef.current) {
        monacoEditorRef.current.setValue(code);
      }
    }
    setIsGenerating(false);
  };

  useEffect(() => {
    // When switching lessons, load scaffold if available, otherwise use starter code
    const existingScaffold = instructorMode ? instructorState?.[lessonId] : null;
    const initialCode = existingScaffold ? existingScaffold.scaffoldedCode : challenge.starterCode;
    setUserCode(initialCode);
    if (monacoEditorRef.current) {
      monacoEditorRef.current.setValue(initialCode);
    }
    setRevealedCount(0);
    setAiResponse('');
    setIsAiLoading(false);
    setSubmitMode(null);
    setTestResults(null);
    setIsTestRunning(false);
    setIsGenerating(false);
    aiActiveRef.current = false;
    accTextRef.current  = '';
  }, [lessonId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live streaming from the isolated tutor run (chat-scoped — never the global stream).
  useEffect(() => {
    let rafId: number | null = null;
    const flush = () => {
      rafId = null;
      setAiStreamText(accTextRef.current);
    };
    const off = window.electronAPI.onChatOnceEvent(({ chatId: id, event }) => {
      if (id !== chatId.current || !aiActiveRef.current) return;
      const ev = event as { type?: string; delta?: string; accumulated?: string };
      if (ev.type === 'text') {
        if (typeof ev.delta === 'string') {
          accTextRef.current += ev.delta;
        } else if (typeof ev.accumulated === 'string') {
          accTextRef.current = ev.accumulated;
        } else {
          return;
        }
        if (rafId === null) {
          if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(flush);
          else flush();
        }
      }
    });
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      off();
    };
  }, []);

  // Finalize an isolated tutor response: parse scaffold, or show + grade hint/submit.
  const finalizeTutor = (finalText: string) => {
    aiActiveRef.current = false;
    setIsAiLoading(false);
    setAiStreamText('');
    const text = (finalText || accTextRef.current || 'Analysis complete.').trim();
    accTextRef.current = '';
    if (isGenerating) { parseScaffoldResponse(text); return; }
    setAiResponse(text);
    if (submitMode === 'submit' && text.toUpperCase().startsWith('PASS') && !alreadyPassed) {
      passChallenge(lessonId);
      const xp = challenge.difficulty === 'hard' ? challenge.xpReward * 2 : challenge.xpReward;
      addXP(xp, `Challenge: ${challenge.description.slice(0, 40)}`);
    }
  };

  const revealHint = () => {
    if (revealedCount >= challenge.hints.length) return;
    if (revealedCount > 0) addXP(-10, 'Hint used');
    recordHint(lessonId);
    setRevealedCount(n => n + 1);
  };

  const sendPrompt = async (prompt: string, mode: 'hint' | 'submit') => {
    setIsAiLoading(true);
    setAiResponse('');
    setSubmitMode(mode);
    accTextRef.current  = '';
    setAiStreamText('');
    aiActiveRef.current = true;
    const res = await window.electronAPI.orchestratorChatOnce(chatId.current, prompt, 'tutor', { maxIterations: 30 });
    finalizeTutor(res.success ? (res.text ?? '') : `Error: ${res.error ?? 'Request failed'}`);
  };

  const handleAiHint = () => {
    recordHint(lessonId);
    const prompt =
      `You are a coding tutor. A student is working on this challenge:\n\n` +
      `Challenge: ${challenge.description}\nLanguage: ${challenge.language}\n\n` +
      `Provide a brief, focused hint (1 paragraph) that guides them toward the solution ` +
      `without giving it away. Do not write the solution code.`;
    sendPrompt(prompt, 'hint');
  };

  const handleRunTests = async () => {
    if (!challenge.testCases || challenge.testCases.length === 0) return;
    setIsTestRunning(true);
    setTestResults(null);
    try {
      const res = await window.electronAPI.tutorRunTests({
        code: userCode,
        language: challenge.language,
        testCases: challenge.testCases,
      });
      if (res.success && res.results) {
        setTestResults(res.results);
        updateChatTestResults(lessonId, res.results.map(r => ({
          name: r.name, passed: r.passed, expected: r.expected, actual: r.actual,
        })));
        const allPassed = res.results.every(r => r.passed);
        if (allPassed && !alreadyPassed) {
          passChallenge(lessonId);
          const xp = challenge.difficulty === 'hard' ? challenge.xpReward * 2 : challenge.xpReward;
          addXP(xp, `Challenge: ${challenge.description.slice(0, 40)}`);
        }
      } else {
        setTestResults([{
          name: 'Error',
          passed: false,
          expected: '',
          actual: res.error ?? 'Failed to run tests',
          error: 'system_error',
        }]);
      }
    } catch (err: unknown) {
      setTestResults([{
        name: 'Error',
        passed: false,
        expected: '',
        actual: err instanceof Error ? err.message : String(err),
        error: 'system_error',
      }]);
    } finally {
      setIsTestRunning(false);
    }
  };

  const handleSubmitSolution = () => {
    recordAttempt(lessonId);
    if (hasTestCases) {
      handleRunTests();
      return;
    }
    const prompt =
      `Evaluate this student's code solution for the following challenge.\n\n` +
      `Challenge: ${challenge.description}\nLanguage: ${challenge.language}\n\n` +
      `Student's code:\n\`\`\`${challenge.language}\n${userCode}\n\`\`\`\n\n` +
      `Start your response with exactly "PASS:" or "FAIL:" then provide 2-3 sentences of specific feedback.`;
    sendPrompt(prompt, 'submit');
  };

  const displayText = isAiLoading ? (aiStreamText || accTextRef.current) : aiResponse;
  const isPass = !isAiLoading && aiResponse.toUpperCase().startsWith('PASS');
  const isFail = !isAiLoading && aiResponse.toUpperCase().startsWith('FAIL');

  return (
    <div className="rounded-lg border border-surface1 bg-surface0 p-4 mb-4">
      <h3 className="text-text font-semibold text-sm mb-3 flex items-center gap-2">
        <span className="text-blue">{hasTestCases ? '\u{1F9EA}' : '\u26A1'}</span>
        <span>Code Challenge</span>
        {challenge.difficulty && (
          <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide ${
            challenge.difficulty === 'easy' ? 'bg-green/15 text-green border border-green/20'
            : challenge.difficulty === 'medium' ? 'bg-yellow/15 text-yellow border border-yellow/20'
            : 'bg-red/15 text-red border border-red/20'
          }`}>
            {challenge.difficulty}
          </span>
        )}
        {hasTestCases && (
          <span className="text-xs text-overlay0 font-normal">
            ({challenge.testCases?.length} tests)
          </span>
        )}
        {hasTestCases && !alreadyPassed && (
          <button
            onClick={() => setInstructorMode(!instructorMode)}
            className={`px-2 py-0.5 rounded text-[10px] font-medium tracking-wide transition-colors ${
              instructorMode
                ? 'bg-mauve/20 text-mauve border border-mauve/30'
                : 'bg-surface1/50 text-overlay0 border border-surface1 hover:border-mauve/30 hover:text-mauve'
            }`}
            title="Instructor Mode: AI writes most of the code, you fill in the key parts"
          >
            {instructorMode ? 'Instructor ON' : 'Instructor'}
          </button>
        )}
        <span className="ml-auto text-mauve text-xs font-bold">
          +{challenge.difficulty === 'hard' ? challenge.xpReward * 2 : challenge.xpReward} XP
          {challenge.difficulty === 'hard' && <span className="text-red ml-1">(2x)</span>}
        </span>
      </h3>
      <p className="text-subtext0 text-sm mb-4 leading-relaxed">{challenge.description}</p>

      {/* Instructor Mode: scaffold generation or blank progress */}
      {instructorMode && !alreadyPassed && (
        <div className="mb-4">
          {!scaffold ? (
            <button
              onClick={generateScaffold}
              disabled={isGenerating || isAiLoading}
              className="w-full px-4 py-3 rounded-md bg-mauve/10 border border-mauve/20 text-mauve
                text-sm font-medium hover:bg-mauve/20 transition-colors
                disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {isGenerating ? (
                <>
                  <span className="w-3 h-3 border border-mauve border-t-transparent rounded-full animate-spin" />
                  Generating guided exercise ({instructorTier} tier)...
                </>
              ) : (
                <>Generate Guided Exercise ({instructorTier} tier)</>
              )}
            </button>
          ) : (
            <>
              {/* Blank progress indicator */}
              <div className="flex flex-wrap gap-2 mb-2">
                {scaffold.blanks.map((blank) => (
                  <div
                    key={blank.index}
                    className={`px-2 py-1 rounded text-[10px] border ${
                      scaffold.completedBlanks.includes(blank.index)
                        ? 'bg-green/10 text-green border-green/20'
                        : 'bg-mauve/10 text-mauve border-mauve/20'
                    }`}
                    title={blank.hint}
                  >
                    {scaffold.completedBlanks.includes(blank.index) ? '\u2713' : '\u270E'}{' '}
                    YOUR_TURN_{blank.index}: {blank.concept}
                  </div>
                ))}
              </div>
              {/* Explanation from AI */}
              {scaffold.explanation && (
                <div className="p-3 rounded-md bg-mauve/5 border border-mauve/15 mb-2">
                  <p className="text-[10px] text-mauve uppercase tracking-wide font-medium mb-1">Instructor Notes</p>
                  <p className="text-xs text-subtext0 leading-relaxed whitespace-pre-wrap">{scaffold.explanation.slice(0, 500)}</p>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="mb-4">
        <p className="text-xs text-overlay0 uppercase tracking-wide mb-1.5 font-medium">
          {instructorMode && scaffold ? 'Fill in the YOUR_TURN blanks' : 'Your Solution'}
        </p>
        <div className="rounded-md overflow-hidden border border-surface1" style={{ height: 300 }}>
          <MonacoEditor
            height={300}
            language={toMonacoLanguage(challenge.language)}
            defaultValue={challenge.starterCode}
            theme="vs-dark"
            onMount={(editor) => {
              monacoEditorRef.current = editor;
            }}
            onChange={(value) => {
              const v = value ?? '';
              setUserCode(v);
              updateChatCode(lessonId, v);
            }}
            options={{
              minimap: { enabled: false },
              lineNumbers: 'on',
              wordWrap: 'on',
              autoIndent: 'full',
              scrollBeyondLastLine: false,
              fontSize: 13,
              tabSize: 4,
              renderLineHighlight: 'line',
              scrollbar: {
                verticalScrollbarSize: 6,
                horizontalScrollbarSize: 6,
                useShadows: false,
              },
            }}
            loading={
              <div className="flex items-center justify-center h-full bg-crust text-subtext0 text-xs">
                Loading editor...
              </div>
            }
          />
        </div>
      </div>

      {revealedCount > 0 && (
        <div className="mb-4 space-y-2">
          {challenge.hints.slice(0, revealedCount).map((hint, idx) => (
            <div
              key={idx}
              className="flex items-start gap-2 p-2.5 bg-yellow/5 border border-yellow/20 rounded-md"
            >
              <span className="text-yellow text-xs flex-shrink-0 mt-0.5">{'💡'}</span>
              <span className="text-subtext0 text-xs leading-relaxed">{hint}</span>
            </div>
          ))}
        </div>
      )}

      {testResults && (
        <div className="mb-4 p-3 rounded-md border border-surface1 bg-crust">
          <p className="text-text text-xs font-medium uppercase tracking-wide mb-2">
            Test Results
          </p>
          <div className="space-y-1">
            {testResults.map((r, i) => (
              <div
                key={i}
                className={`text-xs px-2 py-1.5 rounded ${
                  r.passed
                    ? 'bg-green/10 text-green border border-green/20'
                    : 'bg-red/10 text-red border border-red/20'
                }`}
              >
                <span className="font-mono">{r.passed ? '\u2713' : '\u2717'}</span>
                {' '}
                <span className="font-medium">{r.name}</span>
                {!r.passed && r.expected && (
                  <div className="mt-1 ml-4 text-subtext0 font-mono text-xs space-y-0.5">
                    <div>expected: <span className="text-green">{r.expected}</span></div>
                    <div>     got: <span className="text-red">{r.actual}</span></div>
                  </div>
                )}
                {!r.passed && !r.expected && r.actual && (
                  <div className="mt-1 ml-4 text-subtext0 font-mono text-xs">
                    {r.actual}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="text-xs font-semibold mt-2 text-text flex items-center gap-2">
            <span>{testResults.filter(r => r.passed).length}/{testResults.length} tests passed</span>
            {testResults.every(r => r.passed) && (
              <span className="text-green">All passed!</span>
            )}
            {testResults.some(r => !r.passed) && (
              <button
                onClick={() => {
                  const { setChatOpen } = useTutorStore.getState();
                  setChatOpen(true);
                }}
                className="ml-auto px-2 py-0.5 text-[10px] bg-mauve/10 text-mauve border border-mauve/20
                  rounded hover:bg-mauve/20 transition-colors cursor-pointer"
              >
                🤖 Ask tutor about failures
              </button>
            )}
          </div>
        </div>
      )}

      {(isAiLoading || aiResponse) && (
        <div className="mb-4 p-3 rounded-md border bg-mauve/5 border-mauve/20">
          <p className="text-mauve text-xs font-medium uppercase tracking-wide mb-2">
            {submitMode === 'submit' ? '\uD83E\uDD16 AI Evaluation' : '\uD83E\uDD16 AI Hint'}
          </p>
          {isAiLoading ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-subtext0 text-xs">
                <div className="w-3 h-3 border border-mauve border-t-transparent rounded-full animate-spin" />
                <span>Analyzing...</span>
              </div>
              {cleanAssistantText(displayText) && (
                <p className="text-subtext0 text-xs leading-relaxed font-mono whitespace-pre-wrap">{cleanAssistantText(displayText)}</p>
              )}
            </div>
          ) : (
            <div
              className={`text-sm leading-relaxed ${
                isPass ? 'text-green' : isFail ? 'text-red' : 'text-subtext0'
              }`}
            >
              <AssistantContent content={cleanAssistantText(aiResponse)} />
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {revealedCount < challenge.hints.length && (
          <button
            onClick={revealHint}
            className="px-3 py-1.5 rounded-md bg-surface0 border border-surface1 text-subtext0
              text-xs hover:border-yellow/40 hover:text-yellow transition-colors"
          >
            {'💡'} Reveal Hint {revealedCount + 1}/{challenge.hints.length}
            {revealedCount > 0 && (
              <span className="ml-1 text-red/70 text-xs">(-10 XP)</span>
            )}
          </button>
        )}
        {!hasTestCases && (
          <button
            onClick={handleAiHint}
            disabled={isAiLoading}
            className="px-3 py-1.5 rounded-md bg-surface0 border border-surface1 text-subtext0
              text-xs hover:border-mauve/40 hover:text-mauve transition-colors
              disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {'\uD83E\uDD16'} Get AI Hint
          </button>
        )}
        <button
          onClick={handleSubmitSolution}
          disabled={isAiLoading || isTestRunning || !userCode.trim()}
          className="px-4 py-1.5 rounded-md bg-mauve text-base text-xs font-medium
            hover:bg-mauve/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {isTestRunning ? (
            <span className="flex items-center gap-2">
              <span className="w-3 h-3 border border-base border-t-transparent rounded-full animate-spin" />
              Running Tests...
            </span>
          ) : hasTestCases ? (
            'Run Tests'
          ) : (
            'Submit Solution'
          )}
        </button>
      </div>
    </div>
  );
};

// ── Bonus Challenge Section ───────────────────────────────────────────────────

interface BonusChallengeSectionProps {
  challenge: import('../../data/courseData').BonusChallenge;
  lessonId: string;
}

const BonusChallengeSection: React.FC<BonusChallengeSectionProps> = ({ challenge, lessonId }) => {
  const { addXP } = useGameStore();
  const { bonusPassed, passBonus } = useTutorStore();
  const alreadyPassed = bonusPassed?.[lessonId] === true;
  const [userCode, setUserCode] = useState(challenge.starterCode);
  const [testResults, setTestResults] = useState<TestResult[] | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);

  const hasTests = (challenge.testCases?.length ?? 0) > 0;

  const handleRun = async () => {
    if (!hasTests) return;
    setIsRunning(true);
    setTestResults(null);
    try {
      const res = await window.electronAPI.tutorRunTests({
        code: userCode, language: challenge.language, testCases: challenge.testCases!,
      });
      if (res.success && res.results) {
        setTestResults(res.results);
        if (res.results.every((r: TestResult) => r.passed) && !alreadyPassed) {
          passBonus(lessonId);
          const xp = challenge.difficulty === 'hard' ? challenge.xpReward * 2 : challenge.xpReward;
          addXP(xp, `Bonus: ${challenge.description.slice(0, 30)}`);
        }
      }
    } catch (err: unknown) {
      setTestResults([{ name: 'Error', passed: false, expected: '', actual: String(err) }]);
    } finally {
      setIsRunning(false);
    }
  };

  if (!isOpen) {
    return (
      <div className="mt-4 rounded-lg border border-peach/20 bg-peach/5 p-3">
        <div className="flex items-center gap-2">
          <span className="text-peach text-sm">⭐</span>
          <span className="text-text text-xs font-semibold">Bonus Challenge</span>
          <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
            challenge.difficulty === 'easy' ? 'bg-green/15 text-green'
            : challenge.difficulty === 'medium' ? 'bg-yellow/15 text-yellow'
            : 'bg-red/15 text-red'
          }`}>{challenge.difficulty}</span>
          {alreadyPassed && <span className="text-green text-xs">✓ Completed</span>}
          <span className="ml-auto text-peach text-xs font-bold">
            +{challenge.difficulty === 'hard' ? challenge.xpReward * 2 : challenge.xpReward} XP
          </span>
        </div>
        <p className="text-subtext0 text-xs mt-1.5 leading-relaxed">{challenge.description}</p>
        <button
          onClick={() => setIsOpen(true)}
          className="mt-2 px-3 py-1.5 text-xs bg-peach/10 text-peach border border-peach/20 rounded-md
            hover:bg-peach/20 transition-colors cursor-pointer"
        >
          {alreadyPassed ? 'Try again' : 'Accept challenge'}
        </button>
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-lg border border-peach/20 bg-surface0 p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-peach text-sm">⭐</span>
        <span className="text-text text-xs font-semibold">Bonus Challenge</span>
        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
          challenge.difficulty === 'easy' ? 'bg-green/15 text-green'
          : challenge.difficulty === 'medium' ? 'bg-yellow/15 text-yellow'
          : 'bg-red/15 text-red'
        }`}>{challenge.difficulty}</span>
        <button onClick={() => setIsOpen(false)}
          className="ml-auto text-overlay0 hover:text-text text-xs cursor-pointer">✕ Close</button>
      </div>
      <p className="text-subtext0 text-sm mb-3 leading-relaxed">{challenge.description}</p>
      <div className="rounded-md overflow-hidden border border-surface1 mb-3" style={{ height: 250 }}>
        <MonacoEditor
          height={250}
          language={toMonacoLanguage(challenge.language)}
          defaultValue={challenge.starterCode}
          theme="vs-dark"
          onMount={(editor) => { editorRef.current = editor; }}
          onChange={(v) => setUserCode(v ?? '')}
          options={{
            minimap: { enabled: false }, lineNumbers: 'on', wordWrap: 'on',
            scrollBeyondLastLine: false, fontSize: 13, tabSize: 4,
            scrollbar: { verticalScrollbarSize: 6, horizontalScrollbarSize: 6, useShadows: false },
          }}
          loading={<div className="flex items-center justify-center h-full bg-crust text-subtext0 text-xs">Loading editor...</div>}
        />
      </div>
      {testResults && (
        <div className="mb-3 p-2 rounded-md border border-surface1 bg-crust space-y-1">
          {testResults.map((r, i) => (
            <div key={i} className={`text-xs px-2 py-1 rounded ${r.passed ? 'bg-green/10 text-green' : 'bg-red/10 text-red'}`}>
              {r.passed ? '✓' : '✗'} {r.name}
              {!r.passed && r.expected && (
                <div className="mt-0.5 ml-4 text-subtext0 font-mono text-[10px]">
                  expected: <span className="text-green">{r.expected}</span> got: <span className="text-red">{r.actual}</span>
                </div>
              )}
            </div>
          ))}
          {testResults.every(r => r.passed) && (
            <div className="text-green text-xs font-semibold mt-1">⭐ Bonus complete!</div>
          )}
        </div>
      )}
      <button onClick={handleRun} disabled={isRunning || !userCode.trim()}
        className="px-4 py-1.5 rounded-md bg-peach text-base text-xs font-medium
          hover:bg-peach/90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
        {isRunning ? 'Running...' : 'Run Tests'}
      </button>
    </div>
  );
};

function formatRelativeTime(ts: number): string {
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

interface RecentActivityProps {
  history: HistoryEntry[];
}

const RecentActivity: React.FC<RecentActivityProps> = ({ history }) => (
  <div className="px-3 pt-3 pb-3 border-t border-surface0 mt-auto">
    <p className="text-xs text-overlay0 uppercase tracking-widest mb-2 font-medium">
      Recent Activity
    </p>
    <div className="space-y-1.5">
      {history.map((entry) => (
        <div
          key={`${entry.lessonId}-${entry.completedAt}`}
          className="flex items-center gap-1.5"
        >
          <span className="text-green text-xs flex-shrink-0">✓</span>
          <span className="text-subtext0 text-xs truncate flex-1 min-w-0" title={entry.lessonId}>
            {entry.lessonId.replace(/-/g, ' ')}
          </span>
          <span className="text-overlay0 text-xs flex-shrink-0 whitespace-nowrap">
            {formatRelativeTime(entry.completedAt)}
          </span>
        </div>
      ))}
    </div>
  </div>
);

export const TutorPanel: React.FC = () => {
  const tracks = TRACKS.length > 0 ? TRACKS : [];

  const {
    completedLessons,
    currentLessonId,
    quizPassed,
    challengePassed,
    lessonProgress,
    history,
    completeLesson,
    setCurrentLesson,
    startLesson,
    chatOpen,
    setChatOpen,
    toggleChat,
    chatHistory,
  } = useTutorStore();

  const { stats, addXP, checkTutorAchievements } = useGameStore();
  const { level, xpForNext, progress } = calculateLevel(stats.xp);

  const [selectedTrackIdx,  setSelectedTrackIdx]  = useState<number | null>(null);
  const [selectedModuleIdx, setSelectedModuleIdx] = useState<number | null>(null);
  const [quizJustPassed,    setQuizJustPassed]    = useState(false);
  const [xpFlash,           setXpFlash]           = useState<number | null>(null);
  const [viewMode,          setViewMode]          = useState<'lessons' | 'dashboard'>('lessons');
  const [sidebarCollapsed,  setSidebarCollapsed]  = useState(false);

  useEffect(() => {
    if (tracks.length === 0 || selectedTrackIdx !== null) return;
    if (currentLessonId) {
      for (let ti = 0; ti < tracks.length; ti++) {
        for (let mi = 0; mi < tracks[ti].modules.length; mi++) {
          if (tracks[ti].modules[mi].lessons.some(l => l.id === currentLessonId)) {
            setSelectedTrackIdx(ti);
            setSelectedModuleIdx(mi);
            return;
          }
        }
      }
    }
    setSelectedTrackIdx(0);
    setSelectedModuleIdx(0);
    const firstLesson = tracks[0]?.modules[0]?.lessons[0];
    if (firstLesson && !currentLessonId) {
      setCurrentLesson(firstLesson.id);
      startLesson(firstLesson.id);
    }
  }, [tracks.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setQuizJustPassed(false);
  }, [currentLessonId]);

  const currentLesson = (() => {
    if (selectedTrackIdx === null || selectedModuleIdx === null) return null;
    const track = tracks[selectedTrackIdx];
    const mod   = track?.modules[selectedModuleIdx];
    return mod?.lessons.find(l => l.id === currentLessonId) ?? null;
  })();

  const currentTrack  = selectedTrackIdx !== null ? tracks[selectedTrackIdx] : null;
  const currentModule =
    selectedTrackIdx !== null && selectedModuleIdx !== null
      ? tracks[selectedTrackIdx]?.modules[selectedModuleIdx]
      : null;

  const isCompleted = currentLessonId ? completedLessons.includes(currentLessonId) : false;

  const quizDone = currentLesson?.quiz
    ? quizPassed[currentLessonId ?? ''] === true || quizJustPassed
    : true;

  const canComplete = !!(currentLesson && !isCompleted && quizDone);

  const handleComplete = () => {
    if (!currentLesson || !currentLessonId || !canComplete) return;
    completeLesson(currentLessonId, currentLesson.xpReward);
    addXP(currentLesson.xpReward, `Lesson: ${currentLesson.title}`);
    setXpFlash(currentLesson.xpReward);
    setTimeout(() => setXpFlash(null), 2500);

    // Check tutor achievements after completion
    const updatedCompleted = [...completedLessons, currentLessonId];
    const completedLanguages = [...new Set(
      updatedCompleted.map(id => {
        for (const t of tracks) {
          for (const m of t.modules) {
            if (m.lessons.some(l => l.id === id)) return t.language;
          }
        }
        return '';
      }).filter(Boolean),
    )];
    const quizCount = Object.values(quizPassed).filter(Boolean).length;
    const challengeCount = Object.values(challengePassed).filter(Boolean).length;
    const noHintCount = Object.entries(challengePassed)
      .filter(([, passed]) => passed)
      .filter(([id]) => !lessonProgress[id] || lessonProgress[id].hintsUsed === 0)
      .length;
    const trackComplete = selectedTrackIdx !== null && (() => {
      const t = tracks[selectedTrackIdx];
      return t.modules.every(m => m.lessons.every(l => updatedCompleted.includes(l.id)));
    })();
    const currentProgress = lessonProgress[currentLessonId];
    const hintsUsedInCurrentChallenge = currentProgress ? currentProgress.hintsUsed > 0 : false;
    const perfectFirst = currentProgress ? currentProgress.attempts <= 1 : false;
    checkTutorAchievements({
      completedLessons: updatedCompleted,
      completedLanguages,
      quizzesPassed: quizCount,
      challengesPassed: challengeCount,
      hintsUsedInChallenge: hintsUsedInCurrentChallenge,
      noHintChallengesCount: noHintCount,
      perfectFirstSubmission: perfectFirst,
      trackCompleted: trackComplete,
    });

    if (selectedTrackIdx === null || selectedModuleIdx === null) return;
    const track = tracks[selectedTrackIdx];
    const mod   = track.modules[selectedModuleIdx];
    const li    = mod.lessons.findIndex(l => l.id === currentLessonId);
    if (li < mod.lessons.length - 1) {
      setCurrentLesson(mod.lessons[li + 1].id);
    } else if (selectedModuleIdx < track.modules.length - 1) {
      const nextMod = track.modules[selectedModuleIdx + 1];
      setSelectedModuleIdx(selectedModuleIdx + 1);
      setCurrentLesson(nextMod.lessons[0].id);
    }
  };

  const rankName = getRankName(level);

  if (tracks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full bg-base gap-4">
        <div className="w-8 h-8 border-2 border-mauve border-t-transparent rounded-full animate-spin" />
        <p className="text-subtext0 text-sm">Course content loading...</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-base overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <button
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
          className="text-subtext0 hover:text-mauve text-sm cursor-pointer transition-colors"
          title={sidebarCollapsed ? 'Show track navigator' : 'Hide track navigator'}
        >
          {sidebarCollapsed ? '☰' : '◀'}
        </button>
        <span className="text-mauve text-sm">🎓</span>
        <span className="text-text text-sm font-bold">Lv.{level}</span>
        <span className="text-subtext0 text-xs">{rankName}</span>
        <div className="flex items-center gap-1.5 flex-1 max-w-44">
          <div className="flex-1 h-1.5 bg-surface1 rounded-full overflow-hidden">
            <div
              className="h-full bg-mauve rounded-full transition-all duration-700"
              style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
            />
          </div>
          <span className="text-overlay0 text-xs whitespace-nowrap">{xpForNext} XP</span>
        </div>
        <div className="ml-auto flex items-center gap-3 text-xs">
          <div className="flex items-center gap-1">
            <span>🔥</span>
            <span className="text-text font-medium">{stats.streak}</span>
            <span className="text-overlay0">streak</span>
          </div>
          <button
            onClick={() => {
              useEditorStore.getState().openVirtualTab('tutor');
              // Signal App.tsx to close the right panel so the editor tab is visible
              window.dispatchEvent(new CustomEvent('vibe:close-right-panel'));
            }}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium
              transition-all border cursor-pointer bg-surface0 text-subtext0 border-surface1
              hover:border-green/30 hover:text-green"
            title="Open tutor in main editor area for more space"
          >
            <span>⊞</span>
            <span>Full View</span>
          </button>
          <button
            onClick={() => setViewMode(viewMode === 'dashboard' ? 'lessons' : 'dashboard')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium
              transition-all border cursor-pointer
              ${viewMode === 'dashboard'
                ? 'bg-blue/20 text-blue border-blue/30'
                : 'bg-surface0 text-subtext0 border-surface1 hover:border-blue/30 hover:text-blue'
              }`}
          >
            <span>📊</span>
            <span>Dashboard</span>
          </button>
          <button
            onClick={toggleChat}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium
              transition-all border cursor-pointer
              ${chatOpen
                ? 'bg-mauve/20 text-mauve border-mauve/30'
                : 'bg-surface0 text-subtext0 border-surface1 hover:border-mauve/30 hover:text-mauve'
              }`}
          >
            <span>🤖</span>
            <span>Tutor Chat</span>
            {currentLessonId && (chatHistory[currentLessonId]?.messages.length ?? 0) > 0 && (
              <span className="w-1.5 h-1.5 bg-mauve rounded-full" />
            )}
          </button>
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'challenges' } }))}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium
              transition-all border cursor-pointer bg-surface0 text-subtext0 border-surface1
              hover:border-yellow/30 hover:text-yellow"
          >
            <span>🏆</span>
            <span>Challenges</span>
          </button>
        </div>
      </div>

      <div className="flex flex-1 overflow-hidden">
        {viewMode === 'dashboard' ? (
          <div className="flex-1 overflow-y-auto">
            <ProgressDashboard />
          </div>
        ) : (
        <>
        <aside className={`${sidebarCollapsed ? 'hidden' : 'w-56'} flex-shrink-0 bg-mantle border-r border-surface0 flex flex-col overflow-y-auto`}>
          <div className="px-3 pt-3 pb-2 border-b border-surface0">
            <p className="text-xs text-overlay0 uppercase tracking-widest mb-2 font-medium">
              Tracks
            </p>
            {tracks.map((track, ti) => {
              const prog     = getTrackProgress(track, completedLessons);
              const isActive = selectedTrackIdx === ti;
              return (
                <button
                  key={track.id}
                  onClick={() => {
                    setSelectedTrackIdx(ti);
                    setSelectedModuleIdx(0);
                    const firstLesson = track.modules[0]?.lessons[0];
                    if (firstLesson && !isLessonLocked(ti, 0, 0, tracks, completedLessons)) {
                      setCurrentLesson(firstLesson.id);
                      startLesson(firstLesson.id);
                    }
                  }}
                  className={`w-full flex items-center gap-2.5 px-2 py-2 rounded-md mb-1 text-left
                    transition-all border cursor-pointer
                    ${isActive
                      ? 'bg-mauve/10 border-mauve/20'
                      : 'hover:bg-surface0/60 border-transparent'
                    }`}
                >
                  <span className="text-base leading-none">{track.icon}</span>
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-medium truncate ${isActive ? 'text-mauve' : 'text-text'}`}>
                      {track.language}
                    </p>
                    <div className="w-full h-0.5 bg-surface1 rounded-full mt-1 overflow-hidden">
                      <div
                        className="h-full bg-green rounded-full transition-all"
                        style={{ width: `${prog}%` }}
                      />
                    </div>
                  </div>
                  <span className="text-xs flex-shrink-0">
                    {prog >= 100 ? '✅' : isActive ? '→' : ''}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedTrackIdx !== null && (
            <div className="px-3 pt-3 pb-2 border-b border-surface0">
              <p className="text-xs text-overlay0 uppercase tracking-widest mb-2 font-medium">
                Modules
              </p>
              {tracks[selectedTrackIdx].modules.map((mod, mi) => {
                const doneCount  = mod.lessons.filter(l => completedLessons.includes(l.id)).length;
                const isActive   = selectedModuleIdx === mi;
                const isComplete = doneCount === mod.lessons.length && mod.lessons.length > 0;
                return (
                  <button
                    key={mod.id}
                    onClick={() => {
                      setSelectedModuleIdx(mi);
                      const firstLesson = mod.lessons[0];
                      if (
                        firstLesson &&
                        !isLessonLocked(selectedTrackIdx, mi, 0, tracks, completedLessons)
                      ) {
                        setCurrentLesson(firstLesson.id);
                        startLesson(firstLesson.id);
                      }
                    }}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-md mb-0.5 text-left
                      transition-all cursor-pointer
                      ${isActive
                        ? 'bg-mauve/10 text-mauve'
                        : 'text-subtext0 hover:bg-surface0/60 hover:text-text'
                      }`}
                  >
                    <span className="text-xs flex-shrink-0">
                      {isComplete ? '✅' : isActive ? '▶' : '○'}
                    </span>
                    <span className="text-xs truncate flex-1">{mod.title}</span>
                    <span className="text-xs text-overlay0 flex-shrink-0">
                      {doneCount}/{mod.lessons.length}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {selectedTrackIdx !== null && selectedModuleIdx !== null && (
            <div className="px-3 pt-3 pb-3">
              <p className="text-xs text-overlay0 uppercase tracking-widest mb-2 font-medium">
                Lessons
              </p>
              {tracks[selectedTrackIdx].modules[selectedModuleIdx].lessons.map((lesson, li) => {
                const locked     = isLessonLocked(
                  selectedTrackIdx, selectedModuleIdx, li, tracks, completedLessons
                );
                const isComplete = completedLessons.includes(lesson.id);
                const isCurrent  = currentLessonId === lesson.id;
                return (
                  <button
                    key={lesson.id}
                    onClick={() => {
                      if (locked) return;
                      setCurrentLesson(lesson.id);
                      startLesson(lesson.id);
                    }}
                    disabled={locked}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-md mb-0.5 text-left
                      transition-all border
                      ${locked ? 'opacity-40 cursor-not-allowed border-transparent' : 'cursor-pointer'}
                      ${isCurrent && !locked
                        ? 'bg-mauve/10 border-mauve/20 text-mauve'
                        : 'border-transparent text-subtext0 hover:bg-surface0/60 hover:text-text'
                      }`}
                  >
                    <span className="text-xs flex-shrink-0">
                      {locked ? '🔒' : isComplete ? '✅' : isCurrent ? '→' : '○'}
                    </span>
                    <span className="text-xs truncate flex-1">{lesson.title}</span>
                    {!isComplete && !locked && (
                      <span className="text-xs text-mauve/50 flex-shrink-0 ml-auto">
                        +{lesson.xpReward}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {history.length > 0 && (
            <RecentActivity history={history.slice(0, 5)} />
          )}

          {/* Language Reference Cards */}
          {currentTrack && (
            <ReferenceCards
              language={currentTrack.language}
              lessonTitle={currentLesson?.title}
            />
          )}
        </aside>

        <main className="flex-1 overflow-y-auto flex">
          <div className={`flex-1 overflow-y-auto ${chatOpen ? '' : ''}`}>
          {!currentLesson ? (
            <div className="flex flex-col items-center justify-center h-full text-subtext0 gap-3">
              <span className="text-5xl">📚</span>
              <p className="text-sm font-medium text-text">Select a lesson to begin</p>
              <p className="text-xs">Choose a track from the sidebar to get started</p>
            </div>
          ) : (
            <div className="max-w-3xl mx-auto px-6 py-6">
              <div className="flex items-center gap-1.5 text-xs text-overlay0 mb-4 flex-wrap">
                {currentTrack && (
                  <>
                    <span>{currentTrack.icon}</span>
                    <span className="text-subtext0">{currentTrack.language}</span>
                    <span>›</span>
                  </>
                )}
                {currentModule && (
                  <>
                    <span className="text-subtext0">{currentModule.title}</span>
                    <span>›</span>
                  </>
                )}
                <span className="text-text font-medium">{currentLesson.title}</span>
              </div>

              <h1 className="text-xl font-bold text-text mb-2">{currentLesson.title}</h1>
              <div className="flex items-center gap-3 mb-6 flex-wrap">
                <span className="px-2 py-0.5 rounded bg-surface1 text-overlay0 text-xs font-mono">
                  {currentLesson.codeLanguage}
                </span>
                <span className="text-mauve text-xs font-semibold">
                  +{currentLesson.xpReward} XP
                </span>
                {isCompleted && (
                  <span className="text-green text-xs font-semibold flex items-center gap-1">
                    <span>✓</span> Completed
                  </span>
                )}
              </div>

              <div className="mb-6 prose prose-invert prose-sm max-w-none relative group/theory">
                <button
                  onClick={() => setChatOpen(true)}
                  className="absolute -right-1 top-0 opacity-0 group-hover/theory:opacity-100 transition-opacity
                    px-2 py-1 text-[10px] bg-mauve/10 text-mauve border border-mauve/20 rounded
                    hover:bg-mauve/20 cursor-pointer z-10"
                >
                  💡 Ask about this
                </button>
                <ReactMarkdown
                  components={{
                    code({ className, children, ...props }) {
                      const match = /language-(\w+)/.exec(className || '');
                      const codeStr = String(children).replace(/\n$/, '');
                      if (match) {
                        return (
                          <SyntaxHighlighter
                            style={oneDark}
                            language={match[1]}
                            PreTag="div"
                            className="rounded-md my-2 text-xs"
                          >
                            {codeStr}
                          </SyntaxHighlighter>
                        );
                      }
                      return (
                        <code
                          className="bg-surface1 px-1 py-0.5 rounded text-xs font-mono text-green"
                          {...props}
                        >
                          {children}
                        </code>
                      );
                    },
                    pre({ children }) {
                      return <>{children}</>;
                    },
                  }}
                >
                  {currentLesson.theory}
                </ReactMarkdown>
              </div>

              {currentLesson.codeExample && (
                <div className="mb-6 group/example relative">
                  <h3 className="text-sm font-semibold text-text mb-2 flex items-center gap-2">
                    <span className="text-blue text-base">{'</>'}</span>
                    <span>Code Example</span>
                    <button
                      onClick={() => setChatOpen(true)}
                      className="ml-auto opacity-0 group-hover/example:opacity-100 transition-opacity
                        px-2 py-0.5 text-[10px] bg-mauve/10 text-mauve border border-mauve/20 rounded
                        hover:bg-mauve/20 cursor-pointer"
                    >
                      🤖 Explain this code
                    </button>
                  </h3>
                  <SyntaxHighlighter
                    style={oneDark}
                    language={currentLesson.codeLanguage || 'text'}
                    PreTag="div"
                    className="rounded-md text-xs"
                  >
                    {currentLesson.codeExample}
                  </SyntaxHighlighter>
                  <CodePlayground
                    key={currentLesson.id}
                    code={currentLesson.codeExample}
                    language={(currentLesson.codeLanguage || 'text').toLowerCase()}
                  />
                </div>
              )}

              <div className="border-t border-surface0 my-6" />

              {currentLesson.quiz && (
                <QuizSection
                  quiz={currentLesson.quiz}
                  lessonId={currentLesson.id}
                  onPass={() => setQuizJustPassed(true)}
                />
              )}

              {currentLesson.challenge && (
                <ChallengeSection
                  challenge={currentLesson.challenge}
                  lessonId={currentLesson.id}
                />
              )}

              {/* Bonus challenge — unlocked after main challenge passes */}
              {currentLesson.bonusChallenge && challengePassed[currentLesson.id] && (
                <BonusChallengeSection
                  challenge={currentLesson.bonusChallenge}
                  lessonId={currentLesson.id}
                />
              )}

              {!isCompleted && (
                <div className="mt-6">
                  <button
                    onClick={handleComplete}
                    disabled={!canComplete}
                    className={`flex items-center gap-3 px-6 py-3 rounded-lg font-semibold text-sm
                      transition-all
                      ${canComplete
                        ? 'bg-mauve text-base hover:bg-mauve/90 shadow-lg shadow-mauve/20 hover:scale-[1.02]'
                        : 'bg-surface0 border border-surface1 text-overlay0 cursor-not-allowed'
                      }`}
                  >
                    <span>{canComplete ? '🎉' : '🔒'}</span>
                    <span>Complete Lesson</span>
                    {canComplete && (
                      <span className="ml-1 px-2 py-0.5 bg-base/30 rounded-full text-xs">
                        +{currentLesson.xpReward} XP
                      </span>
                    )}
                  </button>
                  {currentLesson.quiz &&
                    !quizPassed[currentLesson.id] &&
                    !quizJustPassed && (
                      <p className="text-xs text-subtext0 mt-2 flex items-center gap-1">
                        <span>⚠️</span>
                        <span>Pass the quiz above to unlock completion</span>
                      </p>
                    )}
                </div>
              )}

              {isCompleted && (
                <div className="mt-6 p-4 rounded-lg bg-green/10 border border-green/20 flex items-center gap-3">
                  <span className="text-2xl">🏆</span>
                  <div>
                    <p className="text-green font-semibold text-sm">Lesson Complete!</p>
                    <p className="text-subtext0 text-xs mt-0.5">
                      Select the next lesson from the sidebar to continue.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
          </div>

          {/* Tutor Chat sidebar */}
          {chatOpen && currentLesson && (
            <aside className="w-80 flex-shrink-0 border-l border-surface0 overflow-hidden">
              <TutorChat
                lesson={currentLesson}
                language={currentLesson.codeLanguage || currentTrack?.language?.toLowerCase() || 'text'}
                currentCode={chatHistory[currentLesson.id]?.lastCode ?? currentLesson.challenge?.starterCode ?? ''}
              />
            </aside>
          )}
        </main>
        </>
        )}
      </div>

      {xpFlash !== null && (
        <div className="fixed bottom-8 right-8 z-50 pointer-events-none">
          <div className="px-5 py-2.5 bg-mauve rounded-full text-base font-bold text-sm
            shadow-xl shadow-mauve/40 animate-bounce">
            +{xpFlash} XP 🎉
          </div>
        </div>
      )}
    </div>
  );
};

export default TutorPanel;
