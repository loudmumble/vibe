import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  // File operations
  readFile:       (filePath: string)                      => ipcRenderer.invoke('file:read', filePath),
  writeFile:      (filePath: string, content: string)     => ipcRenderer.invoke('file:write', filePath, content),
  renameFile:     (oldPath: string, newPath: string)      => ipcRenderer.invoke('file:rename', oldPath, newPath),
  deleteFile:     (targetPath: string)                    => ipcRenderer.invoke('file:delete', targetPath),
  fileExists:     (filePath: string)                      => ipcRenderer.invoke('file:exists', filePath),
  listDir:        (dirPath: string)                       => ipcRenderer.invoke('file:list-dir', dirPath),
  listAllFiles:   (root: string)                          => ipcRenderer.invoke('file:list-all', root),
  stat:           (filePath: string)                      => ipcRenderer.invoke('file:stat', filePath),

  // Dialogs
  openFileDialog: (opts: Record<string, unknown>)          => ipcRenderer.invoke('dialog:open-file', opts),
  saveFileDialog: (opts: Record<string, unknown>)          => ipcRenderer.invoke('dialog:save-file', opts),
  openProjectDialog: ()                                    => ipcRenderer.invoke('dialog:open-project'),
  openFileEmit:      ()                                    => ipcRenderer.invoke('dialog:open-file-emit'),

  // GDB persistent session
  gdbStart: (binaryPath: string, args: string, cwd?: string) => ipcRenderer.invoke('gdb:start', binaryPath, args, cwd),
  gdbSend:  (cmd: string)                                     => ipcRenderer.invoke('gdb:send', cmd),
  gdbStop:  ()                                                => ipcRenderer.invoke('gdb:stop'),
  onGdbData: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, d: string) => cb(d);
    ipcRenderer.on('gdb:data', handler);
    return () => { ipcRenderer.removeListener('gdb:data', handler); };
  },
  onGdbExit: (cb: (exitCode: number) => void): (() => void) => {
    const handler = (_e: unknown, c: number) => cb(c);
    ipcRenderer.on('gdb:exit', handler);
    return () => { ipcRenderer.removeListener('gdb:exit', handler); };
  },

  // Real LSP (L1)
  lspAvailable: (language: string) => ipcRenderer.invoke('lsp:available', language),
  lspEnsure:    (language: string, absPath: string) => ipcRenderer.invoke('lsp:ensure', language, absPath),
  lspSync:      (language: string, absPath: string, text: string) => ipcRenderer.invoke('lsp:sync', language, absPath, text),
  lspRequest:   (language: string, absPath: string, method: string, params: unknown) => ipcRenderer.invoke('lsp:request', language, absPath, method, params),
  onLspDiagnostics: (cb: (data: { language: string; uri: string; diagnostics: unknown[] }) => void): (() => void) => {
    const handler = (_e: unknown, data: { language: string; uri: string; diagnostics: unknown[] }) => cb(data);
    ipcRenderer.on('lsp:diagnostics', handler);
    return () => { ipcRenderer.removeListener('lsp:diagnostics', handler); };
  },

  // The Library (reference entries the person approves, with their sources). Nothing
  // here is called until the Library panel is opened.
  libraryOverview:     () => ipcRenderer.invoke('library:overview'),
  libraryHistory:      () => ipcRenderer.invoke('library:history'),
  librarySearch:       (query: string) => ipcRenderer.invoke('library:search', query),
  librarySource:       (id: string) => ipcRenderer.invoke('library:source', id),
  libraryAddPage:      (url: string) => ipcRenderer.invoke('library:add-page', url),
  libraryAddWikipedia: (query: string) => ipcRenderer.invoke('library:add-wikipedia', query),
  libraryAddFile:      () => ipcRenderer.invoke('library:add-file'),
  libraryRecheck:      (id: string) => ipcRenderer.invoke('library:recheck', id),
  librarySetKind:      (id: string, kind: string) => ipcRenderer.invoke('library:set-kind', id, kind),
  libraryRemoveSource: (id: string) => ipcRenderer.invoke('library:remove-source', id),
  librarySaveDraft:    (content: unknown) => ipcRenderer.invoke('library:save-draft', content),
  libraryReject:       (id: string) => ipcRenderer.invoke('library:reject', id),
  libraryApprove:      (content: unknown, from?: { proposal?: string; replaces?: string }) => ipcRenderer.invoke('library:approve', content, from),
  libraryRemoveEntry:  (id: string) => ipcRenderer.invoke('library:remove-entry', id),
  libraryForAgent:     (id: string) => ipcRenderer.invoke('library:for-agent', id),
  libraryReviewLook:       (root: string, thorough?: boolean) => ipcRenderer.invoke('library:review-look', root, thorough === true),
  libraryReviewDiff:       (root: string, file: string) => ipcRenderer.invoke('library:review-diff', root, file),
  libraryReviewStart:      (root: string) => ipcRenderer.invoke('library:review-start', root),
  libraryReviewUnderstood: (root: string, file: string, seen: string) => ipcRenderer.invoke('library:review-understood', root, file, seen),
  libraryReviewPutBack:    (root: string, file: string, seen: string) => ipcRenderer.invoke('library:review-put-back', root, file, seen),
  libraryReviewQuestion:   (root: string, file: string, seen: string, note: string) => ipcRenderer.invoke('library:review-question', root, file, seen, note),
  libraryReviewStop:       (root: string) => ipcRenderer.invoke('library:review-stop', root),

  // Shell
  execute:        (cmd: string, cwd?: string)             => ipcRenderer.invoke('shell:execute', cmd, cwd),
  spawn:          (cmd: string, args: string[], opts: Record<string, unknown>)=> ipcRenderer.invoke('shell:spawn', cmd, args, opts),

  // PTY
  ptyCreate:      (cwd?: string, command?: string | { filePath: string }, sessionName?: string) => ipcRenderer.invoke('pty:create', cwd, command, sessionName),
  ptyWrite:       (id: string, data: string)              => ipcRenderer.invoke('pty:write', id, data),
  ptyResize:      (id: string, cols: number, rows: number)=> ipcRenderer.invoke('pty:resize', id, cols, rows),
  ptyKill:        (id: string)                            => ipcRenderer.invoke('pty:kill', id),
  onPtyData:      (cb: (id: string, data: string) => void): (() => void) => {
    const handler = (_e: unknown, id: string, data: string) => cb(id, data);
    ipcRenderer.on('pty:data', handler);
    return () => { ipcRenderer.removeListener('pty:data', handler); };
  },
  onPtyExit:      (cb: (id: string, code: number) => void): (() => void) => {
    const handler = (_e: unknown, id: string, code: number) => cb(id, code);
    ipcRenderer.on('pty:exit', handler);
    return () => { ipcRenderer.removeListener('pty:exit', handler); };
  },

  // Binary
  analyzeBinary:  (binaryPath: string)                    => ipcRenderer.invoke('decompiler:analyze', binaryPath),

  // Pwntools
  generatePattern:(length: number)                        => ipcRenderer.invoke('pwn:generate-pattern', length),
  findOffset:     (pattern: string, value: string)        => ipcRenderer.invoke('pwn:find-offset', pattern, value),

  // AI Ollama (Claude/OpenAI done via SDK in renderer)
  chatOllama:     (messages: Array<{ role: string; content: string }>, model: string, url?: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => ipcRenderer.invoke('ai:chat-ollama', messages, model, url, temperature, maxTokens, images),
  chatOllamaStream: (messages: Array<{ role: string; content: string }>, model: string, url?: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => ipcRenderer.invoke('ai:chat-ollama-stream', messages, model, url, temperature, maxTokens, images),
  checkOllama:    (url?: string)                          => ipcRenderer.invoke('ai:check-ollama', url),
  providerPs:     (provider: string, url?: string)        => ipcRenderer.invoke('ai:provider-ps', provider, url),
  ollamaShow:     (modelName: string, url?: string)       => ipcRenderer.invoke('ai:ollama-show', modelName, url),
  onOllamaStreamChunk: (cb: (accumulated: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('ollama:stream-chunk', handler);
    return () => { ipcRenderer.removeListener('ollama:stream-chunk', handler); };
  },
  chatOllamaAgent: (
    requestId: string,
    messages: Array<{ role: string; content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, string> } }> }>,
    model: string,
    tools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }> | null,
    url?: string,
    images?: Array<{ media_type: string; data: string }>,
  ) => ipcRenderer.invoke('ai:chat-ollama-agent', requestId, messages, model, tools, url, images),
  abortOllama:     (requestId: string) => ipcRenderer.invoke('ai:abort-ollama', requestId),
  onOllamaAgentStream: (cb: (requestId: string, data: { type: string; accumulated?: string; toolCalls?: Array<{ name: string; arguments: Record<string, string> }>; doneReason?: string }) => void): (() => void) => {
    const handler = (_e: unknown, requestId: string, data: { type: string; accumulated?: string; toolCalls?: Array<{ name: string; arguments: Record<string, string> }>; doneReason?: string }) => cb(requestId, data);
    ipcRenderer.on('ollama:agent-stream', handler);
    return () => { ipcRenderer.removeListener('ollama:agent-stream', handler); };
  },

  // Config
  getConfig:      ()                                      => ipcRenderer.invoke('config:get'),
  saveConfig:     (cfg: Record<string, string>)             => ipcRenderer.invoke('config:save', cfg),
  exportConfig:   ()                                        => ipcRenderer.invoke('config:export'),
  importConfig:   ()                                        => ipcRenderer.invoke('config:import'),

  // Cloud AI streaming (keys stay in main process)
  chatCloudStream: (provider: string, messages: Array<{ role: string; content: string }>, model: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => ipcRenderer.invoke('ai:chat-cloud-stream', provider, messages, model, temperature, maxTokens, images),
  onCloudStreamChunk: (cb: (accumulated: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('ai:cloud-stream-chunk', handler);
    return () => { ipcRenderer.removeListener('ai:cloud-stream-chunk', handler); };
  },

  // Classic Agent cloud streaming with tool support (keys stay in main process)
  classicChatStream: (params: {
    model: string;
    system: string;
    messages: Array<{ role: string; content: unknown }>;
    tools: Array<Record<string, unknown>>;
    temperature?: number;
    maxTokens?: number;
    requestId: string;
  }) => ipcRenderer.invoke('classic:chat-stream', params),
  onClassicStreamEvent: (cb: (requestId: string, eventJson: string) => void): (() => void) => {
    const handler = (_e: unknown, requestId: string, eventJson: string) => cb(requestId, eventJson);
    ipcRenderer.on('classic:stream-event', handler);
    return () => { ipcRenderer.removeListener('classic:stream-event', handler); };
  },

  // Stats
  getStats:       ()                                      => ipcRenderer.invoke('game:get-stats'),
  saveStats:      (stats: Record<string, unknown>)          => ipcRenderer.invoke('game:save-stats', stats),

  // Window
  minimize:       ()                                      => ipcRenderer.invoke('window:minimize'),
  maximize:       ()                                      => ipcRenderer.invoke('window:maximize'),
  close:          ()                                      => ipcRenderer.invoke('window:close'),
  isMaximized:    ()                                      => ipcRenderer.invoke('window:is-maximized'),
  openExternal:   (url: string)                           => ipcRenderer.invoke('shell:open-external', url),

  // Event listeners (menu and system events)
  onFileOpen: (cb: (path: string) => void): (() => void) => {
    const handler = (_e: unknown, p: string) => cb(p);
    ipcRenderer.on('file:open', handler);
    return () => { ipcRenderer.removeListener('file:open', handler); };
  },
  onFolderOpen: (cb: (path: string) => void): (() => void) => {
    const handler = (_e: unknown, p: string) => cb(p);
    ipcRenderer.on('folder:open', handler);
    return () => { ipcRenderer.removeListener('folder:open', handler); };
  },
  onAITogglePanel: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('ai:toggle-panel', handler);
    return () => { ipcRenderer.removeListener('ai:toggle-panel', handler); };
  },
  onToggleAutocomplete: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('editor:toggle-autocomplete', handler);
    return () => { ipcRenderer.removeListener('editor:toggle-autocomplete', handler); };
  },
  onTerminalNew: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('terminal:new', handler);
    return () => { ipcRenderer.removeListener('terminal:new', handler); };
  },
  onTerminalOutput: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('terminal:output', handler);
    return () => { ipcRenderer.removeListener('terminal:output', handler); };
  },
  onDecompilerOpen: (cb: (path: string) => void): (() => void) => {
    const handler = (_e: unknown, p: string) => cb(p);
    ipcRenderer.on('decompiler:open', handler);
    return () => { ipcRenderer.removeListener('decompiler:open', handler); };
  },
  onMenuSave: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('menu:save', handler);
    return () => { ipcRenderer.removeListener('menu:save', handler); };
  },
  onMenuSaveAs: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('menu:save-as', handler);
    return () => { ipcRenderer.removeListener('menu:save-as', handler); };
  },
  onMenuNewFile: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('menu:new-file', handler);
    return () => { ipcRenderer.removeListener('menu:new-file', handler); };
  },
  onMenuCloseTab: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('menu:close-tab', handler);
    return () => { ipcRenderer.removeListener('menu:close-tab', handler); };
  },
  onViewToggleSidebar: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('view:toggle-sidebar', handler);
    return () => { ipcRenderer.removeListener('view:toggle-sidebar', handler); };
  },
  onViewToggleTerminal: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('view:toggle-terminal', handler);
    return () => { ipcRenderer.removeListener('view:toggle-terminal', handler); };
  },
  onViewSearchPanel: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('view:search-panel', handler);
    return () => { ipcRenderer.removeListener('view:search-panel', handler); };
  },
  onViewGotoLine: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('view:goto-line', handler);
    return () => { ipcRenderer.removeListener('view:goto-line', handler); };
  },
  removeAllListeners:   (channel: string)            => ipcRenderer.removeAllListeners(channel),

  // Agent tools (autonomous AI loop)
  agentRunCommand:   (cmd: string, cwd?: string)                                  => ipcRenderer.invoke('agent:run-command', cmd, cwd),
  agentReadFile:     (filePath: string)                                           => ipcRenderer.invoke('agent:read-file', filePath),
  agentWriteFile:    (filePath: string, content: string)                          => ipcRenderer.invoke('agent:write-file', filePath, content),
  agentSearchCode:   (query: string, directory?: string, filePattern?: string)    => ipcRenderer.invoke('agent:search-code', query, directory, filePattern),
  agentAnalyzeBinary:(binaryPath: string)                                         => ipcRenderer.invoke('agent:analyze-binary', binaryPath),

  // Git
  gitStatus:         (cwd: string)                   => ipcRenderer.invoke('git:status',   cwd),
  gitDiff:           (cwd: string, staged: boolean)  => ipcRenderer.invoke('git:diff',     cwd, staged),
  gitLog:            (cwd: string)                   => ipcRenderer.invoke('git:log',      cwd),
  gitStage:          (cwd: string, files: string[])  => ipcRenderer.invoke('git:stage',    cwd, files),
  gitUnstage:        (cwd: string, files: string[])  => ipcRenderer.invoke('git:unstage',  cwd, files),
  gitCommit:         (cwd: string, message: string)  => ipcRenderer.invoke('git:commit',   cwd, message),
  gitBranches:       (cwd: string)                   => ipcRenderer.invoke('git:branches', cwd),
  gitCheckout:       (cwd: string, branch: string)   => ipcRenderer.invoke('git:checkout', cwd, branch),
  gitFileAtHead:     (absPath: string)                => ipcRenderer.invoke('git:file-at-head', absPath),
  gitBlame:          (absPath: string)                => ipcRenderer.invoke('git:blame', absPath),
  gitDiffFile:       (absPath: string)                => ipcRenderer.invoke('git:diff-file', absPath),
  gitApplyPatch:     (absPath: string, patch: string, mode: 'stage' | 'revert' | 'unstage') => ipcRenderer.invoke('git:apply-patch', absPath, patch, mode),
  gitFetch:          (cwd: string)                    => ipcRenderer.invoke('git:fetch',    cwd),
  gitPull:           (cwd: string)                    => ipcRenderer.invoke('git:pull',     cwd),
  gitPush:           (cwd: string)                    => ipcRenderer.invoke('git:push',     cwd),

  // Sanitized GitHub publish (token passed per-call, never persisted)
  gitPublishLoadConfig: (cwd: string)                                   => ipcRenderer.invoke('git:publish-load-config', cwd),
  gitPublishSaveConfig: (cwd: string, config: unknown)                  => ipcRenderer.invoke('git:publish-save-config', cwd, config),
  gitPublishDetect:     (cwd: string)                                   => ipcRenderer.invoke('git:publish-detect', cwd),
  gitPublishPreview:    (cwd: string, config: unknown)                  => ipcRenderer.invoke('git:publish-preview', cwd, config),
  gitPublishRun:        (cwd: string, config: unknown, token: string)  => ipcRenderer.invoke('git:publish-run', cwd, config, token),
  gitPublishRegistryList: ()                                           => ipcRenderer.invoke('git:publish-registry-list'),
  gitPublishImport:     (cwd: string, githubRepo: string)             => ipcRenderer.invoke('git:publish-import', cwd, githubRepo),
  gitPublishEject:      (cwd: string)                                  => ipcRenderer.invoke('git:publish-eject', cwd),

  // Mobile API server config (legacy)
  mobileGetConfig:      ()                                             => ipcRenderer.invoke('mobile:get-config'),
  mobileSetConfig:      (partial: unknown)                            => ipcRenderer.invoke('mobile:set-config', partial),
  mobileGenerateToken:  ()                                             => ipcRenderer.invoke('mobile:generate-token'),

  // Unified Remote Access (t3code-style pairing, scoped sessions & Tailscale)
  remoteGetState:         ()                                                                                         => ipcRenderer.invoke('remote:get-state'),
  remoteSetEnabled:       (opts: { enabled: boolean; exposeLan?: boolean; apiPort?: number; wsPort?: number })        => ipcRenderer.invoke('remote:set-enabled', opts),
  remoteCreatePairing:    (opts?: { scope?: 'full' | 'standard' | 'read_only'; baseUrl?: string })                    => ipcRenderer.invoke('remote:create-pairing', opts),
  remoteRevokeSession:    (sessionId: string)                                                                         => ipcRenderer.invoke('remote:revoke-session', sessionId),
  remoteRevokeAllOthers:  (exceptSessionId?: string)                                                                  => ipcRenderer.invoke('remote:revoke-all-others', exceptSessionId),
  remotePairEnvironment:  (input: string)                                                                             => ipcRenderer.invoke('remote:pair-environment', input),
  remoteRemoveEnvironment:(id: string)                                                                                => ipcRenderer.invoke('remote:remove-environment', id),
  remoteProbeEnvironment: (id: string)                                                                                => ipcRenderer.invoke('remote:probe-environment', id),
  remoteInvokeEnvironment:(id: string, channel: string, args?: unknown[])                                             => ipcRenderer.invoke('remote:invoke-environment', id, channel, args),

  // Heap + Call Graph
  heapAnalyze:       (pid: number)                   => ipcRenderer.invoke('heap:analyze',     pid),
  callgraphAnalyze:  (binaryPath: string)            => ipcRenderer.invoke('callgraph:analyze', binaryPath),

  // Training data export
  exportTrainingData: (messages: Array<{role: string; content: string}>): Promise<{ success: boolean; path?: string; pairs?: number; error?: string }> =>
    ipcRenderer.invoke('ai:export-training-data', messages),

  // ─── Orchestrator ───────────────────────────────────────────────────────
  orchestratorPrompt:     (message: string, agentId?: string, timeoutMs?: number, maxIterOverride?: number, systemPromptOverride?: string, autoApprove?: boolean, engine?: string, useFullSystemPrompt?: boolean, images?: Array<{ media_type: string; data: string }>, extraOptions?: { skydive?: { id: string; speech: string }; enableWebSearch?: boolean; planMode?: boolean; autoAudit?: boolean; attachments?: Array<Record<string, unknown>>; expectedSessionId?: string }) => ipcRenderer.invoke('orchestrator:prompt', message, agentId, timeoutMs, maxIterOverride, systemPromptOverride, autoApprove, engine, useFullSystemPrompt, images, extraOptions),
  orchestratorAbort:      ()                                  => ipcRenderer.invoke('orchestrator:abort'),
  orchestratorChatOnce:   (chatId: string, message: string, agentId: string, options?: { maxIterations?: number; systemPromptOverride?: string }) => ipcRenderer.invoke('orchestrator:chat-once', chatId, message, agentId, options),
  orchestratorChatOnceAbort: (chatId: string)                 => ipcRenderer.invoke('orchestrator:chat-once-abort', chatId),
  orchestratorQueueMessage: (message: string)                 => ipcRenderer.invoke('orchestrator:queue-message', message),
  orchestratorQueuedMessages: ()                              => ipcRenderer.invoke('orchestrator:queued-messages'),
  orchestratorClearQueuedMessages: ()                         => ipcRenderer.invoke('orchestrator:clear-queued-messages'),
  orchestratorState:      ()                                  => ipcRenderer.invoke('orchestrator:state'),
  orchestratorAgents:     ()                                  => ipcRenderer.invoke('orchestrator:agents'),
  orchestratorSwitchAgent:(agentId: string)                   => ipcRenderer.invoke('orchestrator:switch-agent', agentId),
  orchestratorSessions:   ()                                  => ipcRenderer.invoke('orchestrator:sessions'),
  orchestratorClearSessions: ()                               => ipcRenderer.invoke('orchestrator:clear-sessions'),
  orchestratorClearTasks:    ()                               => ipcRenderer.invoke('orchestrator:clear-tasks'),
  orchestratorUpdateTasks:   (tasks: Array<Record<string, unknown>>) => ipcRenderer.invoke('orchestrator:tasks:update', tasks),
  orchestratorClearProjectTasks: ()                           => ipcRenderer.invoke('orchestrator:tasks:clear-project'),
  orchestratorLoadSession:(sessionId: string)                 => ipcRenderer.invoke('orchestrator:load-session', sessionId),
  orchestratorNewSession: (cwd?: string)                      => ipcRenderer.invoke('orchestrator:new-session', cwd),
  orchestratorForkSession:(entryIdOrIndex?: string | number)  => ipcRenderer.invoke('orchestrator:fork-session', entryIdOrIndex),
  orchestratorSessionCtx: ()                                  => ipcRenderer.invoke('orchestrator:session-context'),
  orchestratorCompileBrain: ()                                => ipcRenderer.invoke('orchestrator:compile-brain'),
  orchestratorUndoTurns: ()                                  => ipcRenderer.invoke('orchestrator:undo-turns'),
  orchestratorCompact:   ()                                  => ipcRenderer.invoke('orchestrator:compact'),
  orchestratorSetCompactionMode: (mode: 'deterministic' | 'hybrid' | 'model') => ipcRenderer.invoke('orchestrator:set-compaction-mode', mode),
  orchestratorUndo:      (turnEntryId: string, mode: 'conversation' | 'full') => ipcRenderer.invoke('orchestrator:undo', turnEntryId, mode),
  orchestratorMemories:  ()                                  => ipcRenderer.invoke('orchestrator:memories'),
  orchestratorAddMemory: (entry: { category: string; content: string; pinned: boolean }) => ipcRenderer.invoke('orchestrator:add-memory', entry),
  orchestratorUpdateMemory: (id: string, updates: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:update-memory', id, updates),
  orchestratorDeleteMemory: (id: string)                      => ipcRenderer.invoke('orchestrator:delete-memory', id),
  orchestratorImportClaudeMemories: (dir?: string)            => ipcRenderer.invoke('orchestrator:import-claude-memories', dir),
  orchestratorExtensions: ()                                  => ipcRenderer.invoke('orchestrator:extensions'),
  orchestratorReloadExts: ()                                  => ipcRenderer.invoke('orchestrator:reload-extensions'),
  orchestratorSkills:     ()                                  => ipcRenderer.invoke('orchestrator:skills'),
  orchestratorTemplates:  ()                                  => ipcRenderer.invoke('orchestrator:templates'),
  orchestratorExpandTpl:  (name: string, args: string)        => ipcRenderer.invoke('orchestrator:expand-template', name, args),
  orchestratorIcmStatus:  ()                                  => ipcRenderer.invoke('orchestrator:icm-status'),
  orchestratorIcmGraph:   ()                                  => ipcRenderer.invoke('orchestrator:icm-graph'),
  orchestratorIcmReadFile: (graphCwd: string, relPath: string) => ipcRenderer.invoke('orchestrator:icm-read-file', graphCwd, relPath),
  orchestratorIcmCheckStage: (contextFile: string, mode?: 'auto' | 'pass' | 'fail', reason?: string, expectedCwd?: string) => ipcRenderer.invoke('orchestrator:icm-check-stage', contextFile, mode, reason, expectedCwd),
  orchestratorIcmInstantiateTemplate: (templateName: string, destinationRelPath: string, instanceName?: string, expectedCwd?: string) => ipcRenderer.invoke('orchestrator:icm-instantiate-template', templateName, destinationRelPath, instanceName, expectedCwd),
  orchestratorIcmSnapshotStage: (contextFile: string, expectedCwd?: string) => ipcRenderer.invoke('orchestrator:icm-snapshot-stage', contextFile, expectedCwd),
  orchestratorIcmStageDiff: (contextFile: string, expectedCwd?: string) => ipcRenderer.invoke('orchestrator:icm-stage-diff', contextFile, expectedCwd),
  orchestratorModels:     ()                                  => ipcRenderer.invoke('orchestrator:models'),
  orchestratorRefreshModels: ()                               => ipcRenderer.invoke('orchestrator:refresh-models'),
  orchestratorSetCwd:     (cwd: string)                       => ipcRenderer.invoke('orchestrator:set-cwd', cwd),
  orchestratorCliTools:        ()                               => ipcRenderer.invoke('orchestrator:cli-tools'),
  orchestratorRefreshCliTools:  ()                               => ipcRenderer.invoke('orchestrator:refresh-cli-tools'),
  memoryMcpStart:               ()                               => ipcRenderer.invoke('orchestrator:memory-mcp-start'),
  memoryMcpStop:                ()                               => ipcRenderer.invoke('orchestrator:memory-mcp-stop'),
  memoryMcpStatus:              ()                               => ipcRenderer.invoke('orchestrator:memory-mcp-status'),
  orchestratorSetDualModel:    (enabled: boolean)               => ipcRenderer.invoke('orchestrator:set-dual-model', enabled),
  orchestratorSetDualModelConfig: (config: { tier1Model: string; tier2Model: string; tier1Provider?: string; tier2Provider?: string }) => ipcRenderer.invoke('orchestrator:set-dual-model-config', config),
  orchestratorSetSingleGpuParallel: (enabled: boolean)         => ipcRenderer.invoke('orchestrator:set-single-gpu-parallel', enabled),
  orchestratorSetMaxLoadedModels:   (count: number)            => ipcRenderer.invoke('orchestrator:set-max-loaded-models', count),
  orchestratorSetRalphLoop:   (enabled: boolean)               => ipcRenderer.invoke('orchestrator:set-ralph-loop', enabled),
  orchestratorSetBrowserVerify: (enabled: boolean)             => ipcRenderer.invoke('orchestrator:set-browser-verify', enabled),
  orchestratorSetAutoApprove: (enabled: boolean)               => ipcRenderer.invoke('orchestrator:set-auto-approve', enabled),
  orchestratorSetPathJailOverride: (enabled: boolean)          => ipcRenderer.invoke('orchestrator:set-path-jail-override', enabled),
  orchestratorSetSecretRedaction: (enabled: boolean)           => ipcRenderer.invoke('orchestrator:set-secret-redaction', enabled),
  orchestratorSetFallbackProviders: (fallbacks: Array<{ provider: string; model: string }>) =>
    ipcRenderer.invoke('orchestrator:set-fallback-providers', fallbacks),
  orchestratorCheckFallbacks: ()                               => ipcRenderer.invoke('orchestrator:check-fallbacks'),
  orchestratorSetIdleCompact: (seconds: number)                => ipcRenderer.invoke('orchestrator:set-idle-compact', seconds),
  orchestratorGetCacheClock: ()                                => ipcRenderer.invoke('orchestrator:get-cache-clock'),
  orchestratorListSubagents: (parentSessionId?: string)        => ipcRenderer.invoke('orchestrator:list-subagents', parentSessionId),
  orchestratorBackgroundActivities: ()                         => ipcRenderer.invoke('orchestrator:background-activities-list'),
  orchestratorStopBackgroundActivity: (id: string)             => ipcRenderer.invoke('orchestrator:background-activity-stop', id),
  orchestratorStopAllBackgroundActivities: ()                  => ipcRenderer.invoke('orchestrator:background-activity-stop-all'),
  orchestratorSetBackgroundPreferences: (prefs: { passiveOptimizationEnabled?: boolean; llmMemoryExtractionEnabled?: boolean }) =>
    ipcRenderer.invoke('orchestrator:set-background-preferences', prefs),
  orchestratorGetGoalWorkflowConfig: () =>
    ipcRenderer.invoke('orchestrator:get-goal-workflow-config'),
  orchestratorSetGoalWorkflowConfig: (patch: Record<string, unknown>) =>
    ipcRenderer.invoke('orchestrator:set-goal-workflow-config', patch),
  orchestratorGetGoalContract: () =>
    ipcRenderer.invoke('orchestrator:get-goal-contract'),
  orchestratorClearGoalContract: () =>
    ipcRenderer.invoke('orchestrator:clear-goal-contract'),
  onOrchestratorBackgroundActivities: (cb: (activities: Array<{ id: string; kind: string; label: string; detail?: string; startedAt: number; status?: 'running' | 'stopping' | 'stop_failed'; stopError?: string }>) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, activities: Array<{ id: string; kind: string; label: string; detail?: string; startedAt: number; status?: 'running' | 'stopping' | 'stop_failed'; stopError?: string }>) => cb(activities);
    ipcRenderer.on('orchestrator:background-activities', handler);
    return () => ipcRenderer.removeListener('orchestrator:background-activities', handler);
  },
  orchestratorSetUltrawork:   (enabled: boolean)               => ipcRenderer.invoke('orchestrator:set-ultrawork', enabled),
  orchestratorSetGstack:      (enabled: boolean)               => ipcRenderer.invoke('orchestrator:set-gstack', enabled),
  orchestratorSetUseFullPrompt: (enabled: boolean)             => ipcRenderer.invoke('orchestrator:set-use-full-prompt', enabled),
  orchestratorSetMythosLoopCount: (count: number)             => ipcRenderer.invoke('orchestrator:set-mythos-loop-count', count),
  setLlamaCppConfig:      (config: { binaryPath?: string; args?: string[]; cwd?: string; contextSize?: number; mode?: string; baseUrl?: string; apiKey?: string; modelsDir?: string; flashAttention?: boolean; parallelSlots?: number }) => ipcRenderer.invoke('orchestrator:set-llamacpp-config', config),
  llamacppListModels:   ()                             => ipcRenderer.invoke('orchestrator:llamacpp-list-models'),
  // scope: 'once' (default) | 'run' | 'always'; optionId names the rule offered on the card.
  orchestratorApprovalResponse: (approvalId: string, approved: boolean, scope?: 'once' | 'run' | 'always', optionId?: string) =>
    ipcRenderer.send('orchestrator:approval_response', { approvalId, approved, ...(scope ? { scope } : {}), ...(optionId ? { optionId } : {}) }),
  // Settings ▸ Permissions
  permissionsGet:            ()                          => ipcRenderer.invoke('permissions:get'),
  permissionsSetMode:        (mode: 'auto' | 'risky' | 'all') => ipcRenderer.invoke('permissions:set-mode', mode),
  permissionsSetRiskyTools:  (tools: string[] | null)    => ipcRenderer.invoke('permissions:set-risky-tools', tools),
  permissionsRemoveRule:     (id: string)                => ipcRenderer.invoke('permissions:remove-rule', id),
  permissionsClearRules:     ()                          => ipcRenderer.invoke('permissions:clear-rules'),
  permissionsSetRunnerMode:  (mode: 'auto' | 'required' | 'off') => ipcRenderer.invoke('permissions:set-runner-mode', mode),
  permissionsSetComputerUse: (enabled: boolean) => ipcRenderer.invoke('permissions:set-computer-use', enabled),
  permissionsRunnerAudit:    (limit?: number)   => ipcRenderer.invoke('permissions:runner-audit', limit),
  auditGetState:             ()                                                                            => ipcRenderer.invoke('audit:get-state'),
  auditSetConfig:            (partial: Record<string, unknown>)                                            => ipcRenderer.invoke('audit:set-config', partial),
  auditSetHardenedMode:      (enabled: boolean, opts?: { grantActiveWorkspace?: boolean })                 => ipcRenderer.invoke('audit:set-hardened-mode', enabled, opts),
  auditVerifyIntegrity:      ()                                                                            => ipcRenderer.invoke('audit:verify-integrity'),
  auditQuery:                (opts?: { limit?: number; category?: string })                                => ipcRenderer.invoke('audit:query', opts),
  auditPruneNow:             ()                                                                            => ipcRenderer.invoke('audit:prune-now'),
  auditGrantWorkspaceAcl:    (dirPath: string, opts?: { readOnly?: boolean; pinned?: boolean })            => ipcRenderer.invoke('audit:grant-workspace-acl', dirPath, opts),
  auditSetWorkspaceAclPinned:(dirPath: string, pinned: boolean)                                            => ipcRenderer.invoke('audit:set-workspace-acl-pinned', dirPath, pinned),
  auditRevokeWorkspaceAcl:   (dirPath: string)                                                             => ipcRenderer.invoke('audit:revoke-workspace-acl', dirPath),
  hooksList:                 (cwd?: string) => ipcRenderer.invoke('hooks:list', cwd),
  hooksApproveWorkspace:     (cwd?: string) => ipcRenderer.invoke('hooks:approve-workspace', cwd),
  hooksRevokeWorkspace:      (cwd?: string) => ipcRenderer.invoke('hooks:revoke-workspace', cwd),
  auditorGetConfig:          () => ipcRenderer.invoke('auditor:get-config'),
  auditorSetConfig:          (patch: Record<string, unknown>) => ipcRenderer.invoke('auditor:set-config', patch),
  auditorRunNow:             (cwdOrOptions?: string | { cwd?: string; baseRef?: string; prNumber?: number }) => ipcRenderer.invoke('auditor:run-now', cwdOrOptions),
  auditorExportSarif:        (report: unknown) => ipcRenderer.invoke('auditor:export-sarif', report),
  sessionsListSlots:         () => ipcRenderer.invoke('sessions:list-slots'),
  sessionsCreateSlot:        (opts?: { label?: string; cwd?: string; agentId?: string; engine?: string; isolatedWorktree?: boolean }) => ipcRenderer.invoke('sessions:create-slot', opts),
  sessionsPromptSlot:        (slotId: string, prompt: string, options?: { agentId?: string; planMode?: boolean; autoAudit?: boolean }) => ipcRenderer.invoke('sessions:prompt-slot', slotId, prompt, options),
  sessionsAbortSlot:         (slotId: string) => ipcRenderer.invoke('sessions:abort-slot', slotId),
  sessionsSlotDiff:          (slotId: string) => ipcRenderer.invoke('sessions:slot-diff', slotId),
  sessionsApplySlotDiff:     (slotId: string) => ipcRenderer.invoke('sessions:apply-slot-diff', slotId),
  sessionsCloseSlot:         (slotId: string) => ipcRenderer.invoke('sessions:close-slot', slotId),
  getGPUStats:                ()                               => ipcRenderer.invoke('system:gpu-stats'),

  // Custom personas
  orchestratorCustomPersonas:       ()                                              => ipcRenderer.invoke('orchestrator:custom-personas'),
  orchestratorAddCustomPersona:     (config: Record<string, unknown>)                => ipcRenderer.invoke('orchestrator:add-custom-persona', config),
  orchestratorUpdateCustomPersona:  (id: string, updates: Record<string, unknown>)   => ipcRenderer.invoke('orchestrator:update-custom-persona', id, updates),
  orchestratorDeleteCustomPersona:  (id: string)                                    => ipcRenderer.invoke('orchestrator:delete-custom-persona', id),
  onOrchestratorStream:   (cb: (event: { type: string; requestId: string; [key: string]: unknown }) => void): (() => void) => {
    const handler = (_e: unknown, data: { type: string; requestId: string; [key: string]: unknown }) => cb(data);
    ipcRenderer.on('orchestrator:stream', handler);
    return () => { ipcRenderer.removeListener('orchestrator:stream', handler); };
  },
  onOrchestratorSlotStream: (cb: (event: { slotId: string; type: string; [key: string]: unknown }) => void): (() => void) => {
    const handler = (_e: unknown, data: { slotId: string; type: string; [key: string]: unknown }) => cb(data);
    ipcRenderer.on('orchestrator:slot-stream', handler);
    return () => { ipcRenderer.removeListener('orchestrator:slot-stream', handler); };
  },
  onChatOnceEvent:        (cb: (data: { chatId: string; event: unknown }) => void): (() => void) => {
    const handler = (_e: unknown, data: { chatId: string; event: unknown }) => cb(data);
    ipcRenderer.on('orchestrator:chat-once:event', handler);
    return () => { ipcRenderer.removeListener('orchestrator:chat-once:event', handler); };
  },

  orchestratorTuiStart: (cols: number, rows: number, cwd?: string) => ipcRenderer.invoke('orchestrator:tui:start', cols, rows, cwd),
  orchestratorTuiInput: (data: string) => ipcRenderer.send('orchestrator:tui:input', data),
  orchestratorTuiResize: (cols: number, rows: number) => ipcRenderer.send('orchestrator:tui:resize', cols, rows),
  onOrchestratorTuiData: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('orchestrator:tui:data', handler);
    return () => { ipcRenderer.removeListener('orchestrator:tui:data', handler); };
  },

  // ─── Provider Management ────────────────────────────────────────────────
  orchestratorProviders:          ()                                              => ipcRenderer.invoke('orchestrator:providers'),
  orchestratorConfigureProvider:  (providerId: string, update: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:configure-provider', providerId, update),
  orchestratorProviderSettings:   (action: string, settings?: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:provider-settings', action, settings),
  orchestratorTestLocalEndpoint:  (endpoint: Record<string, unknown>)                  => ipcRenderer.invoke('orchestrator:local-endpoints:test', endpoint),

  // ─── Provider/Persona Management (HardwareOptimizationPanel / PersonaEditorModal) ──
  providersList:        ()                                                              => ipcRenderer.invoke('providers:list'),
  providersAdd:         (providerIdOrConfig: string | Record<string, unknown>, config?: Record<string, unknown>) => ipcRenderer.invoke('providers:add', providerIdOrConfig, config),
  providersRemove:      (providerId: string)                                            => ipcRenderer.invoke('providers:remove', providerId),
  providersHealth:      (providerId?: string)                                           => ipcRenderer.invoke('providers:health', providerId),
  providersUpdateConfig:(config: Record<string, unknown>)                               => ipcRenderer.invoke('providers:update-config', config),
  getPersonaRoutes:     ()                                                              => ipcRenderer.invoke('persona:routes'),
  personaAdd:           (personaConfig: Record<string, unknown>)                        => ipcRenderer.invoke('persona:add', personaConfig),
  orchestratorSetAgentOverride:   (agentId: string, providerId: string, modelId: string) => ipcRenderer.invoke('orchestrator:set-agent-override', agentId, providerId, modelId),
  orchestratorRemoveAgentOverride:(agentId: string)                               => ipcRenderer.invoke('orchestrator:remove-agent-override', agentId),
  orchestratorSetDefaultProvider: (providerId: string, modelId: string)           => ipcRenderer.invoke('orchestrator:set-default-provider', providerId, modelId),
  orchestratorSetThinkingOverride:(agentId: string, budget: number)               => ipcRenderer.invoke('orchestrator:set-thinking-override', agentId, budget),
  orchestratorSetParallelSlots: (slots: number)                                 => ipcRenderer.invoke('orchestrator:set-parallel-slots', slots),
  orchestratorSetKvCacheType:  (kvCacheType: string)                             => ipcRenderer.invoke('orchestrator:set-kv-cache-type', kvCacheType),
  orchestratorSetTemperatureOverride: (temp: number | null)                     => ipcRenderer.invoke('orchestrator:set-temperature-override', temp),
  orchestratorSetMaxTokensOverride: (maxTokens: number | null)                 => ipcRenderer.invoke('orchestrator:set-max-tokens-override', maxTokens),
  orchestratorSetGPUPool:      (config: { enabled: boolean; endpoints: Array<{ name: string; url: string; enabled: boolean }> }) => ipcRenderer.invoke('orchestrator:set-gpu-pool', config),
  orchestratorGPUPoolStatus:   ()                                               => ipcRenderer.invoke('orchestrator:gpu-pool-status'),
  orchestratorIndexProject:              ()                                                                          => ipcRenderer.invoke('orchestrator:index-project'),
  orchestratorExportTraining:            (sessionId: string, outputFilePath?: string)                                => ipcRenderer.invoke('orchestrator:export-training', sessionId, outputFilePath),
  orchestratorExportDirJsonl:            (opts?: { directories?: string[]; outputPath?: string; expectedCwd?: string }) => ipcRenderer.invoke('orchestrator:export-dir-jsonl', opts),
  orchestratorTrainingStats:             ()                                                                          => ipcRenderer.invoke('orchestrator:training-stats'),
  orchestratorPinnedContextList:         ()                                                                          => ipcRenderer.invoke('orchestrator:pinned-context:list'),
  orchestratorPinnedContextAdd:          (folderPath: string, expectedCwd?: string)                                  => ipcRenderer.invoke('orchestrator:pinned-context:add', folderPath, expectedCwd),
  orchestratorPinnedContextRemove:       (folderPath: string, expectedCwd?: string)                                  => ipcRenderer.invoke('orchestrator:pinned-context:remove', folderPath, expectedCwd),
  orchestratorBenchmarkGenerateSelfplay: (config: { sourceDir?: string; taskCount?: number; categories?: string[] }) => ipcRenderer.invoke('orchestrator:benchmark-generate-selfplay', config),

  // ─── Google OAuth ───────────────────────────────────────────────────────
  orchestratorGoogleAuthUrl:      (projectId?: string)                            => ipcRenderer.invoke('orchestrator:google-auth-url', projectId),
  orchestratorGoogleAuthCallback: (code: string, state: string)                   => ipcRenderer.invoke('orchestrator:google-auth-callback', code, state),
  orchestratorGoogleAccounts:     ()                                              => ipcRenderer.invoke('orchestrator:google-accounts'),
  orchestratorGoogleRemoveAccount:(email: string)                                 => ipcRenderer.invoke('orchestrator:google-remove-account', email),

  // ─── Benchmark ──────────────────────────────────────────────────────────
  orchestratorBenchmarkRun:     (modelIds: Array<{ provider: string; model: string }>, options?: { warmup?: boolean; useVibePreamble?: boolean; customTasks?: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> }) => ipcRenderer.invoke('orchestrator:benchmark-run', modelIds, options),
  orchestratorBenchmarkAbort:   ()                                                      => ipcRenderer.invoke('orchestrator:benchmark-abort'),
  orchestratorBenchmarkHistory: ()                                                      => ipcRenderer.invoke('orchestrator:benchmark-history'),
  orchestratorBenchmarkLatest:  ()                                                      => ipcRenderer.invoke('orchestrator:benchmark-latest'),
  orchestratorBenchmarkDelete:  (runId: string)                                         => ipcRenderer.invoke('orchestrator:benchmark-delete', runId),
  orchestratorBenchmarkExportTraining: (runId: string) => ipcRenderer.invoke('orchestrator:benchmark-export-training', runId),
  orchestratorBenchmarkExportMojodojo: (runId: string, mojoUrl?: string) => ipcRenderer.invoke('orchestrator:benchmark-export-mojodojo', runId, mojoUrl),
  detectTools: () => ipcRenderer.invoke('tools:detect'),
  onBenchmarkProgress:          (cb: (progress: { runId: string; status: string; currentModel: string; currentTask: string; completedTasks: number; totalTasks: number; completedModels: number; totalModels: number }) => void): (() => void) => {
    const handler = (_e: unknown, data: { runId: string; status: string; currentModel: string; currentTask: string; completedTasks: number; totalTasks: number; completedModels: number; totalModels: number }) => cb(data);
    ipcRenderer.on('orchestrator:benchmark-progress', handler);
    return () => { ipcRenderer.removeListener('orchestrator:benchmark-progress', handler); };
  },

  // ─── Meta-Harness ──────────────────────────────────────────────────────
  metaHarnessStart: (config: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:meta-harness-start', config),
  metaHarnessAbort: () => ipcRenderer.invoke('orchestrator:meta-harness-abort'),
  metaHarnessStatus: () => ipcRenderer.invoke('orchestrator:meta-harness-status'),
  metaHarnessHistory: () => ipcRenderer.invoke('orchestrator:meta-harness-history'),
  metaHarnessReset: () => ipcRenderer.invoke('orchestrator:meta-harness-reset'),
  metaHarnessRun: (runId: string) => ipcRenderer.invoke('orchestrator:meta-harness-run', runId),
  metaHarnessDelete: (runId: string) => ipcRenderer.invoke('orchestrator:meta-harness-delete', runId),
  metaHarnessVariants: (runId: string) => ipcRenderer.invoke('orchestrator:meta-harness-variants', runId),
  metaHarnessDiff: (variantAId: string, variantBId: string) => ipcRenderer.invoke('orchestrator:meta-harness-diff', variantAId, variantBId),
  metaHarnessApply: (variantId: string, runId: string) => ipcRenderer.invoke('orchestrator:meta-harness-apply', variantId, runId),
  metaHarnessRevert: (agentId: string) => ipcRenderer.invoke('orchestrator:meta-harness-revert', agentId),
  metaHarnessTraces: (variantId: string) => ipcRenderer.invoke('orchestrator:meta-harness-traces', variantId),
  onMetaHarnessProgress: (cb: (progress: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: unknown, data: Record<string, unknown>) => cb(data);
    ipcRenderer.on('orchestrator:meta-harness-progress', handler);
    return () => { ipcRenderer.removeListener('orchestrator:meta-harness-progress', handler); };
  },

  // ─── Passive Optimizer ──────────────────────────────────────────────────
  passiveOptimizerStatus: () => ipcRenderer.invoke('orchestrator:passive-optimizer-status'),
  passiveOptimizerTraces: (agentId: string) => ipcRenderer.invoke('orchestrator:passive-optimizer-traces', agentId),

  // ─── Email ────────────────────────────────────────────────────────────────
  emailListAccounts:   ()                                                     => ipcRenderer.invoke('email:list-accounts'),
  emailAddAccount:     (config: Record<string, unknown>)                     => ipcRenderer.invoke('email:add-account', config),
  emailRemoveAccount:  (accountId: string)                                   => ipcRenderer.invoke('email:remove-account', accountId),
  emailTestConnection: (accountId: string)                                   => ipcRenderer.invoke('email:test-connection', accountId),
  emailListFolders:    (accountId: string)                                   => ipcRenderer.invoke('email:list-folders', accountId),
  emailListEmails:     (accountId: string, folder: string, options?: Record<string, unknown>) => ipcRenderer.invoke('email:list-emails', accountId, folder, options),
  emailGetEmail:       (accountId: string, folder: string, uid: string)       => ipcRenderer.invoke('email:get-email', accountId, folder, uid),
  emailSend:           (accountId: string, message: Record<string, unknown>)   => ipcRenderer.invoke('email:send', accountId, message),
  emailTriage:         (accountId: string, folder: string, uids: string[])    => ipcRenderer.invoke('email:triage', accountId, folder, uids),
  emailMarkRead:       (accountId: string, folder: string, uids: string[])    => ipcRenderer.invoke('email:mark-read', accountId, folder, uids),
  emailMarkUnread:     (accountId: string, folder: string, uids: string[])    => ipcRenderer.invoke('email:mark-unread', accountId, folder, uids),
  emailMove:           (accountId: string, folder: string, uid: string, target: string) => ipcRenderer.invoke('email:move', accountId, folder, uid, target),
  emailDelete:         (accountId: string, folder: string, uids: string[])    => ipcRenderer.invoke('email:delete', accountId, folder, uids),

  calendarListAccounts:   ()                                                     => ipcRenderer.invoke('calendar:list-accounts'),
  calendarAddAccount:     (config: Record<string, unknown>)                     => ipcRenderer.invoke('calendar:add-account', config),
  calendarRemoveAccount:  (accountId: string)                                   => ipcRenderer.invoke('calendar:remove-account', accountId),
  calendarTestConnection: (accountId: string)                                   => ipcRenderer.invoke('calendar:test-connection', accountId),
  calendarListCalendars:  (accountId: string)                                   => ipcRenderer.invoke('calendar:list-calendars', accountId),
  calendarListEvents:     (accountId: string, from: string, to: string)         => ipcRenderer.invoke('calendar:list-events', accountId, from, to),
  calendarCreateEvent:    (accountId: string, event: Record<string, unknown>)    => ipcRenderer.invoke('calendar:create-event', accountId, event),

  // ─── Graphify Knowledge Graph ────────────────────────────────────────────
  graphifyBuild:   (backend?: string) => ipcRenderer.invoke('orchestrator:graphify-build', backend),
  graphifyStatus:  () => ipcRenderer.invoke('orchestrator:graphify-status'),
  graphifyStop:    () => ipcRenderer.invoke('orchestrator:graphify-stop'),
  graphifyRebuild: (backend?: string) => ipcRenderer.invoke('orchestrator:graphify-rebuild', backend),
  graphifyInstall: () => ipcRenderer.invoke('orchestrator:graphify-install'),
  graphifyQuery:   (query: string, dfs?: boolean, budget?: number) => ipcRenderer.invoke('orchestrator:graphify-query', query, dfs, budget),
  graphifyPath:    (from: string, to: string) => ipcRenderer.invoke('orchestrator:graphify-path', from, to),
  graphifyExplain: (entity: string) => ipcRenderer.invoke('orchestrator:graphify-explain', entity),
  graphifyGodNodes: (topN?: number) => ipcRenderer.invoke('orchestrator:graphify-god-nodes', topN),
  graphifyNeighbors: (nodeId: string) => ipcRenderer.invoke('orchestrator:graphify-neighbors', nodeId),
  graphifyStats:   () => ipcRenderer.invoke('orchestrator:graphify-stats'),
  onGraphifyBuildProgress: (cb: (data: { line: string }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, data: { line: string }) => cb(data);
    ipcRenderer.on('orchestrator:graphify-build-progress', handler);
    return () => ipcRenderer.removeListener('orchestrator:graphify-build-progress', handler);
  },
  onGraphifyStartupStatus: (cb: (status: { installed: boolean; graphBuilt: boolean; nodeCount: number; edgeCount: number; serverRunning: boolean; lastBuiltAt: number | null; graphPath: string | null; godNodes: string[] }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, status: { installed: boolean; graphBuilt: boolean; nodeCount: number; edgeCount: number; serverRunning: boolean; lastBuiltAt: number | null; graphPath: string | null; godNodes: string[] }) => cb(status);
    ipcRenderer.on('orchestrator:graphify-startup-status', handler);
    return () => ipcRenderer.removeListener('orchestrator:graphify-startup-status', handler);
  },

  // ─── MojoDojo ───────────────────────────────────────────────────────────
  mojoDojoHealth:     ()                                                                          => ipcRenderer.invoke('mojodojo:health'),
  mojoDojoBenchmark:  (model: string, suite: string, ollamaUrl?: string)                           => ipcRenderer.invoke('mojodojo:benchmark', model, suite, ollamaUrl),
  mojoDojoProfile:    (model: string, ollamaUrl?: string)                                          => ipcRenderer.invoke('mojodojo:profile', model, ollamaUrl),
  mojoDojoCompare:    (models: string[], prompt: string, ollamaUrl?: string)                       => ipcRenderer.invoke('mojodojo:compare', models, prompt, ollamaUrl),
  mojoDojoEvaluate:   (model: string, prompts: Array<{ prompt: string; expectedKeywords?: string[] }>, ollamaUrl?: string) => ipcRenderer.invoke('mojodojo:evaluate', model, prompts, ollamaUrl),
  mojoDojoCalibrate:  (model: string, suite?: string, ollamaUrl?: string)                          => ipcRenderer.invoke('mojodojo:calibrate', model, suite, ollamaUrl),
  mojoDojoStatus:     ()                                                                          => ipcRenderer.invoke('mojodojo:status'),
  mojoDojoRecalibrate: (model: string, suite?: string, ollamaUrl?: string)                          => ipcRenderer.invoke('mojodojo:recalibrate', model, suite, ollamaUrl),
  mojoDojoCalibrationStatus: ()                                                                   => ipcRenderer.invoke('mojodojo:calibration-status'),

  // ─── Custom Models ──────────────────────────────────────────────────
  customModels:       ()                                                   => ipcRenderer.invoke('orchestrator:custom-models'),
  addCustomModel:     (entry: { name: string; path?: string; role?: string }) => ipcRenderer.invoke('orchestrator:add-custom-model', entry),
  removeCustomModel:  (name: string)                                       => ipcRenderer.invoke('orchestrator:remove-custom-model', name),

  // ─── Session Persistence ────────────────────────────────────────────
  sessionList:    (limit?: number, offset?: number)  => ipcRenderer.invoke('session:list', limit, offset),
  sessionLoad:    (sessionId: string)                => ipcRenderer.invoke('session:load', sessionId),
  sessionDelete:  (sessionId: string)                => ipcRenderer.invoke('session:delete', sessionId),
  sessionGetHistory: (sessionId: string)             => ipcRenderer.invoke('session:get-history', sessionId),

  // ─── Pry MCP Bridge ─────────────────────────────────────────────────────
  pryConnect:                (binaryPath?: string)                                   => ipcRenderer.invoke('pry:connect', binaryPath),
  pryDisconnect:             ()                                                      => ipcRenderer.invoke('pry:disconnect'),
  pryStatus:                 ()                                                      => ipcRenderer.invoke('pry:status'),
  pryCall:                   (name: string, args: Record<string, unknown>)           => ipcRenderer.invoke('pry:call', name, args),

  // ─── Model Probe ────────────────────────────────────────────────────────
  orchestratorProbeCapabilities: (selectedModels?: Array<{ providerId: string; modelId: string }>) => ipcRenderer.invoke('orchestrator:probe-capabilities', selectedModels),
  orchestratorProbeResults: () => ipcRenderer.invoke('orchestrator:probe-results'),
  orchestratorApplyProbeAssignments: () => ipcRenderer.invoke('orchestrator:apply-probe-assignments'),
  onProbeProgress: (cb: (progress: { phase: string; modelName: string; dimension: string; current: number; total: number }) => void): (() => void) => {
    const handler = (_e: unknown, p: { phase: string; modelName: string; dimension: string; current: number; total: number }) => cb(p);
    ipcRenderer.on('orchestrator:probe-progress', handler);
    return () => { ipcRenderer.removeListener('orchestrator:probe-progress', handler); };
  },

  orchestratorBestFit: (endpoints: (string | { url: string; vramOverrideMB?: number })[]) => ipcRenderer.invoke('orchestrator:best-fit', endpoints),
  orchestratorApplyBestFit: (config: { mode: 'single' | 'dual'; tier1Model: string; tier1Url: string; tier1Context: number; tier2Model?: string; tier2Url?: string; tier2Context?: number }) => ipcRenderer.invoke('orchestrator:apply-best-fit', config),

  // ─── ClaudeCode-Direct ───────────────────────────────────────────────────
  claudeCodeSend:       (message: string)                                     => ipcRenderer.invoke('claudecode:send', message),
  claudeCodeAbort:      ()                                                    => ipcRenderer.invoke('claudecode:abort'),
  claudeCodeNewSession: ()                                                    => ipcRenderer.invoke('claudecode:new-session'),
  claudeCodeGetConfig:  ()                                                    => ipcRenderer.invoke('claudecode:get-config'),
  claudeCodeSetConfig:  (patch: Record<string, unknown>)                       => ipcRenderer.invoke('claudecode:set-config', patch),
  claudeCodeStatus:     ()                                                    => ipcRenderer.invoke('claudecode:status'),
  claudeCodeAuthStatus: ()                                                    => ipcRenderer.invoke('claudecode:auth-status'),
  claudeCodeToolPresets:()                                                    => ipcRenderer.invoke('claudecode:tool-presets'),
  claudeCodeListSessions: (cwd?: string) => ipcRenderer.invoke('claudecode:list-sessions', cwd),
  claudeCodeResumeSession: (sessionId: string, fork?: boolean) =>
    ipcRenderer.invoke('claudecode:resume-session', { sessionId, fork }),

  onClaudeCodeEvent: (cb: (event: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: unknown, data: Record<string, unknown>) => cb(data);
    ipcRenderer.on('claudecode:event', handler);
    return () => { ipcRenderer.removeListener('claudecode:event', handler); };
  },
  onClaudeCodeStatus: (cb: (status: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: unknown, data: Record<string, unknown>) => cb(data);
    ipcRenderer.on('claudecode:status', handler);
    return () => { ipcRenderer.removeListener('claudecode:status', handler); };
  },
  onClaudeCodeRaw: (cb: (text: string) => void): (() => void) => {
    const handler = (_e: unknown, text: string) => cb(text);
    ipcRenderer.on('claudecode:raw', handler);
    return () => { ipcRenderer.removeListener('claudecode:raw', handler); };
  },
  onClaudeCodeStderr: (cb: (text: string) => void): (() => void) => {
    const handler = (_e: unknown, text: string) => cb(text);
    ipcRenderer.on('claudecode:stderr', handler);
    return () => { ipcRenderer.removeListener('claudecode:stderr', handler); };
  },
  onClaudeCodeError: (cb: (err: { message: string }) => void): (() => void) => {
    const handler = (_e: unknown, data: { message: string }) => cb(data);
    ipcRenderer.on('claudecode:error', handler);
    return () => { ipcRenderer.removeListener('claudecode:error', handler); };
  },
  onClaudeCodeSessionCleared: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('claudecode:session-cleared', handler);
    return () => { ipcRenderer.removeListener('claudecode:session-cleared', handler); };
  },

  claudeCodeSendOptimized: (payload: {
    message: string; mode: string; gstackEnabled: boolean;
    cpevEnabled: boolean; cpevClassifyModel: string; cpevVerifyModel: string;
    allowedTools: string[]; isResume: boolean;
  }) => ipcRenderer.invoke('claudecode:send-optimized', payload),

  claudeCodeOrchestrate: (payload: {
    tasks: Array<{ id: string; text: string }>;
    cpevClassifyModel: string; cpevVerifyModel: string; ralphMaxIterations: number;
    taskSessionMode: 'independent' | 'chain'; gstackEnabled: boolean; allowedTools: string[];
  }) => ipcRenderer.invoke('claudecode:orchestrate', payload),

  claudeCodeOrchestrateAbort: () => ipcRenderer.invoke('claudecode:orchestrate-abort'),

  onClaudeCodeOptChips: (cb: (markers: Array<{ type: string; tool: string; reason: string }>) => void): (() => void) => {
    const handler = (_e: unknown, data: Array<{ type: string; tool: string; reason: string }>) => cb(data);
    ipcRenderer.on('claudecode:opt-chips', handler);
    return () => { ipcRenderer.removeListener('claudecode:opt-chips', handler); };
  },

  onClaudeCodeOptVerifyResult: (cb: (result: { pass: boolean; reason: string; successCriteria: string }) => void): (() => void) => {
    const handler = (_e: unknown, data: { pass: boolean; reason: string; successCriteria: string }) => cb(data);
    ipcRenderer.on('claudecode:opt-verify-result', handler);
    return () => { ipcRenderer.removeListener('claudecode:opt-verify-result', handler); };
  },

  onClaudeCodeOrchProgress: (cb: (progress: { taskId: string; status: string; phase?: string; sessionId?: string }) => void): (() => void) => {
    const handler = (_e: unknown, data: { taskId: string; status: string; phase?: string; sessionId?: string }) => cb(data);
    ipcRenderer.on('claudecode:orch-progress', handler);
    return () => { ipcRenderer.removeListener('claudecode:orch-progress', handler); };
  },

  onClaudeCodeOrchRunning: (cb: (running: boolean) => void): (() => void) => {
    const handler = (_e: unknown, running: boolean) => cb(running);
    ipcRenderer.on('claudecode:orch-running', handler);
    return () => { ipcRenderer.removeListener('claudecode:orch-running', handler); };
  },

  claudeCodeOptClassify: (payload: { message: string; model: string }) =>
    ipcRenderer.invoke('claudeCodeOptClassify', payload),

  claudeCodeOptVerify: (payload: { successCriteria: string; output: string; model: string }) =>
    ipcRenderer.invoke('claudeCodeOptVerify', payload),

  claudeCodeReadClaudeMd: (cwd?: string) => ipcRenderer.invoke('claudecode:read-claude-md', cwd),
  claudeCodeWriteClaudeMd: (payload: { path: string; content: string }) =>
    ipcRenderer.invoke('claudecode:write-claude-md', payload),
  claudeCodeReadHooksConfig: () => ipcRenderer.invoke('claudecode:read-hooks-config'),
  claudeCodeWriteHooksConfig: (hooks: Record<string, unknown>) =>
    ipcRenderer.invoke('claudecode:write-hooks-config', hooks),

  // ─── QwenCode-Direct ────────────────────────────────────────────────────
  qwencodeSend: (message: string) => ipcRenderer.invoke('qwencode:send', message),
  qwencodeAbort: () => ipcRenderer.invoke('qwencode:abort'),
  qwencodeNewSession: () => ipcRenderer.invoke('qwencode:new-session'),
  qwencodeGetConfig: () => ipcRenderer.invoke('qwencode:get-config'),
  qwencodeSetConfig: (config: Record<string, unknown>) => ipcRenderer.invoke('qwencode:set-config', config),
  qwencodeStatus: () => ipcRenderer.invoke('qwencode:status'),
  qwencodeToolPresets: () => ipcRenderer.invoke('qwencode:tool-presets'),
  qwencodeListSessions: (cwd?: string) => ipcRenderer.invoke('qwencode:list-sessions', cwd),
  qwencodeResumeSession: (opts: { sessionId: string; fork?: boolean }) => ipcRenderer.invoke('qwencode:resume-session', opts),
  qwencodeReadProjectMd: (cwd?: string) => ipcRenderer.invoke('qwencode:read-project-md', cwd),
  qwencodeWriteProjectMd: (opts: { path: string; content: string }) => ipcRenderer.invoke('qwencode:write-project-md', opts),
  qwencodeReadHooksConfig: () => ipcRenderer.invoke('qwencode:read-hooks-config'),
  qwencodeWriteHooksConfig: (hooks: Record<string, unknown>) => ipcRenderer.invoke('qwencode:write-hooks-config', hooks),
  qwencodeSendOptimized: (opts: Record<string, unknown>) => ipcRenderer.invoke('qwencode:send-optimized', opts),
  onQwencodeEvent: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('qwencode:event', handler);
    return () => { ipcRenderer.removeListener('qwencode:event', handler); };
  },
  onQwencodeStatus: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('qwencode:status', handler);
    return () => { ipcRenderer.removeListener('qwencode:status', handler); };
  },
  onQwencodeError: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('qwencode:error', handler);
    return () => { ipcRenderer.removeListener('qwencode:error', handler); };
  },
  onQwencodeRaw: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('qwencode:raw', handler);
    return () => { ipcRenderer.removeListener('qwencode:raw', handler); };
  },
  onQwencodeStderr: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('qwencode:stderr', handler);
    return () => { ipcRenderer.removeListener('qwencode:stderr', handler); };
  },
  onQwencodeSessionCleared: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('qwencode:session-cleared', handler);
    return () => { ipcRenderer.removeListener('qwencode:session-cleared', handler); };
  },

  // ─── HermesAgent-Direct ──────────────────────────────────────────────────
  hermesagentSend: (message: string) => ipcRenderer.invoke('hermesagent:send', message),
  hermesagentAbort: () => ipcRenderer.invoke('hermesagent:abort'),
  hermesagentNewSession: () => ipcRenderer.invoke('hermesagent:new-session'),
  hermesagentGetConfig: () => ipcRenderer.invoke('hermesagent:get-config'),
  hermesagentSetConfig: (config: Record<string, unknown>) => ipcRenderer.invoke('hermesagent:set-config', config),
  hermesagentStatus: () => ipcRenderer.invoke('hermesagent:status'),
  hermesagentToolPresets: () => ipcRenderer.invoke('hermesagent:tool-presets'),
  hermesagentListSessions: (cwd?: string) => ipcRenderer.invoke('hermesagent:list-sessions', cwd),
  hermesagentResumeSession: (opts: { sessionId: string }) => ipcRenderer.invoke('hermesagent:resume-session', opts),
  hermesagentSendOptimized: (opts: Record<string, unknown>) => ipcRenderer.invoke('hermesagent:send-optimized', opts),
  hermesagentSetModelTier: (tier: string) => ipcRenderer.invoke('hermesagent:set-model-tier', tier),
  hermesagentSetAutoApprove: (enabled: boolean) => ipcRenderer.invoke('hermesagent:set-auto-approve', enabled),
  hermesagentSetGstack: (directive: string) => ipcRenderer.invoke('hermesagent:set-gstack', directive),
  hermesagentSaveSession: (payload: { sessionId: string; entries: unknown[] }) => ipcRenderer.invoke('hermesagent:save-session', payload),
  hermesagentLoadSession: (sessionId: string) => ipcRenderer.invoke('hermesagent:load-session', sessionId),
  hermesagentListVibeSessions: () => ipcRenderer.invoke('hermesagent:list-vibe-sessions'),
  onHermesagentEvent: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('hermesagent:event', handler);
    return () => { ipcRenderer.removeListener('hermesagent:event', handler); };
  },
  onHermesagentStatus: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('hermesagent:status', handler);
    return () => { ipcRenderer.removeListener('hermesagent:status', handler); };
  },
  onHermesagentError: (cb: (data: unknown) => void): (() => void) => {
    const handler = (_e: unknown, data: unknown) => cb(data);
    ipcRenderer.on('hermesagent:error', handler);
    return () => { ipcRenderer.removeListener('hermesagent:error', handler); };
  },
  onHermesagentRaw: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('hermesagent:raw', handler);
    return () => { ipcRenderer.removeListener('hermesagent:raw', handler); };
  },
  onHermesagentStderr: (cb: (data: string) => void): (() => void) => {
    const handler = (_e: unknown, data: string) => cb(data);
    ipcRenderer.on('hermesagent:stderr', handler);
    return () => { ipcRenderer.removeListener('hermesagent:stderr', handler); };
  },
  onHermesagentSessionCleared: (cb: () => void): (() => void) => {
    const handler = () => cb();
    ipcRenderer.on('hermesagent:session-cleared', handler);
    return () => { ipcRenderer.removeListener('hermesagent:session-cleared', handler); };
  },

  // ─── Ollama Restart ──────────────────────────────────────────────────────
  ollamaRestartWithConfig: (config: { kvCacheType: string; flashAttention: boolean; parallelSlots: number; maxLoadedModels?: number }) =>
    ipcRenderer.invoke('ollama:restart-with-config', config),

  // ─── Tutor Test Runner ───────────────────────────────────────────────────
  tutorRunTests: (args: { code: string; language: string; testCases: Array<{ name: string; input: string; expectedOutput: string; regex?: boolean }> }) => ipcRenderer.invoke('tutor:run-tests', args),

  // ─── Security Dashboard ──────────────────────────────────────────────────
  securityAtlasMatrix:     ()                                                      => ipcRenderer.invoke('security:atlas-matrix'),
  securityProbes:          (opts: { category?: string; severity?: string; modelMatch?: string }) => ipcRenderer.invoke('security:probes', opts),
  securityProbeCategories: ()                                                      => ipcRenderer.invoke('security:probe-categories'),
  securityAttackPath:      (rawData: string)                                       => ipcRenderer.invoke('security:attack-path', rawData),
  securityExploitGuidance: (vulnerability: string)                                 => ipcRenderer.invoke('security:exploit-guidance', vulnerability),
  securityEvasionMutate:   (techniqueId: string, defenses: string[])              => ipcRenderer.invoke('security:evasion-mutate', techniqueId, defenses),
  securityAthenaIngest:    (sourceId: string)                                      => ipcRenderer.invoke('security:athena-ingest', sourceId),

  // ─── Prompt Feedback ─────────────────────────────────────────────────────
  promptFeedbackAnalyze:  (prompt: string, framework: string, sessionId?: string) => ipcRenderer.invoke('orchestrator:prompt-feedback-analyze', prompt, framework, sessionId),
  promptFeedbackPresets:  (filter?: { category?: string; framework?: string })     => ipcRenderer.invoke('orchestrator:prompt-feedback-presets', filter),
  promptFeedbackAdvice:   (framework: string)                                     => ipcRenderer.invoke('orchestrator:prompt-feedback-advice', framework),
  promptFeedbackTrend:    (sessionId: string)                                      => ipcRenderer.invoke('orchestrator:prompt-feedback-trend', sessionId),
   promptFeedbackGuide:    (framework?: string)                                     => ipcRenderer.invoke('orchestrator:prompt-feedback-guide', framework),

  // ─── Session Insights ──────────────────────────────────────────────────────
  insightsGetReport:       ()                                                    => ipcRenderer.invoke('orchestrator:insights-get-report'),
  insightsAnalyzeSession:  (sessionId?: string)                                 => ipcRenderer.invoke('orchestrator:insights-analyze-session', sessionId),
  insightsAnalyzeAll:      ()                                                    => ipcRenderer.invoke('orchestrator:insights-analyze-all'),
  insightsClear:           ()                                                    => ipcRenderer.invoke('orchestrator:insights-clear'),
  insightsStats:           ()                                                    => ipcRenderer.invoke('orchestrator:insights-stats'),

    launchTmuxTerminal:  (sessionName?: string, terminalType?: string)              => ipcRenderer.invoke('terminal:launch-tmux', sessionName, terminalType),
    launchCLIAgent:       (opts: Record<string, unknown>)       => ipcRenderer.invoke('cli:launch', opts),
    tmuxSaveConfig:     (config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => ipcRenderer.invoke('tmux:save-config', config),
    tmuxLoadConfig:     ()                                                  => ipcRenderer.invoke('tmux:load-config'),
    tmuxApplyConfig:    (config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => ipcRenderer.invoke('tmux:apply-config', config),
    terminalSavePrefs:  (prefs: { emulator: string; ghosttyConfig?: Record<string, string> }) => ipcRenderer.invoke('terminal:save-prefs', prefs),
    terminalLoadPrefs:  ()                                                  => ipcRenderer.invoke('terminal:load-prefs'),
    getTMuxSessions:    ()                                    => ipcRenderer.invoke('tmux:sessions'),
    attachTMuxSession:   (sessionName: string)                => ipcRenderer.invoke('tmux:attach', sessionName),
    killTMuxSession:    (sessionName: string)                => ipcRenderer.invoke('tmux:kill', sessionName),

    ticketList:         (filter?: Record<string, string>)  => ipcRenderer.invoke('orchestrator:tickets:list', filter),
    ticketCreate:       (options: Record<string, unknown>)  => ipcRenderer.invoke('orchestrator:tickets:create', options),
    ticketUpdate:       (id: string, updates: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:update', id, updates),
    ticketDelete:       (id: string)                        => ipcRenderer.invoke('orchestrator:tickets:delete', id),
    ticketAddSubtask:   (ticketId: string, content: string) => ipcRenderer.invoke('orchestrator:tickets:add-subtask', ticketId, content),
    ticketToggleSubtask: (ticketId: string, subtaskId: string) => ipcRenderer.invoke('orchestrator:tickets:toggle-subtask', ticketId, subtaskId),
    ticketAddNote:      (ticketId: string, note: string)    => ipcRenderer.invoke('orchestrator:tickets:add-note', ticketId, note),
    ticketStats:        ()                                  => ipcRenderer.invoke('orchestrator:tickets:stats'),
    ticketExport:       ()                                  => ipcRenderer.invoke('orchestrator:tickets:export'),
    ticketImportTasks:  (tasks: Array<Record<string, unknown>>) => ipcRenderer.invoke('orchestrator:tickets:import-tasks', tasks),
    ticketLabels:       ()                                  => ipcRenderer.invoke('orchestrator:tickets:labels'),
    ticketPruneImported: ()                                 => ipcRenderer.invoke('orchestrator:tickets:prune-imported'),
    ticketExecute:      (ticketId: string, options?: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:execute', ticketId, options),
    ticketComplete:     (ticketId: string, options?: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:complete', ticketId, options),
    ticketResume:       (ticketId: string)                  => ipcRenderer.invoke('orchestrator:tickets:resume', ticketId),
    ticketResearch:     (ticketId: string)                  => ipcRenderer.invoke('orchestrator:tickets:research', ticketId),
    ticketImportSpec:   (tasks: Array<Record<string, unknown>>) => ipcRenderer.invoke('orchestrator:tickets:import-spec', tasks),
    ticketBreakdown:    (ticketId: string, options?: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:breakdown', ticketId, options),

    ticketSessionList:  (projectPath?: string) => ipcRenderer.invoke('orchestrator:sessions:list', projectPath),
    ticketSessionGet:   (sessionId: string)    => ipcRenderer.invoke('orchestrator:sessions:get', sessionId),
    ticketSessionTasks: (sessionId: string)    => ipcRenderer.invoke('orchestrator:sessions:tasks', sessionId),
    ticketTasks:        (ticketId: string)     => ipcRenderer.invoke('orchestrator:tickets:tasks', ticketId),
    taskSyncToTicket:   (sessionId: string, ticketId: string) => ipcRenderer.invoke('orchestrator:tasks:sync-to-ticket', sessionId, ticketId),
    ticketRunWithContext: (ticketId: string, options: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:run-with-context', ticketId, options),
    ticketRunGroup: (options: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:run-group', options),
    ticketResearchGroup: (options: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:tickets:research-group', options),
    ticketDeleteBulk: (ticketIds: string[]) => ipcRenderer.invoke('orchestrator:tickets:delete-bulk', ticketIds),
    ticketClearCompleted: () => ipcRenderer.invoke('orchestrator:tickets:clear-completed'),

  // ─── AutoResearch (Karpathy propose→eval→commit/revert loop) ───────────────
  autoresearchStart:         (config: Record<string, unknown>) => ipcRenderer.invoke('orchestrator:autoresearch:start', config),
  autoresearchStop:          ()                                => ipcRenderer.invoke('orchestrator:autoresearch:stop'),
  autoresearchStatus:        ()                                => ipcRenderer.invoke('orchestrator:autoresearch:status'),
  autoresearchHistory:       ()                                => ipcRenderer.invoke('orchestrator:autoresearch:history'),
  autoresearchReadProgramMd: (workspacePath: string)          => ipcRenderer.invoke('orchestrator:autoresearch:program-md:read', workspacePath),
  autoresearchWriteProgramMd:(workspacePath: string, content: string) => ipcRenderer.invoke('orchestrator:autoresearch:program-md:write', workspacePath, content),
  onAutoresearchProgress: (cb: (p: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, p: Record<string, unknown>) => cb(p);
    ipcRenderer.on('autoresearch:progress', handler);
    return () => { ipcRenderer.removeListener('autoresearch:progress', handler); };
  },

  // ─── Clipboard ─────────────────────────────────────────────────────────────
  clipboardReadImage: () => ipcRenderer.invoke('clipboard:read-image'),

  // ─── Voice Dictation (Whisper) ──────────────────────────────────────────────
  whisperMicrophoneAccess: () => ipcRenderer.invoke('whisper:microphone-access'),
  skydive: (op: 'check' | 'open' | 'partial' | 'cancel', id: string, speech?: string, text?: string, sequence?: number, model?: string) => ipcRenderer.invoke('orchestrator:skydive', op, id, speech, text, sequence, model),
  whisperTranscribeRecording: (wav: Uint8Array) => ipcRenderer.invoke('whisper:transcribe-recording', wav),
  whisperTranscribe: (audioPath: string) => ipcRenderer.invoke('whisper:transcribe', audioPath),
  whisperStatus:               ()                                      => ipcRenderer.invoke('whisper:status'),

  // ─── Mux Socket API ────────────────────────────────────────────────────────
  muxWorkspaceList:   ()                                                     => ipcRenderer.invoke('mux:workspace-list'),
  muxWorkspaceCreate: (opts?: { cwd?: string; label?: string })              => ipcRenderer.invoke('mux:workspace-create', opts ?? {}),
  muxWorkspaceClose:  (workspaceId: string)                                  => ipcRenderer.invoke('mux:workspace-close', workspaceId),
  muxTabCreate:       (opts?: { workspace_id?: string; label?: string })     => ipcRenderer.invoke('mux:tab-create', opts ?? {}),
  muxTabClose:        (tabId: string)                                         => ipcRenderer.invoke('mux:tab-close', tabId),
  muxPaneSplit:       (opts: { pane_id: string; direction?: string })       => ipcRenderer.invoke('mux:pane-split', opts),
  muxPaneRun:        (opts: { pane_id: string; command: string })            => ipcRenderer.invoke('mux:pane-run', opts),
  muxPaneRead:       (opts: { pane_id: string; source?: string; lines?: number }) => ipcRenderer.invoke('mux:pane-read', opts),
  muxPaneClose:      (paneId: string)                                         => ipcRenderer.invoke('mux:pane-close', paneId),
  muxAgentStart:     (opts: { name: string; command: string; workspace_id?: string }) => ipcRenderer.invoke('mux:agent-start', opts),
  muxAgentList:      ()                                                        => ipcRenderer.invoke('mux:agent-list'),
  muxAgentSend:      (opts: { agent_name: string; text: string })              => ipcRenderer.invoke('mux:agent-send', opts),
  muxPaneSendText:   (opts: { pane_id: string; text: string })                => ipcRenderer.invoke('mux:pane-send-text', opts),

  // ─── Mux Orchestrator API ──────────────────────────────────────────────────
  muxOrchestratorCreate:  (opts?: { workspace_id?: string; tab_id?: string; split_pane_id?: string; split_direction?: string; focus?: boolean; agent_id?: string; cwd?: string }) =>
    ipcRenderer.invoke('mux:orchestrator-create', opts ?? {}),
  muxOrchestratorPrompt:  (orchestratorId: string, text: string) =>
    ipcRenderer.invoke('mux:orchestrator-prompt', orchestratorId, text),
  muxOrchestratorSend:    (orchestratorId: string, text: string) =>
    ipcRenderer.invoke('mux:orchestrator-send', orchestratorId, text),
  muxOrchestratorApprove: (orchestratorId: string, toolCallId: string, approved: boolean) =>
    ipcRenderer.invoke('mux:orchestrator-approve', orchestratorId, toolCallId, approved),
  muxOrchestratorCompact: (orchestratorId: string) =>
    ipcRenderer.invoke('mux:orchestrator-compact', orchestratorId),
  muxOrchestratorAbort:   (orchestratorId: string) =>
    ipcRenderer.invoke('mux:orchestrator-abort', orchestratorId),
  muxOrchestratorList:    () =>
    ipcRenderer.invoke('mux:orchestrator-list'),
  muxOrchestratorGet:     (orchestratorId: string) =>
    ipcRenderer.invoke('mux:orchestrator-get', orchestratorId),

  onMuxOrchestratorStatusChanged: (cb: (event: { orchestrator_id: string; workspace_id: string; status: string }) => void): (() => void) => {
    const handler = (_e: unknown, data: { orchestrator_id: string; workspace_id: string; status: string }) => cb(data);
    ipcRenderer.on('mux:orchestrator-status-changed', handler);
    return () => { ipcRenderer.removeListener('mux:orchestrator-status-changed', handler); };
  },
  onMuxOrchestratorMessage:       (cb: (event: { orchestrator_id: string; role: string; text: string; timestamp: number }) => void): (() => void) => {
    const handler = (_e: unknown, data: { orchestrator_id: string; role: string; text: string; timestamp: number }) => cb(data);
    ipcRenderer.on('mux:orchestrator-message', handler);
    return () => { ipcRenderer.removeListener('mux:orchestrator-message', handler); };
  },

  // ─── Execution Sandbox ─────────────────────────────────────────────────────
  sandboxStatus:     (forceRefresh?: boolean) => ipcRenderer.invoke('sandbox:status', forceRefresh),
  sandboxGetConfig:  () => ipcRenderer.invoke('sandbox:get-config'),
  sandboxSetConfig:  (config: Record<string, unknown>) => ipcRenderer.invoke('sandbox:set-config', config),
  reportCrash:       (input: { code?: string; component?: string; message: string; stack?: string }) => ipcRenderer.invoke('system:report-crash', input),

  // ─── MCP Servers ───────────────────────────────────────────────────────────
  mcpListServers:    () => ipcRenderer.invoke('mcp:list-servers'),
  mcpUpsertServer:   (cfg: Record<string, unknown>) => ipcRenderer.invoke('mcp:upsert-server', cfg),
  mcpRemoveServer:   (id: string) => ipcRenderer.invoke('mcp:remove-server', id),
  mcpConnect:        (id: string) => ipcRenderer.invoke('mcp:connect', id),
  mcpDisconnect:     (id: string) => ipcRenderer.invoke('mcp:disconnect', id),
  mcpApprovePin:     (serverId: string, toolName: string) => ipcRenderer.invoke('mcp:approve-pin', serverId, toolName),
  mcpSetToolEnabled: (serverId: string, toolName: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:set-tool-enabled', serverId, toolName, enabled),
  mcpElicitationResponse: (requestId: string, response: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }) =>
    ipcRenderer.invoke('mcp:elicitation-response', requestId, response),
  onMcpElicitationRequest: (cb: (req: { requestId: string; serverId: string; message: string; requestedSchema?: Record<string, unknown> }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, req: { requestId: string; serverId: string; message: string; requestedSchema?: Record<string, unknown> }) => cb(req);
    ipcRenderer.on('mcp:elicitation-request', handler);
    return () => ipcRenderer.removeListener('mcp:elicitation-request', handler);
  },
  onMcpServersUpdated: (cb: (statuses: unknown[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, statuses: unknown[]) => cb(statuses);
    ipcRenderer.on('mcp:servers-updated', handler);
    return () => ipcRenderer.removeListener('mcp:servers-updated', handler);
  },
  mcpAuditLog:       () => ipcRenderer.invoke('mcp:audit-log'),

  // ─── Checkpoints, Arena & Remote SSH Workspaces ────────────────────────────
  checkpointCreate:  (cwd: string, meta?: { sessionId?: string; turnIndex?: number; label?: string }) => ipcRenderer.invoke('checkpoint:create', cwd, meta),
  checkpointList:    (cwd?: string) => ipcRenderer.invoke('checkpoint:list', cwd),
  checkpointDiff:    (cwd: string, checkpointId: string) => ipcRenderer.invoke('checkpoint:diff', cwd, checkpointId),
  checkpointRestore: (cwd: string, checkpointId: string) => ipcRenderer.invoke('checkpoint:restore', cwd, checkpointId),

  arenaCreate:       (repoCwd: string, contenders: Array<{ id: string; label: string; engine: string; model?: string }>) => ipcRenderer.invoke('arena:create', repoCwd, contenders),
  arenaList:         () => ipcRenderer.invoke('arena:list'),
  arenaDiffs:        (arenaId: string) => ipcRenderer.invoke('arena:diffs', arenaId),
  arenaApplyWinner:  (arenaId: string, contenderId: string) => ipcRenderer.invoke('arena:apply-winner', arenaId, contenderId),
  arenaCleanup:      (arenaId: string) => ipcRenderer.invoke('arena:cleanup', arenaId),

  sshListProfiles:   () => ipcRenderer.invoke('ssh:list-profiles'),
  sshUpsertProfile:  (profile: { id: string; name: string; host: string; user?: string; port?: number; remotePath: string }) => ipcRenderer.invoke('ssh:upsert-profile', profile),
  sshRemoveProfile:  (id: string) => ipcRenderer.invoke('ssh:remove-profile', id),
  sshTest:           (id: string) => ipcRenderer.invoke('ssh:test', id),
  sshExec:           (id: string, command: string, timeoutMs?: number) => ipcRenderer.invoke('ssh:exec', id, command, timeoutMs),
  sshDisconnect:     (id: string) => ipcRenderer.invoke('ssh:disconnect', id),

  // ─── ComfyUI Media Studio & FFmpeg Editing ─────────────────────────────────
  mediaGetConfig:         () => ipcRenderer.invoke('media:get-config'),
  mediaSaveConfig:        (patch: Record<string, unknown>) => ipcRenderer.invoke('media:save-config', patch),
  mediaApplyColabConnect: (rawConnect: string) => ipcRenderer.invoke('media:apply-colab-connect', rawConnect),
  mediaHealth:            () => ipcRenderer.invoke('media:health'),
  mediaInventory:         () => ipcRenderer.invoke('media:inventory'),
  mediaFreeVram:          () => ipcRenderer.invoke('media:free-vram'),
  mediaCancelJob:         (jobId?: string) => ipcRenderer.invoke('media:cancel-job', jobId),
  mediaJobStatus:         (jobId: string) => ipcRenderer.invoke('media:job-status', jobId),
  mediaStartLocal:        (dir?: string, pythonPath?: string) => ipcRenderer.invoke('media:start-local', dir, pythonPath),
  mediaStopLocal:         () => ipcRenderer.invoke('media:stop-local'),
  mediaRunBuiltin:        (payload: Record<string, unknown>) => ipcRenderer.invoke('media:run-builtin', payload),
  mediaInspectWorkflow:   (rawJson: string) => ipcRenderer.invoke('media:inspect-workflow', rawJson),
  mediaBuildBuiltinGraph: (payload: Record<string, unknown>) => ipcRenderer.invoke('media:build-builtin-graph', payload),
  mediaRunCustomWorkflow: (payload: Record<string, unknown>) => ipcRenderer.invoke('media:run-custom-workflow', payload),
  mediaEmbedShow:         (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('media:embed-show', bounds),
  mediaEmbedBounds:       (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke('media:embed-bounds', bounds),
  mediaEmbedHide:         () => ipcRenderer.invoke('media:embed-hide'),
  mediaEmbedReload:       () => ipcRenderer.invoke('media:embed-reload'),
  mediaEmbedStatus:       () => ipcRenderer.invoke('media:embed-status'),
  mediaEmbedApproveOrigin:(origin: string) => ipcRenderer.invoke('media:embed-approve-origin', origin),
  mediaListGallery:       (workspaceRoot: string, subdir?: string) => ipcRenderer.invoke('media:list-gallery', workspaceRoot, subdir),
  mediaReadAsset:         (filePath: string, workspaceRoot?: string) => ipcRenderer.invoke('media:read-asset', filePath, workspaceRoot),
  mediaDeleteAsset:       (filePath: string, workspaceRoot?: string) => ipcRenderer.invoke('media:delete-asset', filePath, workspaceRoot),
  mediaProbe:             (filePath: string, workspaceRoot: string) => ipcRenderer.invoke('media:probe', filePath, workspaceRoot),
  mediaExtractFrame:      (payload: Record<string, unknown>) => ipcRenderer.invoke('media:extract-frame', payload),
  mediaTrimVideo:         (payload: Record<string, unknown>) => ipcRenderer.invoke('media:trim-video', payload),
  mediaConcatVideos:      (payload: Record<string, unknown>) => ipcRenderer.invoke('media:concat-videos', payload),
  mediaTransformVideo:    (payload: Record<string, unknown>) => ipcRenderer.invoke('media:transform-video', payload),
  mediaEditImageBasic:    (payload: Record<string, unknown>) => ipcRenderer.invoke('media:edit-image-basic', payload),
  onMediaProgress:        (cb: (ev: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: Record<string, unknown>) => cb(ev);
    ipcRenderer.on('media:progress', handler);
    return () => { ipcRenderer.removeListener('media:progress', handler); };
  },

});
