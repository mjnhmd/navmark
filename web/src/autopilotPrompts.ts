/**
 * Dynamic, host-adaptive AI Autopilot Setup prompts & Universal MCP snippets (`web/src/autopilotPrompts.ts`).
 *
 * Strictly uses runtime metadata from the active NavMark server (never hardcoded machine paths),
 * supports custom `NAVMARK_HOME` sandboxes, and enforces non-echo `0600` credential handling.
 */

import type { AutopilotRuntimeMeta, LocaleCode, SystemStatusResponse } from './api';

export type AutopilotScenario = 'full' | 'brain' | 'connect' | 'ppm' | 'plugin';

export const PLUGIN_BUILDER_SLOTS = [
  'inbox',
  'tracker',
  'brief',
  'lifecycle',
  'runtime',
] as const;

export type PluginBuilderSlot = (typeof PLUGIN_BUILDER_SLOTS)[number];

export interface AutopilotPromptContext {
  status: SystemStatusResponse;
  serverOrigin?: string;
  locale: LocaleCode;
  pluginSlots?: readonly PluginBuilderSlot[];
}

function shellQuote(val: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(val)) return val;
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

export function buildCliInvocation(meta?: AutopilotRuntimeMeta | null): string {
  if (!meta?.cliEntryPath) return 'npx navmark';
  const envParts: string[] = [];
  if (meta.isCustomNavmarkHome && meta.navmarkHome) {
    envParts.push(`NAVMARK_HOME=${shellQuote(meta.navmarkHome)}`);
  }
  if (meta.isCustomAgentHome && meta.agentHome) {
    envParts.push(`NAVMARK_AGENT_HOME=${shellQuote(meta.agentHome)}`);
  }
  const nodeBin = meta.nodeExecutable ? shellQuote(meta.nodeExecutable) : 'node';
  const prefix = envParts.length > 0 ? `${envParts.join(' ')} ` : '';
  return `${prefix}${nodeBin} ${shellQuote(meta.cliEntryPath)}`;
}

