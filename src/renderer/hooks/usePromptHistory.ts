import { useRef, useCallback } from 'react';

const MAX_HISTORY = 100;

export interface UsePromptHistoryResult {
  /** Call when the user sends a prompt. Adds it to history and resets navigation. */
  addToHistory: (prompt: string) => void;
  /**
   * Navigate backward (older). Returns the prompt to display, or null if already
   * at the oldest entry. On the first Up press, saves the current draft.
   */
  historyUp: (currentInput: string) => string | null;
  /**
   * Navigate forward (newer). Returns the prompt to display, or null if already
   * at the newest position (draft restored).
   */
  historyDown: () => string | null;
  /** Current navigation index (-1 = at draft / not navigating). */
  historyIndex: () => number;
}

/**
 * Reusable hook for shell-style prompt history navigation.
 *
 * History is stored newest-first internally so index 0 = most recent entry.
 * `historyIndex` -1 means the user is at the live draft (not navigating).
 */
export function usePromptHistory(): UsePromptHistoryResult {
  // history[0] = most recently sent prompt
  const history = useRef<string[]>([]);
  // -1 = at draft; 0..n-1 = navigating history
  const indexRef = useRef<number>(-1);
  // Saved draft before the user started navigating
  const draftRef = useRef<string>('');

  const addToHistory = useCallback((prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    // Avoid consecutive duplicates
    if (history.current[0] === trimmed) {
      indexRef.current = -1;
      draftRef.current = '';
      return;
    }
    history.current = [trimmed, ...history.current].slice(0, MAX_HISTORY);
    indexRef.current = -1;
    draftRef.current = '';
  }, []);

  const historyUp = useCallback((currentInput: string): string | null => {
    const hist = history.current;
    if (hist.length === 0) return null;

    if (indexRef.current === -1) {
      // First Up press — save draft
      draftRef.current = currentInput;
      indexRef.current = 0;
    } else if (indexRef.current < hist.length - 1) {
      indexRef.current += 1;
    } else {
      // Already at oldest — stay, return same entry
      return hist[indexRef.current];
    }

    return hist[indexRef.current];
  }, []);

  const historyDown = useCallback((): string | null => {
    if (indexRef.current === -1) return null;

    if (indexRef.current > 0) {
      indexRef.current -= 1;
      return history.current[indexRef.current];
    }

    // Back to draft
    indexRef.current = -1;
    return draftRef.current;
  }, []);

  const historyIndex = useCallback((): number => indexRef.current, []);

  return { addToHistory, historyUp, historyDown, historyIndex };
}
