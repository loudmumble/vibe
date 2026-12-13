import type { ToolDefinition, ToolResult, ToolContext } from '../types';
import log from 'electron-log';
import { runUnifiedCommand } from '../../sandbox/unified-bash-runner';

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const VALID_LANG_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

export function validateYouTubeUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: 'Missing required parameter: url' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.` };
  }
  if (!ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: `URL host "${parsed.hostname}" is not an allowed YouTube domain` };
  }
  return { ok: true, url: parsed.toString() };
}

export function validateLanguageCode(rawLang: string): { ok: true; lang: string } | { ok: false; error: string } {
  const trimmed = rawLang.trim();
  if (!VALID_LANG_RE.test(trimmed)) {
    return { ok: false, error: `Invalid language code "${trimmed}". Expected BCP-47 code such as "en" or "en-US".` };
  }
  return { ok: true, lang: trimmed };
}

/**
 * Extract transcript/captions from a YouTube video using yt-dlp.
 * Returns the auto-generated or manual subtitles as plain text.
 * Requires yt-dlp installed on the system.
 */
export const youtubeTranscriptTool: ToolDefinition = {
  id: 'youtube_transcript',
  description:
    'Extract the transcript (subtitles/captions) from a YouTube video URL. ' +
    'Returns the full text of the video\'s auto-generated or manual captions. ' +
    'Use this to analyze video content — the agent cannot watch videos directly. ' +
    'Requires yt-dlp to be installed on the system.',
  parameters: [
    {
      name: 'url',
      type: 'string',
      description: 'YouTube video URL (e.g. https://www.youtube.com/watch?v=XXXXX)',
      required: true,
    },
    {
      name: 'language',
      type: 'string',
      description: 'Subtitle language code (default: "en")',
      required: false,
    },
  ],
  execute: async (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> => {
    const urlCheck = validateYouTubeUrl(String(args.url ?? ''));
    if (!urlCheck.ok) {
      return { success: false, output: '', error: urlCheck.error };
    }
    const url = urlCheck.url;

    const langCheck = validateLanguageCode(String(args.language ?? 'en'));
    if (!langCheck.ok) {
      return { success: false, output: '', error: langCheck.error };
    }
    const lang = langCheck.lang;

    try {
      // First try manually uploaded subtitles, then auto-generated via unified sandboxed runner
      const runRes = await runUnifiedCommand(
        'yt-dlp',
        [
          '--skip-download',
          '--write-sub',
          '--write-auto-sub',
          '--sub-lang', lang,
          '--sub-format', 'vtt',
          '--print-to-file', '%(subtitles)s', '-',
          '--dump-json',
          '--',
          url,
        ],
        {
          toolId: 'youtube_transcript',
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          agentId: ctx.agentId,
          allowNetwork: true,
          timeoutMs: 30_000,
          maxBuffer: 50 * 1024 * 1024, // 50MB buffer for large JSON
          signal: ctx.abort,
        },
      );
      if (runRes.aborted) {
        return { success: false, output: '', error: 'youtube_transcript aborted.' };
      }
      if (runRes.timedOut) {
        return { success: false, output: '', error: 'yt-dlp timed out after 30s.' };
      }
      if (runRes.error || runRes.exitCode !== 0) {
        const msg = runRes.stderr.trim() || runRes.error?.message || `yt-dlp exited with code ${String(runRes.exitCode)}`;
        if (runRes.exitCode === 127 || msg.includes('ENOENT') || msg.includes('not found')) {
          return {
            success: false,
            output: 'yt-dlp is not installed. Install it via `pip install yt-dlp` or your package manager.',
            error: 'yt-dlp not found',
          };
        }
        return { success: false, output: '', error: msg };
      }
      const stdout = runRes.stdout;

      // Parse the JSON to get subtitle URLs
      const info = JSON.parse(stdout);
      const title = info.title ?? 'Unknown';
      const duration = info.duration ?? 0;
      const durationStr = duration > 0
        ? `${Math.floor(duration / 60)}m ${duration % 60}s`
        : 'unknown';

      // Try to find subtitles: manual first, then auto-generated
      const subs = info.subtitles ?? {};
      const autoSubs = info.automatic_captions ?? {};
      const subEntries = subs[lang] ?? autoSubs[lang] ?? subs['en'] ?? autoSubs['en'];

      if (!subEntries || subEntries.length === 0) {
        return {
          success: false,
          output: `Video: "${title}" (${durationStr})\n\nNo subtitles/captions available in language "${lang}" or "en".`,
          error: 'No captions available for this video',
        };
      }

      // Find a text-based subtitle format (prefer vtt, then srv3, then json3)
      const preferred = ['vtt', 'srv3', 'json3', 'ttml'];
      let subUrl: string | null = null;
      let subFormat = '';
      for (const fmt of preferred) {
        const entry = subEntries.find((s: { ext: string; url: string }) => s.ext === fmt);
        if (entry?.url) {
          subUrl = entry.url;
          subFormat = fmt;
          break;
        }
      }

      if (!subUrl) {
        // Fallback: take first available
        if (subEntries[0]?.url) {
          subUrl = subEntries[0].url;
          subFormat = subEntries[0].ext ?? 'unknown';
        }
      }

      if (!subUrl) {
        return {
          success: false,
          output: `Video: "${title}" (${durationStr})\n\nSubtitle entries found but no downloadable URL.`,
          error: 'No downloadable subtitle URL',
        };
      }

      // Download the subtitle file
      log.info(`[youtube_transcript] Downloading ${subFormat} subtitles from ${subUrl.slice(0, 80)}...`);
      const response = await fetch(subUrl, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        return {
          success: false,
          output: '',
          error: `Failed to download subtitles: HTTP ${response.status}`,
        };
      }

      let rawText = await response.text();

      // Clean up the subtitle text based on format
      if (subFormat === 'vtt') {
        rawText = cleanVTT(rawText);
      } else if (subFormat === 'srv3' || subFormat === 'json3') {
        rawText = cleanSRV3(rawText);
      } else if (subFormat === 'ttml') {
        rawText = cleanTTML(rawText);
      }

      // Deduplicate repeated lines (common in auto-generated subs)
      const lines = rawText.split('\n');
      const deduped: string[] = [];
      let lastLine = '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && trimmed !== lastLine) {
          deduped.push(trimmed);
          lastLine = trimmed;
        }
      }
      const cleanText = deduped.join('\n');

      const header = `Video: "${title}" (${durationStr})\nSubtitles: ${subFormat} (${lang})\n\n`;

      // Cap output to avoid context overflow
      const maxChars = 100_000;
      const output = cleanText.length > maxChars
        ? header + cleanText.slice(0, maxChars) + `\n\n[... truncated at ${maxChars} chars, ${cleanText.length} total]`
        : header + cleanText;

      log.info(`[youtube_transcript] Extracted ${cleanText.length} chars of transcript for "${title}"`);

      return {
        success: true,
        output,
        metadata: {
          title,
          duration,
          language: lang,
          format: subFormat,
          charCount: cleanText.length,
        },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);

      // Check for common yt-dlp errors
      if (msg.includes('ENOENT') || msg.includes('not found')) {
        return {
          success: false,
          output: '',
          error: 'yt-dlp is not installed. Install it with: pip install yt-dlp (or: pacman -S yt-dlp)',
        };
      }

      log.error('[youtube_transcript] Error:', msg);
      return {
        success: false,
        output: '',
        error: `Failed to extract transcript: ${msg.slice(0, 300)}`,
      };
    }
  },
};

/**
 * Clean WebVTT subtitle format to plain text.
 * Removes timestamps, cue identifiers, and formatting tags.
 */
function cleanVTT(vtt: string): string {
  return vtt
    .replace(/^WEBVTT.*\n/m, '')
    .replace(/^\d+\n/gm, '')
    .replace(/\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}.*\n/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Clean SRV3/JSON3 subtitle format (YouTube's native format) to plain text.
 */
function cleanSRV3(srv3: string): string {
  // SRV3 is XML-like with <text> elements
  const textMatches = srv3.match(/<text[^>]*>([^<]*)<\/text>/g);
  if (!textMatches) return srv3;

  return textMatches
    .map((match) => {
      const content = match.replace(/<[^>]+>/g, '');
      return content
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim();
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Clean TTML subtitle format to plain text.
 */
function cleanTTML(ttml: string): string {
  const textMatches = ttml.match(/<p[^>]*>([^<]*(?:<[^>]*>[^<]*)*)<\/p>/g);
  if (!textMatches) return ttml;

  return textMatches
    .map((match) => match.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean)
    .join('\n');
}
