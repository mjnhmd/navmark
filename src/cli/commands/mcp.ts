/**
 * `navmark mcp`: start the stdio Model Context Protocol (MCP) server for Claude Code, Codex, Cursor, Windsurf.
 *
 * Strictly keeps stdout clean for JSON-RPC 2.0 frames (all diagnostics go to stderr).
 */

import { openDb, openHistoryDb } from '../../db/index.js';
import { configuredDbPath, configuredHistoryDbPath } from '../../domain/installation.js';
import { startStdioMcpServer } from '../../mcp/index.js';
import type { ParsedArgs } from '../args.js';
import type { CliIo } from '../output.js';

export async function runMcpCommand(_parsed: ParsedArgs, _io: CliIo): Promise<number> {
  const db = openDb(configuredDbPath());
  const historyDb = openHistoryDb(configuredHistoryDbPath());
  try {
    await startStdioMcpServer({
      db,
      historyDb,
    });
    return 0;
  } finally {
    try {
      historyDb.close();
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
