import { useEffect, useRef, useState } from 'react';

const RECORDING_LIMIT_MS = 30_000;
const SAMPLE_RATE = 16_000;
const MICROPHONE_DENIED = 'Microphone access was denied. Allow it in System Settings, then try again.';

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing';

interface Recording {
  stream?: MediaStream;
  recorder?: MediaRecorder;
  timer?: number;
}

function releaseMicrophone(recording: Recording): void {
  window.clearTimeout(recording.timer);
  if (recording.recorder?.state === 'recording') recording.recorder.stop();
  recording.stream?.getTracks().forEach(track => track.stop());
}

/** Whisper accepts mono 16 kHz PCM WAV. Decode the browser's recording and resample locally. */
async function toWhisperWav(blob: Blob): Promise<Uint8Array> {
  const decoder = new AudioContext();
  let source: AudioBuffer;
  try {
    source = await decoder.decodeAudioData(await blob.arrayBuffer());
  } finally {
    await decoder.close();
  }
  const offline = new OfflineAudioContext(1, Math.ceil(source.duration * SAMPLE_RATE), SAMPLE_RATE);
  const node = offline.createBufferSource();
  node.buffer = source;
  node.connect(offline.destination);
  node.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  return encodeWhisperWav(samples);
}

export function encodeWhisperWav(samples: Float32Array): Uint8Array {
  const dataLength = samples.length * 2;
  const wav = new Uint8Array(44 + dataLength);
  const header = new DataView(wav.buffer);
  wav.set([82, 73, 70, 70], 0); // RIFF
  header.setUint32(4, 36 + dataLength, true);
  wav.set([87, 65, 86, 69, 102, 109, 116, 32], 8); // WAVEfmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, SAMPLE_RATE, true);
  header.setUint32(28, SAMPLE_RATE * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  wav.set([100, 97, 116, 97], 36); // data
  header.setUint32(40, dataLength, true);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    header.setInt16(44 + i * 2, sample * (sample < 0 ? 32768 : 32767), true);
  }
  return wav;
}

export function PromptDictation({ onTranscript }: { onTranscript: (text: string) => void }) {
  const active = useRef<Recording | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');

  useEffect(() => () => {
    if (!active.current) return;
    const recording = active.current;
    active.current = null;
    releaseMicrophone(recording);
  }, []);

  const start = async () => {
    if (active.current) return;
    const recording: Recording = {};
    active.current = recording;
    setError('');
    setPhase('starting');

    const finish = (message = '') => {
      if (active.current !== recording) return;
      active.current = null;
      releaseMicrophone(recording);
      setPhase('idle');
      setError(message);
    };

    try {
      if (!window.electronAPI?.whisperTranscribeRecording || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        finish('Microphone dictation is unavailable in this window.');
        return;
      }
      const status = await window.electronAPI.whisperStatus();
      if (active.current !== recording) return;
      if (!status.success || !status.available) {
        finish(status.error || 'Install whisper.cpp and place ggml-base.en.bin in ~/.cache/vibe/whisper-models/ to use local dictation.');
        return;
      }

      const permission = await window.electronAPI.whisperMicrophoneAccess();
      if (active.current !== recording) return;
      if (!permission.allowed) {
        finish(permission.error || MICROPHONE_DENIED);
        return;
      }

      recording.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (active.current !== recording) {
        releaseMicrophone(recording);
        return;
      }
      const recorder = new MediaRecorder(recording.stream);
      recording.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = event => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => finish('Vibe could not record audio from the microphone.');
      recorder.onstop = async () => {
        if (active.current !== recording) return;
        releaseMicrophone(recording);
        setPhase('transcribing');
        try {
          if (!chunks.length) {
            finish('No speech was captured. Try a longer recording.');
            return;
          }
          const wav = await toWhisperWav(new Blob(chunks, { type: recorder.mimeType }));
          if (active.current !== recording) return;
          const result = await window.electronAPI.whisperTranscribeRecording(wav);
          if (active.current !== recording) return;
          const transcript = result.text?.trim();
          if (result.success && transcript) {
            onTranscript(transcript);
            finish();
          } else {
            finish(result.error || 'No speech was detected.');
          }
        } catch {
          finish('Vibe could not transcribe this recording.');
        }
      };
      recorder.start();
      recording.timer = window.setTimeout(() => releaseMicrophone(recording), RECORDING_LIMIT_MS);
      setPhase('recording');
    } catch (err) {
      finish(err instanceof DOMException && err.name === 'NotAllowedError'
        ? MICROPHONE_DENIED
        : 'Vibe could not access the microphone. Check that an input device is available.');
    }
  };

  const label = phase === 'recording' ? 'Stop recording' : 'Dictate prompt';
  return (
    <div className="relative inline-flex items-center gap-1">
      <button
        type="button"
        className="px-1.5 py-0.5 rounded text-[10px] bg-surface1 text-subtext0 hover:text-text disabled:opacity-50 whitespace-nowrap"
        title={label}
        aria-label={label}
        aria-pressed={phase === 'recording'}
        disabled={phase === 'starting' || phase === 'transcribing'}
        onClick={() => active.current?.recorder?.state === 'recording' ? releaseMicrophone(active.current) : void start()}
      >
        {phase === 'recording' ? 'Stop mic' : 'Dictate'}
      </button>
      {phase !== 'idle' && (
        <span className="text-[10px] text-subtext0 whitespace-nowrap" role="status">
          {phase === 'starting' ? 'Opening…' : phase === 'recording' ? 'Recording…' : 'Transcribing…'}
        </span>
      )}
      {error && (
        <div className="absolute left-0 bottom-full mb-1 w-64 rounded border border-surface2 bg-surface0 px-2 py-1 text-xs text-subtext0 z-50 shadow-lg" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
