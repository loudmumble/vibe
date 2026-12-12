import { afterEach, describe, expect, it } from 'vitest';
import {
  isMcpAuthError,
  isMcpTransportDisconnectError,
  MCP_RECONNECT_BACKOFF_MS,
  McpClientManager,
  validateElicitationResponse,
} from './mcp-client-manager';

describe('MCP Phase 3 — self-healing helpers & elicitation validation', () => {
  afterEach(() => {
    // nothing persistent created
  });

  it('uses escalating 5s -> 30s -> 5m -> 1h reconnect backoff', () => {
    expect(Array.from(MCP_RECONNECT_BACKOFF_MS)).toEqual([5_000, 30_000, 300_000, 3_600_000]);
  });

  it('distinguishes 401/403 auth errors from transient transport disconnects', () => {
    expect(isMcpAuthError('HTTP 401 Unauthorized')).toBe(true);
    expect(isMcpAuthError('403 Forbidden: invalid token')).toBe(true);
    expect(isMcpAuthError('ECONNRESET')).toBe(false);

    expect(isMcpTransportDisconnectError('Not connected')).toBe(true);
    expect(isMcpTransportDisconnectError('Transport closed (EPIPE)')).toBe(true);
    expect(isMcpTransportDisconnectError('Invalid parameter')).toBe(false);
  });

  it('validates elicitation responses against requestedSchema and resolves pending requests', async () => {
    const schema = {
      type: 'object',
      properties: {
        env: { type: 'string' },
        retries: { type: 'number' },
      },
      required: ['env'],
    };

    expect(validateElicitationResponse(schema, { action: 'accept', content: {} }).valid).toBe(false);
    expect(
      validateElicitationResponse(schema, { action: 'accept', content: { env: 'prod', retries: 'bad' } }).valid,
    ).toBe(false);
    expect(
      validateElicitationResponse(schema, { action: 'accept', content: { env: 'prod', retries: 3 } }).valid,
    ).toBe(true);
    expect(validateElicitationResponse(schema, { action: 'decline' }).valid).toBe(true);

    const mgr = new McpClientManager();
    let capturedId = '';
    mgr.setElicitationBroadcaster((req) => {
      capturedId = req.requestId;
    });

    const pending = mgr.requestElicitation('srv1', 'Provide environment', schema, 5_000);
    expect(capturedId).toMatch(/^mcp_elicit_/);

    // Reject missing required field without resolving
    const bad = mgr.resolveElicitation(capturedId, { action: 'accept', content: {} });
    expect(bad.success).toBe(false);

    // Accept valid content
    const good = mgr.resolveElicitation(capturedId, { action: 'accept', content: { env: 'staging', retries: 2 } });
    expect(good.success).toBe(true);

    const resolved = await pending;
    expect(resolved).toEqual({ action: 'accept', content: { env: 'staging', retries: 2 } });
  });
});
