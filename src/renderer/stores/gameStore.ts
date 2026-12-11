import { logger } from '../utils/logger';
const log = logger.child('GameStore');
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { SKILL_TREE } from '../data/skillTreeData';

// Conditionally load vibeStorage (only available in Electron/Node context)
let vibeStorage: any = undefined;
try {
  vibeStorage = require('./vibe-storage').vibeStorage;
} catch {
  // In browser/Vite build context, vibeStorage will be undefined
  // Zustand will fall back to localStorage
}

export interface Achievement {
  id: string;
  name: string;
  description: string;
  icon: string;
  xpReward?: number;
  unlocked: boolean;
  unlockedAt?: number;
}

export interface Quest {
  id: string;
  name: string;
  description: string;
  xpReward: number;
  completed: boolean;
  daily: boolean;
}

export interface GameStats {
  xp: number;
  totalXpEarned: number;
  achievements: Achievement[];
  quests: Quest[];
  streak: number;
  lastActiveDate: string;
  solvedChallenges: string[];
  unlockedSkills: string[];
  usedProviders: string[];
  gems: number;
  masteries: Record<string, number>; // masteryId -> level (0-100)
  actionsCount: {
    codeWritten: number;
    bugsFixed: number;
    aiInteractions: number;
    binariesAnalyzed: number;
    exploitsBuilt: number;
    terminalCommands: number;
    filesOpened: number;
    ctfToolsUsed: number;
  };
  /** Per-day action counts — reset on day change, used for daily quest thresholds */
  dailyActionsCount: {
    codeWritten: number;
    bugsFixed: number;
    aiInteractions: number;
    binariesAnalyzed: number;
    exploitsBuilt: number;
    terminalCommands: number;
    filesOpened: number;
    ctfToolsUsed: number;
  };
  /** ISO Monday date (YYYY-MM-DD) for the active weekly quest period */
  weekStartDate?: string;
  /** Per-week action counts — reset on week change, used for weekly quest thresholds */
  weeklyActionsCount?: {
    codeWritten: number;
    bugsFixed: number;
    aiInteractions: number;
    binariesAnalyzed: number;
    exploitsBuilt: number;
    terminalCommands: number;
    filesOpened: number;
    ctfToolsUsed: number;
  };
}

const ACHIEVEMENTS: Achievement[] = [
  { id: 'first_blood',        name: 'First Blood',        description: 'Fix your first bug',                     icon: '🩸',  unlocked: false },
  { id: 'code_warrior',       name: 'Code Warrior',       description: 'Write 1000 lines of code',               icon: '⚔️',  unlocked: false },
  { id: 'ai_whisperer',       name: 'AI Whisperer',       description: 'Have 50 AI interactions',                icon: '🤖',  unlocked: false },
  { id: 'decompiler_master',  name: 'Decompiler Master',  description: 'Analyze 10 binaries',                    icon: '🔍',  unlocked: false },
  { id: 'exploiter',          name: 'Exploiter',          description: 'Build your first exploit',               icon: '💥',  unlocked: false },
  { id: 'terminal_warrior',   name: 'Terminal Warrior',   description: 'Execute 100 terminal commands',          icon: '⌨️',  unlocked: false },
  { id: 'level_10',           name: 'Rising Star',        description: 'Reach level 10',                         icon: '⭐',  unlocked: false },
  { id: 'level_25',           name: 'Expert',             description: 'Reach level 25',                         icon: '🌟',  unlocked: false },
  { id: 'level_50',           name: 'Master',             description: 'Reach level 50',                         icon: '💎',  unlocked: false },
  { id: 'streak_7',           name: 'Dedicated',          description: 'Maintain a 7-day streak',               icon: '🔥',  unlocked: false },
  { id: 'streak_30',          name: 'Committed',          description: 'Maintain a 30-day streak',              icon: '🏆',  unlocked: false },
  { id: 'pwn_ninja',          name: 'PWN Ninja',          description: 'Successfully exploit 5 binaries',       icon: '🥷',  unlocked: false },
  { id: 'ctf_champion',       name: 'CTF Champion',       description: 'Use CTF tools 20 times',                icon: '🎮',  unlocked: false },
  { id: 'multi_ai',           name: 'Multi-Model',        description: 'Use 3 different AI providers',          icon: '🧠',  unlocked: false },
  { id: 'file_hoarder',       name: 'File Hoarder',       description: 'Open 100 different files',              icon: '📂',  unlocked: false },
  // Tutor achievements
  { id: 'first_lesson',       name: 'First Steps',        description: 'Complete your first lesson',             icon: '📖',  xpReward: 50,  unlocked: false },
  { id: 'quiz_master',        name: 'Quiz Master',        description: 'Pass 10 quizzes',                        icon: '🎯',  xpReward: 150, unlocked: false },
  { id: 'code_runner',        name: 'Code Runner',        description: 'Pass 10 code challenges',                icon: '🏃',  xpReward: 150, unlocked: false },
  { id: 'polyglot',           name: 'Polyglot',           description: 'Complete lessons in 3 different languages', icon: '🌐', xpReward: 200, unlocked: false },
  { id: 'dedicated_learner',  name: 'Dedicated Learner',  description: 'Complete 25 lessons',                    icon: '📚',  xpReward: 300, unlocked: false },
  { id: 'track_star',         name: 'Track Star',         description: 'Complete an entire language track',      icon: '🏅',  xpReward: 500, unlocked: false },
  { id: 'no_hints',           name: 'No Hints Needed',    description: 'Complete 5 challenges without using hints', icon: '🧩', xpReward: 200, unlocked: false },
  { id: 'perfect_tests',      name: 'Perfect Score',      description: 'Pass all tests on first submission',     icon: '✅',  xpReward: 100, unlocked: false },
];

