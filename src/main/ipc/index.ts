import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import { registerFileHandlers } from './files';
import { registerTerminalHandlers, teardownTerminalHandlers } from './terminal';
import { registerAIHandlers } from './ai';
import { registerBinaryHandlers } from './binary';
import { registerTutorHandlers } from './tutor';
import { registerSystemHandlers } from './system';
import { registerMcpHandlers } from './mcp';
import { registerWorkspaceExtHandlers } from './workspace-ext';
import { registerMediaHandlers, teardownMediaHandlers } from './media';
import { mcpClientManager } from '../mcp/mcp-client-manager';
import { arenaManager } from '../orchestrator/arena-manager';
import { sshWorkspaceManager } from '../remote/ssh-workspace';

/** Register all main-process IPC handlers across domain modules. */
export function setupIPCHandlers(window: BrowserWindow): void {
  registerFileHandlers(window);
  registerTerminalHandlers(window);
  registerAIHandlers(window);
  registerBinaryHandlers();
  registerTutorHandlers();
  registerSystemHandlers(window);
  registerMcpHandlers();
  registerWorkspaceExtHandlers();
  registerMediaHandlers(window);
  log.info('IPC handlers registered');
}

/** Dispose active PTY processes and debugger session cleanly on app quit. */
export function teardownIPCHandlers(): void {
  teardownTerminalHandlers();
  teardownMediaHandlers();
  void mcpClientManager.disconnectAll();
  void arenaManager.cleanupAll();
  void sshWorkspaceManager.disconnectAll();
}
