import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidationResponse,
  oauthMetadataResponse,
  originValidationResponse,
  requireBearerAuth,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { HttpConfig, SignalConfig } from './config.js';
import { createTokenVerifier } from './auth.js';
import { createServer as createSignalServer } from './server.js';
import type { SignalReader } from './types.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

type RateEntry = { windowStart: number; count: number };

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

function clientAddress(request: IncomingMessage): string {
  const cloudflareAddress = request.headers['cf-connecting-ip'];
  return (Array.isArray(cloudflareAddress) ? cloudflareAddress[0] : cloudflareAddress)
    || request.socket.remoteAddress
    || 'unknown';
}

export function createRateLimiter(limit: number, now: () => number = Date.now): (key: string) => boolean {
  const entries = new Map<string, RateEntry>();
  return (key: string): boolean => {
    const timestamp = now();
    const existing = entries.get(key);
    if (!existing || timestamp - existing.windowStart >= 60_000) {
      entries.set(key, { windowStart: timestamp, count: 1 });
      return true;
    }
    existing.count += 1;
    return existing.count <= limit;
  };
}

async function readJsonBody(request: IncomingMessage, maximum: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > maximum) throw new RangeError('request body too large');
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

async function writeResponse(response: Response, target: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => { headers[name] = value; });
  target.writeHead(response.status, headers);
  if (!response.body) {
    target.end();
    return;
  }
  for await (const chunk of response.body) target.write(chunk);
  target.end();
}

export async function createHttpHandler(
  database: SignalReader,
  signalConfig: SignalConfig,
  httpConfig: HttpConfig,
): Promise<McpHttpHandler & { fetch: McpHttpHandler['fetch'] }> {
  const core = createMcpHandler(() => createSignalServer(database, signalConfig), {
    legacy: 'stateless',
    onerror: () => console.error('signal-mcp HTTP transport reported an error'),
  });
  const coreFetch = core.fetch;
  const { verifier, oauthMetadata } = await createTokenVerifier(httpConfig);
  const resourceMetadataUrl = oauthMetadata
    ? getOAuthProtectedResourceMetadataUrl(httpConfig.publicUrl)
    : undefined;
  const authGate = requireBearerAuth({
    verifier,
    requiredScopes: httpConfig.requiredScopes,
    resourceMetadataUrl,
  });
  const metadataOptions = oauthMetadata ? {
    oauthMetadata,
    resourceServerUrl: httpConfig.publicUrl,
    scopesSupported: httpConfig.requiredScopes,
    resourceName: 'Signal MCP',
  } : undefined;
  const allowedHosts = [...new Set([httpConfig.publicUrl.hostname, 'localhost', '127.0.0.1'])];
  const allowedOrigins = [...new Set([httpConfig.publicUrl.origin, ...httpConfig.allowedOrigins])];

  return Object.assign(core, {
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/healthz' && request.method === 'GET') {
        return jsonResponse(200, { status: 'ok' });
      }
      if (metadataOptions) {
        const metadata = oauthMetadataResponse(request, metadataOptions);
        if (metadata) return metadata;
      }
      if (url.pathname !== httpConfig.publicUrl.pathname) return jsonResponse(404, { error: 'not_found' });
      const rejected = hostHeaderValidationResponse(request, allowedHosts)
        ?? (request.headers.has('origin') ? originValidationResponse(request, allowedOrigins) : undefined);
      if (rejected) return rejected;
      const auth = await authGate(request);
      if (auth instanceof Response) return auth;
      const response = await coreFetch(request, { authInfo: auth });
      response.headers.set('cache-control', 'no-store');
      response.headers.set('x-content-type-options', 'nosniff');
      response.headers.set('referrer-policy', 'no-referrer');
      return response;
    },
  });
}

export async function serveHttp(
  database: SignalReader,
  signalConfig: SignalConfig,
  httpConfig: HttpConfig,
): Promise<{ close(): Promise<void> }> {
  const handler = await createHttpHandler(database, signalConfig, httpConfig);
  const nodeHandler = toNodeHandler(handler, {
    onerror: () => console.error('signal-mcp Node HTTP adapter reported an error'),
  });
  const allowRequest = createRateLimiter(httpConfig.rateLimitPerMinute);
  const server = http.createServer(async (request, response) => {
    try {
      if (!allowRequest(clientAddress(request))) {
        await writeResponse(jsonResponse(429, { error: 'rate_limited' }, { 'retry-after': '60' }), response);
        return;
      }
      if (request.method === 'POST') {
        const declaredSize = Number.parseInt(request.headers['content-length'] || '0', 10);
        if (Number.isFinite(declaredSize) && declaredSize > httpConfig.maxBodyBytes) {
          await writeResponse(jsonResponse(413, { error: 'request_too_large' }), response);
          return;
        }
        let parsedBody: unknown;
        try {
          parsedBody = await readJsonBody(request, httpConfig.maxBodyBytes);
        } catch (error) {
          const tooLarge = error instanceof RangeError;
          await writeResponse(jsonResponse(tooLarge ? 413 : 400, {
            error: tooLarge ? 'request_too_large' : 'invalid_json',
          }), response);
          return;
        }
        await nodeHandler(request, response, parsedBody);
        return;
      }
      await nodeHandler(request, response);
    } catch {
      if (!response.headersSent) await writeResponse(jsonResponse(500, { error: 'internal_error' }), response);
      else response.destroy();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(httpConfig.port, httpConfig.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  console.error(`signal-mcp HTTP server is listening on ${httpConfig.host}:${httpConfig.port}`);

  return {
    async close(): Promise<void> {
      await handler.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
