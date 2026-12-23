/**
 * Pure TypeScript JSON-RPC 2.0 Stdio MCP Server (`navmark mcp`).
 *
 * Supports both newline-delimited JSON-RPC (MCP 2024-11-05 / 2025-03-26 standard stdio)
 * and `Content-Length` header framing for older hosts, with zero external runtime dependencies.
 */

import { fileURLToPath } from 'node:url';

import { openDb, openHistoryDb, type Db } from '../db/index.js';
import { NotFoundError } from '../domain/errors.js';
import { drainPendingSpoolIfAny } from '../hooks/spoolDrainer.js';
import { redactText } from '../shared/redactor.js';
import {
  executeMcpTool,
  listMcpStaticResources,
  NAVMARK_MCP_INSTRUCTIONS,
  NAVMARK_MCP_RESOURCE_TEMPLATES,
  NAVMARK_MCP_TOOLS,
  readMcpResource,
  type McpExecutionEnv,
} from './tools.js';
import { McpObservationWindowManager } from './window.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface NavmarkMcpServerOptions {
  db: Db;
  historyDb: Db;
  cwd?: string;
  navmarkHome?: string;
  userHome?: string;
  pidTag?: string;
  idleLeaseMs?: number;
  execCommandOverride?: McpExecutionEnv['execCommandOverride'];
}

export class NavmarkMcpServer {
  readonly windowManager: McpObservationWindowManager;
  private readonly env: McpExecutionEnv;
  private spoolTimer: ReturnType<typeof setInterval> | null = null;
  private spoolDrainInFlight = false;

  constructor(options: NavmarkMcpServerOptions) {
    const defaultCwd = options.cwd ?? process.cwd();
    this.windowManager = new McpObservationWindowManager({
      db: options.db,
      cwd: defaultCwd,
      pidTag: options.pidTag,
      idleLeaseMs: options.idleLeaseMs,
      userHome: options.userHome,
    });
    this.env = {
      db: options.db,
      historyDb: options.historyDb,
      defaultCwd,
      navmarkHome: options.navmarkHome,
      userHome: options.userHome,
      windowManager: this.windowManager,
      execCommandOverride: options.execCommandOverride,
    };
  }

  private triggerSpoolDrain(): void {
    if (this.spoolDrainInFlight) return;
    this.spoolDrainInFlight = true;
    void drainPendingSpoolIfAny(this.env.db, {
      navmarkHome: this.env.navmarkHome,
      userHome: this.env.userHome,
    })
      .catch(() => {
        // non-fatal: fail-open if DB is busy or spool locked by `serve`
      })
      .finally(() => {
        this.spoolDrainInFlight = false;
      });
  }

  start(): void {
    this.windowManager.startBackgroundMonitor();
    // Consume pending hook spool events even when `navmark serve` is not running.
    this.triggerSpoolDrain();
    if (!this.spoolTimer) {
      this.spoolTimer = setInterval(() => this.triggerSpoolDrain(), 15_000);
      this.spoolTimer.unref?.();
    }
  }

