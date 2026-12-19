import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSystemHandlers } from './system';

const state = vi.hoisted(() => {
  const contents = { mainFrame: {} };
  return {
    contents,
    window: { webContents: contents },
    handlers: new Map<string, (event: unknown) => Promise<unknown>>(),
    status: vi.fn(),
    ask: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => 'mock-profile' },
  ipcMain: { handle: (name: string, fn: (event: unknown) => Promise<unknown>) => state.handlers.set(name, fn) },
  systemPreferences: { getMediaAccessStatus: state.status, askForMediaAccess: state.ask },
}));
vi.mock('../api-server', () => ({}));
vi.mock('../lsp-manager', () => ({ lspManager: { setWindow: vi.fn() } }));
vi.mock('../mobile-server-config', () => ({}));
vi.mock('../sandbox/sandbox-config', () => ({}));
vi.mock('../sandbox/execution-backend', () => ({}));
vi.mock('../security/crash-reporter', () => ({}));
vi.mock('./shared', () => ({ getActiveWindow: () => state.window, setActiveWindow: vi.fn() }));

const nativePlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const mainFrame = { sender: state.contents, senderFrame: state.contents.mainFrame };

function request(platform: string, event: unknown = mainFrame) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  return state.handlers.get('whisper:microphone-access')!(event);
}

beforeEach(() => {
  vi.resetAllMocks();
  state.handlers.clear();
  registerSystemHandlers(state.window as unknown as Parameters<typeof registerSystemHandlers>[0]);
});
afterEach(() => { Object.defineProperty(process, 'platform', nativePlatform); });

describe('Orchestrator microphone permission', () => {
  it.each(['linux', 'win32'])('leaves %s microphone access to the renderer', async platform => {
    expect(await request(platform)).toEqual({ allowed: true });
    expect(state.status).not.toHaveBeenCalled();
    expect(state.ask).not.toHaveBeenCalled();
  });

  it.each(['granted', 'denied', 'restricted'])('uses the existing macOS %s decision', async status => {
    state.status.mockReturnValue(status);
    expect(await request('darwin')).toEqual({ allowed: status === 'granted' });
    expect(state.ask).not.toHaveBeenCalled();
  });

  it('asks macOS once when there is no permission decision yet', async () => {
    state.status.mockReturnValue('not-determined');
    state.ask.mockResolvedValue(true);
    expect(await request('darwin')).toEqual({ allowed: true });
    expect(state.ask).toHaveBeenCalledExactlyOnceWith('microphone');
  });

  it('does not prompt for requests outside the main desktop frame', async () => {
    expect(await request('darwin', { ...mainFrame, senderFrame: {} })).toMatchObject({ allowed: false });
    expect(state.status).not.toHaveBeenCalled();
    expect(state.ask).not.toHaveBeenCalled();
  });
});

it.each(['whisper:transcribe', 'whisper:transcribe-recording'])('rejects subframe calls to %s', async channel => {
  await expect(state.handlers.get(channel)!({ ...mainFrame, senderFrame: {} }))
    .resolves.toMatchObject({ success: false, error: expect.stringContaining('desktop window') });
});
