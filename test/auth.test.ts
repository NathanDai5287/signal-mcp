import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverOAuthMetadata, createTokenVerifier } from '../src/auth.js';
import type { HttpConfig } from '../src/config.js';

function staticConfig(): HttpConfig {
  return {
    host: '127.0.0.1',
    port: 8788,
    publicUrl: new URL('https://signal.example.test/mcp'),
    allowedOrigins: [],
    authMode: 'static',
    staticToken: 'a'.repeat(64),
    requiredScopes: ['signal:read'],
    maxBodyBytes: 1024,
    rateLimitPerMinute: 10,
  };
}

test('static token verifier rejects mismatches and returns scoped auth info', async () => {
  const config = staticConfig();
  const { verifier } = await createTokenVerifier(config);
  await assert.rejects(() => verifier.verifyAccessToken('wrong'), /Invalid access token/);
  const info = await verifier.verifyAccessToken(config.staticToken!);
  assert.equal(info.clientId, 'static-token-client');
  assert.deepEqual(info.scopes, ['signal:read']);
  assert.equal(info.resource?.href, config.publicUrl.href);
});

test('OAuth discovery rejects an issuer mismatch', async () => {
  const fetcher = async () => new Response(JSON.stringify({
    issuer: 'https://attacker.example',
    jwks_uri: 'https://attacker.example/jwks',
  }), { headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    () => discoverOAuthMetadata(new URL('https://issuer.example'), fetcher as typeof fetch),
    /mismatched metadata/,
  );
});
