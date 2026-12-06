/**
 * Proof for FIX_PLAN E2: the OpenBrain MCP server answers real MCP calls.
 * Run with tsx (plain node is fine — MemoryStore uses its JSON fallback here):
 *   node_modules/.bin/tsx scripts/prove-memory-mcp.ts
 *
 * Spawns the standalone server via the MCP stdio transport (exactly how an
 * external client like Claude Desktop connects), then:
 *   1. lists tools (memory_query / memory_list / memory_add exposed)
 *   2. memory_add a fact
 *   3. memory_query and assert the fact comes back
 * Uses an isolated HOME so it never touches the real ~/.vibe store.
 */
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const home = mkdtempSync(join(tmpdir(), 'vibe-mcp-home-'));
let failures = 0;
const check = (name: string, cond: boolean) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

async function main(): Promise<void> {
  const transport = new StdioClientTransport({
    command: 'node_modules/.bin/tsx',
    args: ['src/main/memory-mcp-server.ts'],
    env: { ...process.env, HOME: home },
  });
  const client = new Client({ name: 'proof-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  check('1. server exposes memory tools', ['memory_add', 'memory_list', 'memory_query'].every((n) => names.includes(n)));

  const fact = 'the deploy key rotates every 90 days';
  const addRes = await client.callTool({ name: 'memory_add', arguments: { content: fact, type: 'project' } });
  const addText = JSON.stringify(addRes.content);
  check('2. memory_add stores a fact', addText.includes('Stored memory'));

  const qRes = await client.callTool({ name: 'memory_query', arguments: { query: 'deploy key rotation', limit: 5 } });
  const qText = JSON.stringify(qRes.content);
  check('3. memory_query returns the stored fact', qText.includes('deploy key rotates'));

  await client.close();
  rmSync(home, { recursive: true, force: true });
  console.log(failures === 0 ? '\nALL_MCP_PROOFS_PASSED' : `\n${failures} PROOF(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('PROOF_ERROR', e); rmSync(home, { recursive: true, force: true }); process.exit(1); });
