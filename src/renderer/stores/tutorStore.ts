import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { ChatEntry, TodoItem } from '../components/shared/useChatSession';

// Conditionally load vibeStorage (only available in Electron/Node context)
let vibeStorage: any = undefined;
try {
  vibeStorage = require('./vibe-storage').vibeStorage;
} catch {
  // In browser/Vite build context, vibeStorage will be undefined
  // Zustand will fall back to localStorage
}

export type PedagogicalStyle = 'socratic' | 'direct' | 'coaching' | 'creative';
export type LearningDepth = 'beginner' | 'intermediate' | 'expert' | 'warrior' | 'master';
export type MasteryPath = 'malware_dev' | 'exploit_dev' | 'pentesting' | 'secure_coding';
export type TutorCourse =
  | 'python' | 'javascript' | 'go' | 'typescript' | 'perl'
  | 'ruby' | 'php' | 'zig' | 'rust' | 'c' | 'cpp'
  | 'assembly' | 'nodejs' | 'postgresql' | 'none';

/** Per-lesson engagement tracking */
export interface LessonProgress {
  startedAt: number;       // timestamp when first opened
  completedAt?: number;    // timestamp when completed
  attempts: number;        // number of challenge submission attempts
  hintsUsed: number;       // number of hints requested
  timeSpentMs: number;     // cumulative time in the lesson
}

/** Completed-lesson history entry */
export interface HistoryEntry {
  lessonId: string;
  completedAt: number;
  xpEarned: number;
}

/** A single message in the tutor chat */
export interface TutorChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  /** Quick action that generated this message (if any) */
  quickAction?: string;
}

/** Test result snapshot for context injection */
export interface TestResultSnapshot {
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
}

/** A single blank in an instructor-mode scaffolded exercise */
export interface InstructorBlank {
  index: number;
  /** Marker string in the code, e.g. "YOUR_TURN_1" */
  marker: string;
  /** What the user needs to implement */
  description: string;
  /** Hint for this specific blank */
  hint: string;
  /** The concept being tested */
  concept: string;
}

/** Per-lesson instructor mode state (cached scaffold) */
export interface InstructorLessonState {
  scaffoldedCode: string;
  explanation: string;
  blanks: InstructorBlank[];
  completedBlanks: number[];
  tier: 'guided' | 'supported' | 'independent';
}

/** Per-lesson chat state */
export interface LessonChatState {
  messages: TutorChatMessage[];
  /** Student's current code in the editor */
  lastCode?: string;
  /** Last test results for context injection */
  lastTestResults?: TestResultSnapshot[];
  /** Rich shared-transcript entries (user/assistant/tool) — persisted so the
   *  full tool-call transcript survives lesson switches and panel reopen. */
  transcript?: ChatEntry[];
  /** TODO list snapshot that accompanied the transcript */
  transcriptTodos?: TodoItem[];
}

export interface TutorState {
  // Phase 2 (adaptive difficulty) — reserved, not yet consumed by UI
  style: PedagogicalStyle;
  depth: LearningDepth;

  masteryPath: MasteryPath;
  activeCourse: TutorCourse;

  /** Course-level lesson index (which lesson index the user is on per course) */
  courseProgress: Record<TutorCourse, number>;

  /** Per-lesson detailed progress (keyed by lessonId) */
  lessonProgress: Record<string, LessonProgress>;

  /** Completed lesson history, most recent first (capped at 50 entries) */
  history: HistoryEntry[];

  completedLessons: string[];
  currentLessonId: string | null;
  quizPassed: Record<string, boolean>;
  challengePassed: Record<string, boolean>;
  bonusPassed: Record<string, boolean>;

  /** Per-lesson chat history (keyed by lessonId, capped at 50 messages each) */
  chatHistory: Record<string, LessonChatState>;
  /** Whether instructor mode is enabled globally (persisted) */
  instructorMode: boolean;
  /** Per-lesson instructor mode scaffold cache */
  instructorState: Record<string, InstructorLessonState>;

  /** Whether the tutor chat panel is open */
  chatOpen: boolean;
  /** Whether the tutor is currently generating a response */
  chatStreaming: boolean;
  /** Accumulated streaming text for current response */
  chatStreamText: string;

