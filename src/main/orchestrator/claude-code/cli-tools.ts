/**
 * Vibe's agents list their tools by Vibe's own names (read_file, edit_file, bash, …). A
 * command-line coding tool has its own names for the same abilities. This turns what an
 * agent may do into the matching tools of the CLI: reading always, changing files when the
 * agent can change files, running commands when the agent can run commands.
 */
export interface CliToolGroups {
  read: readonly string[];
  write: readonly string[];
  exec: readonly string[];
}

const VIBE_WRITE = new Set(['write_file', 'edit_file']);
const VIBE_EXEC = new Set(['bash']);

/**
 * How much may run without a person saying yes. During a CLI turn nobody can be asked, so
 * a tool that is not allowed is refused and the person is told afterwards.
 *  - 'all': whatever the agent is able to do.
 *  - 'edits': reading and changing files; running commands is left to the CLI's own mode.
 *  - 'read': reading only.
 */
export type CliApproval = 'all' | 'edits' | 'read';

/** Vibe's three approval settings as what a CLI turn may do unasked. */
export function cliApproval(mode: string | undefined): CliApproval {
  return mode === 'autoApproveAll' ? 'all' : mode === 'allReqApproval' ? 'read' : 'edits';
}

export function cliToolsFor(agentTools: readonly string[], groups: CliToolGroups, approval: CliApproval = 'all'): string[] {
  const tools = [...groups.read];
  if (approval !== 'read' && agentTools.some((t) => VIBE_WRITE.has(t))) tools.push(...groups.write);
  if (approval === 'all' && agentTools.some((t) => VIBE_EXEC.has(t))) tools.push(...groups.exec);
  return tools;
}
