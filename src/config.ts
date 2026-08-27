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

export const ABSOLUTE_MAX_MESSAGES = 200;
export const ABSOLUTE_MAX_CONVERSATIONS = 100;

function boundedPositiveInt(value: string | undefined, fallback: number, ceiling: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SignalConfig {
  const signalRoot = path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Signal');
  return {
    databasePath: env.SIGNAL_MCP_DB || path.join(signalRoot, 'sql', 'db.sqlite'),
    configPath: env.SIGNAL_MCP_CONFIG || path.join(signalRoot, 'config.json'),
    localStatePath: env.SIGNAL_MCP_LOCAL_STATE || path.join(signalRoot, 'Local State'),
    explicitKey: env.SIGNAL_MCP_KEY,
    maxMessages: boundedPositiveInt(env.SIGNAL_MCP_MAX_MESSAGES, ABSOLUTE_MAX_MESSAGES, ABSOLUTE_MAX_MESSAGES),
    maxConversations: boundedPositiveInt(
      env.SIGNAL_MCP_MAX_CONVERSATIONS,
      ABSOLUTE_MAX_CONVERSATIONS,
      ABSOLUTE_MAX_CONVERSATIONS,
    ),
  };
}

export function clampLimit(requested: number | undefined, defaultValue: number, maximum: number): number {
  return Math.min(Math.max(requested ?? defaultValue, 1), maximum);
}
