// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalPrefill } from '../../../main/orchestrator/skydive';
import { Skydive } from './Skydive';

const transcribe = vi.fn();
const fill = vi.fn();
const actions: { action: string; id: string; text: string; recording: boolean }[] = [];
let capture: { onaudioprocess?: (event: unknown) => void };
let recording = false;
let session: LocalPrefill;
const submit = vi.fn(async (text: string, _id: string, speech: string) => {
  await session.finish(text.trim(), speech, new AbortController().signal);
  return true;
});
const ipc = vi.fn(async (op: string, _id: string, speech: string, text: string) => {
  if (op === 'cancel') return session?.close();
  if (op === 'partial') return session.partial(text, speech);
  let previous = '';
  session = new LocalPrefill({
    config: { id: 'llamacpp', baseUrl: 'http://127.0.0.1:11435', enabled: true, llamacpp: { mode: 'server', binaryPath: '', args: [] } },
    current: () => true, context: [], model: 'test',
  }, async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    switch (new URL(String(url)).pathname) {
      case '/v1/models': return Response.json({ data: [{ id: 'test' }] });
      case '/slots': return Response.json([{ id: 0, is_processing: false, n_ctx: 4096 }]);
      case '/apply-template': return Response.json({ prompt: body.messages.at(-1).content });
      case '/tokenize': return Response.json({ tokens: Array.from(body.content as string, c => c.charCodeAt(0)) });
      case '/completion': {
        const text = String.fromCharCode(...body.prompt);
        let cache_n = 0;
        while (cache_n < previous.length && previous[cache_n] === text[cache_n]) cache_n++;
        previous = text;
        actions.push({ action: body.n_predict === 0 ? 'prefill' : 'finish', recording, text, id: _id });
        return Response.json({ id_slot: 0, tokens_evaluated: text.length, tokens_cached: text.length,
          tokens_predicted: body.n_predict ? 1 : 0, content: body.n_predict ? 'done' : '', timings: { cache_n } });
      }
      default: throw new Error('unexpected request');
    }
  });
  await session.open();
  if (op === 'check') session.close();
});
const view = (draft = 'draft') => <React.StrictMode>
  <Skydive provider="llamacpp" model="test" draft={draft} fill={fill} submit={submit} blocked={false} />
</React.StrictMode>;

beforeEach(() => {
  vi.clearAllMocks();
  actions.length = 0;
  recording = false;
  transcribe.mockResolvedValue({ success: true, text: 'hello' });
  vi.stubGlobal('electronAPI', {
    skydive: ipc, whisperStatus: async () => ({ success: true, available: true }),
    whisperMicrophoneAccess: async () => ({ allowed: true }), whisperTranscribeRecording: transcribe,
  });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => {
    recording = true;
    return { getTracks: () => [{ stop: () => { recording = false; } }] };
  } } });
  vi.stubGlobal('AudioContext', class {
    sampleRate = 16000;
    async resume() {}
    async close() {}
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {} };
      capture = { ...node, onaudioprocess: undefined };
      return capture;
    }
    createMediaStreamSource() { return { connect() {} }; }
    decodeAudioData() { return { duration: 1 }; }
  });
  vi.stubGlobal('MediaRecorder', class {
    state = 'inactive';
    ondataavailable!: (event: { data: Blob }) => void;
    onstop!: () => void;
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob(['audio']) });
      this.onstop();
    }
  });
  vi.stubGlobal('OfflineAudioContext', class {
    createBufferSource() { return { connect() {}, start() {} }; }
    startRendering() { return { getChannelData: () => new Float32Array(10) }; }
  });
});
afterEach(() => { cleanup(); session?.close(); vi.unstubAllGlobals(); });

async function start() {
  const ui = render(view());
  fireEvent.click(screen.getByText('Check compatibility'));
  await waitFor(() => expect((screen.getByLabelText('Skydive') as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getByLabelText('Skydive'));
  actions.length = 0;
  fireEvent.click(screen.getByText('Dictate'));
  await screen.findByText('Stop mic');
  return ui;
}

async function samples() {
  await act(async () => {
    capture.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(24000) } });
  });
}

it('sends provisional text while the mic is active and finalizes once on the same live transport', async () => {
  const ui = await start();
  await samples();
  expect(actions.map(a => a.action)).toEqual(['prefill']);
  expect(actions[0]).toMatchObject({ recording: true, text: 'draft hello' });
  expect(submit).not.toHaveBeenCalled();
  ui.rerender(view('notes\n'));
  transcribe.mockResolvedValue({ success: true, text: 'hello again' });
  await samples();
  expect(actions[1]).toMatchObject({ recording: true, text: 'notes\nhello again' });
  const stop = screen.getByText('Stop mic');
  fireEvent.click(stop);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(actions.map(a => a.action)).toEqual(['prefill', 'prefill', 'finish']);
  expect(actions[2].recording).toBe(false);
  expect(new Set(actions.map(a => a.id)).size).toBe(1);
  expect(fill).not.toHaveBeenCalled();
});

