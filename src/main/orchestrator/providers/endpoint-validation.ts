import { DEFAULT_OLLAMA_URL, normalizeLlamaCppUrl, normalizeOllamaEndpoint, type ProviderConfig } from './types';

/** Only literal loopback addresses and localhost may use credentials over HTTP. */
export function credentialTransportError(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    const local = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d+){3}$/.test(url.hostname);
    if (!url.username && !url.password && (url.protocol === 'https:' || (local && url.protocol === 'http:'))) return;
  } catch { /* invalid address */ }
  return 'Use a valid HTTPS provider URL for API keys. HTTP is allowed only on loopback.';
}

export function providerEndpointError(config: ProviderConfig): string | undefined {
  if (config.id === 'llamacpp') {
    const raw = config.llamacpp?.baseUrl ?? config.baseUrl;
    if (config.llamacpp?.mode === 'server' && raw !== undefined && !normalizeLlamaCppUrl(raw)) {
      return 'Invalid llama.cpp server URL. Enter a host or an HTTP(S) URL.';
    }
  }
  if (config.id === 'ollama' && (config.apiKey || config.apiKeys?.length)) {
    return credentialTransportError(normalizeOllamaEndpoint(config.baseUrl ?? DEFAULT_OLLAMA_URL) ?? '');
  }
  if ((config.id === 'anthropic' || config.id === 'google' || config.id === 'openrouter') && config.baseUrl?.trim()) {
    return credentialTransportError(config.baseUrl);
  }
  if (config.id === 'local_endpoint' && Array.isArray(config.localEndpoints)) {
    const seenIds = new Set<string>();
    for (const ep of config.localEndpoints) {
      const id = (ep?.id ?? '').trim();
      if (!id || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) {
        return `Invalid local endpoint ID "${id || '(empty)'}". Use lowercase letters, digits, hyphens, or underscores.`;
      }
      if (seenIds.has(id)) {
        return `Duplicate local endpoint ID "${id}".`;
      }
      seenIds.add(id);
      if (ep.protocol !== 'llamacpp' && ep.protocol !== 'ollama') {
        return `Invalid protocol "${String(ep.protocol)}" for local endpoint "${ep.name || id}".`;
      }
      const normalized = ep.protocol === 'ollama'
        ? normalizeOllamaEndpoint(ep.baseUrl)
        : normalizeLlamaCppUrl(ep.baseUrl);
      if (!normalized) {
        return `Invalid URL "${ep.baseUrl}" for local endpoint "${ep.name || id}". Enter a host or an HTTP(S) URL.`;
      }
      if (ep.protocol === 'ollama' && ep.apiKey?.trim()) {
        const transportErr = credentialTransportError(normalized);
        if (transportErr) return `${ep.name || id}: ${transportErr}`;
      }
    }
  }
}

export function bestFitOllamaUrl(current: ProviderConfig, requested: string): string {
  const next = normalizeOllamaEndpoint(requested);
  if (!next) throw new Error('Invalid Ollama endpoint.');
  if ((current.apiKey || current.apiKeys?.length) && next !== normalizeOllamaEndpoint(current.baseUrl ?? DEFAULT_OLLAMA_URL)) {
    throw new Error('Configure the new Ollama endpoint and its credentials in Settings before applying Best Fit.');
  }
  return next;
}

export function retainsEndpointCredentials(current: ProviderConfig, update: Partial<ProviderConfig>): boolean {
  const keepsPrimary = current.apiKey?.trim() && typeof update.apiKey !== 'string';
  const keepsPool = current.apiKeys?.length && !Array.isArray(update.apiKeys) && typeof update.apiKey !== 'string';
  const keepsGemini = current.google?.geminiApiKey && typeof update.google?.geminiApiKey !== 'string';
  return Boolean(keepsPrimary || keepsPool || keepsGemini);
}
