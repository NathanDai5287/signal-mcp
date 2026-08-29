import crypto from 'node:crypto';
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthMetadata,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { HttpConfig } from './config.js';

type OAuthDiscovery = OAuthMetadata & { issuer: string; jwks_uri: string };

function timingSafeStringEqual(left: string, right: string): boolean {
  const leftDigest = crypto.createHash('sha256').update(left).digest();
  const rightDigest = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

function scopesFromPayload(payload: JWTPayload): string[] {
  const scope = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : [];
  const permissions = Array.isArray(payload.permissions)
    ? payload.permissions.filter((item): item is string => typeof item === 'string')
    : [];
  return [...new Set([...scope, ...permissions].filter(Boolean))];
}

export async function discoverOAuthMetadata(issuer: URL, fetcher: typeof fetch = fetch): Promise<OAuthDiscovery> {
  const issuerPath = issuer.pathname === '/' ? '' : issuer.pathname.replace(/\/$/, '');
  const candidates = [
    new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuer.origin),
    new URL(`${issuerPath}/.well-known/openid-configuration`, issuer.origin),
  ];
  for (const candidate of candidates) {
    const response = await fetcher(candidate, { headers: { accept: 'application/json' } });
    if (!response.ok) continue;
    const metadata = await response.json() as Partial<OAuthDiscovery>;
    if (typeof metadata.issuer === 'string' && typeof metadata.jwks_uri === 'string') {
      try {
        if (new URL(metadata.issuer).href === issuer.href) return metadata as OAuthDiscovery;
      } catch {
        // Ignore malformed discovery metadata and try the next standard endpoint.
      }
    }
  }
  throw new Error('OAuth issuer discovery failed or returned mismatched metadata');
}

export async function createTokenVerifier(
  config: HttpConfig,
  fetcher: typeof fetch = fetch,
): Promise<{ verifier: OAuthTokenVerifier; oauthMetadata?: OAuthMetadata }> {
  if (config.authMode === 'static') {
    const expected = config.staticToken!;
    return {
      verifier: {
        async verifyAccessToken(token: string): Promise<AuthInfo> {
          if (!timingSafeStringEqual(token, expected)) {
            throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid access token');
          }
          return {
            token,
            clientId: 'static-token-client',
            scopes: config.requiredScopes,
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            resource: config.publicUrl,
          };
        },
      },
    };
  }

  const metadata = await discoverOAuthMetadata(config.oauthIssuer!, fetcher);
  const jwks = createRemoteJWKSet(new URL(metadata.jwks_uri));
  return {
    oauthMetadata: metadata,
    verifier: {
      async verifyAccessToken(token: string): Promise<AuthInfo> {
        try {
          const { payload } = await jwtVerify(token, jwks, {
            issuer: metadata.issuer,
            audience: config.oauthAudience!,
            clockTolerance: 5,
          });
          if (typeof payload.exp !== 'number') throw new Error('missing exp');
          const clientId = typeof payload.azp === 'string'
            ? payload.azp
            : typeof payload.client_id === 'string'
              ? payload.client_id
              : payload.sub;
          if (!clientId) throw new Error('missing client identifier');
          return {
            token,
            clientId,
            scopes: scopesFromPayload(payload),
            expiresAt: payload.exp,
            resource: config.publicUrl,
            extra: { subject: payload.sub },
          };
        } catch {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid access token');
        }
      },
    },
  };
}
