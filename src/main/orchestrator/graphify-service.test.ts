import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { GraphifyService } from './graphify-service';
import { processRegistry } from '../process-registry';

/**
 * Tiny stdio MCP server script that:
 * 1. Records every received JSON-RPC method to a log file.
 * 2. Enforces that `initialize` + `notifications/initialized` arrive BEFORE `tools/call`.
 * 3. Returns realistic structured responses for `query_graph` and `shortest_path`.
 */
const MOCK_MCP_SERVER_JS = `
const fs = require('fs');
const readline = require('readline');
const logPath = process.argv[2];
let initialized = false;
let notified = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logPath, msg.method + '\\n');
  if (msg.method === 'initialize') {
    initialized = true;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-graphify', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') {
    notified = true;
    return;
  }
  if (msg.method === 'tools/call') {
    if (!initialized || !notified) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32002, message: 'Server not initialized' },
      }) + '\\n');
      return;
    }
    const name = msg.params.name;
    if (name === 'query_graph') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              summary: 'Auth flow overview',
              nodes: [{ id: 'n1', label: 'AuthService', file_type: 'ts', source_file: 'src/auth.ts', community: 1 }],
              edges: [{ source: 'n1', target: 'n2', relation: 'calls', confidence: 'EXTRACTED', source_file: 'src/auth.ts' }],
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'shortest_path') {
      const from = msg.params.arguments.from;
      const text = from === 'text-mode'
        ? 'Shortest path: AuthService -> SessionManager -> Database'
        : JSON.stringify({
            found: true,
            path: [{ id: 'n1', label: 'AuthService' }, { id: 'n2', label: 'SessionManager' }],
          });
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text }] },
      }) + '\\n');
      return;
    }
  }
});
`;

describe('GraphifyService (D-57)', () => {
  let tmpDir: string;
  let scriptPath: string;
  let logPath: string;
  let service: GraphifyService;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibe-graphify-'));
    mkdirSync(join(tmpDir, 'graphify-out'), { recursive: true });
    writeFileSync(join(tmpDir, 'graphify-out', 'graph.json'), JSON.stringify({ nodes: [{ id: 'n1' }], links: [] }));
    scriptPath = join(tmpDir, 'mock-mcp.js');
    logPath = join(tmpDir, 'methods.log');
    writeFileSync(scriptPath, MOCK_MCP_SERVER_JS, 'utf-8');
    service = new GraphifyService(tmpDir, {
      mcpCommand: { command: process.execPath, args: [scriptPath, logPath] },
    });
    service.loadGraphStatsFromFile();
  });

  afterEach(async () => {
    await service.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('performs MCP initialize + notifications/initialized handshake, parses queryGraph & shortestPath, registers in processRegistry, and does not restart on stopMcpServer', async () => {
    const beforeRegistry = processRegistry.size;
    const started = await service.startMcpServer();
    expect(started).toBe(true);
    expect(processRegistry.size).toBe(beforeRegistry + 1);

    const queryRes = await service.queryGraph('How does auth work?');
    expect(queryRes.error).toBeUndefined();
    expect(queryRes.summary).toBe('Auth flow overview');
    expect(queryRes.nodes).toEqual([
      { id: 'n1', label: 'AuthService', fileType: 'ts', sourceFile: 'src/auth.ts', sourceLocation: undefined, community: 1 },
    ]);
    expect(queryRes.edges).toEqual([
      { source: 'n1', target: 'n2', relation: 'calls', confidence: 'EXTRACTED', sourceFile: 'src/auth.ts' },
    ]);

    const pathJson = await service.shortestPath('n1', 'n2');
    expect(pathJson.found).toBe(true);
    expect(pathJson.path).toEqual(['n1', 'n2']);
    expect(pathJson.labels).toEqual({ n1: 'AuthService', n2: 'SessionManager' });

    const pathText = await service.shortestPath('text-mode', 'Database');
    expect(pathText.found).toBe(true);
    expect(pathText.path).toEqual(['AuthService', 'SessionManager', 'Database']);

    const methods = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(methods.slice(0, 3)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);

    // Stopping must unregister from processRegistry and NOT trigger auto-restart!
    await service.stopMcpServer();
    expect(processRegistry.size).toBe(beforeRegistry);
    expect(service.getStatus().serverRunning).toBe(false);

    // Wait briefly past RESTART_BASE_DELAY_MS to verify no restart occurred.
    await new Promise(r => setTimeout(r, 1200));
    expect(service.getStatus().serverRunning).toBe(false);
  });
});
