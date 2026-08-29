import assert from 'node:assert/strict';
import test from 'node:test';
import { clampLimit, loadConfig, loadHttpConfig } from '../src/config.js';
import { escapeLike } from '../src/signal-db.js';

test('clampLimit applies defaults and hard maximums', () => {
  assert.equal(clampLimit(undefined, 25, 100), 25);
  assert.equal(clampLimit(0, 25, 100), 1);
  assert.equal(clampLimit(500, 25, 100), 100);
});

test('literal SQL search escapes LIKE metacharacters', () => {
  assert.equal(escapeLike('100%_sure\\yes'), '100\\%\\_sure\\\\yes');
});

test('loadConfig honors explicit paths and sane caps', () => {
  const config = loadConfig({
    APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
    SIGNAL_MCP_DB: 'D:\\signal\\db.sqlite',
    SIGNAL_MCP_MAX_MESSAGES: '12',
    SIGNAL_MCP_MAX_CONVERSATIONS: 'invalid',
  });
  assert.equal(config.databasePath, 'D:\\signal\\db.sqlite');
  assert.equal(config.maxMessages, 12);
  assert.equal(config.maxConversations, 100);
});

test('environment caps cannot exceed absolute safety ceilings', () => {
  const config = loadConfig({
    SIGNAL_MCP_MAX_MESSAGES: '999999',
    SIGNAL_MCP_MAX_CONVERSATIONS: '999999',
  });
  assert.equal(config.maxMessages, 200);
  assert.equal(config.maxConversations, 100);
});

test('loadConfig uses the native Linux Signal location', () => {
  const config = loadConfig({ HOME: '/home/test' }, 'linux');
  assert.equal(config.databasePath, '/home/test/.config/Signal/sql/db.sqlite');
  assert.equal(config.configPath, '/home/test/.config/Signal/config.json');
});

test('HTTP configuration requires authentication and a canonical MCP URL', () => {
  assert.throws(() => loadHttpConfig({ SIGNAL_MCP_PUBLIC_URL: 'https://mcp.example.test/not-mcp' }), /end in \/mcp/);
  assert.throws(() => loadHttpConfig({ SIGNAL_MCP_PUBLIC_URL: 'https://mcp.example.test/mcp' }), /at least 32/);
  const config = loadHttpConfig({
    SIGNAL_MCP_PUBLIC_URL: 'https://mcp.example.test/mcp',
    SIGNAL_MCP_BEARER_TOKEN: 'x'.repeat(32),
  });
  assert.equal(config.authMode, 'static');
  assert.equal(config.host, '127.0.0.1');
  assert.deepEqual(config.requiredScopes, ['signal:read']);
});