  setChatOpen: (open: boolean) => void;
  toggleChat: () => void;
  addChatMessage: (lessonId: string, message: TutorChatMessage) => void;
  /** Persist the rich shared transcript (entries + todos) for a lesson */
  saveChatTranscript: (lessonId: string, transcript: ChatEntry[], todos: TodoItem[]) => void;
  updateChatCode: (lessonId: string, code: string) => void;
  updateChatTestResults: (lessonId: string, results: TestResultSnapshot[]) => void;
  setChatStreaming: (streaming: boolean) => void;
  setChatStreamText: (text: string) => void;
  clearChatHistory: (lessonId: string) => void;

  setInstructorMode: (enabled: boolean) => void;
  setInstructorState: (lessonId: string, state: InstructorLessonState) => void;
  completeBlank: (lessonId: string, blankIndex: number) => void;
  clearInstructorState: (lessonId: string) => void;

  setStyle: (style: PedagogicalStyle) => void;
  setDepth: (depth: LearningDepth) => void;
  setMasteryPath: (path: MasteryPath) => void;
  setCourse: (course: TutorCourse) => void;
  setCourseProgress: (course: TutorCourse, lessonIndex: number) => void;

  /** Mark a lesson as opened; sets startedAt if not already set */
  startLesson: (lessonId: string) => void;
  /** Increment challenge submission attempts for a lesson */
  recordAttempt: (lessonId: string) => void;
  /** Increment hints-used counter for a lesson */
  recordHint: (lessonId: string) => void;
  /** Mark a lesson complete; sets completedAt, pushes to history */
  completeLesson: (lessonId: string, xpEarned?: number) => void;

  setCurrentLesson: (lessonId: string | null) => void;
  passQuiz: (lessonId: string) => void;
  passChallenge: (lessonId: string) => void;
  passBonus: (lessonId: string) => void;
}

const EMPTY_LESSON_PROGRESS = (): LessonProgress => ({
  startedAt: Date.now(),
  attempts: 0,
  hintsUsed: 0,
  timeSpentMs: 0,
});