it('keeps unchecked Dictate local and fills only', async () => {
  render(view());
  fireEvent.click(screen.getByLabelText('Dictate prompt'));
  fireEvent.click(await screen.findByLabelText('Stop recording'));
  await screen.findByLabelText('Dictate prompt');
  expect(fill).toHaveBeenCalledWith('draft hello');
  expect(ipc).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it.each([{ success: false, error: 'failed' }, { success: true, text: '  ' }])('does not finalize unusable speech %j', async result => {
  await start();
  await samples();
  transcribe.mockResolvedValue(result);
  fireEvent.click(screen.getByText('Stop mic'));
  await screen.findByRole('alert');
  expect(submit).not.toHaveBeenCalled();
  expect(ipc.mock.calls.at(-1)?.[0]).toBe('cancel');
});

it('retains a short draft without silently falling back to a normal request', async () => {
  await start();
  await act(async () => capture.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4000) } }));
  fireEvent.click(screen.getByText('Stop mic'));
  await screen.findByRole('alert');
  expect(submit).not.toHaveBeenCalled();
  expect(fill).toHaveBeenCalledWith('draft hello');
});

it('discards delayed callbacks after cancellation', async () => {
  await start();
  let resolve!: (value: unknown) => void;
  transcribe.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await samples();
  fireEvent.click(screen.getByText('Cancel'));
  await act(async () => resolve({ success: true, text: 'late' }));
  expect(recording).toBe(false);
  expect(actions).toHaveLength(0);
  expect(ipc.mock.calls.at(-1)?.[0]).toBe('cancel');
  expect(submit).not.toHaveBeenCalled();
});

it.each(['ollama', 'openai', 'google', 'anthropic', 'openrouter'])('keeps ordinary Dictate and accessible help for %s', provider => {
  render(<Skydive provider={provider} model="test" draft="" fill={fill} submit={submit} blocked={false} />);
  const checkbox = screen.getByLabelText('Skydive') as HTMLInputElement;
  expect(checkbox.disabled).toBe(true);
  expect(screen.getByRole('tooltip').textContent).toContain('Requires a compatible local llama.cpp server');
  expect(screen.getByRole('tooltip').parentElement?.tabIndex).toBe(0);
  expect(screen.getByLabelText('Dictate prompt')).toBeTruthy();
  expect(screen.queryByText('Check compatibility')).toBeNull();
  expect(ipc).not.toHaveBeenCalled();
});

it('retains unchecked Dictate after a failed server check', async () => {
  ipc.mockRejectedValueOnce(new Error('Unavailable server'));
  render(view());
  fireEvent.click(screen.getByText('Check compatibility'));
  await screen.findByRole('alert');
  expect((screen.getByLabelText('Skydive') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByLabelText('Dictate prompt')).toBeTruthy();
  expect(recording).toBe(false);
  expect(submit).not.toHaveBeenCalled();
});

it('drops a late final Whisper result after switching sessions', async () => {
  const ui = await start();
  await samples();
  let resolve!: (value: unknown) => void;
  transcribe.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  fireEvent.click(screen.getByText('Stop mic'));
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
  ui.unmount();
  await act(async () => resolve({ success: true, text: 'late final' }));
  expect(submit).not.toHaveBeenCalled();
  expect(actions.map(a => a.action)).toEqual(['prefill']);
});

it('places Dictate, Skydive, Check compatibility, and secondaryTrailing controls in one compact row', () => {
  const { container } = render(
    <Skydive
      provider="llamacpp"
      model="test"
      draft=""
      fill={fill}
      submit={submit}
      blocked={false}
      secondaryTrailing={
        <>
          <button type="button">/ Workflows</button>
          <button type="button">Templates</button>
        </>
      }
    />,
  );
  const root = container.firstElementChild;
  const dictateBtn = screen.getByLabelText('Dictate prompt');
  const skydiveLabel = screen.getByLabelText('Skydive');
  const checkBtn = screen.getByText('Check compatibility');
  const workflowsBtn = screen.getByText('/ Workflows');
  const templatesBtn = screen.getByText('Templates');

  expect(root?.contains(dictateBtn)).toBe(true);
  expect(root?.contains(skydiveLabel)).toBe(true);
  expect(root?.contains(checkBtn)).toBe(true);
  expect(root?.contains(workflowsBtn)).toBe(true);
  expect(root?.contains(templatesBtn)).toBe(true);
  expect(Boolean(dictateBtn.compareDocumentPosition(skydiveLabel) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(skydiveLabel.compareDocumentPosition(checkBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(checkBtn.compareDocumentPosition(workflowsBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(workflowsBtn.compareDocumentPosition(templatesBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});
