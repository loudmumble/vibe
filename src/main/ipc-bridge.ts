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
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type BrowserWindow, type WebContents } from 'electron';
import log from 'electron-log';

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => void;

const registry = new Map<string, InvokeHandler>();
const sendRegistry = new Map<string, Set<SendHandler>>();
let captureInstalled = false;

/** Wrap ipcMain.handle and ipcMain.on once so all subsequently-registered handlers are captured. */
export function installIpcCapture(): void {
  if (captureInstalled) return;
  captureInstalled = true;

  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, listener: InvokeHandler): void => {
    registry.set(channel, listener);
    originalHandle(channel, listener);
  }) as typeof ipcMain.handle;

  if (typeof ipcMain.removeHandler === 'function') {
    const originalRemoveHandler = ipcMain.removeHandler.bind(ipcMain);
    ipcMain.removeHandler = ((channel: string): void => {
      registry.delete(channel);
      originalRemoveHandler(channel);
    }) as typeof ipcMain.removeHandler;
  }

  if (typeof ipcMain.on === 'function') {
    const originalOn = ipcMain.on.bind(ipcMain);
    ipcMain.on = ((channel: string, listener: SendHandler) => {
      let set = sendRegistry.get(channel);
      if (!set) {
        set = new Set();
        sendRegistry.set(channel, set);
      }
      set.add(listener);
      return originalOn(channel, listener);
    }) as typeof ipcMain.on;
  }

  if (typeof ipcMain.removeListener === 'function') {
    const originalRemoveListener = ipcMain.removeListener.bind(ipcMain);
    ipcMain.removeListener = ((channel: string, listener: SendHandler) => {
      const set = sendRegistry.get(channel);
      if (set) {
        set.delete(listener);
        if (set.size === 0) sendRegistry.delete(channel);
      }
      return originalRemoveListener(channel, listener);
    }) as typeof ipcMain.removeListener;
  }

  if (typeof ipcMain.off === 'function') {
    const originalOff = ipcMain.off.bind(ipcMain);
    ipcMain.off = ((channel: string, listener: SendHandler) => {
      const set = sendRegistry.get(channel);
      if (set) {
        set.delete(listener);
        if (set.size === 0) sendRegistry.delete(channel);
      }
      return originalOff(channel, listener);
    }) as typeof ipcMain.off;
  }

  log.info('[ipc-bridge] IPC capture installed');
}

/** Sorted list of all captured invoke channel names. */
export function listChannels(): string[] {
  return [...registry.keys()].sort();
}

/** Sorted list of all currently registered ipcMain.on channel names. */
export function listSendChannels(): string[] {
  return [...sendRegistry.keys()].sort();
}

export function hasChannel(channel: string): boolean {
  return registry.has(channel);
}

export function hasSendChannel(channel: string): boolean {
  const set = sendRegistry.get(channel);
  if (set && set.size > 0) return true;
  const emitter = ipcMain as unknown as { listenerCount?: (ch: string) => number };
  return typeof emitter.listenerCount === 'function' && emitter.listenerCount(channel) > 0;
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

let tappedWebContents = new WeakSet<WebContents>();

/**
 * Wrap the window's webContents.send so push events also reach network subscribers.
 * Safe to call again when a new BrowserWindow is created (e.g. macOS activate).
 */
export function installEmitTap(window: BrowserWindow): void {
  const wc = window.webContents;
  if (!wc || tappedWebContents.has(wc)) return;
  tappedWebContents.add(wc);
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
const RPC_EVENT_BRAND = Symbol('vibe.rpcInvokeEvent');

/** Returns true iff `event` was synthesized by the HTTP RPC bridge (dispatchInvoke). */
export function isRpcInvokeEvent(event: unknown): boolean {
  return Boolean(event && typeof event === 'object' && (event as Record<symbol, unknown>)[RPC_EVENT_BRAND] === true);
}

function makeApiEvent(): IpcMainInvokeEvent {
  const sender = {
    send: (channel: string, ...args: unknown[]): void => emitToClients(channel, args),
    isDestroyed: (): boolean => false,
  };
  return { sender, [RPC_EVENT_BRAND]: true } as unknown as IpcMainInvokeEvent;
}

function makeApiSendEvent(): IpcMainEvent {
  const sender = {
    send: (channel: string, ...args: unknown[]): void => emitToClients(channel, args),
    isDestroyed: (): boolean => false,
  };
  return { sender, [RPC_EVENT_BRAND]: true } as unknown as IpcMainEvent;
}

/** Invoke a captured handler by channel name. Throws if the channel is unknown. */
export async function dispatchInvoke(channel: string, args: unknown[]): Promise<unknown> {
  const handler = registry.get(channel);
  if (!handler) throw new Error('No IPC handler registered for channel: ' + channel);
  return await handler(makeApiEvent(), ...args);
}

/**
 * Dispatch a fire-and-forget ipcMain.on event (e.g. orchestrator:approval_response)
 * from a network client. Returns true if at least one listener was invoked.
 */
export function dispatchSend(channel: string, args: unknown[]): boolean {
  const set = sendRegistry.get(channel);
  if (set && set.size > 0) {
    const evt = makeApiSendEvent();
    for (const listener of [...set]) {
      listener(evt, ...args);
    }
    return true;
  }
  const emitter = ipcMain as unknown as {
    listenerCount?: (ch: string) => number;
    emit?: (ch: string, ...a: unknown[]) => boolean;
  };
  if (typeof emitter.listenerCount === 'function' && emitter.listenerCount(channel) > 0 && typeof emitter.emit === 'function') {
    emitter.emit(channel, makeApiSendEvent(), ...args);
    return true;
  }
  return false;
}

/** Test-only: clear registry/listeners and re-arm install guards. */
export function __resetIpcBridgeForTests(): void {
  registry.clear();
  sendRegistry.clear();
  emitListeners.clear();
  captureInstalled = false;
  tappedWebContents = new WeakSet<WebContents>();
}
