/**
 * Backward-compatible facade for main-process IPC handlers.
 *
 * Domain modules live under `./ipc/`:
 * - `shared.ts`   — config persistence, safe PTY env scrubbing, shared registries
 * - `files.ts`    — file/folder/dialog/search/git handlers
 * - `terminal.ts` — shell, PTY, VibeMux, tmux, and GDB handlers + teardown
 * - `ai.ts`       — Ollama, cloud streaming, provider router, and config handlers
 * - `binary.ts`   — decompiler, binary analysis, callgraph, heap, pwntools handlers
 * - `tutor.ts`    — tutor test runner handlers
 * - `system.ts`   — GPU, LSP, window, mobile server, clipboard, whisper, tools handlers
 * - `index.ts`    — orchestrates setupIPCHandlers / teardownIPCHandlers
 */
export { setupIPCHandlers, teardownIPCHandlers } from './ipc/index';
