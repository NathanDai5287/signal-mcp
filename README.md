# signal-mcp

A local, read-only [Model Context Protocol](https://modelcontextprotocol.io/) server for Signal Desktop messages.

It gives an MCP-capable agent four narrowly scoped tools:

- `signal_list_conversations` — find recent direct and group conversations without returning message bodies.
- `signal_get_messages` — retrieve a bounded chronological window from one exact conversation.
- `signal_search_messages` — literal substring search, optionally scoped by conversation and time.
- `signal_get_message` — retrieve one exact message with quote and attachment metadata.

The server never sends messages and never writes to Signal's database. It runs locally over stdio and has no HTTP listener.

## Important privacy warning

This server can expose your private Signal history to whichever MCP host and model you connect it to. Review that host's data-handling policy, keep requests narrowly scoped, and do not configure this server for agents you do not trust.

Signal Desktop's local database is an implementation detail, not a public API. Signal schema updates may temporarily break this project. This project is unofficial and is not affiliated with or endorsed by Signal Messenger LLC.

## Current support

- Windows
- Signal Desktop installed for the same Windows user
- Node.js 20 or newer
- Local stdio MCP hosts

Windows is currently required for automatic key recovery because Signal protects its Chromium OSCrypt master key with the current user's DPAPI credentials.

## Install

```powershell
git clone https://github.com/NathanDai5287/signal-mcp.git
cd signal-mcp
npm install
npm run build
```

By default the server discovers Signal under `%APPDATA%\Signal`. No configuration is normally needed.

To test the connection without configuring an MCP host:

```powershell
npx @modelcontextprotocol/inspector node dist/src/index.js
```

The Inspector can call tools that return real private messages. Treat its browser session accordingly.

## MCP host configuration

Build the project, then configure your host to launch the compiled entry point with an absolute path:

```json
{
  "mcpServers": {
    "signal": {
      "command": "node",
      "args": ["C:\\path\\to\\signal-mcp\\dist\\src\\index.js"]
    }
  }
}
```

Restart the host after changing its MCP configuration. The exact configuration file location depends on the host.

## Optional configuration

Environment variables are passed through the MCP host's server configuration:

| Variable | Purpose | Default |
|---|---|---|
| `SIGNAL_MCP_DB` | Signal SQLCipher database path | `%APPDATA%\Signal\sql\db.sqlite` |
| `SIGNAL_MCP_CONFIG` | Signal `config.json` path | `%APPDATA%\Signal\config.json` |
| `SIGNAL_MCP_LOCAL_STATE` | Signal Chromium `Local State` path | `%APPDATA%\Signal\Local State` |
| `SIGNAL_MCP_KEY` | Explicit 64-character SQLCipher key | Recovered with DPAPI |
| `SIGNAL_MCP_MAX_MESSAGES` | Hard cap for a message/search call | `200` |
| `SIGNAL_MCP_MAX_CONVERSATIONS` | Hard cap for conversation listing | `100` |

Avoid putting `SIGNAL_MCP_KEY` in a committed file. Automatic recovery is preferable on Windows.

## How database access works

Signal Desktop stores an AES-256-GCM-encrypted SQLCipher key in `config.json`. Its wrapping key is in Chromium's `Local State`, protected with Windows DPAPI. At startup this server:

1. DPAPI-unprotects the OSCrypt master key for the current Windows user.
2. Decrypts Signal's SQLCipher key in memory.
3. Opens the database with SQLCipher compatibility level 4.
4. enables SQLite `query_only` mode before serving any tool calls.

The key is never printed, returned through MCP, or persisted by this project.

All search inputs are bound SQL parameters. `%`, `_`, and `\` are escaped so search terms are literal substrings rather than caller-controlled SQL patterns. Every result set is capped.

## Data returned

Message results can contain:

- Signal message and conversation identifiers
- millisecond timestamps
- incoming/outgoing direction
- sender service ID and display name
- message body
- denormalized quoted-reply text
- attachment metadata and local-download availability

This milestone does not decrypt or return attachment bytes, create a durable archive, perform semantic search, or send messages. Disappearing messages that Signal has already deleted cannot be recovered.

## Development

```powershell
npm test
npm run check
npm run build
```

The test suite uses an in-memory fake reader and does not access your Signal data. A manual local smoke test is still required to detect changes in Signal's private database schema.

Operational logging goes to stderr because stdout is reserved for MCP JSON-RPC traffic.

## Security

Please do not open public issues containing message text, database files, keys, service IDs, phone numbers, or local paths. See [SECURITY.md](SECURITY.md) for private vulnerability reporting guidance.

## License

The project source is MIT licensed. Dependencies retain their own licenses; notably, `@signalapp/sqlcipher` is distributed under AGPL-3.0-only.
