import { finishProviderImport } from '../orchestrator/settings-import';
import { fetchSavedOllama } from '../orchestrator/providers/ollama-fetch';
import { ipcMain, BrowserWindow, dialog } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { normalizeOllamaEndpoint } from '../orchestrator/providers/types';
import {
  OLLAMA_CHAT_TIMEOUT_MS,
  applyOllamaChatHints,
  finalChatText,
  readNdjson,
  resolveOllamaChatHints,
  type OllamaChatLine,
} from '../ollama-client';
import { credentialTransportError, providerEndpointError } from '../orchestrator/providers/endpoint-validation';
import { IMPORT_PROVIDER_SETTINGS, openSecret, prepareProviderSettings, saveProviderSettings } from '../orchestrator/settings-persistence';
import { fetchLlamaCppStatus, loadLlamaCppServer } from '../llamacpp-client';
import { dispatchInvoke, hasChannel } from '../ipc-bridge';
import {
  ollamaAbortMap,
  errMsg,
  loadConfig,
  saveConfig,
  getOllamaUrl,
  setActiveWindow,
  getActiveWindow,
} from './shared';

// Gemini settings use the nested key, including an explicit empty value.
function cloudKey(provider: string, config?: Record<string, unknown>): string | undefined {
  const google = config?.google as { geminiApiKey?: string } | undefined;
  const key = provider === 'google' ? google?.geminiApiKey ?? config?.apiKey : config?.apiKey;
  return typeof key === 'string' ? openSecret(key).trim() : undefined;
}

/** Current-turn image payloads attached to a chat send (base64, no data: prefix). */
type ChatImagePayload = { media_type: string; data: string };

/**
 * Attach images to the LAST user message using Anthropic's content-block shape.
 * Returns a new array; when there are no images the caller keeps the original
 * string-content messages untouched (text-only payload is byte-identical).
 */
function injectImagesAnthropic(msgs: Array<{ role: string; content: string }>, images: ChatImagePayload[]): Array<Record<string, unknown>> {
  const lastUser = msgs.map(m => m.role).lastIndexOf('user');
  return msgs.map((m, i) => i === lastUser
    ? { role: m.role, content: [
        { type: 'text', text: m.content },
        ...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })),
      ] }
    : { role: m.role, content: m.content });
}

/** Attach images to the LAST user message using OpenAI's image_url content shape. */
function injectImagesOpenAI(msgs: Array<{ role: string; content: string }>, images: ChatImagePayload[]): Array<Record<string, unknown>> {
  const lastUser = msgs.map(m => m.role).lastIndexOf('user');
  return msgs.map((m, i) => i === lastUser
    ? { role: m.role, content: [
        { type: 'text', text: m.content },
        ...images.map(im => ({ type: 'image_url', image_url: { url: `data:${im.media_type};base64,${im.data}` } })),
      ] }
    : { role: m.role, content: m.content });
}

/** Attach images to the LAST user message using Ollama's images[] (bare base64) shape. */
function injectImagesOllama(msgs: Array<{ role: string; content: string }>, images: ChatImagePayload[]): Array<Record<string, unknown>> {
  const lastUser = msgs.map(m => m.role).lastIndexOf('user');
  return msgs.map((m, i) => i === lastUser
    ? { role: m.role, content: m.content, images: images.map(im => im.data) }
    : { role: m.role, content: m.content });
}

/** Ollama tool definition format (OpenAI-compatible) */
interface OllamaToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
  };
}

interface OllamaToolCall {
  function: { name: string; arguments: Record<string, string> };
}

