import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { SignalDatabase } from './signal-db.js';
import { createServer } from './server.js';

const config = loadConfig();
async function main(): Promise<void> {
  const database = new SignalDatabase(config);
  const handle = serveStdio(() => createServer(database, config));
  console.error('signal-mcp is running in local query-only mode');

  let closing = false;
  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } finally {
      database.close();
    }
  }

  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
  process.stdin.once('end', () => void close());
  process.stdin.once('close', () => void close());
}

void main().catch(() => {
  console.error('signal-mcp failed to start; check the Signal installation and configured paths');
  process.exitCode = 1;
});
