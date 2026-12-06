/**
 * types.ts — shared fleet types for vibe's loop-execution role.
 *
 * Capabilities are opaque, exact-match strings (darkwarden enforces child ⊆ parent
 * by set-subset). Vibe's convention:
 *   loop:execute  — gate: the holder may launch a claude-code loop at all
 *   tools:read    — the loop may use read-only tools
 *   tools:write   — the loop may use file-mutating tools
 *   tools:exec    — the loop may use execution tools (Bash / Task)
 */

export const CAP_LOOP_EXECUTE = 'loop:execute';
export const CAP_TOOLS_READ = 'tools:read';
export const CAP_TOOLS_WRITE = 'tools:write';
export const CAP_TOOLS_EXEC = 'tools:exec';

export interface FleetConfig {
  /** darkwarden authority base URL (e.g. https://host:8200). */
  darkwardenURL: string;
  /** Single-use operator-issued join token, consumed on first enrollment only. */
  joinToken?: string;
  /** darkwarden server CA (PEM contents), distributed out-of-band with the token. */
  trustCA?: string;
  /** Directory the SVID (cert/key/ca/meta) is persisted to. */
  svidDir: string;
  /** Marshald base URL for self-registration and progress ingest (mutual TLS). */
  marshaldURL?: string;
  /** Identity name this agent enrolls/registers under (must match its join token). */
  agentName: string;
  /** This agent's own reachable https endpoint, advertised to marshald at registration. */
  apiEndpoint: string;
  /** How often the in-app reaper polls darkwarden's denylist (ms). */
  denylistPollMs: number;
}

export interface LoopParams {
  /** Absolute path of the workspace the loop runs in. */
  workspace: string;
  /** The task / prompt driving the claude-code loop. */
  prompt: string;
  /** Optional model override passed to the claude CLI. */
  model?: string;
  /**
   * Requested tool capabilities for this loop (subset of vibe's own). Defaults to
   * the tool capabilities vibe holds. darkwarden rejects any request exceeding the
   * parent's grant.
   */
  capabilities?: string[];
  /** Marshald task id used to correlate streamed progress; defaults to the loop id. */
  taskId?: string;
}

export type LoopStatus = 'running' | 'completed' | 'failed' | 'aborted';

/** Public, serializable snapshot of a loop's state. */
export interface LoopSnapshot {
  loopId: string;
  childName: string;
  taskId: string;
  status: LoopStatus;
  workspace: string;
  capabilities: string[];
  allowedTools: string[];
  startedAt: number;
  endedAt?: number;
  output: string;
  error?: string;
  exitCode?: number | null;
  numTurns?: number;
}