const DEFAULT_QUESTS: Quest[] = [
  { id: 'daily_code',     name: 'Daily Code',       description: 'Write 100 lines of code today',    xpReward: 100,  completed: false, daily: true  },
  { id: 'daily_ai',       name: 'AI Companion',     description: 'Ask Vibe 5 questions',       xpReward: 75,   completed: false, daily: true  },
  { id: 'daily_exploit',  name: 'Exploit Practice', description: 'Run an exploit or binary test',    xpReward: 150,  completed: false, daily: true  },
  { id: 'daily_terminal', name: 'Terminal Master',  description: 'Execute 10 terminal commands',     xpReward: 50,   completed: false, daily: true  },
  { id: 'weekly_master',    name: 'Week Master',       description: 'Reach level 5 this week',          xpReward: 500,  completed: false, daily: false },
  { id: 'weekly_binary',   name: 'Binary Hunter',     description: 'Analyze 3 binaries this week',     xpReward: 300,  completed: false, daily: false },
  // Tutor quests
  { id: 'daily_lesson',    name: 'Daily Lesson',      description: 'Complete 1 lesson today',          xpReward: 25,   completed: false, daily: true  },
  { id: 'daily_challenge', name: 'Daily Challenge',   description: 'Pass a code challenge today',      xpReward: 25,   completed: false, daily: true  },
  { id: 'weekly_5_lessons',name: 'Study Session',     description: 'Complete 5 lessons this week',     xpReward: 100,  completed: false, daily: false },
  { id: 'weekly_new_lang', name: 'Language Explorer', description: 'Try a lesson in a new language',   xpReward: 75,   completed: false, daily: false },
];

export const calculateLevel = (xp: number): { level: number; xpForNext: number; progress: number } => {
  let level = 1;
  let xpRequired = 100;
  let totalRequired = 100;
  while (totalRequired <= xp && level < 100) {
    level++;
    xpRequired = Math.floor(100 * Math.pow(1.5, level - 1));
    totalRequired += xpRequired;
  }
  const xpForNext = totalRequired - xp;
  const prevTotal = totalRequired - xpRequired;
  const progress = ((xp - prevTotal) / xpRequired) * 100;
  return { level, xpForNext, progress: Math.max(0, Math.min(100, progress)) };
};

