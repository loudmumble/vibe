/**
 * ipc-bridge.ts — generic bridge between the Electron IPC surface and the network
 * API server (Vibe Mobile). Two interception points, with ZERO edits to the ~371
 * invoke handlers or the ~53 push-emit sites:
 *
 *   1. installIpcCapture() wraps `ipcMain.handle` once, so every invoke handler that
 *      is subsequently registered is also recorded in a registry. dispatchInvoke()
 *      can then call any of them by channel name over HTTP/RPC.
 *   2. installEmitTap(window) wraps the main window's `webContents.send`, so every
 *      push event the renderer receives is also fanned out to network subscribers
 *      (onClientEmit) — in addition to (not instead of) the renderer.
 *
 * Both are additive and reversible: the original calls always run, so desktop
 * behaviour is unchanged. Must be installed BEFORE handlers register / events fire.
 */
import { ipcMain, type IpcMainInvokeEvent, type BrowserWindow } from 'electron';
import log from 'electron-log';

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const registry = new Map<string, InvokeHandler>();
let captureInstalled = false;

/** Wrap ipcMain.handle once so all subsequently-registered handlers are captured. */
export function installIpcCapture(): void {
  if (captureInstalled) return;
  captureInstalled = true;
  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, listener: InvokeHandler): void => {
    registry.set(channel, listener);
    original(channel, listener);
  }) as typeof ipcMain.handle;
  log.info('[ipc-bridge] IPC capture installed');
}

/** Sorted list of all captured invoke channel names. */
export function listChannels(): string[] {
  return [...registry.keys()].sort();
}

export function hasChannel(channel: string): boolean {
  return registry.has(channel);
}

// ─── Event fan-out bus ───────────────────────────────────────────────────────

type ClientEmitListener = (channel: string, args: unknown[]) => void;
const emitListeners = new Set<ClientEmitListener>();

/** Subscribe to every push event the renderer would receive. Returns an unsubscribe. */
export function onClientEmit(listener: ClientEmitListener): () => void {
  emitListeners.add(listener);
  return () => { emitListeners.delete(listener); };
}

/** Fan a push event out to all network subscribers. */
export function emitToClients(channel: string, args: unknown[]): void {
  for (const listener of emitListeners) {
    try {
      listener(channel, args);
    } catch (err: unknown) {
      log.warn('[ipc-bridge] emit listener failed: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
}

let emitTapInstalled = false;

/** Wrap the window's webContents.send so push events also reach network subscribers. */
export function installEmitTap(window: BrowserWindow): void {
  if (emitTapInstalled) return;
  emitTapInstalled = true;
  const wc = window.webContents;
  const originalSend = wc.send.bind(wc);
  wc.send = ((channel: string, ...args: unknown[]): void => {
    originalSend(channel, ...args);
    emitToClients(channel, args);
  }) as typeof wc.send;
  log.info('[ipc-bridge] emit tap installed');
}

// ─── RPC dispatch ────────────────────────────────────────────────────────────

/**
 * A synthetic invoke event for API/RPC calls (there is no renderer). Its `sender.send`
 * fans out to network subscribers, so the handful of handlers that stream via
 * `event.sender.send(...)` (cloud/ollama/classic chat, graphify build progress) keep
 * working over the network. Built via a double assertion because Electron's
 * IpcMainInvokeEvent/WebContents are large interfaces; only the members handlers
 * actually touch are implemented.
 */
function makeApiEvent(): IpcMainInvokeEvent {
  const sender = {
    send: (channel: string, ...args: unknown[]): void => emitToClients(channel, args),
    isDestroyed: (): boolean => false,
  };
  return { sender } as unknown as IpcMainInvokeEvent;
}

/** Invoke a captured handler by channel name. Throws if the channel is unknown. */
export async function dispatchInvoke(channel: string, args: unknown[]): Promise<unknown> {
  const handler = registry.get(channel);
  if (!handler) throw new Error('No IPC handler registered for channel: ' + channel);
  return await handler(makeApiEvent(), ...args);
}

/** Test-only: clear registry/listeners and re-arm install guards. */
export function __resetIpcBridgeForTests(): void {
  registry.clear();
  emitListeners.clear();
  captureInstalled = false;
  emitTapInstalled = false;
}
