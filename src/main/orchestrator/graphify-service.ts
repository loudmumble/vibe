/**
 * GraphifyService — Manages the Graphify knowledge graph subprocess.
 *
 * Spawns `graphify` CLI for:
 *   - Building the knowledge graph (`graphify extract .`)
 *   - Running the MCP server (`python -m graphify.serve graphify-out/graph.json`)
 *   - Querying the graph via JSON-RPC over stdio (MCP protocol)
 *
 * All operations are fail-safe: if graphify is not installed or the graph
 * is not built, queries return helpful error messages instead of crashing.
 *
 * Architecture:
 *   - Detected at runtime (not bundled). Must be installed via `uv tool install graphifyy`.
 *   - MCP server runs as a child process, communicates via stdio JSON-RPC 2.0.
 *   - Auto-restarts on crash with exponential backoff (max 3 retries).
 *   - Graph builds omit `--backend` by default; set graphifyBackend in settings to enable.
 */

import { ChildProcess, spawn, execFileSync } from 'child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import log from 'electron-log';
import { processRegistry } from '../process-registry';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface GraphifyStatus {
  installed: boolean;
  graphBuilt: boolean;
  serverRunning: boolean;
  nodeCount: number;
  edgeCount: number;
  lastBuiltAt: number | null;
  graphPath: string | null;
  godNodes: string[];
}

export interface GraphBuildResult {
  success: boolean;
  nodeCount: number;
  edgeCount: number;
  communityCount: number;
  graphPath: string;
  reportPath: string;
  htmlPath: string;
  error?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  fileType: string;
  sourceFile: string;
  sourceLocation?: string;
  community?: string | number;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation: string;
  confidence: string;  // 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  sourceFile: string;
}

export interface GraphQueryResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  summary: string;
  error?: string;
}

export interface GraphPathResult {
  path: string[];
  labels: Record<string, string>;
  found: boolean;
  error?: string;
}

// ─── JSON-RPC Types ───────────────────────────────────────────────────────────

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

// ─── Constants ────────────────────────────────────────────────────────────────

const GRAPHIFY_OUT_DIR = 'graphify-out';
const GRAPH_JSON = 'graph.json';
const MAX_RESTART_ATTEMPTS = 3;
const RESTART_BASE_DELAY_MS = 1000;
const MCP_STARTUP_TIMEOUT_MS = 15000;
const BUILD_TIMEOUT_MS = 300000; // 5 minutes for extraction
const QUERY_TIMEOUT_MS = 30000;

// ─── GraphifyService ──────────────────────────────────────────────────────────

export interface GraphifyServiceOptions {
  /** Optional override for launching the MCP server (used in tests or custom environments). */
  mcpCommand?: { command: string; args: string[] };
}