// Skills unlock automatically once their XP threshold is met and all prerequisites
// are themselves unlocked. Cascades (a freshly-unlocked node can satisfy another's
// prerequisite in the same pass), so callers get the full transitive closure.
export const computeUnlockedSkills = (xp: number, current: string[]): string[] => {
  const unlocked = new Set(current);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of SKILL_TREE) {
      if (unlocked.has(node.id)) continue;
      if (xp < node.xpRequired) continue;
      if (!node.prerequisites.every(id => unlocked.has(id))) continue;
      unlocked.add(node.id);
      changed = true;
    }
  }
  return Array.from(unlocked);
};

interface GameState {
  stats: GameStats;
  recentXPGain: { amount: number; source: string; timestamp: number } | null;
  showLevelUp: boolean;
  levelUpLevel: number;
  newAchievement: Achievement | null;

  addXP: (amount: number, source: string) => void;
  syncSkillUnlocks: () => void;
  incrementAction: (action: keyof GameStats['actionsCount']) => void;
  unlockAchievement: (achievementId: string) => void;
  completeQuest: (questId: string) => void;
  setRecentXPGain: (gain: { amount: number; source: string; timestamp: number } | null) => void;
  setShowLevelUp: (show: boolean) => void;
  setNewAchievement: (achievement: Achievement | null) => void;
  recordProviderUse: (provider: string) => void;
  solveChallenge: (challengeId: string) => void;
  addGems: (amount: number, source: string) => void;
  incrementMastery: (id: string, amount: number) => void;
  /** Load stats from main process (IPC getStats) */
  loadStats: (stats: Partial<GameStats>) => void;
  /** Fetch stats from main process and merge into local state */
  syncStatsFromMain: () => Promise<void>;
  /** Persist current stats to main process */
  saveStatsToMain: () => Promise<void>;
  /**
   * Check and unlock tutor achievements based on current progress.
   * Call this after any tutor event (lesson complete, quiz pass, etc.).
   *
   * @param completedLessons  All lesson IDs completed so far (including current)
   * @param completedLanguages  Language IDs for which lessons have been completed
   * @param quizzesPassed  Total quizzes passed so far
   * @param challengesPassed  Total code challenges passed so far
   * @param hintsUsedInChallenge  Whether hints were used in the current challenge
   * @param noHintChallengesCount  Total challenges completed without hints so far
   * @param perfectFirstSubmission  Whether the current submission passed all tests on the first attempt
   * @param trackCompleted  Whether a full language track was just completed
   */
  checkTutorAchievements: (params: {
    completedLessons: string[];
    completedLanguages: string[];
    quizzesPassed: number;
    challengesPassed: number;
    hintsUsedInChallenge: boolean;
    noHintChallengesCount: number;
    perfectFirstSubmission: boolean;
    trackCompleted: boolean;
  }) => void;
}

const emptyActionsCount = (): GameStats['actionsCount'] => ({
  codeWritten: 0,
  bugsFixed: 0,
  aiInteractions: 0,
  binariesAnalyzed: 0,
  exploitsBuilt: 0,
  terminalCommands: 0,
  filesOpened: 0,
  ctfToolsUsed: 0,
});

const getWeekStartDate = (date = new Date()): string => {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay(); // 0 = Sun, 1 = Mon, ...
  const diff = (day + 6) % 7; // Days since Monday
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().split('T')[0];
};

const getDefaultStats = (): GameStats => ({
  xp: 0,
  totalXpEarned: 0,
  achievements: ACHIEVEMENTS,
  quests: DEFAULT_QUESTS,
  streak: 0,
  lastActiveDate: new Date().toISOString().split('T')[0],
  weekStartDate: getWeekStartDate(),
  solvedChallenges: [],
  unlockedSkills: [],
  usedProviders: [],
  actionsCount: emptyActionsCount(),
  dailyActionsCount: emptyActionsCount(),
  weeklyActionsCount: emptyActionsCount(),
  gems: 0,
  masteries: {
    'malware_dev': 0,
    'exploit_dev': 0,
    'pentesting': 0,
    'secure_coding': 0
  },
});

