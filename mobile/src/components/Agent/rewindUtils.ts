export interface RewindableTurnRef {
  turnEntryId?: string;
  id?: string;
}

/**
 * Select the most recent rewindable turn identifier from the newest-first list
 * returned by `orchestrator:list-undo-turns`, preferring `turnEntryId` with a
 * legacy `id` fallback.
 */
export function selectLatestRewindTurnId(turns: readonly RewindableTurnRef[] | undefined | null): string | null {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const latest = turns[0];
  const candidate = latest?.turnEntryId ?? latest?.id;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null;
}
