/**
 * NavMark Stdio MCP Server, 6 Token-Budgeted Tools, 4 Resources, and Activity-Lease Windowing (`src/mcp`).
 */

export const MCP_MODULE_READY = true;

export {
  DEFAULT_MCP_IDLE_LEASE_MS,
  McpObservationWindowManager,
  type ActiveMcpWindowState,
} from './window.js';

export {
  buildRedactedDoctorReport,
  executeMcpTool,
  listMcpStaticResources,
  NAVMARK_MCP_INSTRUCTIONS,
  NAVMARK_MCP_RESOURCE_TEMPLATES,
  NAVMARK_MCP_TOOLS,
  readMcpResource,
  type McpExecutionEnv,
  type McpResourceEntry,
  type McpResourceTemplate,
  type McpToolSchema,
} from './tools.js';

export {
  NavmarkMcpServer,
  startStdioMcpServer,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type NavmarkMcpServerOptions,
  type StartStdioMcpOptions,
} from './server.js';