export const useGameStore = create<GameState>()(
  persist(
    (set, get) => ({
  stats: getDefaultStats(),
  recentXPGain: null,
  showLevelUp: false,
  levelUpLevel: 1,
  newAchievement: null,

  addXP: (amount, source) => {
    let didLevelUp = false;
    let reachedLevel = 1;
    set((state) => {
      const newXP = state.stats.xp + amount;
      const { level: newLevel } = calculateLevel(newXP);
      const { level: oldLevel } = calculateLevel(state.stats.xp);
      const leveledUp = newLevel > oldLevel;
      didLevelUp = leveledUp;
      reachedLevel = newLevel;

      const newStats = { ...state.stats, xp: newXP, totalXpEarned: state.stats.totalXpEarned + amount };
      // Auto-unlock any skills whose XP threshold + prerequisites are now satisfied.
      newStats.unlockedSkills = computeUnlockedSkills(newXP, state.stats.unlockedSkills ?? []);

      // Check level achievements
      ([['level_10', 10], ['level_25', 25], ['level_50', 50]] as [string, number][]).forEach(([id, threshold]) => {
        if (newLevel >= threshold) {
          const idx = newStats.achievements.findIndex(a => a.id === id);
          if (idx >= 0 && !newStats.achievements[idx].unlocked) {
            newStats.achievements = newStats.achievements.map((a, i) =>
              i === idx ? { ...a, unlocked: true, unlockedAt: Date.now() } : a
            );
          }
        }
      });

      return {
        stats: newStats,
        recentXPGain: { amount, source, timestamp: Date.now() },
        showLevelUp: state.showLevelUp || leveledUp,
        levelUpLevel: leveledUp ? newLevel : state.levelUpLevel,
      };
    });
    // Reward Gems only when this XP gain actually triggered a level up
    if (didLevelUp) {
      get().addGems(50, `Level Up to ${reachedLevel}`);
    }
    // Evaluate weekly_master ("Reach level 5 this week")
    if (reachedLevel >= 5 && !get().stats.quests.find(q => q.id === 'weekly_master')?.completed) {
      get().completeQuest('weekly_master');
    }
  },

  // Retroactively unlock skills for already-earned XP (existing users / on mount).
  syncSkillUnlocks: () => {
    set((state) => {
      const unlockedSkills = computeUnlockedSkills(state.stats.xp, state.stats.unlockedSkills ?? []);
      if (unlockedSkills.length === (state.stats.unlockedSkills ?? []).length) return state;
      return { stats: { ...state.stats, unlockedSkills } };
    });
  },

  incrementAction: (action) => {
    // Increment lifetime, daily, and weekly counters
    set((state) => ({
      stats: {
        ...state.stats,
        actionsCount: {
          ...state.stats.actionsCount,
          [action]: state.stats.actionsCount[action] + 1,
        },
        dailyActionsCount: {
          ...state.stats.dailyActionsCount,
          [action]: (state.stats.dailyActionsCount?.[action] ?? 0) + 1,
        },
        weeklyActionsCount: {
          ...(state.stats.weeklyActionsCount ?? emptyActionsCount()),
          [action]: (state.stats.weeklyActionsCount?.[action] ?? 0) + 1,
        },
      },
    }));

    // Achievements use lifetime counts
    const { stats, unlockAchievement } = get();
    const counts = stats.actionsCount;
    if (action === 'bugsFixed'       && counts.bugsFixed >= 1)        unlockAchievement('first_blood');
    if (action === 'aiInteractions'  && counts.aiInteractions >= 50)  unlockAchievement('ai_whisperer');
    if (action === 'binariesAnalyzed'&& counts.binariesAnalyzed >= 10) unlockAchievement('decompiler_master');
    if (action === 'exploitsBuilt'   && counts.exploitsBuilt >= 1)    unlockAchievement('exploiter');
    if (action === 'exploitsBuilt'   && counts.exploitsBuilt >= 5)    unlockAchievement('pwn_ninja');
    if (action === 'codeWritten'     && counts.codeWritten >= 1000)   unlockAchievement('code_warrior');
    if (action === 'terminalCommands'&& counts.terminalCommands >= 100) unlockAchievement('terminal_warrior');
    if (action === 'filesOpened'     && counts.filesOpened >= 100)    unlockAchievement('file_hoarder');
    if (action === 'ctfToolsUsed'    && counts.ctfToolsUsed >= 20)   unlockAchievement('ctf_champion');

    // Reset daily & weekly quests/counters on date rollover (must run BEFORE completion checks)
    const todayStr = new Date().toISOString().split('T')[0];
    const currentWeekStr = getWeekStartDate();
    const { stats: currentStats } = get();
    if (currentStats.lastActiveDate !== todayStr) {
      const freshDaily = emptyActionsCount();
      freshDaily[action] = 1;
      set((state) => ({
        stats: {
          ...state.stats,
          quests: state.stats.quests.map(q => q.daily ? { ...q, completed: false } : q),
          dailyActionsCount: freshDaily,
        },
      }));
    }
    if (currentStats.weekStartDate && currentStats.weekStartDate !== currentWeekStr) {
      const freshWeekly = emptyActionsCount();
      freshWeekly[action] = 1;
      set((state) => ({
        stats: {
          ...state.stats,
          weekStartDate: currentWeekStr,
          quests: state.stats.quests.map(q => !q.daily ? { ...q, completed: false } : q),
          weeklyActionsCount: freshWeekly,
        },
      }));
    } else if (!currentStats.weekStartDate) {
      set((state) => ({
        stats: { ...state.stats, weekStartDate: currentWeekStr },
      }));
    }

    // Quest auto-completion checks use daily counts for daily quests & weekly counts for weekly quests
    const { stats: updatedStats, completeQuest } = get();
    const dailyCounts = updatedStats.dailyActionsCount ?? updatedStats.actionsCount;
    const weeklyCounts = updatedStats.weeklyActionsCount ?? updatedStats.actionsCount;

    if (action === 'aiInteractions' && dailyCounts.aiInteractions >= 5 &&
        !updatedStats.quests.find(q => q.id === 'daily_ai')?.completed) {
      completeQuest('daily_ai');
    }
    if (action === 'terminalCommands' && dailyCounts.terminalCommands >= 10 &&
        !updatedStats.quests.find(q => q.id === 'daily_terminal')?.completed) {
      completeQuest('daily_terminal');
    }
    if (action === 'exploitsBuilt' && dailyCounts.exploitsBuilt >= 1 &&
        !updatedStats.quests.find(q => q.id === 'daily_exploit')?.completed) {
      completeQuest('daily_exploit');
    }
    if (action === 'codeWritten' && dailyCounts.codeWritten >= 100 &&
        !updatedStats.quests.find(q => q.id === 'daily_code')?.completed) {
      completeQuest('daily_code');
    }
    if (action === 'binariesAnalyzed' && weeklyCounts.binariesAnalyzed >= 3 &&
        !updatedStats.quests.find(q => q.id === 'weekly_binary')?.completed) {
      completeQuest('weekly_binary');
    }

    // Update streak
    if (currentStats.lastActiveDate !== todayStr) {
      const lastDate = new Date(currentStats.lastActiveDate);
      const today = new Date(todayStr);
      const dayDiff = Math.floor((today.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));
      const newStreak = dayDiff === 1 ? currentStats.streak + 1 : 1;
      set((state) => ({
        stats: {
          ...state.stats,
          lastActiveDate: todayStr,
          streak: newStreak,
        },
      }));
      if (newStreak >= 7)  get().unlockAchievement('streak_7');
      if (newStreak >= 30) get().unlockAchievement('streak_30');
    }
  },

  unlockAchievement: (achievementId) => {
    let xpToAward = 0;
    set((state) => {
      const idx = state.stats.achievements.findIndex(a => a.id === achievementId);
      if (idx === -1 || state.stats.achievements[idx].unlocked) return state;
      const achievement = { ...state.stats.achievements[idx], unlocked: true, unlockedAt: Date.now() };
      xpToAward = achievement.xpReward ?? 0;
      return {
        stats: {
          ...state.stats,
          achievements: state.stats.achievements.map((a, i) => i === idx ? achievement : a),
        },
        newAchievement: achievement,
      };
    });
    if (xpToAward > 0) {
      get().addXP(xpToAward, `Achievement: ${achievementId}`);
    }
  },

  completeQuest: (questId) => {
    const state = get();
    const idx = state.stats.quests.findIndex(q => q.id === questId);
    if (idx === -1 || state.stats.quests[idx].completed) return;
    const quest = state.stats.quests[idx];
    set((s) => ({
      stats: {
        ...s.stats,
        quests: s.stats.quests.map((q, i) => i === idx ? { ...q, completed: true } : q),
      },
    }));
    get().addXP(quest.xpReward, `Quest: ${quest.name}`);
  },

  setRecentXPGain: (gain) => set({ recentXPGain: gain }),
  setShowLevelUp: (show) => set({ showLevelUp: show }),
  setNewAchievement: (achievement) => set({ newAchievement: achievement }),

  recordProviderUse: (provider) => {
    set((state) => {
      if (state.stats.usedProviders.includes(provider)) return state;
      const next = [...state.stats.usedProviders, provider];
      const newStats = { ...state.stats, usedProviders: next };
      return { stats: newStats };
    });
    const { stats: providerStats, unlockAchievement: unlockAch } = get();
    if (providerStats.usedProviders.length >= 3) unlockAch('multi_ai');
  },

  solveChallenge: (challengeId) => {
    set((state) => {
      if ((state.stats.solvedChallenges ?? []).includes(challengeId)) return state;
      return { stats: { ...state.stats, solvedChallenges: [...(state.stats.solvedChallenges ?? []), challengeId] } };
    });
  },

  addGems: (amount, _source) => {
    set((state) => ({
      stats: { ...state.stats, gems: state.stats.gems + amount }
    }));
    // Could add a toast or similar here in the future
  },

  incrementMastery: (id, amount) => {
    set((state) => {
      const current = state.stats.masteries[id] ?? 0;
      const next = Math.min(100, current + amount);
      return {
        stats: {
          ...state.stats,
          masteries: { ...state.stats.masteries, [id]: next }
        }
      };
    });
  },

  loadStats: (incoming) => {
    set((state) => {
      const defaults = getDefaultStats();
      const local = state.stats;
      const merged: GameStats = {
        ...defaults,
        ...local,
        ...incoming,
        xp: Math.max(local.xp ?? 0, incoming.xp ?? 0),
        totalXpEarned: Math.max(local.totalXpEarned ?? 0, incoming.totalXpEarned ?? 0),
        gems: Math.max(local.gems ?? 0, incoming.gems ?? 0),
        streak: Math.max(local.streak ?? 0, incoming.streak ?? 0),
        actionsCount: {
          ...defaults.actionsCount,
          ...(incoming.actionsCount ?? {}),
          ...Object.fromEntries(
            (Object.keys(defaults.actionsCount) as Array<keyof GameStats['actionsCount']>).map((k) => [
              k,
              Math.max(local.actionsCount?.[k] ?? 0, incoming.actionsCount?.[k] ?? 0),
            ]),
          ),
        } as GameStats['actionsCount'],
        dailyActionsCount: {
          ...defaults.dailyActionsCount,
          ...(local.dailyActionsCount ?? {}),
          ...(incoming.dailyActionsCount ?? {}),
        },
        weeklyActionsCount: {
          ...defaults.weeklyActionsCount!,
          ...(local.weeklyActionsCount ?? {}),
          ...(incoming.weeklyActionsCount ?? {}),
        },
        solvedChallenges: Array.from(new Set([...(local.solvedChallenges ?? []), ...(incoming.solvedChallenges ?? [])])),
        unlockedSkills: Array.from(new Set([...(local.unlockedSkills ?? []), ...(incoming.unlockedSkills ?? [])])),
        usedProviders: Array.from(new Set([...(local.usedProviders ?? []), ...(incoming.usedProviders ?? [])])),
      };

      // Merge achievements by id so stale main data never locks locally unlocked achievements or drops definitions
      const localAchMap = new Map((local.achievements ?? []).map((a) => [a.id, a]));
      const incomingAchMap = new Map((incoming.achievements ?? []).map((a) => [a.id, a]));
      merged.achievements = ACHIEVEMENTS.map((def) => {
        const l = localAchMap.get(def.id);
        const inc = incomingAchMap.get(def.id);
        const unlocked = Boolean(l?.unlocked || inc?.unlocked);
        const unlockedAt = l?.unlockedAt ?? inc?.unlockedAt;
        return { ...def, unlocked, ...(unlockedAt !== undefined ? { unlockedAt } : {}) };
      });

      // Merge quests by id so locally completed quests aren't reverted by stale main snapshots
      const localQuestMap = new Map((local.quests ?? []).map((q) => [q.id, q]));
      const incomingQuestMap = new Map((incoming.quests ?? []).map((q) => [q.id, q]));
      merged.quests = DEFAULT_QUESTS.map((def) => {
        const l = localQuestMap.get(def.id);
        const inc = incomingQuestMap.get(def.id);
        return { ...def, completed: Boolean(l?.completed || inc?.completed) };
      });

      return { stats: merged };
    });
  },

  syncStatsFromMain: async () => {
    try {
      const result = await window.electronAPI.getStats();
      if (result.success && result.stats) {
        get().loadStats(result.stats);
      }
    } catch (e) {
      console.warn('[gameStore] Failed to sync stats from main process:', e);
    }
  },

  saveStatsToMain: async () => {
    try {
      await window.electronAPI.saveStats(get().stats as unknown as Record<string, unknown>);
    } catch (e) {
      console.warn('[gameStore] Failed to save stats to main process:', e);
    }
  },

  checkTutorAchievements: ({ completedLessons, completedLanguages, quizzesPassed, challengesPassed, hintsUsedInChallenge, noHintChallengesCount, perfectFirstSubmission, trackCompleted }) => {
    const { unlockAchievement, completeQuest, stats } = get();

    // first_lesson — complete your first lesson
    if (completedLessons.length >= 1) {
      unlockAchievement('first_lesson');
    }

    // quiz_master — pass 10 quizzes
    if (quizzesPassed >= 10) {
      unlockAchievement('quiz_master');
    }

    // code_runner — pass 10 code challenges
    if (challengesPassed >= 10) {
      unlockAchievement('code_runner');
    }

    // polyglot — complete lessons in 3 different languages
    if (completedLanguages.length >= 3) {
      unlockAchievement('polyglot');
    }

    // dedicated_learner — complete 25 lessons
    if (completedLessons.length >= 25) {
      unlockAchievement('dedicated_learner');
    }

    // track_star — complete an entire language track
    if (trackCompleted) {
      unlockAchievement('track_star');
    }

    // no_hints — complete 5 challenges without using hints
    if (!hintsUsedInChallenge && noHintChallengesCount >= 5) {
      unlockAchievement('no_hints');
    }

    // perfect_tests — pass all tests on first submission
    if (perfectFirstSubmission) {
      unlockAchievement('perfect_tests');
    }

    // Quest: daily_lesson — complete 1 lesson today
    if (completedLessons.length >= 1 && !stats.quests.find(q => q.id === 'daily_lesson')?.completed) {
      completeQuest('daily_lesson');
    }

    // Quest: daily_challenge — pass a code challenge today
    if (challengesPassed >= 1 && !stats.quests.find(q => q.id === 'daily_challenge')?.completed) {
      completeQuest('daily_challenge');
    }

    // Quest: weekly_5_lessons — complete 5 lessons this week
    if (completedLessons.length >= 5 && !stats.quests.find(q => q.id === 'weekly_5_lessons')?.completed) {
      completeQuest('weekly_5_lessons');
    }

    // Quest: weekly_new_lang — try a lesson in a new language (triggered when >=1 language seen)
    if (completedLanguages.length >= 1 && !stats.quests.find(q => q.id === 'weekly_new_lang')?.completed) {
      completeQuest('weekly_new_lang');
    }
  },

    }),
    {
      name: 'vibe-game',
      storage: vibeStorage,
    },
  ),
);
