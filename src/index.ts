import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, loadHttpConfig } from './config.js';
import { serveHttp } from './http.js';
import { SignalDatabase } from './signal-db.js';
import { createServer } from './server.js';

const config = loadConfig();
async function main(): Promise<void> {
  const database = new SignalDatabase(config);
  let closePromise: Promise<void> | undefined;
  let handle: { close(): Promise<void> };
  function close(): Promise<void> {
    closePromise ??= (async () => {
      try {
        await handle.close();
      } finally {
        database.close();
      }
    })();
    return closePromise;
  }

  function requestClose(exitAfter: boolean): void {
    void close().then(() => {
      if (exitAfter) process.exit(0);
    }).catch(() => {
      console.error('signal-mcp failed to close cleanly');
      if (exitAfter) process.exit(1);
      process.exitCode = 1;
    });
  }

  if (process.env.SIGNAL_MCP_TRANSPORT === 'http') {
    handle = await serveHttp(database, config, loadHttpConfig());
    console.error('signal-mcp is running in remote authenticated query-only mode');
  } else {
    handle = serveStdio(() => createServer(database, config), {
      onerror: () => console.error('signal-mcp transport reported an error'),
    });
    console.error('signal-mcp is running in local query-only mode');
  }

  process.once('SIGINT', () => requestClose(true));
  process.once('SIGTERM', () => requestClose(true));
  process.stdin.once('end', () => requestClose(true));
  process.stdin.once('close', () => requestClose(true));
}

void main().catch(() => {
  console.error('signal-mcp failed to start; check the Signal installation and configured paths');
  process.exitCode = 1;
});
