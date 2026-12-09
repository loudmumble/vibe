import { describe, it, expect, vi, afterEach } from 'vitest';
import { createBatchJob, parseBatchJsonl } from './batch-runner';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('batch-runner', () => {
  it('submits an Anthropic Message Batch job', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'msgbatch_123',
        processing_status: 'in_progress',
        request_counts: { processing: 2, succeeded: 0, errored: 0 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = await createBatchJob({
      provider: 'anthropic',
      apiKey: 'sk-ant-test',
      items: [
        { customId: 'bench-1', model: 'claude-sonnet-4-5', userPrompt: 'hello' },
        { customId: 'bench-2', model: 'claude-sonnet-4-5', userPrompt: 'world' },
      ],
    });

    expect(job.id).toBe('msgbatch_123');
    expect(job.status).toBe('in_progress');
    expect(job.requestCounts?.total).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages/batches');
    expect(JSON.parse(String(init.body)).requests).toHaveLength(2);
  });

  it('submits an OpenAI Batch job to /v1/files and /v1/batches (D-12)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'file-123' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'batch-456', status: 'in_progress', request_counts: { total: 1, completed: 0, failed: 0 } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const job = await createBatchJob({
      provider: 'openai',
      apiKey: 'sk-openai-test',
      items: [{ customId: 'bench-1', model: 'gpt-4.1', userPrompt: 'hello' }],
    });

    expect(job.id).toBe('batch-456');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/files');
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.openai.com/v1/batches');
  });

  it('parses Anthropic and OpenAI JSONL batch result streams', () => {
    const anthropicJsonl = [
      JSON.stringify({ custom_id: 'a1', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'ok-1' }] } } }),
      JSON.stringify({ custom_id: 'a2', result: { type: 'errored', error: { message: 'rate limit' } } }),
    ].join('\n');
    const aRes = parseBatchJsonl('anthropic', anthropicJsonl);
    expect(aRes).toEqual([
      { customId: 'a1', ok: true, text: 'ok-1' },
      { customId: 'a2', ok: false, text: '', error: 'rate limit' },
    ]);

    const openaiJsonl = JSON.stringify({
      custom_id: 'o1',
      response: { status_code: 200, body: { choices: [{ message: { content: 'ok-openai' } }] } },
    });
    const oRes = parseBatchJsonl('openai', openaiJsonl);
    expect(oRes).toEqual([{ customId: 'o1', ok: true, text: 'ok-openai' }]);
  });
});
