/**
 * Tests for ipc-bridge.ts — the generic IPC→network bridge. Fully headless: electron
 * + electron-log are mocked, so this verifies capture/dispatch/fan-out without a window.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron-log', () => ({ default: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } }));
vi.mock('electron', () => ({ ipcMain: { handle: () => {} } }));

import { ipcMain, type BrowserWindow } from 'electron';
import {
  installIpcCapture, dispatchInvoke, listChannels, hasChannel,
  installEmitTap, onClientEmit, __resetIpcBridgeForTests,
} from './ipc-bridge';

// Loosely-typed handle for the mock so tests can register handlers through it.
const handleOf = (): ((channel: string, listener: (...a: unknown[]) => unknown) => void) =>
  (ipcMain as unknown as { handle: (channel: string, listener: (...a: unknown[]) => unknown) => void }).handle;

beforeEach(() => {
  __resetIpcBridgeForTests();
  (ipcMain as unknown as { handle: (...a: unknown[]) => void }).handle = () => {};
});

describe('ipc-bridge: capture + dispatch', () => {
  it('captures registered handlers and dispatches by channel', async () => {
    installIpcCapture();
    handleOf()('math:add', (_e, a, b) => (a as number) + (b as number));
    expect(hasChannel('math:add')).toBe(true);
    expect(listChannels()).toContain('math:add');
    await expect(dispatchInvoke('math:add', [2, 3])).resolves.toBe(5);
  });

  it('awaits async handlers', async () => {
    installIpcCapture();
    handleOf()('async:echo', async (_e, v) => v);
    await expect(dispatchInvoke('async:echo', ['hi'])).resolves.toBe('hi');
  });

  it('throws on an unknown channel', async () => {
    installIpcCapture();
    await expect(dispatchInvoke('does:not:exist', [])).rejects.toThrow(/No IPC handler/);
  });

  it('still calls the original ipcMain.handle (desktop unaffected)', () => {
    const seen: string[] = [];
    (ipcMain as unknown as { handle: (c: string, l: unknown) => void }).handle = (c) => { seen.push(c); };
    installIpcCapture();
    handleOf()('orig:check', () => 1);
    expect(seen).toContain('orig:check'); // original still ran
    expect(hasChannel('orig:check')).toBe(true); // and we captured it
  });
});

describe('ipc-bridge: emit fan-out', () => {
  it('taps webContents.send and fans out to subscribers (and still sends to renderer)', () => {
    const calls: Array<[string, unknown[]]> = [];
    const sendSpy = vi.fn();
    const fakeWindow = { webContents: { send: sendSpy } } as unknown as BrowserWindow;
    installEmitTap(fakeWindow);
    const off = onClientEmit((channel, args) => calls.push([channel, args]));
    fakeWindow.webContents.send('evt:x', { a: 1 }, 2);
    expect(sendSpy).toHaveBeenCalledWith('evt:x', { a: 1 }, 2); // renderer still received it
    expect(calls).toEqual([['evt:x', [{ a: 1 }, 2]]]);           // network subscriber too
    off();
  });

  it('streams a handler event.sender.send over the bus during dispatch', async () => {
    installIpcCapture();
    const calls: Array<[string, unknown[]]> = [];
    onClientEmit((channel, args) => calls.push([channel, args]));
    handleOf()('stream:go', (...a: unknown[]) => {
      const e = a[0] as { sender: { send: (c: string, ...args: unknown[]) => void } };
      e.sender.send('chunk', 'piece');
      return 'done';
    });
    await expect(dispatchInvoke('stream:go', [])).resolves.toBe('done');
    expect(calls).toEqual([['chunk', ['piece']]]);
  });
});