export function buildUniversalMcpJson(meta?: AutopilotRuntimeMeta | null): string {
  const command = meta?.nodeExecutable || 'node';
  const args = meta?.cliEntryPath ? [meta.cliEntryPath, 'mcp'] : ['navmark', 'mcp'];
  const env: Record<string, string> = {};
  if (meta?.isCustomNavmarkHome && meta.navmarkHome) {
    env.NAVMARK_HOME = meta.navmarkHome;
  }
  const entry: Record<string, unknown> = {
    command: meta?.cliEntryPath ? command : 'npx',
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
  return JSON.stringify(
    {
      mcpServers: {
        navmark: entry,
      },
    },
    null,
    2,
  );
}

export function buildUniversalMcpStdioCommand(meta?: AutopilotRuntimeMeta | null): string {
  return `${buildCliInvocation(meta)} mcp`;
}

export function buildUniversalSelfConnectPrompt(ctx: AutopilotPromptContext): string {
  const meta = ctx.status.autopilot;
  const cli = buildCliInvocation(meta);
  const mcpJson = buildUniversalMcpJson(meta);
  const zh = ctx.locale === 'zh-CN';

  if (zh) {
    return [
      '请帮我把「你当前所在的这个 AI 编程宿主 / Agent 客户端」接入本机 NavMark 工程记忆与防伪验证台账（按你自身宿主能力自动适配，非侵入）：',
      '',
      '1. 【优先：宿主内置 MCP 注册工具】',
      '   如果你当前所在的桌面多 Agent 宿主提供内置 MCP 服务注册工具（例如 `add_mcp_server` 或内置 MCP 管理接口），请直接调用该工具注册全局 stdio MCP 服务 `navmark`：',
      '```json',
      mcpJson,
      '```',
      '',
      '2. 【次选：本地 MCP 配置文件无损合并】',
      '   如果你是读取本地 JSON / TOML 配置的客户端（如 Claude Code / Codex / Cursor / Windsurf / OpenCode / Cline / Zed / T3 Code）：',
      `   - 对 Claude Code / Codex / Cursor / Windsurf 可直接执行：\`${cli} connect --json\``,
      '   - 对其他客户端请无损合并上述 `mcpServers.navmark` 到你的客户端 MCP 配置文件（严禁覆盖我原有的其他 MCP 服务，严禁往项目仓库或 CLAUDE.md/AGENTS.md 注入长提示词）。',
      '',
      '3. 【兜底：纯 CLI + Git Hook 模式（若当前环境不支持 MCP）】',
      `   直接通过终端调用 \`${cli} resume --json\`、\`${cli} context "<目标>" --json\` 与 \`${cli} doctor --json\` 验证连通性；如需仓库级被动记录可执行 \`${cli} connect --git\`。`,
      '',
      '完成后请告诉我采用了哪种接入方式，并调用一次 NavMark 工具或 `doctor --json` 验证已就绪。',
    ].join('\n');
  }

  return [
    'Please connect YOUR current AI coding host / agent client to my local NavMark engineering ledger (adapt automatically to your host capabilities, strictly non-intrusive):',
    '',
    '1. [Preferred: Built-in Host MCP Registration Tool]',
    '   If your current desktop multi-agent host exposes a built-in MCP registration tool (such as `add_mcp_server` or an internal MCP registry tool), call it directly to register the `navmark` stdio MCP server:',
    '```json',
    mcpJson,
    '```',
    '',
    '2. [Fallback A: Non-destructive Local MCP Config Merge]',
    '   If your client reads a local JSON/TOML MCP config (Claude Code, Codex, Cursor, Windsurf, OpenCode, Cline, Zed, T3 Code):',
    `   - For Claude Code / Codex / Cursor / Windsurf, run: \`${cli} connect --json\``,
    '   - For any other client, merge `mcpServers.navmark` above into your client MCP config without overwriting existing servers (do NOT pollute project repos or CLAUDE.md/AGENTS.md).',
    '',
    '3. [Fallback B: Pure CLI Mode (if MCP is unsupported)]',
    `   Verify direct CLI access via \`${cli} resume --json\` and \`${cli} doctor --json\` (and optionally \`${cli} connect --git\` for passive repo git hooks).`,
    '',
    'Report which integration mode you used and run a quick NavMark status/doctor check to confirm readiness.',
  ].join('\n');
}

const SLOT_CONTRACT_LINES_EN: Record<PluginBuilderSlot, string> = {
  inbox:
    '- `inboxSources`: `[{ id, label, pollEvents?(ctx) -> { events, signals?, cursors? }, handleWebhook?(ctx, req), collectItemOrigins?(ctx, item) -> ExternalOriginThread[], onEventDispatched?(ctx, payload) }]` (30s poll / 10s webhook / 1.8s origins budget)',
  tracker:
    '- `issueTrackers`: `[{ id, label, extractKeys(texts) -> string[], resolveLinks(item) -> ExternalTrackerLink[], fetchIssue?(ctx, key), syncItemComment?(ctx, params) -> TrackerCommentPreview }]` (45s comment sync budget)',
  brief:
    '- `briefExtractor`: `{ id, extractKeyFacts?(materials) -> SchemaKeyFact[] ({ key, label, value, url?, tone?: "person"|"domain"|"meta"|"link", priority? }), cleanSourceText?(rawText) }` (500ms sync budget)',
  lifecycle:
    '- `lifecyclePolicy`: `{ id, evaluateDeterministic?(ctx, { openItems, gitSignals, inboxSignals }) -> LifecyclePolicyDecision[], buildPromptRules?(ctx) -> string }`',
  runtime:
    '- `agentRuntimes`: `[{ id, displayName, capabilities, probeStatus(ctx) -> { installed, reachable, details? }, executeStage(req, ctx) -> StageExecutionResult }]`',
};

const SLOT_CONTRACT_LINES_ZH: Record<PluginBuilderSlot, string> = {
  inbox:
    '- `inboxSources`（收件箱消息源）：`[{ id, label, pollEvents?(ctx) -> { events, signals?, cursors? }, handleWebhook?(ctx, req), collectItemOrigins?(ctx, item) -> ExternalOriginThread[], onEventDispatched?(ctx, payload) }]`（超时预算：轮询 30s / Webhook 10s / 来源卡片 1.8s）',
  tracker:
    '- `issueTrackers`（工单联动）：`[{ id, label, extractKeys(texts) -> string[], resolveLinks(item) -> ExternalTrackerLink[], fetchIssue?(ctx, key), syncItemComment?(ctx, params) -> TrackerCommentPreview }]`（评论同步预算 45s）',
  brief:
    '- `briefExtractor`（关键字段提取）：`{ id, extractKeyFacts?(materials) -> SchemaKeyFact[] ({ key, label, value, url?, tone?: "person"|"domain"|"meta"|"link", priority? }), cleanSourceText?(rawText) }`（500ms 同步预算）',
  lifecycle:
    '- `lifecyclePolicy`（状态流转策略）：`{ id, evaluateDeterministic?(ctx, { openItems, gitSignals, inboxSignals }) -> LifecyclePolicyDecision[], buildPromptRules?(ctx) -> string }`',
  runtime:
    '- `agentRuntimes`（Agent 运行时）：`[{ id, displayName, capabilities, probeStatus(ctx) -> { installed, reachable, details? }, executeStage(req, ctx) -> StageExecutionResult }]`',
};

export function buildPluginBuilderPrompt(
  ctx: AutopilotPromptContext,
  slotsOverride?: readonly PluginBuilderSlot[],
): string {
  const meta = ctx.status.autopilot;
  const cli = buildCliInvocation(meta);
  const serverUrl = ctx.serverOrigin || 'http://127.0.0.1:4790';
  const navHome = meta?.navmarkHome || '~/.navmark';
  const pluginsDir = `${navHome}/plugins`;
  const zh = ctx.locale === 'zh-CN';
  const chosenSlots = [...new Set(slotsOverride ?? ctx.pluginSlots ?? [])];
  const activeSlotsForDocs: readonly PluginBuilderSlot[] =
    chosenSlots.length > 0 ? chosenSlots : PLUGIN_BUILDER_SLOTS;
  const slotsFlag =
    chosenSlots.length > 0
      ? `--slots ${chosenSlots.join(',')}`
      : '--slots <brief,inbox,tracker,lifecycle,runtime>';

  const sdkPath = meta?.pluginSdkPath || null;
  const specPath = zh
    ? meta?.pluginSpecZhPath || meta?.pluginSpecPath || null
    : meta?.pluginSpecPath || meta?.pluginSpecZhPath || null;

  if (zh) {
    const specRefs: string[] = [];
    if (sdkPath) specRefs.push(`- SDK 类型契约源码：\`${sdkPath}\``);
    if (specPath) specRefs.push(`- 插件开发规范 v1：\`${specPath}\``);

    return [
      `请帮我为本机 NavMark 实例（Web 控制台: ${serverUrl}/system，网页正在实时监听配置变更）开发、校验并挂载一个免前端构建的自定义 \`NavMarkPlugin\` 插件：`,
      '',
      '### 当前运行环境与参考契约',
      `- CLI 命令入口：\`${cli}\``,
      `- 数据与配置目录：\`${navHome}\`（插件推荐存放于 \`${pluginsDir}/<plugin-id>\`）`,
      `- 已预选扩展插槽：${chosenSlots.length > 0 ? chosenSlots.map((s) => `\`${s}\``).join(', ') : '未预选（请根据我的需求自动选择合适插槽）'}`,
      ...specRefs,
      '',
      '### 核心 `NavMarkPlugin` v1 契约摘要（无需编写任何前端 React 代码）',
      '- 清单导出：`index.mjs` 默认导出 `defineNavMarkPlugin((options = {}) => ({ id, version, displayName, ...slots }))`，其中 `id` 必须匹配 `/^[a-z0-9][a-z0-9_-]*$/`。',
      '- 上下文 `PluginContext (ctx)`：`ctx.kv`（按插件物理隔离的 SQLite 键值存储）、`ctx.llm`（调用前判断 `if (ctx.llm.enabled)`，零额外 Key 复用已配置的 Brain AI）、`ctx.inbox`（`getCursor`/`setCursor`/`queryRecentSignals`）、`ctx.git`、`ctx.audit` 与 `ctx.abortSignal`。',
      ...activeSlotsForDocs.map((s) => SLOT_CONTRACT_LINES_ZH[s]),
      '',
      '### 请严格按以下步骤执行：',
      '1. **【先确认需求（最多只问 1 个简短问题）】**：如果我还没说明要对接哪个外部系统或业务规则（如 Linear、Slack、飞书/Lark、Discord、PagerDuty、订单号/Trace ID 提取、发版流转规则等），请先用**一句话**问清我的目标；如果我已经说明，请直接开始实现。',
      ...(sdkPath || specPath
        ? ['2. **【核对本地契约】**：先读取上述本地 `pluginSdk.ts` / `PLUGIN_SPEC` 文件确认精确字段签名。']
        : ['2. **【遵循上方内联契约】**：严格遵循上方 `NavMarkPlugin` v1 字段与返回值结构。']),
      `3. **【脚手架初始化】**：执行 \`${cli} plugins init "${pluginsDir}/<plugin-id>" ${slotsFlag} --json\` 生成免编译 ESM 插件目录（\`package.json\` + \`index.mjs\` + \`test.mjs\` + \`README.md\`）。`,
      `4. **【编写逻辑与安全红线】**：编辑 \`index.mjs\` 与 \`test.mjs\`：`,
      `   - **严禁硬编码任何明文 API Key / Token / Cookie**（统一从 \`process.env.*\` 或 \`${navHome}/secrets/\` 下的 \`0600\` 权限文件读取，严禁在对话中回显明文密钥；私有 Token 可通过 \`securityPolicy.collectLiveSecrets\` 注册自动脱敏）。`,
      '   - 所有外发 `fetch()` 必须透传 `signal: ctx.abortSignal`，确保在 SQLite 写事务外部遵守 `withPluginBoundary` 超时熔断预算。',
      `5. **【沙箱自检与挂载】**：`,
      `   - 先运行 \`node "${pluginsDir}/<plugin-id>/test.mjs"\` 跑通单测；`,
      `   - 再运行 \`${cli} plugins check "${pluginsDir}/<plugin-id}" --json\`，必须确保 \`"ok": true\` 且无任何报错；`,
      `   - 通过后将 \`{ "package": "${pluginsDir}/<plugin-id>" }\` 幂等注册到 \`${navHome}/config.json\` 的 \`"plugins"\` 数组（或执行 \`--force --register\`），最后运行 \`${cli} plugins check --json\` 验证生效并向我汇报用法。`,
    ].join('\n');
  }

  const specRefsEn: string[] = [];
  if (sdkPath) specRefsEn.push(`- Local Plugin SDK source: \`${sdkPath}\``);
  if (specPath) specRefsEn.push(`- Local Plugin Specification v1: \`${specPath}\``);

  return [
    `Help me build, validate, and register a zero-React-build custom \`NavMarkPlugin\` for my local NavMark instance (Web Console: ${serverUrl}/system — watching live for registration updates):`,
    '',
    '### Runtime Environment & SDK References',
    `- CLI Entrypoint: \`${cli}\``,
    `- Data & Config Home: \`${navHome}\` (recommended plugin folder: \`${pluginsDir}/<plugin-id>\`)`,
    `- Pre-selected Extension Slots: ${chosenSlots.length > 0 ? chosenSlots.map((s) => `\`${s}\``).join(', ') : 'none pre-selected (choose the right slots based on my goal)'}`,
    ...specRefsEn,
    '',
    '### Core `NavMarkPlugin` v1 Contract Summary (Zero Frontend React Build)',
    '- Manifest export: `index.mjs` default-exports `defineNavMarkPlugin((options = {}) => ({ id, version, displayName, ...slots }))` where `id` MUST match `/^[a-z0-9][a-z0-9_-]*$/`.',
    '- `PluginContext (ctx)`: `ctx.kv` (isolated `plugin_kv` store), `ctx.llm` (check `if (ctx.llm.enabled)` to reuse user Brain AI with 0 extra keys), `ctx.inbox` (`getCursor`/`setCursor`/`queryRecentSignals`), `ctx.git`, `ctx.audit`, and `ctx.abortSignal`.',
    ...activeSlotsForDocs.map((s) => SLOT_CONTRACT_LINES_EN[s]),
    '',
    '### Follow this exact workflow:',
    '1. **[Clarify Goal (1 Short Question Max)]**: If I have not yet stated what external system or domain rule to integrate (e.g. Linear, Slack, Feishu/Lark, Discord, PagerDuty, Order/Trace ID extractor, or Git release lifecycle policy), ask **ONE short question** first; if already stated, proceed immediately.',
    ...(sdkPath || specPath
      ? ['2. **[Inspect Local SDK Contract]**: Read the local `pluginSdk.ts` / `PLUGIN_SPEC.md` path(s) listed above to confirm exact signatures.']
      : ['2. **[Follow Inline Contract]**: Conform strictly to the `NavMarkPlugin` v1 contract rules above.']),
    `3. **[Scaffold ESM Plugin]**: Run \`${cli} plugins init "${pluginsDir}/<plugin-id>" ${slotsFlag} --json\` to create a zero-build ESM directory (\`package.json\`, \`index.mjs\`, \`test.mjs\`, \`README.md\`).`,
    '4. **[Implement & Enforce Security Redlines]**: Edit `index.mjs` and `test.mjs`:',
    `   - **NEVER hardcode API keys, tokens, or secrets** in \`index.mjs\` or \`config.json\` (read from \`process.env.*\` or a \`0600\` file under \`${navHome}/secrets/\`, never echo plaintext secrets in chat, and register custom token literals via \`securityPolicy.collectLiveSecrets\`).`,
    '   - Pass `signal: ctx.abortSignal` into all outbound `fetch()` calls so hooks obey `withPluginBoundary` timeout budgets outside SQLite write transactions.',
    '5. **[Validate & Register]**:',
    `   - Run \`node "${pluginsDir}/<plugin-id>/test.mjs"\`;`,
    `   - Run \`${cli} plugins check "${pluginsDir}/<plugin-id}" --json\` and fix any issues until \`"ok": true\`;`,
    `   - Register \`{ "package": "${pluginsDir}/<plugin-id>" }\` idempotently in \`${navHome}/config.json\` under \`"plugins"\`, run \`${cli} plugins check --json\` to confirm active health, and summarize what the plugin does.`,
  ].join('\n');
}

