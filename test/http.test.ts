import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpHandler, createRateLimiter } from '../src/http.js';
import type { HttpConfig, SignalConfig } from '../src/config.js';
import type { MessageQuery, SignalReader } from '../src/types.js';

class EmptyReader implements SignalReader {
  listConversations() { return []; }
  getConversation() { return null; }
  getMessages(_query: MessageQuery) { return { messages: [], hasMore: false }; }
  getMessage() { return null; }
  close() {}
}

const signalConfig: SignalConfig = {
  databasePath: 'unused', configPath: 'unused', localStatePath: 'unused',
  maxMessages: 10, maxConversations: 10,
};

const httpConfig: HttpConfig = {
  host: '127.0.0.1', port: 8788,
  publicUrl: new URL('https://signal.example.test/mcp'),
  allowedOrigins: [], authMode: 'static', staticToken: 'b'.repeat(64),
  requiredScopes: ['signal:read'], maxBodyBytes: 1024, rateLimitPerMinute: 2,
};

test('rate limiter resets its fixed window', () => {
  let now = 0;
  const allow = createRateLimiter(2, () => now);
  assert.equal(allow('client'), true);
  assert.equal(allow('client'), true);
  assert.equal(allow('client'), false);
  now = 60_000;
  assert.equal(allow('client'), true);
});

test('remote handler exposes health but protects MCP requests', async () => {
  const handler = await createHttpHandler(new EmptyReader(), signalConfig, httpConfig);
  try {
    const health = await handler.fetch(new Request('https://signal.example.test/healthz'));
    assert.equal(health.status, 200);

    const unauthorized = await handler.fetch(new Request(httpConfig.publicUrl, {
      method: 'POST', headers: {
        host: 'signal.example.test', 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
      } }),
    }));
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('www-authenticate') || '', /^Bearer/);

    const rejectedOrigin = await handler.fetch(new Request(httpConfig.publicUrl, {
      method: 'POST', headers: {
        host: 'signal.example.test', origin: 'https://attacker.example', authorization: `Bearer ${httpConfig.staticToken}`,
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }));
    assert.equal(rejectedOrigin.status, 403);
  } finally {
    await handler.close();
  }
});
