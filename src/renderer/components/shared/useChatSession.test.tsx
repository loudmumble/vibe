// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useChatSession } from './useChatSession';

type ChatOnceListener = (payload: { chatId: string; event: unknown }) => void;

describe('useChatSession (D-42 nested toolCall payload)', () => {
  const originalElectronAPI = window.electronAPI;
  let listener: ChatOnceListener | null = null;
  let unsubMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listener = null;
    unsubMock = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        onChatOnceEvent: vi.fn((cb: ChatOnceListener) => {
          listener = cb;
          return unsubMock;
        }),
        orchestratorChatOnce: vi.fn().mockResolvedValue({ success: true, text: 'done' }),
        orchestratorChatOnceAbort: vi.fn().mockResolvedValue({ success: true }),
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
    vi.restoreAllMocks();
  });

  it('reads id, toolId, and input from nested ev.toolCall on tool_call_start and matches tool_call_end', () => {
    const { result } = renderHook(() => useChatSession('chat-1', 'tutor'));
    expect(listener).not.toBeNull();

    act(() => {
      listener?.({
        chatId: 'chat-1',
        event: {
          type: 'tool_call_start',
          toolCall: {
            id: 'tc-nested-1',
            toolId: 'read_file',
            input: { path: 'src/app.ts' },
          },
        },
      });
    });

    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]).toEqual({
      id: 'tc-nested-1',
      role: 'tool',
      tool: {
        id: 'tc-nested-1',
        name: 'read_file',
        args: { path: 'src/app.ts' },
        status: 'running',
      },
    });

    act(() => {
      listener?.({
        chatId: 'chat-1',
        event: {
          type: 'tool_call_end',
          toolCallId: 'tc-nested-1',
          result: { output: 'file contents' },
        },
      });
    });

    expect(result.current.entries[0].tool?.status).toBe('done');
    expect(result.current.entries[0].tool?.result).toBe('file contents');
  });

  it('falls back to top-level toolCallId/toolId/args fields when ev.toolCall is absent', () => {
    const { result } = renderHook(() => useChatSession('chat-2', 'mentor'));

    act(() => {
      listener?.({
        chatId: 'chat-2',
        event: {
          type: 'tool_call_start',
          toolCallId: 'tc-flat-1',
          toolId: 'grep_search',
          args: { query: 'TODO' },
        },
      });
    });

    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0].tool).toEqual({
      id: 'tc-flat-1',
      name: 'grep_search',
      args: { query: 'TODO' },
      status: 'running',
    });

    act(() => {
      listener?.({
        chatId: 'chat-2',
        event: {
          type: 'tool_call_end',
          toolCall: { id: 'tc-flat-1' },
          result: { error: 'permission denied' },
        },
      });
    });

    expect(result.current.entries[0].tool?.status).toBe('error');
    expect(result.current.entries[0].tool?.result).toBe('permission denied');
  });

  it('ignores events belonging to other chatIds', () => {
    const { result } = renderHook(() => useChatSession('chat-mine', 'tutor'));

    act(() => {
      listener?.({
        chatId: 'chat-other',
        event: {
          type: 'tool_call_start',
          toolCall: { id: 'tc-x', toolId: 'bash', input: { cmd: 'ls' } },
        },
      });
    });

    expect(result.current.entries).toHaveLength(0);
  });
});
