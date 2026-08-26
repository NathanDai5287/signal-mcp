import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { SignalDatabase } from './signal-db.js';
import { createServer } from './server.js';

const config = loadConfig();
let database: SignalDatabase;

try {
  database = new SignalDatabase(config);
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  console.error(`signal-mcp failed to start: ${message}`);
  process.exitCode = 1;
  throw error;
}

const handle = serveStdio(() => createServer(database, config));
console.error('signal-mcp is running in local read-only mode');

let closing = false;
async function close(): Promise<void> {
  if (closing) return;
  closing = true;
  await handle.close();
  database.close();
}

process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