interface OllamaStreamChunk {
  message?: {
    role?: string;
    content?: string;
    /** Reasoning trace — streamed separately from content on current servers. */
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  done_reason?: string;
  /** Mid-stream failure reported by the server. */
  error?: string;
}

export function registerAIHandlers(mainWindow: BrowserWindow): void {
  if (mainWindow) setActiveWindow(mainWindow);
  // ─── AI: Ollama ──────────────────────────────────────────────────────────

  ipcMain.handle('ai:chat-ollama', async (_e, messages: Array<{ role: string; content: string }>, model: string, ollamaUrl?: string, temperature?: number, maxTokens?: number, images?: ChatImagePayload[]) => {
    try {
      const url = getOllamaUrl(ollamaUrl);
      const payload: Record<string, unknown> = { model, messages: images && images.length ? injectImagesOllama(messages, images) : messages, stream: true };
      const options: Record<string, unknown> = {};
      if (temperature !== undefined) options.temperature = temperature;
      if (maxTokens !== undefined) options.num_predict = maxTokens;
      if (Object.keys(options).length > 0) payload.options = options;
      applyOllamaChatHints(payload, await resolveOllamaChatHints(url, model));
      const res = await fetchSavedOllama(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(OLLAMA_CHAT_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama HTTP ${res.status}${errText ? ': ' + errText.slice(0, 300) : ''}`);
      }
      if (!res.body) throw new Error('No response body');
      let fullContent = '';
      let thinking = '';
      for await (const parsed of readNdjson<OllamaChatLine>(res.body as AsyncIterable<Uint8Array>)) {
        if (parsed.error) throw new Error('Ollama: ' + parsed.error);
        if (parsed.message?.thinking) thinking += parsed.message.thinking;
        if (parsed.message?.content) fullContent += parsed.message.content;
      }
      return { success: true, response: finalChatText(fullContent, thinking) };
    } catch (err: unknown) {
      log.error('ai:chat-ollama', err);
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('ai:check-ollama', async (_e, ollamaUrl?: string) => {
    try {
      if (ollamaUrl?.trim() && !normalizeOllamaEndpoint(ollamaUrl)) {
        return { success: true, running: false, models: [], error: 'Invalid endpoint: ' + ollamaUrl };
      }
      const url = getOllamaUrl(ollamaUrl);
      // Timeout so an unreachable host reports "not running" instead of hanging the caller.
      const res = await fetchSavedOllama(`${url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return { success: true, running: false, models: [], url, error: 'HTTP ' + res.status };
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      return { success: true, running: true, models: (data.models || []).map((m) => m.name), url };
    } catch (checkErr: unknown) { /* Ollama not running — expected */
      const cause = (checkErr as { cause?: { code?: string } })?.cause?.code;
      const msg = cause || (checkErr instanceof Error ? checkErr.message : String(checkErr));
      return { success: true, running: false, models: [], error: msg };
    }
  });

  ipcMain.handle('ai:provider-ps', async (_e, provider: string, baseUrl?: string) => {
    try {
      if (provider === 'ollama' || !provider) {
        const url = getOllamaUrl(baseUrl);
        const res = await fetchSavedOllama(`${url}/api/ps`, { signal: AbortSignal.timeout(5_000) });
        if (res.status === 401 || res.status === 403) {
          return { success: true, authorized: false, models: [], error: `Ollama rejected credentials (HTTP ${res.status})` };
        }
        if (!res.ok) return { success: true, authorized: true, models: [] };
        const data = (await res.json()) as { models?: Array<{ name: string; size_vram: number; expires_at: string }> };
        return {
          success: true,
          authorized: true,
          models: (data.models || []).map((m) => ({
            name: m.name,
            sizeVram: m.size_vram,
            expiresAt: m.expires_at,
          })),
        };
      } else if (provider === 'llamacpp') {
        // No baseUrl passed (the AgentPanel status widget doesn't have one) → the
        // configured server is used. The request carries the configured API key;
        // a server started with --api-key answers 401 without it.
        const status = await fetchLlamaCppStatus(loadLlamaCppServer(baseUrl), { includeProps: false });
        return {
          success: true,
          authorized: status.authorized,
          // Servers report the model as a file path unless given an alias — show the file name.
          models: status.models.map((id) => ({ name: id.split(/[\\/]/).pop() || id, sizeVram: 0, expiresAt: '' })),
          ...(status.error ? { error: status.error } : {}),
        };
      }

      // Other providers (Anthropic, OpenAI) are cloud-based and don't load into local VRAM
      return { success: true, authorized: true, models: [] };
    } catch (_err: unknown) { void _err;
      return { success: true, authorized: true, models: [] };
    }
  });

  // ─── Config ───────────────────────────────────────────────────────────────

  ipcMain.handle('config:get', async () => {
    const cfg = loadConfig();

    // Check orchestrator provider settings for API key presence (primary source)
    let anthropicConfigured = !!cfg.anthropicApiKey;
    let openaiConfigured = !!cfg.openaiApiKey;
    try {
      const provSettingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
      if (fs.existsSync(provSettingsPath)) {
        const provSettings = JSON.parse(fs.readFileSync(provSettingsPath, 'utf-8')) as Record<string, unknown>;
        const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
        if (providers?.anthropic?.baseUrl) anthropicConfigured = false;
        if (providers?.openai?.baseUrl) openaiConfigured = false;
        if (providers?.anthropic?.apiKey) anthropicConfigured = true;
        if (providers?.openai?.apiKey) openaiConfigured = true;
      }
    } catch (_e: unknown) { void _e; }

    return {
      success: true,
      config: {
        anthropicApiKey: (anthropicConfigured) ? '***' : '',
        openaiApiKey:    (openaiConfigured)    ? '***' : '',
        ollamaUrl:       cfg.ollamaUrl       || '',
        ghidraHome:      cfg.ghidraHome      || '',
        theme:           cfg.theme           || 'catppuccin-mocha',
        defaultProvider: cfg.defaultProvider || 'ollama',
        defaultModel:    cfg.defaultModel    || 'codellama',
        anthropicConfigured,
        openaiConfigured,
      },
    };
  });

  // Report whether a provider API key is configured (keys stay in main process; never return raw secret)
  ipcMain.handle('ai:get-provider-key', async (_e, provider: string) => {
    let configured = false;
    let customEndpoint = false;
    try {
      const provSettingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
      if (fs.existsSync(provSettingsPath)) {
        const provSettings = JSON.parse(fs.readFileSync(provSettingsPath, 'utf-8')) as Record<string, unknown>;
        const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
        customEndpoint = Boolean(providers?.[provider]?.baseUrl);
        configured = Boolean(cloudKey(provider, providers?.[provider]));
      }
    } catch (_e2: unknown) { void _e2; }
    if (!configured && !customEndpoint) {
      const cfg = loadConfig();
      if (provider === 'anthropic' && cfg.anthropicApiKey) configured = true;
      else if (provider === 'openai' && cfg.openaiApiKey) configured = true;
    }
    return { configured };
  });

  ipcMain.handle('config:save', async (_e, update: Record<string, string>) => {
    const cfg = loadConfig();
    Object.assign(cfg, update);
    saveConfig(cfg);
    return { success: true };
  });

  // ─── Settings Export/Import ─────────────────────────────────────────────────
  ipcMain.handle('config:export', async () => {
    try {
      const cfg = loadConfig();
      const provSettingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
      let providerSettings: Record<string, unknown> = {};
      if (fs.existsSync(provSettingsPath)) {
        providerSettings = JSON.parse(fs.readFileSync(provSettingsPath, 'utf-8')) as Record<string, unknown>;
        // Decrypt provider API keys so the exported file stays portable (plaintext),
        // matching the pre-encryption export format. config:import re-seals on next save.
        const exProviders = (providerSettings as { providers?: Record<string, Record<string, unknown>> }).providers;
        if (exProviders) {
          for (const pid of Object.keys(exProviders)) {
            const conf = exProviders[pid];
            if (conf && typeof conf.apiKey === 'string' && conf.apiKey) {
              conf.apiKey = openSecret(conf.apiKey);
            }
          }
        }
      }
      const exportData = {
        version: 1,
        exportedAt: new Date().toISOString(),
        config: cfg,
        providerSettings,
      };
      const result = await dialog.showSaveDialog({
        title: 'Export Settings',
        defaultPath: path.join(os.homedir(), 'vibe-settings-export.json'),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!result.canceled && result.filePath) {
        fs.writeFileSync(result.filePath, JSON.stringify(exportData, null, 2), { mode: 0o600 });
        return { success: true, path: result.filePath };
      }
      return { success: false, error: 'Export cancelled' };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('config:import', async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Import Settings',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['openFile'],
      });
      if (!result.canceled && result.filePaths.length > 0) {
        const filePath = result.filePaths[0];
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (data.version !== 1) {
          return { success: false, error: 'Unsupported export version' };
        }
        if (data.providerSettings?.providers) {
          const imported = prepareProviderSettings(data.providerSettings);
          for (const provider of Object.values(imported.providers)) {
            const error = providerEndpointError(provider);
            if (error) return { success: false, error };
          }
          // The live handler owns both the write and adoption. Never write first
          // and silently ignore a rejected update.
          if (hasChannel('orchestrator:provider-settings')) {
            const args = data.config ? [IMPORT_PROVIDER_SETTINGS, imported, data.config] : [IMPORT_PROVIDER_SETTINGS, imported];
            const result = await dispatchInvoke('orchestrator:provider-settings', args) as
              { success: boolean; error?: string } | undefined;
            if (!result?.success) return { success: false, error: result?.error || 'Could not apply imported provider settings.' };
            return { success: true };
          } else if (!saveProviderSettings(imported)) {
            return { success: false, error: 'Could not save imported provider settings.' };
          }
          return finishProviderImport(data.config);
        } else if (data.config) saveConfig(data.config);
        return { success: true };
      }
      return { success: false, error: 'Import cancelled' };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Cloud API Streaming (keys stay in main process) ────────────────────────

  ipcMain.handle('ai:chat-cloud-stream', async (event, provider: string, messages: Array<{ role: string; content: string }>, model: string, temperature?: number, maxTokens?: number, images?: ChatImagePayload[]) => {
    const CLOUD_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'google', 'llamacpp'];
    if (!CLOUD_PROVIDERS.includes(provider)) {
      return { success: false, error: `Unsupported provider: ${provider}. Use one of: ${CLOUD_PROVIDERS.join(', ')}.` };
    }

    // Read API key + base URL from orchestrator provider settings (primary) with legacy config fallback
    const cfg = loadConfig();
    let apiKey: string | undefined;
    let providerBaseUrl: string | undefined;
    try {
      const provSettingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
      if (fs.existsSync(provSettingsPath)) {
        const provSettings = JSON.parse(fs.readFileSync(provSettingsPath, 'utf-8')) as Record<string, unknown>;
        const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
        apiKey = cloudKey(provider, providers?.[provider]);
        if (providers?.[provider]?.baseUrl) providerBaseUrl = providers[provider].baseUrl as string;
        // llamacpp has a nested structure: providers.llamacpp.llamacpp.baseUrl
        if (!providerBaseUrl && provider === 'llamacpp') {
          const nested = (providers?.llamacpp as Record<string, unknown>)?.llamacpp as Record<string, unknown> | undefined;
          if (nested?.baseUrl) providerBaseUrl = nested.baseUrl as string;
        }
      }
    } catch (_e: unknown) { void _e; }
    // Fallback to legacy ~/.vibe_config.json for anthropic/openai
    if (!apiKey && !providerBaseUrl) {
      if (provider === 'openai') apiKey = cfg.openaiApiKey;
      else if (provider === 'anthropic') apiKey = cfg.anthropicApiKey;
    }

    // llama.cpp: the server URL is the nested llamacpp.baseUrl (what Settings
    // writes) before the outer one, and the key is optional — only servers
    // started with --api-key need it.
    if (provider === 'llamacpp') {
      const server = loadLlamaCppServer();
      providerBaseUrl = server.baseUrl;
      apiKey = server.apiKey || undefined;
    }

    // llamacpp may not require auth; all other providers need a key
    if (!apiKey && provider !== 'llamacpp') {
      return { success: false, error: `No API key configured for ${provider}` };
    }

    const CLOUD_STREAM_TIMEOUT_MS = 300_000;
    const safeSend = (channel: string, ...args: unknown[]) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(channel, ...args);
      }
    };
    let lastCloudSentAt = 0;
    let lastCloudSentLen = 0;
    const emitCloudChunk = (text: string, force = false) => {
      if (force) {
        if (text.length !== lastCloudSentLen) {
          lastCloudSentLen = text.length;
          lastCloudSentAt = Date.now();
          safeSend('ai:cloud-stream-chunk', text);
        }
        return;
      }
      const now = Date.now();
      if (now - lastCloudSentAt >= 32) {
        lastCloudSentAt = now;
        lastCloudSentLen = text.length;
        safeSend('ai:cloud-stream-chunk', text);
      }
    };

    try {
      if (provider === 'anthropic') {
        const systemMsgs = messages.filter(m => m.role === 'system');
        const chatMsgs = messages.filter(m => m.role !== 'system');
        const body: Record<string, unknown> = {
          model,
          messages: images && images.length ? injectImagesAnthropic(chatMsgs, images) : chatMsgs,
          max_tokens: maxTokens ?? 4096,
          stream: true,
        };
        if (temperature !== undefined) body.temperature = temperature;
        if (systemMsgs.length > 0) body.system = systemMsgs.map(m => m.content).join('\n\n');

        const base = (providerBaseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
        const anthropicUrl = /\/v1\/messages$/.test(base)
          ? base
          : /\/v1$/.test(base)
            ? `${base}/messages`
            : `${base}/v1/messages`;

        const transportError = credentialTransportError(anthropicUrl);
        if (transportError) throw new Error(transportError);
        const res = await fetch(anthropicUrl, {
          redirect: 'error',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey ?? '',
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CLOUD_STREAM_TIMEOUT_MS),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { success: false, error: `Anthropic HTTP ${res.status}: ${errText}` };
        }

        let accumulated = '';
        const reader = res.body;
        if (!reader) return { success: false, error: 'No response body' };

        const decoder = new TextDecoder();
        let sseBuffer = '';
        for await (const chunk of reader as AsyncIterable<Uint8Array>) {
          sseBuffer += decoder.decode(chunk, { stream: true });
          const lines = sseBuffer.split('\n');
          sseBuffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6);
            if (data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data) as Record<string, unknown>;
              if (parsed.type === 'content_block_delta') {
                const delta = parsed.delta as Record<string, unknown> | undefined;
                if (delta?.text) {
                  accumulated += delta.text as string;
                  emitCloudChunk(accumulated);
                }
              }
            } catch (_e: unknown) { void _e; }
          }
        }
        emitCloudChunk(accumulated, true);
        return { success: true, text: accumulated };
      } else if (provider === 'google') {
        // Gemini streaming via SSE
        const base = (providerBaseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
        const version = /\/v[0-9]+(?:beta)?$/.test(base) ? '' : '/v1beta';
        const endpoint = `${base}${version}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:streamGenerateContent?alt=sse`;
        const systemMsgs = messages.filter(m => m.role === 'system');
        const chatMsgs = messages.filter(m => m.role !== 'system');
        const gLastUser = chatMsgs.map(m => m.role).lastIndexOf('user');
        const contents = chatMsgs.map((m, i) => {
          const parts: Array<Record<string, unknown>> = [{ text: m.content }];
          if (images && images.length && i === gLastUser && m.role === 'user') {
            for (const im of images) parts.push({ inline_data: { mime_type: im.media_type, data: im.data } });
          }
          return { role: m.role === 'assistant' ? 'model' : 'user', parts };
        });
        const body: Record<string, unknown> = { contents };
        if (systemMsgs.length > 0) {
          body.system_instruction = { parts: [{ text: systemMsgs.map(m => m.content).join('\n') }] };
        }
        const genConfig: Record<string, unknown> = {};
        if (temperature !== undefined) genConfig.temperature = temperature;
        if (maxTokens !== undefined) genConfig.maxOutputTokens = maxTokens;
        if (Object.keys(genConfig).length > 0) body.generationConfig = genConfig;

        const transportError = credentialTransportError(endpoint);
        if (transportError) throw new Error(transportError);
        const res = await fetch(endpoint, {
          redirect: 'error',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey ?? '',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CLOUD_STREAM_TIMEOUT_MS),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { success: false, error: `Google HTTP ${res.status}: ${errText}` };
        }

        let accumulated = '';
        const reader = res.body;
        if (!reader) return { success: false, error: 'No response body' };
        const decoder = new TextDecoder();
        let sseBuffer = '';
        for await (const chunk of reader as AsyncIterable<Uint8Array>) {
          sseBuffer += decoder.decode(chunk, { stream: true });
          const lines = sseBuffer.split('\n');
          sseBuffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6);
            if (data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data) as {
                candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
              };
              const parts = parsed.candidates?.[0]?.content?.parts;
              if (Array.isArray(parts)) {
                for (const part of parts) {
                  if (part?.thought === true) continue;
                  if (typeof part?.text === 'string' && part.text.length > 0) {
                    accumulated += part.text;
                    emitCloudChunk(accumulated);
                  }
                }
              }
            } catch (_e: unknown) { void _e; }
          }
        }
        emitCloudChunk(accumulated, true);
        return { success: true, text: accumulated };
      } else {
        // OpenAI-compatible: openai, openrouter, llamacpp
        const buildOpenAiUrl = (customBase: string | undefined, defaultBase: string): string => {
          const b = (customBase || defaultBase).replace(/\/+$/, '');
          if (/\/chat\/completions$/.test(b)) return b;
          if (/\/v1$/.test(b)) return `${b}/chat/completions`;
          return `${b}/v1/chat/completions`;
        };
        const apiUrl = provider === 'openai'
          ? buildOpenAiUrl(providerBaseUrl, 'https://api.openai.com')
          : provider === 'openrouter'
          ? buildOpenAiUrl(providerBaseUrl, 'https://openrouter.ai/api')
          : buildOpenAiUrl(providerBaseUrl ?? loadLlamaCppServer().baseUrl, 'http://localhost:11435');

        const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) reqHeaders['Authorization'] = `Bearer ${apiKey}`;
        if (provider === 'openrouter') {
          reqHeaders['HTTP-Referer'] = 'https://vibe.local';
          reqHeaders['X-Title'] = 'Vibe AI';
        }

        const isOpenAiReasoning = provider === 'openai' && (/^o\d(?:[-.]|$)/i.test(model) || /^gpt-5(?:[-.]|$)/i.test(model));
        const body: Record<string, unknown> = { model, messages: images && images.length ? injectImagesOpenAI(messages, images) : messages, stream: true };
        if (provider === 'openai') body.stream_options = { include_usage: true };
        if (temperature !== undefined && !isOpenAiReasoning) body.temperature = temperature;
        if (maxTokens !== undefined) {
          if (isOpenAiReasoning) body.max_completion_tokens = maxTokens;
          else body.max_tokens = maxTokens;
        }

        if (provider === 'openrouter') {
          const transportError = credentialTransportError(apiUrl);
          if (transportError) throw new Error(transportError);
        }
        const res = await fetch(apiUrl, {
          ...(apiKey ? { redirect: 'error' as const } : {}),
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(provider === 'llamacpp' ? OLLAMA_CHAT_TIMEOUT_MS : CLOUD_STREAM_TIMEOUT_MS),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { success: false, error: `${provider} HTTP ${res.status}: ${errText}` };
        }

        let accumulated = '';
        const reader = res.body;
        if (!reader) return { success: false, error: 'No response body' };
        const decoder = new TextDecoder();
        let sseBuffer = '';
        for await (const chunk of reader as AsyncIterable<Uint8Array>) {
          sseBuffer += decoder.decode(chunk, { stream: true });
          const lines = sseBuffer.split('\n');
          sseBuffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const data = trimmed.slice(6);
            if (data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data) as Record<string, unknown>;
              const choices = parsed.choices as Array<{ delta: { content?: string } }> | undefined;
              if (choices?.[0]?.delta?.content) {
                accumulated += choices[0].delta.content;
                emitCloudChunk(accumulated);
              }
            } catch (_e: unknown) { void _e; }
          }
        }
        emitCloudChunk(accumulated, true);
        return { success: true, text: accumulated };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ─── Classic Agent Cloud Streaming (with tool support, keys stay in main) ──

  ipcMain.handle('classic:chat-stream', async (event, params: {
    model: string;
    system: string;
    messages: Array<{ role: string; content: unknown }>;
    tools: Array<Record<string, unknown>>;
    temperature?: number;
    maxTokens?: number;
    requestId: string;
  }) => {
    // Read API key + optional baseUrl from orchestrator settings (primary) → legacy config (fallback)
    let apiKey: string | undefined;
    let anthropicBaseUrl: string | undefined;
    try {
      const provSettingsPath = path.join(os.homedir(), '.vibe', 'provider_settings.json');
      if (fs.existsSync(provSettingsPath)) {
        const provSettings = JSON.parse(fs.readFileSync(provSettingsPath, 'utf-8')) as Record<string, unknown>;
        const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
        if (providers?.anthropic?.apiKey) apiKey = openSecret(providers.anthropic.apiKey as string);
        if (providers?.anthropic?.baseUrl) anthropicBaseUrl = providers.anthropic.baseUrl as string;
      }
    } catch (_e: unknown) { void _e; }
    if (!apiKey && !anthropicBaseUrl) apiKey = loadConfig().anthropicApiKey;
    if (!apiKey) {
      return { success: false, error: 'No Anthropic API key configured. Set it in Settings.' };
    }

    const body: Record<string, unknown> = {
      model: params.model,
      max_tokens: params.maxTokens ?? 4096,
      system: params.system,
      tools: params.tools,
      messages: params.messages,
      stream: true,
    };
    if (params.temperature !== undefined) body.temperature = params.temperature;

    const base = (anthropicBaseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    const anthropicUrl = /\/v1\/messages$/.test(base)
      ? base
      : /\/v1$/.test(base)
        ? `${base}/messages`
        : `${base}/v1/messages`;

    try {
      const transportError = credentialTransportError(anthropicUrl);
      if (transportError) throw new Error(transportError);
      const res = await fetch(anthropicUrl, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(300_000),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { success: false, error: `Anthropic HTTP ${res.status}: ${errText}` };
      }

      const reader = res.body;
      if (!reader) return { success: false, error: 'No response body' };

      const decoder = new TextDecoder();
      let sseBuffer = '';
      for await (const chunk of reader as AsyncIterable<Uint8Array>) {
        sseBuffer += decoder.decode(chunk, { stream: true });
        const lines = sseBuffer.split('\n');
        sseBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6);
          if (data === '[DONE]') continue;
          // Forward raw SSE event JSON to the renderer for parsing
          if (!event.sender.isDestroyed()) {
            event.sender.send('classic:stream-event', params.requestId, data);
          }
        }
      }
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ─── AI: Training data export ──────────────────────────────────────────────

  ipcMain.handle('ai:export-training-data', async (_e, messages: Array<{role: string; content: string}>) => {
    try {
      const conversations: Array<{from: string; value: string}> = [];
      for (const msg of messages) {
        if (msg.role === 'user' || msg.role === 'assistant') {
          conversations.push({
            from: msg.role === 'user' ? 'human' : 'gpt',
            value: msg.content,
          });
        }
      }
      if (conversations.length < 2) {
        return { success: false, error: 'Need at least one user+assistant exchange to export' };
      }
      const pairs: string[] = [];
      for (let i = 0; i < conversations.length - 1; i++) {
        if (conversations[i].from === 'human' && conversations[i + 1].from === 'gpt') {
          pairs.push(JSON.stringify({ conversations: [conversations[i], conversations[i + 1]] }));
        }
      }
      if (pairs.length === 0) {
        return { success: false, error: 'No valid human+gpt pairs found' };
      }
      const win = getActiveWindow();
      const dialogOpts = {
        title: 'Export Training Data',
        defaultPath: `vibe-training-${Date.now()}.jsonl`,
        filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
      };
      const result = win
        ? await dialog.showSaveDialog(win, dialogOpts)
        : await dialog.showSaveDialog(dialogOpts);
      if (result.canceled || !result.filePath) {
        return { success: false, error: 'Cancelled' };
      }
      fs.writeFileSync(result.filePath, pairs.join('\n') + '\n', 'utf-8');
      return { success: true, path: result.filePath, pairs: pairs.length };
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : String(err);
      return { success: false, error: errMessage };
    }
  });

  // ─── AI: Ollama Streaming ─────────────────────────────────────────────────

  ipcMain.handle('ai:chat-ollama-stream', async (event, messages: Array<{ role: string; content: string }>, model: string, ollamaUrl?: string, temperature?: number, maxTokens?: number, images?: ChatImagePayload[]) => {
    try {
      const url = getOllamaUrl(ollamaUrl);
      const payload: Record<string, unknown> = { model, messages: images && images.length ? injectImagesOllama(messages, images) : messages, stream: true };
      const options: Record<string, unknown> = {};
      if (temperature !== undefined) options.temperature = temperature;
      if (maxTokens !== undefined) options.num_predict = maxTokens;
      if (Object.keys(options).length > 0) payload.options = options;
      applyOllamaChatHints(payload, await resolveOllamaChatHints(url, model));
      const res = await fetchSavedOllama(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(OLLAMA_CHAT_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama HTTP ${res.status}${errText ? ': ' + errText.slice(0, 300) : ''}`);
      }

      const reader = res.body;
      if (!reader) throw new Error('No response body');

      let accumulated = '';
      let thinking = '';
      let lastSentAt = 0;
      let lastSentLen = 0;

      // Ollama streams newline-delimited JSON; readNdjson reassembles lines that
      // arrive split across network chunks. Coalesce IPC updates (~32ms) so
      // high-tok/s local models do not flood Electron IPC on every token.
      for await (const parsed of readNdjson<OllamaChatLine>(reader as AsyncIterable<Uint8Array>)) {
        if (parsed.error) throw new Error('Ollama: ' + parsed.error);
        if (parsed.message?.thinking) thinking += parsed.message.thinking;
        if (parsed.message?.content) {
          accumulated += parsed.message.content;
          const now = Date.now();
          if (now - lastSentAt >= 32 && !event.sender.isDestroyed()) {
            lastSentAt = now;
            lastSentLen = accumulated.length;
            event.sender.send('ollama:stream-chunk', accumulated);
          }
        }
      }

      const response = finalChatText(accumulated, thinking);
      if ((response.length !== lastSentLen || response !== accumulated) && !event.sender.isDestroyed()) {
        event.sender.send('ollama:stream-chunk', response);
      }
      return { success: true, response };
    } catch (err: unknown) {
      log.error('ai:chat-ollama-stream', err);
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── AI: Ollama Model Info (capability detection) ─────────────────────────

  ipcMain.handle('ai:ollama-show', async (_e, modelName: string, ollamaUrl?: string) => {
    try {
      const url = getOllamaUrl(ollamaUrl);
      const res = await fetchSavedOllama(`${url}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName, name: modelName }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
      const data = (await res.json()) as {
        template?: string;
        parameters?: string;
        modelfile?: string;
        model_info?: Record<string, unknown>;
        details?: {
          family?: string;
          families?: string[];
          parameter_size?: string;
          quantization_level?: string;
        };
      };

      const template = data.template ?? '';
      const parameters = data.parameters ?? '';
      const family = data.details?.family ?? '';
      const families = data.details?.families ?? [];

      // Tool support: family-based allowlist (matches OllamaProvider.getModelCapabilities)
      const TOOL_FAMILIES = new Set([
        'qwen2', 'qwen25', 'qwen25moe',
        'qwen3', 'qwen3moe', 'qwen3next', 'qwen35', 'qwen35moe',
        'mistral3', 'devstral', 'magistral',
        'deepseek2', 'deepseek3',
        'gemma2', 'gemma3',
        'llama', 'llama4',
        'command-r', 'command-a',
        'phi3', 'phi4',
        'granite',
      ]);
      const familySupportsTools = TOOL_FAMILIES.has(family) ||
        families.some((f: string) => TOOL_FAMILIES.has(f));

      // Template heuristics for models not in the family allowlist
      const templateSupportsTools =
        /TOOL_CALLS/i.test(template) ||
        /AVAILABLE_TOOLS/i.test(template) ||
        /tool_call/i.test(template) ||
        /\.Tools\b/.test(template) ||
        /\.ToolCalls\b/.test(template) ||
        /\{%\s*if\s+tools\b/.test(template) ||
        /<tools>/.test(template);

      const supportsTools = familySupportsTools || templateSupportsTools;

      // Thinking support
      const supportsThinking = family.startsWith('qwen') ||
        /\.Thinking\b/.test(template) ||
        /IsThinkSet/.test(template) ||
        /\/think\b/.test(template) ||
        /\/no_think\b/.test(template) ||
        /budget_tokens/i.test(template) ||
        /<think>/.test(template);

      // Context length: check model_info keys, then parameters, then default
      let contextLength = 0;
      const modelInfo = data.model_info;
      if (modelInfo) {
        for (const key of Object.keys(modelInfo)) {
          if (key.endsWith('.context_length') || key === 'context_length') {
            const val = modelInfo[key];
            if (typeof val === 'number' && val > 0) { contextLength = val; break; }
          }
        }
      }
      if (contextLength === 0) {
        const ctxMatch = /num_ctx\s+(\d+)/i.exec(parameters);
        if (ctxMatch) contextLength = parseInt(ctxMatch[1], 10) || 0;
      }
      if (contextLength === 0) contextLength = 32768;

      // Recommended parameters based on model family
      const FAMILY_DEFAULTS: Record<string, { temperature: number; maxTokens: number }> = {
        qwen3:    { temperature: 0.7, maxTokens: 8192 },
        qwen2:    { temperature: 0.1, maxTokens: 4096 },
        llama:    { temperature: 0.6, maxTokens: 4096 },
        gemma:    { temperature: 0.7, maxTokens: 4096 },
        deepseek: { temperature: 0.0, maxTokens: 8192 },
        mistral:  { temperature: 0.3, maxTokens: 4096 },
        phi:      { temperature: 0.3, maxTokens: 4096 },
      };
      const familyKey = Object.keys(FAMILY_DEFAULTS).find(k => family.startsWith(k)) ?? '';
      const recommended = FAMILY_DEFAULTS[familyKey] ?? { temperature: 0.7, maxTokens: 4096 };

      return {
        success: true,
        modelInfo: {
          family,
          families,
          parameterSize: data.details?.parameter_size ?? '',
          quantization: data.details?.quantization_level ?? '',
          contextLength,
          supportsTools,
          supportsThinking,
          toolDetectionSource: familySupportsTools ? 'family-allowlist' : templateSupportsTools ? 'template-heuristic' : 'none',
          recommendedTemperature: recommended.temperature,
          recommendedMaxTokens: Math.min(recommended.maxTokens, Math.floor(contextLength / 4)),
          recommendedContextBudget: Math.min(contextLength, 32768),
          template: template.slice(0, 500),
        },
      };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── AI: Ollama Agent (streaming + native tool calling + abort) ──────────

  /**
   * Agent-optimized Ollama handler: supports native tool calling, streaming text,
   * and abort via requestId. When tools are provided AND the model supports them,
   * Ollama sends back tool_calls in the response. Otherwise, falls back to streaming text.
   */
  ipcMain.handle('ai:chat-ollama-agent', async (
    event,
    requestId: string,
    messages: Array<{ role: string; content: string; tool_calls?: OllamaToolCall[] }>,
    model: string,
    tools: OllamaToolDef[] | null,
    ollamaUrl?: string,
    images?: ChatImagePayload[],
  ) => {
    const abortController = new AbortController();
    ollamaAbortMap.set(requestId, abortController);

    try {
      const url = getOllamaUrl(ollamaUrl);

      // Attach current-turn images to the last user message WITHOUT dropping other
      // fields (tool_calls etc. must survive for the agent loop's history).
      let outMessages: Array<Record<string, unknown>> = messages;
      if (images && images.length) {
        const lastUser = messages.map(m => m.role).lastIndexOf('user');
        outMessages = messages.map((m, i) => i === lastUser ? { ...m, images: images.map(im => im.data) } : m);
      }

      // Build request body — include tools if provided
      const body: Record<string, unknown> = {
        model,
        messages: outMessages,
        stream: true,
      };
      if (tools && tools.length > 0) {
        body.tools = tools;
      }
      applyOllamaChatHints(body, await resolveOllamaChatHints(url, model));

      const res = await fetchSavedOllama(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(OLLAMA_CHAT_TIMEOUT_MS)]),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama HTTP ${res.status}: ${errText}`);
      }

      const reader = res.body;
      if (!reader) throw new Error('No response body');

      let accumulatedText = '';
      let thinkingText = '';
      let toolCalls: OllamaToolCall[] = [];

      // readNdjson reassembles lines split across network chunks — a tool call is
      // one long line and is the most likely thing to straddle a chunk boundary.
      for await (const parsed of readNdjson<OllamaStreamChunk>(reader as AsyncIterable<Uint8Array>)) {
        if (abortController.signal.aborted) break;
        if (parsed.error) throw new Error('Ollama: ' + parsed.error);

        if (parsed.message?.thinking) thinkingText += parsed.message.thinking;

        // Accumulate text content
        if (parsed.message?.content) {
          accumulatedText += parsed.message.content;
          // Send incremental text update to renderer
          if (!event.sender.isDestroyed()) {
            event.sender.send('ollama:agent-stream', requestId, {
              type: 'text',
              accumulated: accumulatedText,
            });
          }
        }

        // Collect tool calls (Ollama sends them in a single chunk when done)
        if (parsed.message?.tool_calls && parsed.message.tool_calls.length > 0) {
          toolCalls = parsed.message.tool_calls;
          if (!event.sender.isDestroyed()) {
            event.sender.send('ollama:agent-stream', requestId, {
              type: 'tool_calls',
              toolCalls: toolCalls.map(tc => ({
                name: tc.function.name,
                arguments: tc.function.arguments,
              })),
            });
          }
        }

        // Stream is done
        if (parsed.done) {
          // Reasoning but no answer and no tool call: surface the reasoning
          // instead of finishing the turn with nothing.
          if (accumulatedText.trim().length === 0 && toolCalls.length === 0 && thinkingText.trim().length > 0) {
            accumulatedText = thinkingText.trim();
            if (!event.sender.isDestroyed()) {
              event.sender.send('ollama:agent-stream', requestId, {
                type: 'text',
                accumulated: accumulatedText,
              });
            }
          }
          if (!event.sender.isDestroyed()) {
            event.sender.send('ollama:agent-stream', requestId, {
              type: 'done',
              doneReason: parsed.done_reason || 'stop',
            });
          }
        }
      }

      return {
        success: true,
        response: accumulatedText,
        toolCalls: toolCalls.map(tc => ({
          name: tc.function.name,
          arguments: tc.function.arguments,
        })),
      };
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort) {
        return { success: false, error: 'Request aborted', aborted: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      log.error('ai:chat-ollama-agent', message);
      return { success: false, error: message };
    } finally {
      ollamaAbortMap.delete(requestId);
    }
  });

  /** Abort a running Ollama agent request */
  ipcMain.handle('ai:abort-ollama', (_e, requestId: string) => {
    const controller = ollamaAbortMap.get(requestId);
    if (controller) {
      controller.abort();
      ollamaAbortMap.delete(requestId);
      return { success: true };
    }
    return { success: false, error: 'No active request with that ID' };
  });

  // ─── Multi-Provider Router ───────────────────────────────────────────────────
  ipcMain.handle('persona:routes', async () => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      const mappings = router.getAllPersonaMappings();

      return mappings.map(m => ({
        personaId: m.personaId,
        personaName: m.personaId,
        providerId: m.providerId,
        model: m.model,
        role: m.role,
      }));
    } catch (_err: unknown) {
      return [];
    }
  });

  ipcMain.handle('providers:list', async () => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      return router.getProviders();
    } catch (_err: unknown) {
      return [];
    }
  });

  ipcMain.handle(
    'providers:add',
    async (
      _event,
      providerIdOrConfig: string | Record<string, unknown>,
      config?: Record<string, unknown>,
    ) => {
      try {
        const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
        const router = getMultiProviderRouter();
        const provider =
          typeof providerIdOrConfig === 'string'
            ? { ...(config ?? {}), id: providerIdOrConfig }
            : providerIdOrConfig;
        if (
          !provider ||
          typeof provider !== 'object' ||
          typeof (provider as { id?: unknown }).id !== 'string' ||
          !(provider as { id: string }).id.trim()
        ) {
          return { success: false, error: 'Invalid provider configuration: missing id' };
        }
        router.addProvider(
          provider as unknown as import('../orchestrator/multi-provider-router').ProviderConfig,
        );
        return { success: true };
      } catch (err: unknown) {
        return { success: false, error: String(err) };
      }
    },
  );

  ipcMain.handle('providers:remove', async (_event, providerId) => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      router.removeProvider(providerId);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle('providers:health', async (_event, providerId?: string) => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      if (typeof providerId === 'string' && providerId.trim().length > 0) {
        const target = router.getProvider(providerId) ?? router.getProvider(providerId.trim());
        if (!target) {
          return null;
        }
        if (!target.enabled) {
          return {
            providerId: target.id,
            baseUrl: target.baseUrl,
            isOnline: false,
            availableVRAMMB: 0,
            loadedModels: [],
            lastChecked: Date.now(),
            error: 'Provider is disabled',
          };
        }
        return await router.checkProviderHealth(target);
      }
      const health = await router.checkAllProviders();
      return health;
    } catch (_err: unknown) {
      return providerId ? null : [];
    }
  });

  ipcMain.handle('providers:update-config', async (_event, config) => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      router.updateConfig(config);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle('persona:add', async (_event, mapping) => {
    try {
      const { getMultiProviderRouter } = await import('../orchestrator/multi-provider-router');
      const router = getMultiProviderRouter();
      router.setPersonaMapping(mapping.personaId, mapping);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: String(err) };
    }
  });
}
