import { ipcMain } from 'electron';
import {
  type McpServerConfig,
  upsertMcpServer,
  removeMcpServer,
} from '../mcp/mcp-config';
import { mcpClientManager } from '../mcp/mcp-client-manager';

const SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Register IPC handlers for managing MCP servers, tool pins, and audit logs. */
export function registerMcpHandlers(): void {
  ipcMain.handle('mcp:list-servers', async () => {
    return mcpClientManager.listStatuses();
  });

  ipcMain.handle('mcp:upsert-server', async (_event, cfg: McpServerConfig) => {
    if (!cfg || typeof cfg.id !== 'string' || !SERVER_ID_RE.test(cfg.id)) {
      return {
        success: false,
        error: 'Invalid server id: must match /^[a-zA-Z0-9_-]{1,64}$/',
      };
    }
    try {
      const server = upsertMcpServer(cfg);
      return {
        success: true,
        server,
        statuses: mcpClientManager.listStatuses(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:remove-server', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return { success: false, error: 'Invalid server id' };
    }
    try {
      await mcpClientManager.disconnectServer(id);
      removeMcpServer(id);
      return {
        success: true,
        statuses: mcpClientManager.listStatuses(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:connect', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return { success: false, error: 'Invalid server id' };
    }
    try {
      return await mcpClientManager.connectServer(id);
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:disconnect', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return { success: false, error: 'Invalid server id' };
    }
    try {
      await mcpClientManager.disconnectServer(id);
      return {
        success: true,
        statuses: mcpClientManager.listStatuses(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:approve-pin', async (_event, serverId: string, toolName: string) => {
    if (typeof serverId !== 'string' || !serverId || typeof toolName !== 'string' || !toolName) {
      return { success: false, error: 'Invalid serverId or toolName' };
    }
    try {
      return await mcpClientManager.approveToolPin(serverId, toolName);
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('mcp:audit-log', async () => {
    return mcpClientManager.getAuditLog();
  });
}
