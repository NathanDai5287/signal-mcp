import os from 'node:os';
import path from 'node:path';

export type SignalConfig = Readonly<{
  databasePath: string;
  configPath: string;
  localStatePath: string;
  explicitKey?: string;
  maxMessages: number;
  maxConversations: number;
}>;

export type HttpAuthMode = 'static' | 'oidc';

export type HttpConfig = Readonly<{
  host: string;
  port: number;
  publicUrl: URL;
  allowedOrigins: string[];
  authMode: HttpAuthMode;
  staticToken?: string;
  oauthIssuer?: URL;
  oauthAudience?: string;
  requiredScopes: string[];
  maxBodyBytes: number;
  rateLimitPerMinute: number;
}>;

export const ABSOLUTE_MAX_MESSAGES = 200;
export const ABSOLUTE_MAX_CONVERSATIONS = 100;

function boundedPositiveInt(value: string | undefined, fallback: number, ceiling: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : fallback;
}

function commaSeparated(value: string | undefined): string[] {
  return value?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
}

function requiredUrl(value: string | undefined, name: string): URL {
  if (!value) throw new Error(`${name} is required`);
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error(`${name} must use HTTPS`);
  }
  return url;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): SignalConfig {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const signalRoot = platform === 'win32'
    ? paths.join(env.APPDATA || paths.join(home, 'AppData', 'Roaming'), 'Signal')
    : paths.join(env.XDG_CONFIG_HOME || paths.join(home, '.config'), 'Signal');
  return {
    databasePath: env.SIGNAL_MCP_DB || paths.join(signalRoot, 'sql', 'db.sqlite'),
    configPath: env.SIGNAL_MCP_CONFIG || paths.join(signalRoot, 'config.json'),
    localStatePath: env.SIGNAL_MCP_LOCAL_STATE || paths.join(signalRoot, 'Local State'),
    explicitKey: env.SIGNAL_MCP_KEY,
    maxMessages: boundedPositiveInt(env.SIGNAL_MCP_MAX_MESSAGES, ABSOLUTE_MAX_MESSAGES, ABSOLUTE_MAX_MESSAGES),
    maxConversations: boundedPositiveInt(
      env.SIGNAL_MCP_MAX_CONVERSATIONS,
      ABSOLUTE_MAX_CONVERSATIONS,
      ABSOLUTE_MAX_CONVERSATIONS,
    ),
  };
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const publicUrl = requiredUrl(env.SIGNAL_MCP_PUBLIC_URL, 'SIGNAL_MCP_PUBLIC_URL');
  if (publicUrl.pathname !== '/mcp') throw new Error('SIGNAL_MCP_PUBLIC_URL must end in /mcp');

  const authMode: HttpAuthMode = env.SIGNAL_MCP_AUTH_MODE === 'oidc' ? 'oidc' : 'static';
  const staticToken = env.SIGNAL_MCP_BEARER_TOKEN?.trim();
  const oauthIssuer = authMode === 'oidc'
    ? requiredUrl(env.SIGNAL_MCP_OAUTH_ISSUER, 'SIGNAL_MCP_OAUTH_ISSUER')
    : undefined;
  const oauthAudience = env.SIGNAL_MCP_OAUTH_AUDIENCE?.trim();
  if (authMode === 'static' && (!staticToken || staticToken.length < 32)) {
    throw new Error('SIGNAL_MCP_BEARER_TOKEN must contain at least 32 characters');
  }
  if (authMode === 'oidc' && !oauthAudience) {
    throw new Error('SIGNAL_MCP_OAUTH_AUDIENCE is required in oidc mode');
  }

  return {
    host: env.SIGNAL_MCP_HOST || '127.0.0.1',
    port: boundedPositiveInt(env.SIGNAL_MCP_PORT, 8788, 65_535),
    publicUrl,
    allowedOrigins: commaSeparated(env.SIGNAL_MCP_ALLOWED_ORIGINS),
    authMode,
    staticToken,
    oauthIssuer,
    oauthAudience,
    requiredScopes: commaSeparated(env.SIGNAL_MCP_REQUIRED_SCOPES || 'signal:read'),
    maxBodyBytes: boundedPositiveInt(env.SIGNAL_MCP_MAX_BODY_BYTES, 1_048_576, 4_194_304),
    rateLimitPerMinute: boundedPositiveInt(env.SIGNAL_MCP_RATE_LIMIT_PER_MINUTE, 120, 10_000),
  };
}

export function clampLimit(requested: number | undefined, defaultValue: number, maximum: number): number {
  return Math.min(Math.max(requested ?? defaultValue, 1), maximum);
}
