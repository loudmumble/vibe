import { getProviderKeyPool, providerFailover } from '../provider-failover';
import { credentialTransportError } from './endpoint-validation';
import { DEFAULT_OLLAMA_URL, normalizeOllamaEndpoint, type ProviderConfig } from './types';

/** Pool nodes and URL overrides must never inherit another server's key. */
export function fetchOllama(url: string, init: RequestInit, config: Pick<ProviderConfig, 'baseUrl' | 'apiKey' | 'apiKeys'>): Promise<Response> {
  const base = normalizeOllamaEndpoint(config.baseUrl ?? DEFAULT_OLLAMA_URL);
  const key = config.apiKey?.trim() || getProviderKeyPool({ ...config, id: 'ollama', enabled: true })[0];
  const endpoint = url.lastIndexOf('/api/');
  if (!key || !base || endpoint < 0 || url.slice(0, endpoint) !== base) return fetch(url, init);
  const error = credentialTransportError(base);
  if (error) return Promise.reject(new Error(error));
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + key);
  return fetch(url, { ...init, headers, redirect: 'error' });
}

let cachedLoadProviderSettings: (() => import('../settings-persistence').ProviderSettingsFile) | null = null;

/** Auxiliary probes outside the provider instance read the current saved key. */
export async function fetchSavedOllama(url: string, init: RequestInit): Promise<Response> {
  if (!cachedLoadProviderSettings) {
    const mod = await import('../settings-persistence');
    cachedLoadProviderSettings = mod.loadProviderSettings;
  }
  const config = cachedLoadProviderSettings().providers.ollama;
  const base = normalizeOllamaEndpoint(config.baseUrl ?? DEFAULT_OLLAMA_URL);
  if (!base || !url.startsWith(base + '/api/')) return fetch(url, init);
  const picked = providerFailover.pickHealthyKey('ollama', config);
  if (picked.poolSize && !picked.apiKey) throw new Error('Check Ollama credentials before retrying.');
  return fetchOllama(url, init, { baseUrl: base, apiKey: picked.apiKey });
}