  async close(): Promise<void> {
    if (this.spoolTimer) {
      clearInterval(this.spoolTimer);
      this.spoolTimer = null;
    }
    this.windowManager.stopBackgroundMonitor();
    await this.windowManager.settleActiveWindow();
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request object' },
      };
    }

    const msg = raw as Partial<JsonRpcRequest>;
    const hasId = msg.id !== undefined;
    const id = msg.id ?? null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    if (!method) {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing JSON-RPC method' },
      };
    }

    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    // Notifications (no `id` field) produce no response
    if (!hasId) {
      if (method === 'notifications/cancelled' || method === 'notifications/initialized') {
        return null;
      }
      return null;
    }

    try {
      if (method === 'initialize') {
        const clientProto =
          typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : '2024-11-05';
        const negotiated =
          clientProto === '2025-03-26' ? '2025-03-26' : '2024-11-05';

        // Accept optional workspace root hint from client initialization
        if (Array.isArray(params.roots) && params.roots[0] && typeof params.roots[0] === 'object') {
          const uri = (params.roots[0] as { uri?: unknown }).uri;
          if (typeof uri === 'string' && uri.startsWith('file://')) {
            try {
              const rootPath = fileURLToPath(uri);
              this.env.defaultCwd = rootPath;
              this.windowManager.setDefaultCwd(rootPath);
            } catch {
              // keep initial cwd
            }
          }
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'navmark',
              version: '0.1.0',
            },
            instructions: NAVMARK_MCP_INSTRUCTIONS,
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: NAVMARK_MCP_TOOLS,
          },
        };
      }

      if (method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name.trim() : '';
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing tool name in tools/call' },
          };
        }
        const toolExists = NAVMARK_MCP_TOOLS.some((t) => t.name === toolName);
        if (!toolExists) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          };
        }
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        try {
          const structured = await executeMcpTool(this.env, toolName, toolArgs);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(structured, null, 2),
                },
              ],
              structuredContent: structured,
              isError: false,
            },
          };
        } catch (toolErr) {
          const errText = redactText(
            toolErr instanceof Error ? toolErr.message : String(toolErr),
          );
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ error: errText }),
                },
              ],
              isError: true,
            },
          };
        }
      }

      if (method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: listMcpStaticResources(this.env),
          },
        };
      }

      if (method === 'resources/templates/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: NAVMARK_MCP_RESOURCE_TEMPLATES,
          },
        };
      }

      if (method === 'resources/read') {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (!uri) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing resource uri' },
          };
        }
        const content = await readMcpResource(this.env, uri);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [content],
          },
        };
      }

      if (method === 'shutdown') {
        await this.close();
        return { jsonrpc: '2.0', id, result: {} };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      const code = err instanceof NotFoundError ? -32002 : -32603;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code,
          message: redactText(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }
}

export interface StartStdioMcpOptions {
  db?: Db;
  historyDb?: Db;
  cwd?: string;
  navmarkHome?: string;
  userHome?: string;
  idleLeaseMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export async function startStdioMcpServer(options: StartStdioMcpOptions = {}): Promise<void> {
  const ownsMainDb = !options.db;
  const ownsHistoryDb = !options.historyDb;
  const db = options.db ?? openDb();
  const historyDb = options.historyDb ?? openHistoryDb();
  const input: NodeJS.ReadableStream = options.input ?? process.stdin;
  const output: NodeJS.WritableStream = options.output ?? process.stdout;

  const server = new NavmarkMcpServer({
    db,
    historyDb,
    cwd: options.cwd,
    navmarkHome: options.navmarkHome,
    userHome: options.userHome,
    idleLeaseMs: options.idleLeaseMs,
  });
  server.start();

  let framingMode: 'ndjson' | 'content-length' = 'ndjson';
  let buffer = Buffer.alloc(0);
  const pendingHandlers = new Set<Promise<void>>();

  const writeResponse = (resp: JsonRpcResponse) => {
    const json = JSON.stringify(resp);
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const dispatchParsed = (parsed: unknown) => {
    const task = server
      .handleMessage(parsed)
      .then((resp) => {
        if (resp) writeResponse(resp);
      })
      .catch(() => {
        // swallow unexpected transport write failure on closing stream
      })
      .finally(() => {
        pendingHandlers.delete(task);
      });
    pendingHandlers.add(task);
  };

  const processBuffer = () => {
    while (buffer.length > 0) {
      const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        framingMode = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerStr = buffer.subarray(0, sepIdx).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m?.[1]) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const bodyLen = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + bodyLen) return;
        const rawJson = buffer.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + bodyLen);
        try {
          dispatchParsed(JSON.parse(rawJson));
        } catch {
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
        }
      } else {
        const nlIdx = buffer.indexOf(0x0a); // '\n'
        if (nlIdx === -1) return;
        const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        framingMode = 'ndjson';
        try {
          dispatchParsed(JSON.parse(line));
        } catch {
          writeResponse({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
        }
      }
    }
  };

  await new Promise<void>((resolveDone) => {
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = Buffer.concat([buffer, buf]);
      processBuffer();
    };
    const onEnd = () => {
      input.off('data', onData);
      resolveDone();
    };
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('close', onEnd);
  });

  await Promise.allSettled([...pendingHandlers]);
  await server.close();
  if (ownsMainDb) db.close();
  if (ownsHistoryDb) historyDb.close();
}