export function buildAutopilotPrompt(
  scenario: AutopilotScenario,
  ctx: AutopilotPromptContext,
): string {
  if (scenario === 'connect') {
    return buildUniversalSelfConnectPrompt(ctx);
  }
  if (scenario === 'plugin') {
    return buildPluginBuilderPrompt(ctx);
  }

  const meta = ctx.status.autopilot;
  const cli = buildCliInvocation(meta);
  const mcpJson = buildUniversalMcpJson(meta);
  const serverUrl = ctx.serverOrigin || 'http://127.0.0.1:4790';
  const projectsCount = ctx.status.database.projects;
  const connectedAgents = (ctx.status.agentConnectors ?? [])
    .filter((a) => a.connected)
    .map((a) => a.label);
  const currentRoots = ctx.status.installation.config?.projectRoots ?? [];
  const aiMode = ctx.status.installation.config?.ai.mode ?? 'disabled';
  const aiModel = ctx.status.installation.config?.ai.model;
  const zh = ctx.locale === 'zh-CN';

  if (scenario === 'brain') {
    if (zh) {
      return [
        `请帮我为本机 NavMark 实例（Web 控制台: ${serverUrl}/system）配置并验通可选的「后台增强大脑 (Brain AI)」：`,
        '',
        `当前 CLI 入口：\`${cli}\``,
        `当前 AI 状态：${aiMode === 'disabled' ? '未开启（纯本地 Zero-LLM 模式）' : `已配置 (${aiModel ?? '未填模型'})`}`,
        '',
        '请按以下步骤自动探测并配置：',
        `1. 先执行 \`${cli} ai status --probe-local --json\` 检查本机是否已运行免费 Ollama / LM Studio，或当前环境变量是否已有可用密钥（如 DEEPSEEK_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY / SILICONFLOW_API_KEY / DASHSCOPE_API_KEY）。`,
        `2. 若检测到本机 Ollama 有可用编码模型，或环境变量已有密钥，请直接执行 \`${cli} ai set --provider <ollama|deepseek|openai|openrouter|siliconflow|dashscope> --model <模型ID> --test --json\` 一键配好并验通。`,
        '3. 若均未检测到，请只问我一句话：希望保持「100% 纯本地免 Key 模式」，还是启用某个厂商（DeepSeek / OpenAI / OpenRouter / SiliconFlow / DashScope / Ollama）？',
        '4. 【安全铁律】如果我提供了 API Key，**严禁在你的回复或聊天记录中复述、打印任何明文密钥**！必须通过 stdin 管道写入 0600 托管密钥库（不在命令行历史留痕）并立即测试：',
        `   \`${cli} ai set --provider <厂商ID> --model <模型ID> --api-key-stdin --test --json\``,
        `   （或者提示我直接在浏览器 ${serverUrl}/system 的掩码输入框粘贴保存）。`,
      ].join('\n');
    }
    return [
      `Please configure and verify the optional Brain AI for my local NavMark instance (Web UI: ${serverUrl}/system):`,
      '',
      `CLI entrypoint: \`${cli}\``,
      `Current Brain AI state: ${aiMode === 'disabled' ? 'disabled (Pure-Local Zero-LLM mode)' : `configured (${aiModel ?? 'no model'})`}`,
      '',
      'Steps:',
      `1. Run \`${cli} ai status --probe-local --json\` to check if local free Ollama / LM Studio is running or if an API key environment variable is already available.`,
      `2. If local Ollama or an environment key is available, configure and verify immediately via \`${cli} ai set --provider <ollama|deepseek|openai|openrouter|siliconflow|dashscope> --model <modelId> --test --json\`.`,
      '3. Otherwise, ask me ONE concise question: keep 100% Pure-Local Zero-LLM mode, or choose a provider preset (`deepseek`, `openai`, `openrouter`, `siliconflow`, `dashscope`, `ollama`)?',
      '4. [SECURITY REDLINE] NEVER echo or print any plaintext API key in chat output! Pipe keys exclusively via stdin into the 0600 managed vault and test:',
      `   \`${cli} ai set --provider <id> --model <modelId> --api-key-stdin --test --json\``,
      `   (or invite me to paste it directly into the masked vault input at ${serverUrl}/system).`,
    ].join('\n');
  }

  if (scenario === 'ppm') {
    if (zh) {
      return [
        `请帮我把旧版 \`~/.ppm\` 中的历史项目与事项**只读无损**迁移到当前 NavMark 实例（控制台: ${serverUrl}）：`,
        '',
        `当前 CLI 入口：\`${cli}\``,
        '',
        '请严格遵循安全只读流程：',
        `1. 先执行干跑预览：\`${cli} migrate-from-ppm --dry-run --json\`，向我汇报将迁入的项目数、需求/Bug 数与经验规则数。`,
        '2. **绝对禁止修改、删除或停止我原有的 `~/.ppm` 数据库与服务进程**（迁入全程 100% 只读读取源库）。',
        `3. 等我确认后，再执行正式迁入：\`${cli} migrate-from-ppm --json\`，最后跑一次 \`${cli} doctor --json\` 校验完整性。`,
      ].join('\n');
    }
    return [
      `Please perform a strictly read-only migration from legacy \`~/.ppm\` into my active NavMark instance (Web UI: ${serverUrl}):`,
      '',
      `CLI entrypoint: \`${cli}\``,
      '',
      'Steps:',
      `1. Run a dry-run preview first: \`${cli} migrate-from-ppm --dry-run --json\` and summarize how many projects, items, and rules will be imported.`,
      '2. NEVER modify, delete, or stop any existing `~/.ppm` database or running service (source DB must remain 100% untouched).',
      `3. After I confirm, run \`${cli} migrate-from-ppm --json\` and verify health with \`${cli} doctor --json\`.`,
    ].join('\n');
  }

  // Default scenario: 'full' (🚀 Full Auto Setup)
  if (zh) {
    return [
      `请作为我的本地工程配置助手，帮我一键全自动配好本机 NavMark 实例（Web 控制台: ${serverUrl}/system，网页正在实时监听你的配置结果）：`,
      '',
      `### 当前实例上下文`,
      `- CLI 命令入口：\`${cli}\``,
      `- 数据目录：\`${meta?.navmarkHome || '~/.navmark'}\``,
      `- 当前进度：已索引 ${projectsCount} 个代码仓（目录: ${currentRoots.join(', ') || '未设置'}）· 已接入工具 [${connectedAgents.join(', ') || '无'}] · 增强大脑 [${aiMode === 'disabled' ? '纯本地模式' : aiModel || '待完善'}]`,
      '',
      '### 请依次自动执行以下 4 步（非侵入、只读索引源码）：',
      `1. **【扫描常用代码根目录】**：探测我本机包含 Git 仓库的常用开发目录（如 \`~/code\`、\`~/Projects\`、\`~/workspace\` 或当前工作区父目录），执行 \`${cli} init <代码目录...> --json\` 完成 <10s 仓库、跨仓依赖与文档主题索引（绝不修改任何代码仓文件）。`,
      '2. **【宿主自适应接入 + 本机 AI 工具挂载】**：',
      '   - **先把你当前所在的宿主接入 NavMark**：若你所在的桌面多 Agent 宿主支持内置 MCP 注册工具（如 `add_mcp_server`），请直接调用该工具把以下 `navmark` stdio MCP 加入宿主全局库；若你使用本地配置文件则无损合并；若不支持 MCP 则使用 CLI 模式：',
      '```json',
      mcpJson,
      '```',
      `   - **顺手挂载本机已安装的 CLI/IDE 工具**：执行 \`${cli} connect --json\` 自动为本机已安装的 Claude Code / Codex / Cursor / Windsurf 挂载 MCP 与 <50ms 被动钩子（CLAUDE.md / AGENTS.md 零行注入）。`,
      '3. **【可选后台增强大脑 (Brain AI)】**：',
      `   - 执行 \`${cli} ai status --probe-local --json\` 探测本机是否有免费 Ollama 或已有环境变量 API Key。`,
      `   - 若有可直接配通（\`${cli} ai set --provider <厂商> --model <模型> --test --json\`）；若无，只需简短问我一句「保持纯本地免 Key 模式，还是配一个 DeepSeek/OpenAI/OpenRouter/百炼 Key？」。`,
      `   - **【安全铁律】严禁在对话中回显任何明文 API Key**，如需写入密钥必须走 \`--api-key-stdin\` 写入 0600 托管文件，或让我直接在 ${serverUrl}/system 掩码框粘贴。`,
      `4. **【最终体检】**：执行 \`${cli} doctor --json\`，用精简表格汇报：已索引仓库数、已接入 Agent 列表、Brain AI 状态。`,
    ].join('\n');
  }

  return [
    `Act as my local setup autopilot and configure my NavMark instance end-to-end (Web Console: ${serverUrl}/system — the page is live-watching for your updates):`,
    '',
    '### Instance Context',
    `- CLI Entrypoint: \`${cli}\``,
    `- Data Home: \`${meta?.navmarkHome || '~/.navmark'}\``,
    `- Current State: ${projectsCount} indexed repos (roots: ${currentRoots.join(', ') || 'none'}) · connected agents [${connectedAgents.join(', ') || 'none'}] · Brain AI [${aiMode === 'disabled' ? 'Pure-Local Mode' : aiModel || 'incomplete'}]`,
    '',
    '### Execute these 4 steps automatically (strictly non-intrusive & read-only on source repos):',
    `1. **[Index Workspace Roots]**: Detect existing developer folders containing Git repositories (e.g. \`~/code\`, \`~/Projects\`, \`~/workspace\`, or current workspace parent) and run \`${cli} init <roots...> --json\` to index repos, cross-repo dependencies, and topic outlines.`,
    '2. **[Host-Adaptive Self-Connect + Local Coding Agents]**:',
    '   - **Connect YOUR current host first**: If your desktop multi-agent host provides a built-in MCP registration tool (e.g. `add_mcp_server`), call it directly with the `navmark` stdio MCP spec below; otherwise merge it non-destructively into your client MCP config (or use CLI fallback if MCP is unsupported):',
    '```json',
    mcpJson,
    '```',
    `   - **Wire detected local CLI/IDE agents**: Run \`${cli} connect --json\` to wire stdio MCP + <50ms lifecycle hooks for installed Claude Code, Codex, Cursor, and Windsurf (0 lines added to CLAUDE.md / AGENTS.md).`,
    '3. **[Optional Brain AI]**:',
    `   - Run \`${cli} ai status --probe-local --json\` to detect local free Ollama or existing environment API keys.`,
    `   - If detected, configure and verify via \`${cli} ai set --provider <id> --model <model> --test --json\`. Otherwise ask ONE brief question: stay in 100% Pure-Local Zero-LLM mode, or configure a provider (` + '`deepseek`, `openai`, `openrouter`, `siliconflow`, `dashscope`, `ollama`' + `)?`,
    `   - **[SECURITY REDLINE] NEVER echo or print any plaintext API key in chat!** Pipe keys exclusively via \`--api-key-stdin\` into the 0600 vault, or have me paste directly at ${serverUrl}/system.`,
    `4. **[Final Verification]**: Run \`${cli} doctor --json\` and print a compact summary table of indexed repositories, connected agents, and Brain AI readiness.`,
  ].join('\n');
}