export const useTutorStore = create<TutorState>()(
  persist(
    (set) => ({
      // Phase 2 (adaptive difficulty) — reserved, not yet consumed by UI
      style: 'coaching',
      depth: 'intermediate',

      masteryPath: 'secure_coding',
      activeCourse: 'none',
      courseProgress: {
        python: 0, javascript: 0, go: 0, typescript: 0, perl: 0,
        ruby: 0, php: 0, zig: 0, rust: 0, c: 0, cpp: 0,
        assembly: 0, nodejs: 0, postgresql: 0, none: 0,
      },
      lessonProgress: {},
      history: [],
      completedLessons: [],
      currentLessonId: null,
      quizPassed: {},
      challengePassed: {},
      bonusPassed: {},
      instructorMode: false,
      instructorState: {},
      chatHistory: {},
      chatOpen: false,
      chatStreaming: false,
      chatStreamText: '',

      setChatOpen: (chatOpen) => set({ chatOpen }),
      toggleChat: () => set((s) => ({ chatOpen: !s.chatOpen })),
      addChatMessage: (lessonId, message) => set((s) => {
        const existing = s.chatHistory[lessonId] ?? { messages: [] };
        const messages = [...existing.messages, message].slice(-50);
        return { chatHistory: { ...s.chatHistory, [lessonId]: { ...existing, messages } } };
      }),
      saveChatTranscript: (lessonId, transcript, todos) => set((s) => {
        const existing = s.chatHistory[lessonId] ?? { messages: [] };
        // Cap at the last 60 entries to bound localStorage growth.
        const capped = transcript.slice(-60);
        return { chatHistory: { ...s.chatHistory, [lessonId]: { ...existing, transcript: capped, transcriptTodos: todos } } };
      }),
      updateChatCode: (lessonId, code) => set((s) => {
        const existing = s.chatHistory[lessonId] ?? { messages: [] };
        return { chatHistory: { ...s.chatHistory, [lessonId]: { ...existing, lastCode: code } } };
      }),
      updateChatTestResults: (lessonId, results) => set((s) => {
        const existing = s.chatHistory[lessonId] ?? { messages: [] };
        return { chatHistory: { ...s.chatHistory, [lessonId]: { ...existing, lastTestResults: results } } };
      }),
      setChatStreaming: (chatStreaming) => set({ chatStreaming }),
      setChatStreamText: (chatStreamText) => set({ chatStreamText }),
      clearChatHistory: (lessonId) => set((s) => {
        const updated = { ...s.chatHistory };
        delete updated[lessonId];
        return { chatHistory: updated };
      }),

      setInstructorMode: (instructorMode) => set({ instructorMode }),
      setInstructorState: (lessonId, state) => set((s) => {
        // Cap cached scaffolds at 10 entries to limit localStorage bloat
        const entries = Object.entries(s.instructorState);
        const trimmed = entries.length >= 10
          ? Object.fromEntries(entries.slice(-9))
          : s.instructorState;
        return { instructorState: { ...trimmed, [lessonId]: state } };
      }),
      completeBlank: (lessonId, blankIndex) => set((s) => {
        const existing = s.instructorState[lessonId];
        if (!existing) return s;
        const completed = existing.completedBlanks.includes(blankIndex)
          ? existing.completedBlanks
          : [...existing.completedBlanks, blankIndex];
        return {
          instructorState: {
            ...s.instructorState,
            [lessonId]: { ...existing, completedBlanks: completed },
          },
        };
      }),
      clearInstructorState: (lessonId) => set((s) => {
        const updated = { ...s.instructorState };
        delete updated[lessonId];
        return { instructorState: updated };
      }),

      setStyle: (style) => set({ style }),
      setDepth: (depth) => set({ depth }),
      setMasteryPath: (masteryPath) => set({ masteryPath }),
      setCourse: (activeCourse) => set({ activeCourse }),
      setCourseProgress: (course, lessonIndex) => set((state) => ({
        courseProgress: { ...state.courseProgress, [course]: lessonIndex },
      })),

      startLesson: (lessonId) => set((state) => {
        const existing = state.lessonProgress[lessonId];
        if (existing) return state; // already started, don't reset startedAt
        return {
          lessonProgress: {
            ...state.lessonProgress,
            [lessonId]: EMPTY_LESSON_PROGRESS(),
          },
        };
      }),

      recordAttempt: (lessonId) => set((state) => {
        const existing = state.lessonProgress[lessonId] ?? EMPTY_LESSON_PROGRESS();
        return {
          lessonProgress: {
            ...state.lessonProgress,
            [lessonId]: { ...existing, attempts: existing.attempts + 1 },
          },
        };
      }),

      recordHint: (lessonId) => set((state) => {
        const existing = state.lessonProgress[lessonId] ?? EMPTY_LESSON_PROGRESS();
        return {
          lessonProgress: {
            ...state.lessonProgress,
            [lessonId]: { ...existing, hintsUsed: existing.hintsUsed + 1 },
          },
        };
      }),

      completeLesson: (lessonId, xpEarned = 0) => set((state) => {
        if (state.completedLessons.includes(lessonId)) return state;
        const now = Date.now();
        const existing = state.lessonProgress[lessonId] ?? EMPTY_LESSON_PROGRESS();
        const timeSpentMs = existing.startedAt ? now - existing.startedAt : 0;
        const updatedProgress: LessonProgress = {
          ...existing,
          completedAt: now,
          timeSpentMs,
        };
        const entry: HistoryEntry = { lessonId, completedAt: now, xpEarned };
        return {
          completedLessons: [...state.completedLessons, lessonId],
          lessonProgress: {
            ...state.lessonProgress,
            [lessonId]: updatedProgress,
          },
          history: [entry, ...state.history].slice(0, 50),
        };
      }),

      setCurrentLesson: (currentLessonId) => set({ currentLessonId }),
      passQuiz: (lessonId) => set((state) => ({
        quizPassed: { ...state.quizPassed, [lessonId]: true },
      })),
      passChallenge: (lessonId) => set((state) => ({
        challengePassed: { ...state.challengePassed, [lessonId]: true },
      })),
      passBonus: (lessonId) => set((state) => ({
        bonusPassed: { ...state.bonusPassed, [lessonId]: true },
      })),
    }),
    {
      name: 'vibe-tutor',
      storage: vibeStorage,
      partialize: (state) => ({
        style: state.style,
        depth: state.depth,
        masteryPath: state.masteryPath,
        activeCourse: state.activeCourse,
        courseProgress: state.courseProgress,
        lessonProgress: state.lessonProgress,
        history: state.history,
        completedLessons: state.completedLessons,
        currentLessonId: state.currentLessonId,
        quizPassed: state.quizPassed,
        challengePassed: state.challengePassed,
        bonusPassed: state.bonusPassed,
        instructorMode: state.instructorMode,
        instructorState: state.instructorState,
        chatHistory: state.chatHistory,
        chatOpen: state.chatOpen,
      }),
    },
  ),
);
