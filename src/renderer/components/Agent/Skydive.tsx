import React, { useLayoutEffect, useRef, useState } from 'react';
import { appendDictation } from './appendDictation';
import { encodeWhisperWav, PromptDictation } from './PromptDictation';

interface Props {
  provider: string;
  model: string;
  draft: string;
  blocked: boolean;
  secondaryTrailing?: React.ReactNode;
  fill: (text: string) => void;
  submit: (text: string, id: string, speech: string) => Promise<boolean>;
}

type Phase = 'idle' | 'checking' | 'starting' | 'recording' | 'finishing';
interface Capture {
  id: string;
  stream?: MediaStream;
  context?: AudioContext;
  node?: ScriptProcessorNode;
  chunks: Float32Array[];
  samples: number;
  next: number;
  pending?: Promise<void>;
  confirmed: boolean;
  revision: number;
  stopped: boolean;
  timer?: number;
}

function stopCapture(c: Capture) {
  clearTimeout(c.timer);
  if (c.node) {
    c.node.onaudioprocess = null;
    c.node.disconnect();
  }
  c.stream?.getTracks().forEach(track => track.stop());
  if (c.context && c.context.state !== 'closed') void c.context.close().catch(() => {});
}

function audio(c: Capture) {
  const samples = new Float32Array(c.samples);
  let offset = 0;
  for (const chunk of c.chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return encodeWhisperWav(samples);
}

export function Skydive(props: Props) {
  const { model, provider, blocked } = props;
  const api = window.electronAPI;
  const latest = useRef(props);
  const active = useRef<Capture | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const local = provider === 'llamacpp';
  const tip = 'Requires a compatible local llama.cpp server. Streams your dictation to the model while you speak. Text only, no tools.';
  const tipId = React.useId();
  const [checked, setChecked] = useState(false);
  const [available, setAvailable] = useState(false);
  const busy = phase !== 'idle';

  function cancel() {
    const c = active.current;
    if (!c) return;
    active.current = null;
    stopCapture(c);
    void api.skydive('cancel', c.id).catch(() => {});
  }

  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => () => cancel(), []);
  useLayoutEffect(() => {
    if (blocked && active.current) {
      cancel();
      setPhase('idle');
      setChecked(false);
    }
  }, [blocked]);

  function fail(c: Capture, reason: unknown) {
    if (active.current !== c) return;
    cancel();
    setChecked(false);
    setAvailable(false);
    setPhase('idle');
    setError(reason instanceof Error ? reason.message : 'Live dictation unavailable.');
  }

  async function partial(c: Capture) {
    const result = await api.whisperTranscribeRecording(audio(c));
    if (active.current !== c || c.stopped) return;
    const speech = result.text?.trim();
    if (!result.success && result.error) throw new Error(result.error);
    if (!result.success || !speech) return;
    const text = appendDictation(latest.current.draft, speech).trim();
    await api.skydive('partial', c.id, speech, text, ++c.revision);
    if (active.current === c && !c.stopped) c.confirmed = true;
  }

  async function finish(c: Capture) {
    if (active.current !== c || c.stopped) return;
    c.stopped = true;
    stopCapture(c);
    setPhase('finishing');
    try {
      await c.pending;
      if (active.current !== c) return;
      if (!c.samples) throw new Error('No audio captured.');
      const result = await api.whisperTranscribeRecording(audio(c));
      if (active.current !== c) return;
      const speech = result.text?.trim();
      if (!result.success || !speech) throw new Error(result.error || 'No speech detected.');
      const text = appendDictation(latest.current.draft, speech);
      if (!c.confirmed || latest.current.blocked) {
        latest.current.fill(text);
        throw new Error('No confirmed live prefill. Dictation kept in the input.');
      }
      // Ownership transfers to the normal Orchestrator Stop button at submission.
      active.current = null;
      setPhase('idle');
      try {
        if (!await latest.current.submit(text, c.id, speech)) {
          setError('Live turn failed. Check the draft before retrying.');
        }
      } catch {
        latest.current.fill(text);
        setError('Could not start the live turn. Dictation kept in the input.');
      } finally {
        void api.skydive('cancel', c.id).catch(() => {});
      }
    } catch (err) { fail(c, err); }
  }

  async function start(check: boolean) {
    if (active.current || blocked || !local) return;
    const c: Capture = {
      id: crypto.randomUUID(), chunks: [], samples: 0, next: 16000,
      confirmed: false, revision: 0, stopped: false,
    };
    active.current = c;
    setError('');
    setPhase(check ? 'checking' : 'starting');
    try {
      const status = await api.whisperStatus();
      if (active.current !== c) return;
      if (!status.available || !status.success) throw new Error('Local Whisper is unavailable.');
      await api.skydive(check ? 'check' : 'open', c.id, '', '', 0, model);
      if (active.current !== c) return;
      if (check) {
        active.current = null;
        setAvailable(true);
        setPhase('idle');
        return;
      }
      const permission = await api.whisperMicrophoneAccess();
      if (active.current !== c) return;
      if (!permission.allowed) throw new Error('Microphone access denied.');
      c.stream = await navigator.mediaDevices.getUserMedia({ audio: { noiseSuppression: true, channelCount: 1 } });
      if (active.current !== c) { stopCapture(c); return; }
      const ctx = c.context = new AudioContext({ sampleRate: 16000 });
      await ctx.resume();
      if (active.current !== c) return;
      c.stream.getTracks().forEach(track => {
        track.onended = () => {
          if (!c.stopped) fail(c, new Error('Microphone disconnected.'));
        };
      });
      if (ctx.sampleRate !== 16000) throw new Error('16 kHz capture is unavailable.');
      const node = c.node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = event => {
        if (active.current !== c || c.stopped) return;
        const data = event.inputBuffer.getChannelData(0).slice();
        c.chunks.push(data);
        c.samples += data.length;
        // One local Whisper job at a time. Each snapshot revises the same turn.
        if (!c.pending && c.samples >= c.next) {
          c.next = c.samples + 24000;
          c.pending = partial(c).catch(err => fail(c, err)).finally(() => { c.pending = undefined; });
        }
      };
      ctx.createMediaStreamSource(c.stream).connect(node);
      node.connect(ctx.destination);
      c.timer = window.setTimeout(() => void finish(c), 30000);
      setPhase('recording');
    } catch (err) { fail(c, err); }
  }

  const showCheckCompatibility = local && !checked && !available;

  return (
    <div className="flex flex-col items-start gap-1 text-[10px] text-subtext0">
      <div className="flex items-center gap-2">
        {!checked && <PromptDictation onTranscript={speech =>
          latest.current.fill(appendDictation(latest.current.draft, speech))} />}
        {checked && <button type="button" className="rounded bg-surface1 px-2 py-1 text-text whitespace-nowrap"
          disabled={blocked || phase === 'starting' || phase === 'finishing'}
          onClick={() => active.current ? void finish(active.current) : void start(false)}>
          {phase === 'recording' ? 'Stop mic' : busy ? 'Processing…' : 'Dictate'}
        </button>}
        <div className="group/skydive relative" tabIndex={available && !blocked ? -1 : 0}
          aria-describedby={tipId} title={tip}>
          <label className="flex items-center gap-1 whitespace-nowrap cursor-pointer">
            <input type="checkbox" className="accent-mauve" aria-describedby={tipId}
              disabled={busy || !available || (blocked && !checked)} checked={checked}
              onChange={e => setChecked(e.target.checked)} />Skydive
          </label>
          <span role="tooltip" id={tipId}
            className="pointer-events-none absolute right-0 bottom-full z-30 mb-1 hidden w-56 rounded border border-surface1 bg-mantle p-2 text-text group-hover/skydive:block group-focus-within/skydive:block">
            {tip}
          </span>
        </div>
        {busy && <button type="button" className="hover:text-text whitespace-nowrap" onClick={() => { cancel(); setPhase('idle'); }}>Cancel</button>}
      </div>
      {(showCheckCompatibility || props.secondaryTrailing) && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {showCheckCompatibility && (
            <button type="button" disabled={busy || blocked} className="text-mauve hover:underline whitespace-nowrap" onClick={() => void start(true)}>
              {phase === 'checking' ? 'Checking…' : 'Check compatibility'}
            </button>
          )}
          {props.secondaryTrailing}
        </div>
      )}
      {error && <div role="alert" className="max-w-56 text-red break-words">{error}</div>}
    </div>
  );
}
