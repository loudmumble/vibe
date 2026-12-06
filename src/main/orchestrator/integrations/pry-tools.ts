/**
 * Registers Pry MCP tools with Vibe's ToolRegistry so the agent loop can invoke them.
 *
 * Each Pry tool is registered with a `pry_` prefix (e.g. `pry_repeat`, `pry_scan`).
 * Tool parameters are derived from the MCP inputSchema JSON Schema objects.
 */

import log from 'electron-log';
import { ToolRegistry } from '../tool-registry';
import type { ToolParameter, ToolParameterType } from '../types';
import { getPryBridge } from './pry-bridge';
import type { PryTool } from './pry-bridge';

/**
 * Map a JSON Schema type string to ToolParameterType.
 */
function mapJsonSchemaType(schemaType: unknown): ToolParameterType {
  if (schemaType === 'number' || schemaType === 'integer') return 'number';
  if (schemaType === 'boolean') return 'boolean';
  if (schemaType === 'array') return 'string[]';
  return 'string';
}

/**
 * Convert MCP inputSchema (JSON Schema) to ToolParameter[].
 */
function schemaToParams(inputSchema: Record<string, unknown>): ToolParameter[] {
  const properties = (inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((inputSchema.required ?? []) as string[]);
  const params: ToolParameter[] = [];

  for (const [name, prop] of Object.entries(properties)) {
    params.push({
      name,
      type: mapJsonSchemaType(prop.type),
      description: (prop.description as string) || '',
      required: required.has(name),
    });
  }

  return params;
}

/**
 * Register all currently-available Pry tools with the given ToolRegistry.
 * Returns the number of tools registered, or 0 if the bridge is not connected.
 */
export function registerPryTools(toolRegistry: ToolRegistry): number {
  const bridge = getPryBridge();

  if (!bridge.connected) {
    log.warn('[pry-tools] Bridge not connected — skipping tool registration');
    return 0;
  }

  const pryTools: PryTool[] = bridge.getTools();
  let count = 0;

  for (const tool of pryTools) {
    const toolId = `pry_${tool.name}`;

    toolRegistry.register({
      id: toolId,
      description: `[Pry] ${tool.description}`,
      parameters: schemaToParams(tool.inputSchema),
      execute: async (args) => {
        try {
          const result = await bridge.callTool(tool.name, args);
          const output = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
          return { success: true, output };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`[pry-tools] Tool "${toolId}" failed:`, msg);
          return { success: false, output: msg };
        }
      },
    });

    count++;
  }

  log.info(`[pry-tools] Registered ${count} Pry tools`);
  return count;
}

/**
 * Unregister all Pry tools from the registry.
 */
export function unregisterPryTools(toolRegistry: ToolRegistry): void {
  const bridge = getPryBridge();
  const pryTools = bridge.getTools();

  for (const tool of pryTools) {
    toolRegistry.unregister(`pry_${tool.name}`);
  }

  // Also sweep any tools with pry_ prefix that might remain if tool list changed
  for (const id of toolRegistry.listIds()) {
    if (id.startsWith('pry_')) {
      toolRegistry.unregister(id);
    }
  }

  log.info('[pry-tools] Unregistered all Pry tools');
}
