/**
 * batch-runner.ts — Async 50%-off Batch API client for Anthropic Message Batches
 * and OpenAI Batch API, suited for offline Benchmark Suite and IRIS Meta-Harness runs.
 */

import { ANTHROPIC_API_URL, ANTHROPIC_API_VERSION, OPENAI_API_URL } from './providers/types';

export type BatchProviderKind = 'anthropic' | 'openai';

export interface BatchPromptItem {
  customId: string;
  model: string;
  system?: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
}

export interface BatchJobInfo {
  id: string;
  provider: BatchProviderKind;
  status: string;
  requestCounts?: { total?: number; completed?: number; failed?: number };
  resultsUrl?: string;
  outputFileId?: string;
}

export interface BatchItemResult {
  customId: string;
  ok: boolean;
  text: string;
  error?: string;
}

function resolveAnthropicBatchBase(baseUrl?: string): string {
  return (baseUrl || ANTHROPIC_API_URL)
    .replace(/\/+$/, '')
    .replace(/\/messages\/?$/, '');
}

function resolveOpenAiBatchBase(baseUrl?: string): string {
  return (baseUrl || OPENAI_API_URL)
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|responses)\/?$/, '');
}

export async function createBatchJob(options: {
  provider: BatchProviderKind;
  apiKey: string;
  items: BatchPromptItem[];
  baseUrl?: string;
}): Promise<BatchJobInfo> {
  if (!options.apiKey) throw new Error(`Missing API key for ${options.provider} batch job`);
  if (options.items.length === 0) throw new Error('Batch job requires at least one item');

  if (options.provider === 'anthropic') {
    const base = resolveAnthropicBatchBase(options.baseUrl);
    const requests = options.items.map((item) => ({
      custom_id: item.customId,
      params: {
        model: item.model,
        max_tokens: item.maxTokens ?? 4096,
        ...(item.temperature !== undefined ? { temperature: item.temperature } : {}),
        ...(item.system ? { system: item.system } : {}),
        messages: [{ role: 'user', content: item.userPrompt }],
      },
    }));

    const res = await fetch(`${base}/messages/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': options.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify({ requests }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic batch create failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      id: string;
      processing_status: string;
      request_counts?: { processing?: number; succeeded?: number; errored?: number };
      results_url?: string;
    };
    const counts = data.request_counts;
    return {
      id: data.id,
      provider: 'anthropic',
      status: data.processing_status,
      requestCounts: counts
        ? {
            total: (counts.processing ?? 0) + (counts.succeeded ?? 0) + (counts.errored ?? 0),
            completed: counts.succeeded ?? 0,
            failed: counts.errored ?? 0,
          }
        : undefined,
      resultsUrl: data.results_url,
    };
  }

  // OpenAI Batch API: upload JSONL file -> create /v1/batches job
  const base = resolveOpenAiBatchBase(options.baseUrl);
  const jsonl = options.items
    .map((item) =>
      JSON.stringify({
        custom_id: item.customId,
        method: 'POST',
        url: '/v1/chat/completions',
        body: {
          model: item.model,
          max_tokens: item.maxTokens ?? 4096,
          ...(item.temperature !== undefined ? { temperature: item.temperature } : {}),
          messages: [
            ...(item.system ? [{ role: 'system', content: item.system }] : []),
            { role: 'user', content: item.userPrompt },
          ],
        },
      }),
    )
    .join('\n');

  const form = new FormData();
  form.append('purpose', 'batch');
  form.append('file', new Blob([jsonl], { type: 'application/jsonl' }), 'vibe-batch.jsonl');

  const fileRes = await fetch(`${base}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${options.apiKey}` },
    body: form,
  });
  if (!fileRes.ok) {
    throw new Error(`OpenAI batch file upload failed (${fileRes.status}): ${(await fileRes.text()).slice(0, 300)}`);
  }
  const uploaded = (await fileRes.json()) as { id: string };

  const batchRes = await fetch(`${base}/batches`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify({
      input_file_id: uploaded.id,
      endpoint: '/v1/chat/completions',
      completion_window: '24h',
    }),
  });
  if (!batchRes.ok) {
    throw new Error(`OpenAI batch create failed (${batchRes.status}): ${(await batchRes.text()).slice(0, 300)}`);
  }
  const data = (await batchRes.json()) as {
    id: string;
    status: string;
    request_counts?: { total?: number; completed?: number; failed?: number };
    output_file_id?: string;
  };
  return {
    id: data.id,
    provider: 'openai',
    status: data.status,
    requestCounts: data.request_counts,
    outputFileId: data.output_file_id,
  };
}

export async function getBatchStatus(options: {
  provider: BatchProviderKind;
  apiKey: string;
  batchId: string;
  baseUrl?: string;
}): Promise<BatchJobInfo> {
  if (options.provider === 'anthropic') {
    const base = resolveAnthropicBatchBase(options.baseUrl);
    const res = await fetch(`${base}/messages/batches/${encodeURIComponent(options.batchId)}`, {
      headers: {
        'x-api-key': options.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
    });
    if (!res.ok) throw new Error(`Anthropic batch status failed (${res.status})`);
    const data = (await res.json()) as {
      id: string;
      processing_status: string;
      request_counts?: { processing?: number; succeeded?: number; errored?: number };
      results_url?: string;
    };
    const c = data.request_counts;
    return {
      id: data.id,
      provider: 'anthropic',
      status: data.processing_status,
      requestCounts: c
        ? {
            total: (c.processing ?? 0) + (c.succeeded ?? 0) + (c.errored ?? 0),
            completed: c.succeeded ?? 0,
            failed: c.errored ?? 0,
          }
        : undefined,
      resultsUrl: data.results_url,
    };
  }

  const base = resolveOpenAiBatchBase(options.baseUrl);
  const res = await fetch(`${base}/batches/${encodeURIComponent(options.batchId)}`, {
    headers: { Authorization: `Bearer ${options.apiKey}` },
  });
  if (!res.ok) throw new Error(`OpenAI batch status failed (${res.status})`);
  const data = (await res.json()) as {
    id: string;
    status: string;
    request_counts?: { total?: number; completed?: number; failed?: number };
    output_file_id?: string;
  };
  return {
    id: data.id,
    provider: 'openai',
    status: data.status,
    requestCounts: data.request_counts,
    outputFileId: data.output_file_id,
  };
}

export function parseBatchJsonl(provider: BatchProviderKind, jsonl: string): BatchItemResult[] {
  const results: BatchItemResult[] = [];
  for (const rawLine of jsonl.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const customId = String(parsed.custom_id ?? '');
      if (provider === 'anthropic') {
        const result = parsed.result as { type?: string; message?: { content?: Array<{ type?: string; text?: string }> }; error?: { message?: string } } | undefined;
        if (result?.type === 'succeeded') {
          const text = (result.message?.content ?? [])
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text)
            .join('');
          results.push({ customId, ok: true, text });
        } else {
          results.push({ customId, ok: false, text: '', error: result?.error?.message || result?.type || 'Batch item failed' });
        }
      } else {
        const resp = parsed.response as { status_code?: number; body?: { choices?: Array<{ message?: { content?: string } }> } } | undefined;
        const err = parsed.error as { message?: string } | undefined;
        if (!err && resp?.status_code === 200) {
          const text = resp.body?.choices?.[0]?.message?.content ?? '';
          results.push({ customId, ok: true, text });
        } else {
          results.push({ customId, ok: false, text: '', error: err?.message || `HTTP ${resp?.status_code ?? 'error'}` });
        }
      }
    } catch {
      // Skip malformed line
    }
  }
  return results;
}
