/**
 * Standalone Stdio MCP Server Entrypoint bundled into `plugins/navmark/dist/mcp-server.mjs`.
 *
 * Automatically runs with zero `node_modules` dependencies on Node >= 22.13 via `node:sqlite`,
 * while using `better-sqlite3` when available.
 */

import { startStdioMcpServer } from './server.js';

void startStdioMcpServer().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`navmark mcp fatal: ${msg}\n`);
  process.exit(1);
});
