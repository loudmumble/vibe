import { describe, it, expect } from 'vitest';
import {
  youtubeTranscriptTool,
  validateYouTubeUrl,
  validateLanguageCode,
} from './youtube-transcript';
import type { ToolContext } from '../types';

const dummyCtx: ToolContext = {
  sessionId: 'test-session',
  messageId: 'test-msg',
  agentId: 'build',
  cwd: '/tmp',
  abort: new AbortController().signal,
};

describe('youtube-transcript validation', () => {
  it('accepts valid YouTube URLs', () => {
    expect(validateYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').ok).toBe(true);
    expect(validateYouTubeUrl('https://youtube.com/watch?v=dQw4w9WgXcQ').ok).toBe(true);
    expect(validateYouTubeUrl('https://m.youtube.com/watch?v=dQw4w9WgXcQ').ok).toBe(true);
    expect(validateYouTubeUrl('https://youtu.be/dQw4w9WgXcQ').ok).toBe(true);
    expect(validateYouTubeUrl('http://youtu.be/dQw4w9WgXcQ').ok).toBe(true);
  });

  it('rejects non-YouTube hosts, spoofed paths, and non-HTTP protocols', () => {
    expect(validateYouTubeUrl('https://evil.com/youtube.com/watch?v=123').ok).toBe(false);
    expect(validateYouTubeUrl('https://youtube.com.evil.com/watch?v=123').ok).toBe(false);
    expect(validateYouTubeUrl('file:///etc/passwd?youtube.com/').ok).toBe(false);
    expect(validateYouTubeUrl('javascript:alert(1)//youtube.com/').ok).toBe(false);
    expect(validateYouTubeUrl('--exec=id https://youtube.com/watch?v=1').ok).toBe(false);
  });

  it('validates BCP-47 language codes strictly', () => {
    expect(validateLanguageCode('en').ok).toBe(true);
    expect(validateLanguageCode('en-US').ok).toBe(true);
    expect(validateLanguageCode('zh-Hans').ok).toBe(true);
    expect(validateLanguageCode('pt-BR').ok).toBe(true);

    expect(validateLanguageCode('--exec=id').ok).toBe(false);
    expect(validateLanguageCode('en;rm -rf /').ok).toBe(false);
    expect(validateLanguageCode('../etc').ok).toBe(false);
    expect(validateLanguageCode('').ok).toBe(false);
  });

  it('rejects invalid URLs and language codes in execute() before invoking yt-dlp', async () => {
    const badUrlRes = await youtubeTranscriptTool.execute(
      { url: 'https://attacker.example/youtube.com/watch?v=abc' },
      dummyCtx,
    );
    expect(badUrlRes.success).toBe(false);
    expect(badUrlRes.error).toMatch(/not an allowed YouTube domain/i);

    const badLangRes = await youtubeTranscriptTool.execute(
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', language: '--exec=touch /tmp/pwn' },
      dummyCtx,
    );
    expect(badLangRes.success).toBe(false);
    expect(badLangRes.error).toMatch(/invalid language code/i);
  });
});