export class GraphifyService {
  private mcpProcess: ChildProcess | null = null;
  private mcpInitialized = false;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private startingPromise: Promise<boolean> | null = null;
  private requestId = 0;
  private pendingRequests = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: NodeJS.Timeout }>();
  private buffer = '';
  private restartAttempts = 0;
  private graphBuilt = false;
  private nodeCount = 0;
  private edgeCount = 0;
  private lastBuiltAt: number | null = null;
  private graphPath: string | null = null;
  private cwd: string;
  private installed: boolean | null = null; // null = not checked yet
  private mcpCommandOverride?: { command: string; args: string[] };
  // God nodes cached after the first successful fetch so the agent-loop run path
  // can inject them synchronously without spawning the MCP server or blocking.
  private godNodesCache: GraphNode[] = [];

  constructor(cwd: string, options?: GraphifyServiceOptions) {
    this.cwd = cwd;
    this.mcpCommandOverride = options?.mcpCommand;
  }

  /**
   * Resolve the Python executable from graphify's own virtualenv (e.g. uv tool venv)
   * so `python -m graphify.serve` runs in the environment where `graphify` is installed.
   */
  resolveGraphifyPython(): { command: string; prefixArgs: string[] } {
    // 1. Locate graphify CLI on PATH or ~/.local/bin/graphify and inspect its venv/shebang.
    const candidates: string[] = [];
    try {
      const whichOut = execFileSync('which', ['graphify'], { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (whichOut) candidates.push(whichOut);
    } catch { /* not on PATH */ }
    const localBin = join(homedir(), '.local', 'bin', 'graphify');
    if (existsSync(localBin)) candidates.push(localBin);

    for (const binPath of candidates) {
      try {
        const resolvedBin = realpathSync(binPath);
        const binDir = dirname(resolvedBin);
        for (const pyName of ['python3', 'python']) {
          const siblingPy = join(binDir, pyName);
          if (existsSync(siblingPy)) {
            return { command: siblingPy, prefixArgs: ['-m', 'graphify.serve'] };
          }
        }
        // Inspect shebang line of the graphify entrypoint script (`#!/path/to/venv/bin/python`).
        const head = readFileSync(resolvedBin, 'utf-8').slice(0, 256);
        const firstLine = head.split('\n')[0] || '';
        const shebangMatch = /^#!\s*(\S+)/.exec(firstLine);
        if (shebangMatch && shebangMatch[1] && !shebangMatch[1].endsWith('/env') && existsSync(shebangMatch[1])) {
          return { command: shebangMatch[1], prefixArgs: ['-m', 'graphify.serve'] };
        }
      } catch { /* try next candidate */ }
    }

    // 2. Check standard uv tool venv locations directly.
    const uvVenvDirs = [
      join(homedir(), '.local', 'share', 'uv', 'tools', 'graphifyy', 'bin'),
      join(homedir(), '.local', 'share', 'uv', 'tools', 'graphify', 'bin'),
    ];
    for (const dir of uvVenvDirs) {
      for (const pyName of ['python3', 'python']) {
        const py = join(dir, pyName);
        if (existsSync(py)) {
          return { command: py, prefixArgs: ['-m', 'graphify.serve'] };
        }
      }
    }

    // 3. Fallback to system python3.
    return { command: 'python3', prefixArgs: ['-m', 'graphify.serve'] };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Installation Detection
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Check if graphify CLI is installed and available on PATH.
   * Caches the result after first check. Pass forceRefresh=true to re-detect
   * (e.g. after the user installs graphify while Vibe is running).
   */
  async detectInstallation(forceRefresh = false): Promise<boolean> {
    if (!forceRefresh && this.installed !== null) return this.installed;

    return new Promise((resolve) => {
      const proc = spawn('which', ['graphify'], { stdio: 'pipe', timeout: 5000 });
      proc.on('close', (code) => {
        this.installed = code === 0;
        if (this.installed) {
          log.info('[GraphifyService] graphify CLI detected on PATH');
        } else {
          log.info('[GraphifyService] graphify CLI not found on PATH');
        }
        resolve(this.installed!);
      });
      proc.on('error', () => {
        this.installed = false;
        log.info('[GraphifyService] graphify CLI not found (which command failed)');
        resolve(false);
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Graph Building
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Build the knowledge graph for the current project directory.
   * Uses `graphify extract .` (no backend flag) by default; pass a backend to enable
   * semantic extraction via an LLM provider configured in user settings.
   */
  async buildGraph(
    backend: 'ollama' | 'openai' | 'anthropic' | 'none' = 'none',
    onProgress?: (line: string) => void,
    incremental = false,
  ): Promise<GraphBuildResult> {
    const isInstalled = await this.detectInstallation();
    if (!isInstalled) {
      return {
        success: false,
        nodeCount: 0,
        edgeCount: 0,
        communityCount: 0,
        graphPath: '',
        reportPath: '',
        htmlPath: '',
        error: 'graphify is not installed. Install with: uv tool install graphifyy',
      };
    }

    const graphDir = join(this.cwd, GRAPHIFY_OUT_DIR);
    const graphFile = join(graphDir, GRAPH_JSON);

    // Build args — code-only extraction via tree-sitter is free; semantic extraction needs --backend.
    // `--update` re-extracts only changed files (incremental change-tracking) when a graph already exists.
    const args = ['extract', this.cwd];
    if (incremental && existsSync(graphFile)) {
      args.push('--update');
    }
    if (backend && backend !== 'none') {
      args.push('--backend', backend);
    }

    return new Promise((resolve) => {
      log.info(`[GraphifyService] Building knowledge graph: graphify ${args.join(' ')}`);
      onProgress?.(`Starting: graphify ${args.join(' ')}`);

      const proc = spawn('graphify', args, {
        cwd: this.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: BUILD_TIMEOUT_MS,
      });
      processRegistry.register(proc);

      let stdout = '';
      let stderr = '';

      proc.stdout?.on('data', (data: Buffer) => {
        const text = data.toString();
        stdout += text;
        text.split('\n').filter(l => l.trim()).forEach(line => onProgress?.(line));
      });

      proc.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        stderr += text;
        text.split('\n').filter(l => l.trim()).forEach(line => onProgress?.(`[stderr] ${line}`));
      });

      proc.on('close', (code) => {
        processRegistry.unregister(proc);
        if (code === 0 && existsSync(graphFile)) {
          // Parse graph.json for stats
          try {
            const graphData = JSON.parse(readFileSync(graphFile, 'utf-8'));
            const nodes = Array.isArray(graphData?.nodes) ? graphData.nodes.length : 0;
            const edges = Array.isArray(graphData?.links) ? graphData.links.length : 0;
            const communities = new Set(
              (Array.isArray(graphData?.nodes) ? graphData.nodes : [])
                .map((n: GraphNode) => n.community)
                .filter((c: string | number | undefined) => c !== undefined),
            ).size;

            this.graphBuilt = true;
            this.nodeCount = nodes;
            this.edgeCount = edges;
            this.lastBuiltAt = Date.now();
            this.graphPath = graphFile;

            log.info(`[GraphifyService] Built graph: ${nodes} nodes, ${edges} edges, ${communities} communities`);
            void this.warmGodNodeCache();

            resolve({
              success: true,
              nodeCount: nodes,
              edgeCount: edges,
              communityCount: communities,
              graphPath: graphFile,
              reportPath: join(graphDir, 'GRAPH_REPORT.md'),
              htmlPath: join(graphDir, 'graph.html'),
            });
          } catch (parseErr: unknown) {
            const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            log.error(`[GraphifyService] Failed to parse graph.json: ${msg}`);
            resolve({
              success: false,
              nodeCount: 0,
              edgeCount: 0,
              communityCount: 0,
              graphPath: graphFile,
              reportPath: '',
              htmlPath: '',
              error: `Graph file exists but could not be parsed: ${msg}`,
            });
          }
        } else {
          // Build failed — try without backend as fallback, preserving incremental flag
          if (backend !== 'none' && code !== 0) {
            log.warn(`[GraphifyService] Build with --backend ${backend} failed, retrying without backend (code-only extraction)`);
            onProgress?.(`Retrying without --backend (code-only extraction)...`);
            resolve(this.buildGraph('none', onProgress, incremental));
            return;
          }

          const errorMsg = stderr || stdout || `Process exited with code ${code}`;
          log.error(`[GraphifyService] Build failed: ${errorMsg}`);
          resolve({
            success: false,
            nodeCount: 0,
            edgeCount: 0,
            communityCount: 0,
            graphPath: '',
            reportPath: '',
            htmlPath: '',
            error: `graphify extract failed with backend '${backend}' (code ${code}): ${errorMsg.slice(0, 500)}. Try a different backend in Settings > Knowledge Graph.`,
          });
        }
      });

      proc.on('error', (err: Error) => {
        processRegistry.unregister(proc);
        log.error(`[GraphifyService] Build error: ${err.message}`);
        resolve({
          success: false,
          nodeCount: 0,
          edgeCount: 0,
          communityCount: 0,
          graphPath: '',
          reportPath: '',
          htmlPath: '',
          error: `Failed to spawn graphify: ${err.message}`,
        });
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MCP Server Lifecycle
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Start the Graphify MCP server as a subprocess and perform the MCP
   * `initialize` + `notifications/initialized` handshake.
   */
  async startMcpServer(): Promise<boolean> {
    const graphFile = this.graphPath || join(this.cwd, GRAPHIFY_OUT_DIR, GRAPH_JSON);

    if (!existsSync(graphFile)) {
      log.warn('[GraphifyService] Cannot start MCP server: graph.json not found');
      return false;
    }

    if (this.mcpProcess && this.mcpProcess.exitCode === null && this.mcpInitialized) {
      log.info('[GraphifyService] MCP server already running');
      return true;
    }

    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = this.spawnAndInitializeMcpServer(graphFile).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  private async spawnAndInitializeMcpServer(graphFile: string): Promise<boolean> {
    this.stopping = false;
    this.mcpInitialized = false;
    this.buffer = '';
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const launch = this.mcpCommandOverride
      ? { command: this.mcpCommandOverride.command, args: [...this.mcpCommandOverride.args, graphFile] }
      : (() => {
          const resolved = this.resolveGraphifyPython();
          return { command: resolved.command, args: [...resolved.prefixArgs, graphFile] };
        })();

    log.info(`[GraphifyService] Starting MCP server: ${launch.command} ${launch.args.join(' ')}`);

    const proc = spawn(launch.command, launch.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.mcpProcess = proc;
    processRegistry.register(proc);

    proc.stdout?.on('data', (data: Buffer) => {
      this.handleMcpData(data.toString());
    });

    proc.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) {
        log.debug(`[GraphifyService MCP stderr] ${msg}`);
      }
    });

    const spawnedOk = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      proc.once('spawn', () => done(true));
      proc.once('error', (err: Error) => {
        log.error(`[GraphifyService] MCP server spawn error: ${err.message}`);
        processRegistry.unregister(proc);
        if (this.mcpProcess === proc) {
          this.mcpProcess = null;
          this.mcpInitialized = false;
        }
        done(false);
      });
      proc.once('close', () => done(false));
    });

    if (!spawnedOk) {
      return false;
    }

    proc.on('close', (code) => {
      processRegistry.unregister(proc);
      log.info(`[GraphifyService] MCP server exited with code ${code}`);
      const wasActive = this.mcpProcess === proc;
      if (wasActive) {
        this.mcpProcess = null;
        this.mcpInitialized = false;
        this.rejectAllPending(new Error(`MCP server exited unexpectedly (code ${code ?? 'signal'})`));
      }

      // Auto-restart with exponential backoff ONLY if not intentionally stopping
      if (!this.stopping && wasActive && this.restartAttempts < MAX_RESTART_ATTEMPTS) {
        const delay = RESTART_BASE_DELAY_MS * Math.pow(2, this.restartAttempts);
        this.restartAttempts++;
        log.info(`[GraphifyService] Restarting MCP server in ${delay}ms (attempt ${this.restartAttempts}/${MAX_RESTART_ATTEMPTS})`);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.stopping) {
            void this.startMcpServer();
          }
        }, delay);
        this.restartTimer.unref?.();
      }
    });

    proc.on('error', (err: Error) => {
      processRegistry.unregister(proc);
      log.error(`[GraphifyService] MCP server error: ${err.message}`);
      if (this.mcpProcess === proc) {
        this.mcpProcess = null;
        this.mcpInitialized = false;
      }
    });

    // Perform mandatory MCP initialize + notifications/initialized handshake.
    try {
      await this.sendJsonRpcRequest(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'vibe', version: '1.0.0' },
        },
        MCP_STARTUP_TIMEOUT_MS,
      );
      this.sendJsonRpcNotification('notifications/initialized', {});
      this.mcpInitialized = true;
      this.restartAttempts = 0;
      log.info('[GraphifyService] MCP server initialized successfully');
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[GraphifyService] MCP initialize handshake failed: ${msg}`);
      // Prevent restart loop from our own teardown on failed handshake.
      const prevStopping = this.stopping;
      this.stopping = true;
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      processRegistry.unregister(proc);
      if (this.mcpProcess === proc) {
        this.mcpProcess = null;
        this.mcpInitialized = false;
      }
      this.stopping = prevStopping;
      return false;
    }
  }

  /**
   * Stop the MCP server subprocess.
   */
  async stopMcpServer(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const proc = this.mcpProcess;
    if (proc && proc.exitCode === null) {
      log.info('[GraphifyService] Stopping MCP server');
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already gone */ }
          resolve();
        }, 5000);

        proc.once('close', () => {
          clearTimeout(timeout);
          resolve();
        });

        try { proc.kill('SIGTERM'); } catch {
          clearTimeout(timeout);
          resolve();
        }
      });
    }

    if (proc) {
      processRegistry.unregister(proc);
    }
    this.mcpProcess = null;
    this.mcpInitialized = false;
    this.rejectAllPending(new Error('MCP server stopped'));
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRequests.clear();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MCP Tool Calls (JSON-RPC over stdio)
  // ═══════════════════════════════════════════════════════════════════════════

  private sendJsonRpcNotification(method: string, params?: Record<string, unknown>): void {
    if (!this.mcpProcess?.stdin) return;
    const notification = {
      jsonrpc: '2.0' as const,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.mcpProcess.stdin.write(JSON.stringify(notification) + '\n');
  }

  private sendJsonRpcRequest(method: string, params?: Record<string, unknown>, timeoutMs = QUERY_TIMEOUT_MS): Promise<unknown> {
    if (!this.mcpProcess?.stdin || this.mcpProcess.exitCode !== null) {
      return Promise.reject(new Error('MCP server process is not running'));
    }

    const id = ++this.requestId;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      try {
        this.mcpProcess!.stdin!.write(JSON.stringify(request) + '\n');
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(new Error(`Failed to send MCP request: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  /**
   * Send a JSON-RPC request to the MCP server and wait for a response.
   */
  private async callMcpTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.mcpProcess || this.mcpProcess.exitCode !== null || !this.mcpInitialized) {
      const started = await this.startMcpServer();
      if (!started) {
        throw new Error('Knowledge graph server is not available. Rebuild the graph or ensure graphify is installed.');
      }
    }

    return this.sendJsonRpcRequest('tools/call', { name: toolName, arguments: args }, QUERY_TIMEOUT_MS);
  }

  /**
   * Handle incoming data from MCP server stdout.
   * Parses JSON-RPC responses and resolves pending requests.
   */
  private handleMcpData(data: string): void {
    this.buffer += data;

    // JSON-RPC messages are newline-delimited
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || ''; // Keep incomplete line in buffer

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const response: JsonRpcResponse = JSON.parse(trimmed);

        const pending = this.pendingRequests.get(response.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(response.id);

          if (response.error) {
            pending.reject(new Error(`MCP error ${response.error.code}: ${response.error.message}`));
          } else {
            pending.resolve(response.result);
          }
        }
      } catch {
        // Not a JSON-RPC response — ignore (could be a log line)
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Query API (high-level wrappers)
  // ═══════════════════════════════════════════════════════════════════════════

  private parseNodeRecord(raw: Record<string, unknown>): GraphNode {
    return {
      id: String(raw.id ?? raw.node_id ?? raw.label ?? ''),
      label: String(raw.label ?? raw.name ?? raw.id ?? ''),
      fileType: String(raw.file_type ?? raw.fileType ?? 'unknown'),
      sourceFile: String(raw.source_file ?? raw.sourceFile ?? ''),
      sourceLocation: raw.source_location !== undefined
        ? String(raw.source_location)
        : (raw.sourceLocation !== undefined ? String(raw.sourceLocation) : undefined),
      community: raw.community as string | number | undefined,
    };
  }

  private parseEdgeRecord(raw: Record<string, unknown>): GraphEdge {
    return {
      source: String(raw.source ?? raw.from ?? ''),
      target: String(raw.target ?? raw.to ?? ''),
      relation: String(raw.relation ?? raw.type ?? ''),
      confidence: String(raw.confidence ?? 'INFERRED'),
      sourceFile: String(raw.source_file ?? raw.sourceFile ?? ''),
    };
  }

  /**
   * Query the knowledge graph with a natural language question.
   */
  async queryGraph(query: string, options?: { dfs?: boolean; budget?: number }): Promise<GraphQueryResult> {
    if (!this.graphBuilt) {
      return {
        nodes: [],
        edges: [],
        summary: '',
        error: 'Knowledge graph not built. Click "Rebuild Knowledge Graph" in the Scope drawer, or install graphify: uv tool install graphifyy',
      };
    }

    try {
      const result = await this.callMcpTool('query_graph', {
        query,
        dfs: options?.dfs ?? false,
        budget: options?.budget ?? 1500,
      }) as { content?: Array<{ type: string; text: string }> };

      // MCP tool responses come as content array
      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : JSON.stringify(result, null, 2);

      let nodes: GraphNode[] = [];
      let edges: GraphEdge[] = [];
      let summary = text;

      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.nodes)) {
            nodes = parsed.nodes
              .filter((n): n is Record<string, unknown> => !!n && typeof n === 'object')
              .map(n => this.parseNodeRecord(n));
          }
          const rawEdges = Array.isArray(parsed.edges)
            ? parsed.edges
            : (Array.isArray(parsed.links) ? parsed.links : []);
          edges = rawEdges
            .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
            .map(e => this.parseEdgeRecord(e));
          if (typeof parsed.summary === 'string') {
            summary = parsed.summary;
          }
        }
      } catch {
        // Plain-text / markdown response from graphify: keep raw text as summary.
      }

      return { nodes, edges, summary };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[GraphifyService] queryGraph failed: ${msg}`);
      return {
        nodes: [],
        edges: [],
        summary: '',
        error: `Graph query failed: ${msg}`,
      };
    }
  }

  /**
   * Find the shortest path between two entities in the knowledge graph.
   */
  async shortestPath(fromEntity: string, toEntity: string): Promise<GraphPathResult> {
    if (!this.graphBuilt) {
      return { path: [], labels: {}, found: false, error: 'Knowledge graph not built' };
    }

    try {
      const result = await this.callMcpTool('shortest_path', {
        from: fromEntity,
        to: toEntity,
      }) as { content?: Array<{ type: string; text: string }> };

      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : JSON.stringify(result, null, 2);

      const pathIds: string[] = [];
      const labels: Record<string, string> = {};

      // Try structured JSON first
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          const rawPath = Array.isArray(parsed.path)
            ? parsed.path
            : (Array.isArray(parsed.nodes) ? parsed.nodes : null);

          if (rawPath) {
            for (const item of rawPath) {
              if (typeof item === 'string') {
                pathIds.push(item);
                labels[item] = item;
              } else if (item && typeof item === 'object') {
                const rec = item as Record<string, unknown>;
                const id = String(rec.id ?? rec.label ?? '');
                const label = String(rec.label ?? rec.name ?? id);
                if (id) {
                  pathIds.push(id);
                  labels[id] = label;
                }
              }
            }
          }
          if (parsed.labels && typeof parsed.labels === 'object' && !Array.isArray(parsed.labels)) {
            for (const [k, v] of Object.entries(parsed.labels as Record<string, unknown>)) {
              labels[k] = String(v);
            }
          }
          const found = typeof parsed.found === 'boolean' ? parsed.found : pathIds.length > 0;
          return { path: pathIds, labels, found };
        }
      } catch {
        // Fall through to plain-text parsing
      }

      if (!text || /\bno path\b|\bnot found\b/i.test(text)) {
        return { path: [], labels: {}, found: false };
      }

      // Parse arrow-delimited chains like "AuthService -> SessionManager -> DB" or "A → B → C"
      const arrowLine = text.split('\n').find((line) => /(?:->|→|=>)/.test(line));
      if (arrowLine) {
        const cleanedLine = arrowLine.replace(/^[^:]*:\s*/, '').trim();
        const parts = cleanedLine.split(/\s*(?:->|→|=>)\s*/).map(s => s.trim()).filter(Boolean);
        for (const p of parts) {
          pathIds.push(p);
          labels[p] = p;
        }
      }

      return {
        path: pathIds,
        labels,
        found: pathIds.length > 0,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { path: [], labels: {}, found: false, error: msg };
    }
  }

  /**
   * Get details about a specific node in the knowledge graph.
   */
  async getNode(nodeId: string): Promise<GraphNode | null> {
    if (!this.graphBuilt) return null;

    try {
      const result = await this.callMcpTool('get_node', { node_id: nodeId }) as { content?: Array<{ type: string; text: string }> };
      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : '';

      if (!text) return null;

      // Try to parse structured node data from the response
      try {
        const parsed = JSON.parse(text);
        return {
          id: parsed.id || nodeId,
          label: parsed.label || nodeId,
          fileType: parsed.file_type || 'unknown',
          sourceFile: parsed.source_file || '',
          community: parsed.community,
        };
      } catch {
        // If not JSON, return a basic node with the raw text as label
        return {
          id: nodeId,
          label: text.slice(0, 100),
          fileType: 'unknown',
          sourceFile: '',
        };
      }
    } catch {
      return null;
    }
  }

  /**
   * Get the neighbors of a node in the knowledge graph.
   */
  async getNeighbors(nodeId: string): Promise<GraphEdge[]> {
    if (!this.graphBuilt) return [];

    try {
      const result = await this.callMcpTool('get_neighbors', { node_id: nodeId }) as { content?: Array<{ type: string; text: string }> };
      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : '';

      if (!text) return [];

      try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed.map((e: Record<string, unknown>) => ({
          source: String(e.source ?? ''),
          target: String(e.target ?? ''),
          relation: String(e.relation ?? ''),
          confidence: String(e.confidence ?? 'INFERRED'),
          sourceFile: String(e.source_file ?? ''),
        })) : [];
      } catch {
        return [];
      }
    } catch {
      return [];
    }
  }

  /**
   * Get the "god nodes" — the most connected entities in the project.
   * These are architectural focal points that every developer should know.
   */
  async getGodNodes(topN: number = 5): Promise<GraphNode[]> {
    if (!this.graphBuilt) return [];

    try {
      const result = await this.callMcpTool('god_nodes', { top_n: topN }) as { content?: Array<{ type: string; text: string }> };
      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : '';

      if (!text) return [];

      // Parse the god nodes from the response
      let nodes: GraphNode[];
      try {
        const parsed = JSON.parse(text);
        nodes = Array.isArray(parsed) ? parsed.map((n: Record<string, unknown>) => ({
          id: String(n.id ?? ''),
          label: String(n.label ?? ''),
          fileType: String(n.file_type ?? n.fileType ?? 'unknown'),
          sourceFile: String(n.source_file ?? n.sourceFile ?? ''),
          community: n.community as string | number | undefined,
        })) : [];
      } catch {
        // Fallback: try to extract node names from text
        const lines = text.split('\n').filter((l: string) => l.trim());
        nodes = lines.slice(0, topN).map((l: string, i: number) => ({
          id: `god-node-${i}`,
          label: l.replace(/^\d+\.\s*/, '').trim().slice(0, 80),
          fileType: 'unknown',
          sourceFile: '',
        }));
      }
      if (nodes.length > 0) {
        this.godNodesCache = nodes;
      }
      return nodes;
    } catch {
      return [];
    }
  }

  /**
   * Synchronous, non-blocking access to the cached god nodes. This is what the
   * agent-loop run path uses — it must never spawn a subprocess or wait on the
   * MCP server. Empty until warmGodNodeCache()/getGodNodes() has succeeded once.
   */
  getCachedGodNodes(): GraphNode[] {
    return this.godNodesCache;
  }

  /**
   * Populate the god-node cache in the background (starts the MCP server if
   * needed). Safe to call without awaiting; never throws.
   */
  async warmGodNodeCache(): Promise<void> {
    if (!this.installed || !this.graphBuilt) return;
    try {
      const nodes = await this.getGodNodes(12);
      log.info(`[GraphifyService] God-node cache warmed: ${nodes.length} nodes`);
    } catch (err: unknown) {
      log.warn(`[GraphifyService] God-node cache warm failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Get statistics about the graph.
   */
  async getGraphStats(): Promise<{ totalNodes: number; totalEdges: number; communities: number }> {
    if (!this.graphBuilt) return { totalNodes: 0, totalEdges: 0, communities: 0 };

    try {
      const result = await this.callMcpTool('graph_stats', {}) as { content?: Array<{ type: string; text: string }> };
      const text = Array.isArray(result?.content)
        ? result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n')
        : typeof result === 'string' ? result : '';

      try {
        const parsed = JSON.parse(text);
        return {
          totalNodes: parsed.total_nodes ?? parsed.nodeCount ?? this.nodeCount,
          totalEdges: parsed.total_edges ?? parsed.edgeCount ?? this.edgeCount,
          communities: parsed.communities ?? 0,
        };
      } catch {
        return { totalNodes: this.nodeCount, totalEdges: this.edgeCount, communities: 0 };
      }
    } catch {
      return { totalNodes: this.nodeCount, totalEdges: this.edgeCount, communities: 0 };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Status
  // ═══════════════════════════════════════════════════════════════════════════

  getStatus(): GraphifyStatus {
    return {
      installed: this.installed ?? false,
      graphBuilt: this.graphBuilt,
      serverRunning: this.mcpProcess !== null && this.mcpProcess.exitCode === null,
      nodeCount: this.nodeCount,
      edgeCount: this.edgeCount,
      lastBuiltAt: this.lastBuiltAt,
      graphPath: this.graphPath,
      // Real cached labels — this was hardcoded to [] before, which made the
      // agent-loop injection condition (godNodes.length > 0) permanently false.
      godNodes: this.godNodesCache.map(n => n.label),
    };
  }

  /**
   * Check if a previously built graph exists at the expected path.
   * Used to detect stale graphs that may need rebuilding.
   */
  checkExistingGraph(): { exists: boolean; stale: boolean; path: string } {
    const graphFile = join(this.cwd, GRAPHIFY_OUT_DIR, GRAPH_JSON);

    if (!existsSync(graphFile)) {
      return { exists: false, stale: true, path: graphFile };
    }

    try {
      const stats = statSync(graphFile);
      const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
      return {
        exists: true,
        stale: ageHours > 24, // Consider stale after 24 hours
        path: graphFile,
      };
    } catch {
      return { exists: false, stale: true, path: graphFile };
    }
  }

  /**
   * Load graph stats from the existing graph.json file without starting the MCP server.
   * Used for initial status reporting.
   */
  loadGraphStatsFromFile(): { nodeCount: number; edgeCount: number } | null {
    const graphFile = this.graphPath || join(this.cwd, GRAPHIFY_OUT_DIR, GRAPH_JSON);

    if (!existsSync(graphFile)) return null;

    try {
      const data = JSON.parse(readFileSync(graphFile, 'utf-8'));
      const nodes = Array.isArray(data?.nodes) ? data.nodes.length : 0;
      const edges = Array.isArray(data?.links) ? data.links.length : 0;

      this.graphBuilt = true;
      this.nodeCount = nodes;
      this.edgeCount = edges;
      this.graphPath = graphFile;

      // Try to get lastBuiltAt from file modification time
      try {
        const stats = statSync(graphFile);
        this.lastBuiltAt = stats.mtimeMs;
      } catch {
        this.lastBuiltAt = null;
      }

      return { nodeCount: nodes, edgeCount: edges };
    } catch {
      return null;
    }
  }

  /**
   * Initialize the service — detect installation and check for existing graph.
   * Call this once at startup.
   */
  async initialize(): Promise<GraphifyStatus> {
    await this.detectInstallation();

    if (this.installed) {
      this.loadGraphStatsFromFile();
      if (this.graphBuilt) {
        // Warm the god-node cache in the background so agent runs can inject
        // architecture context without ever blocking on the MCP server.
        void this.warmGodNodeCache();
      }
    }

    return this.getStatus();
  }

  /**
   * Clean up — stop MCP server, reject pending requests.
   */
  async dispose(): Promise<void> {
    await this.stopMcpServer();
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let graphifyInstance: GraphifyService | null = null;

/**
 * Get or create the singleton GraphifyService instance.
 */
export function getGraphifyService(cwd?: string): GraphifyService {
  if (!graphifyInstance) {
    const workDir = cwd || process.cwd();
    graphifyInstance = new GraphifyService(workDir);
  }
  return graphifyInstance;
}

/**
 * Reset the singleton — used when CWD changes.
 */
export async function resetGraphifyService(cwd?: string): Promise<GraphifyService> {
  if (graphifyInstance) {
    await graphifyInstance.dispose();
  }
  const workDir = cwd || process.cwd();
  graphifyInstance = new GraphifyService(workDir);
  return graphifyInstance;
}