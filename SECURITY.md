# Security policy

## Reporting a vulnerability

Please report security vulnerabilities privately through GitHub Security Advisories for this repository. Do not open a public issue containing exploit details or private Signal data.

Never include a Signal database, SQLCipher key, `config.json`, `Local State`, attachment key, service ID, phone number, or message content in a report. Use synthetic examples and describe the affected code path.

## Security boundary

`signal-mcp` is a local data bridge, not a sandbox. Any MCP host allowed to call it can request private Signal content and may send that content to its configured model provider. The user is responsible for trusting and configuring that host.

The supported server transport is local stdio. Exposing the process through a network transport is outside the project's security model.

The MCP host also controls the child process environment and receives its stderr. Startup and query errors are deliberately sanitized, but the host remains inside the trust boundary and can repeatedly page through all messages available to Signal Desktop.

The official SQLCipher addon does not currently expose SQLite's file-level read-only flag. The server enforces SQLite `query_only`, disables automatic WAL checkpoints, and contains no write statements, but the native connection is opened read-write and SQLite may interact with WAL/shared-memory sidecars. See the README's read-only boundary before running alongside Signal Desktop.
