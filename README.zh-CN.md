# NavMark (`navmark`)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13.0-brightgreen.svg)](https://nodejs.org)

**[English](./README.md) | [简体中文](./README.zh-CN.md)**

**NavMark** 是面向 AI 编程智能体（**Claude Code**、**Codex CLI**、**Gemini CLI**、**Cursor**、**Windsurf**）的**本地优先（Local-First）多仓库工程记忆、防伪验证台账与跨会话交接底座**。

告别把静态文档塞进 `CLAUDE.md` / `AGENTS.md` 后迅速过期腐烂、每轮对话白烧上下文 Token 的做法——NavMark 通过 **`<50ms` 原生生命周期 Hooks**（含零 SQLite 的 PreCompact / Recall 压缩续接闭环）与 **6 工具极简 Stdio MCP 服务**，配合本地 SQLite FTS5 双索引台账与 **Web Workbench 2.0 工作台**（`http://127.0.0.1:4790`），让智能体拥有可验证的工程连续性。NavMark **零 `PreToolUse` Hook**，与 `context-mode` 原生干净共存。

![NavMark 3D 太阳系多仓项目星图（暗色石墨 CAD）](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/solar-atlas-dark.png)

---

## 界面预览（Web Workbench 2.0）

*以下全部界面截图均基于虚构的 `acme-cloud/*` 开源示例工作区采集，包含冷银亮色与石墨暗色两套工业图纸主题。*

### 1. CAD 五支柱产线拓扑总览（暗色 CAD）
一屏贯通外部信号总线、AI 认知分诊、五阶段研发主干、Agent / Worktree 算力机架、窄线索避坑规则闭环回灌与已核验 Wiki 资产血缘：

![NavMark CAD 五支柱产线拓扑总览](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/pipeline-overview-dark.png)

### 2. 五阶段跨仓工作台与双 Token 隔离账本（亮色 CAD）
沿 `开发中 → 待测试 → 测试中 → 待上线 → 已上线` 流水线与正交阻塞态跟踪需求与缺陷，顶栏物理分离展示 `Brain` 与 `Agent` 双账本，支持点击一键滑出抽屉核验代码与测试证明：

![NavMark 五阶段工作台看板](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/workbench-drawer-light.png)

### 3. 10 秒 AI 一键自动配置与通用 MCP 控制中心（亮色 CAD）
不想手填表单？一键复制宿主自适应配置指令丢给 Claude Code、Codex、Cursor、Windsurf 或任意支持 MCP 的客户端自动配齐；下方亦提供单卡片一键接入、本机目录选择与 `0600` 托管密钥库：

![NavMark 系统设置与 AI 一键配置中心](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/settings-autopilot-light.png)

---

## 为什么选择 NavMark？

| 传统 AI 编程工作流的痛点 | NavMark 的工程解法 |
| --- | --- |
| **静态 `CLAUDE.md` / `memory-bank` 迅速过期**，且无论当前任务是否相关都会占用上下文窗口。 | **零提示词污染（Zero-Prompt）+ 双层窄线索经验规则**：`navmark connect` 默认**不向仓库写入任何 `CLAUDE.md` / `AGENTS.md` 内容**。仅当路径或线索命中时动态注入 `<= 3` 条 Tier-A 内联护栏（`<= 450` 字符）；Tier-B 规则按需读取，并基于 `helped` / `hurt` 因果归因自动晋升或淘汰立碑。 |
| **Agent 没跑测试就声称“测试已通过”**，或跑完测试后又顺手改了代码导致带病提交。 | **`codeFingerprint` 加密防伪验证台账**：每条验证记录按 `host_attested`、`hook_attested`、`human`、`unattested` 四级证明定级，并与 `(HEAD, 暂存树哈希, 工作区变更内容指纹)` 强绑定。任何后续文件修改都会自动将 `passed` 降级为 `stale`（`superseded_by_edit`）。 |
| **跨仓库依赖与多会话上下文断层**（上午用 Claude Code 排查，下午切 Codex 续写即失忆）。 | **Day-1 零大模型冷启动索引**：首日即自动扫描本地多仓库 Git 拓扑、6 大生态跨仓依赖图（`npm`、`Go`、`Cargo`、`Python`、`Maven/Gradle`、`git submodules`）、文档确定性主题大纲，以及本机已有的 `~/.claude` 与 `~/.codex` 历史会话（FTS5 全文检索）。 |
| **云端记忆服务存在代码外泄风险**，断网或无 API Key 时不可用。 | **100% 本地优先 & Zero-LLM 可用**：默认仅监听 `127.0.0.1:4790`，数据全部保存在 `~/.navmark`。无需配置任何大模型 API Key 即可完整运行核心能力（`ai.mode = "disabled"`），亦可按需接入 OpenAI 兼容模型并享受双通道凭据脱敏保护。 |

---

## 30 秒极速体验（首日即刻见效 · 无需配置大模型 Key）

环境要求：**Node.js `>= 22.13.0`**（优先使用高性能 `better-sqlite3` 预编译二进制；若当前平台无预编译包则自动无缝回退至 Node 内置 `node:sqlite`，彻底告别 `node-gyp` 安装报错）。

```bash
# 1. 一键冷启动扫描代码目录（<10 秒完成，零 LLM 调用）：
#    - 扫描本地 Git 仓库、跨仓依赖拓扑与 FTS5 双索引（Porter + Trigram）
#    - 索引本机已有的 ~/.claude 与 ~/.codex 会话历史
#    - 自动挂载原生 MCP + <50ms 生命周期 Hooks 并启动 Web 工作台
npx navmark init ~/code

# 2. 查看本机验证防伪、检索命中率、压缩续接与双账本 Token 统计
npx navmark stats

# 3. 在终端查看当前项目的上下文简报、在途事项与命中经验规则
npx navmark context

# 4. 创建研发事项、探测可信测试命令、执行宿主防伪验证并交接进度
npx navmark item create --kind bug --title "修复并发刷新 Token 竞态问题" --project github.com/acme/api
npx navmark project commands probe github.com/acme/api --apply
npx navmark verify BUG-001
npx navmark handoff BUG-001 --progress "已隔离刷新互斥锁并通过单测证明" --next "补充边界集成测试"
```

### 原生插件一键安装（零 `node_modules` 预打包）

NavMark 提供预构建的自包含多宿主原生插件清单（零 `CLAUDE.md` / `GEMINI.md` / `AGENTS.md` 提示词污染，零 `PreToolUse` Hook）：

- **Claude Code**：`/plugin marketplace add mjnhmd/navmark` -> `/plugin install navmark@navmark-marketplace`
- **Gemini CLI**：`gemini extensions install https://github.com/mjnhmd/navmark`
- **Codex CLI**：通过 `.codex-plugin/plugin.json` 安装，或运行 `npx navmark connect --agents codex`
- **直接配置（全部 5 个宿主）**：`npx navmark connect --agents claude-code,codex,gemini-cli,cursor,windsurf`

---

## 可复现离线基准测试（Benchmarks）

以下全部数据均在无 API Key、零网络外发环境下通过 [`bench/run.mjs`](./bench/run.mjs) 本地实测获得（复现命令：`npm run build && node bench/run.mjs`，详见 [`bench/README.md`](./bench/README.md)）：

| 基准项 | 评测指标 | 实测结果（`better-sqlite3`，Node 22） |
| --- | --- | --- |
| **B1 · Hook 热路径延迟** | 6 类生命周期事件中位数（单事件最大中位数） | **41.0 ms**（最大 **42.1 ms**，严格 `<50ms`，零 SQLite） |
| **B2 · 多语言 FTS5 检索（24 题）** | Recall@5 · MRR（旧版 `unicode61+AND` vs NavMark `Porter+Trigram+RRF+Fuzzy`） | **20.8% / 0.208** -> **83.3% / 0.813**（Recall@5 提升 **4.0x**） |
| **B2 · 5 万分片高频词压测** | 高频词（`error` / `const` / `function` / `return`）中位数 / P95 | **54.0 ms** / **63.0 ms** |
| **B3 · 40 步调试会话压缩续接** | 原始工具负载 -> `<navmark_compaction_state>` 字节数（关键事实留存率） | **56,433 B -> 628 B**（压缩 **98.9%**，关键事实留存 **100%**） |
| **B4 · 防伪验证守卫** | 测试通过后修改 1 字节 -> `passed -> stale` 自动拦截率 | **5/5（100%）** 自动降级并记账 |

---

## Web Workbench 2.0 亮点

浏览器打开 **`http://127.0.0.1:4790`** 即可使用 **Web Workbench 2.0**：
- **CAD 产线总览（Pipeline Overview）**：五大支柱拓扑电路图（`信号总线 -> 认知分诊路由 -> 5 阶段产线主干与 Worktree 算力机架 -> 0ms 可撤销归档 -> Wiki 知识血缘`）与脉冲动画。
- **3D 星系图与 2D 架构地图（Atlas）**：WebGL 程序化行星星系视图与跨仓库依赖架构图。
- **在途工作台与右侧滑出抽屉（Workbench & Drawer）**：一分钟看懂简报、Schema 驱动外部信号来源卡、Worktree 代码 Diff 检视、干净改动一键提交 / 安全回滚、外部工单进展评论预览与同步。
- **自演进驾驶舱（Evolution Cockpit）**：物理隔离双 Token 账本（`navmark_brain != agent_runtime`，永不混加）、30 日演进记分卡、规则因果归因与 `0ms` 零弹窗一键撤销（自动沉淀负向反例）。
- **中英双语与亮/暗双主题 CAD 界面**：顶栏/系统页一键切换 `English` / `简体中文` 与冷银亮色 / 石墨暗色主题。

---

## 核心架构

```text
  Claude Code / Codex / Gemini CLI / Cursor / Windsurf
     │                                 │
     │ 1. <50ms 极速 Hook              │ 2. Stdio MCP (navmark mcp)
     ▼                                 ▼
 ~/.navmark/cache/projects/*.json   6 个严控 Token 预算的 MCP 工具（总 Schema <1,800 tokens）：
 ~/.navmark/spool/events/*.json      • navmark_context        • navmark_item_checkpoint
     │                               • navmark_drilldown      • navmark_verify_run
     │ 单写者协作式 Spool 归并器       • navmark_item_claim     • navmark_feedback
     ▼                                 │
 ┌─────────────────────────────────────┴─────────────────────────────────────┐
 │                     NavMark 本地内核 (~/.navmark/data)                    │
 │  • navmark.db (WAL, FTS5): 项目、事项、工作区指纹、防伪验证、知识主题、     │
 │    双层经验规则、会话交付物 (Harvest)、自动化审计步骤、信号收件箱          │
 │  • history.db (WAL, FTS5): 本机 Claude Code 与 Codex 历史会话全文索引      │
 │  • 双驱动 SQLite 适配层: better-sqlite3 优先 / node:sqlite 零编译自动回退  │
 └─────────────────┬───────────────────────────────────────┬─────────────────┘
                   │                                       │
                   ▼                                       ▼
   本地 Hono 服务 (127.0.0.1:4790)            故障隔离 NavMarkPlugin 插件 SDK
   + Web Workbench 2.0 (React 19 SPA)         • InboxSource (Webhook, GitHub Issues, ...)
                                              • IssueTracker (GitHub, Linear, Jira, ...)
                                              • AgentRuntime (claude-cli, codex-cli, ...)
                                              • Reranker / BriefExtractor / LifecyclePolicy
```

---

## CLI 命令速查

| 命令 | 说明 |
| --- | --- |
| `navmark init [dir]` | `<10s` 四步零大模型冷启动（支持 `--no-connect`、`--no-serve`、`--no-open`、`--locale en\|zh-CN`） |
| `navmark serve` | 启动本地 HTTP API 与 Web Workbench 2.0 服务（默认 `127.0.0.1:4790`） |
| `navmark mcp` | 启动 JSON-RPC 2.0 Stdio MCP 服务（同时兼容 NDJSON 与 `Content-Length` 帧协议） |
| `navmark connect` | 为 Claude Code、Codex、Gemini CLI、Cursor、Windsurf 配置原生 MCP 与 `<50ms` 生命周期 Hooks（`--agents`、`--git`、`--strict`、`--uninstall`、`--doctor`） |
| `navmark hook <Event>` | 面向 stdin JSON 执行 fail-open 生命周期 Hook 事件（供 Codex/Gemini 等宿主调用） |
| `navmark stats` | 输出本机防伪验证、FTS5 检索命中率、会话压缩续接、规则胜率与双 Token 账本统计（`--days`、`--project`、`--json`） |
| `navmark context [project]` | 输出精简项目上下文、在途事项、近期提交与窄线索经验规则 |
| `navmark resume [item-id]` | 输出跨会话续接简报与工作区代码漂移检测结果 |
| `navmark item <subcommand>` | 研发事项管理：`list`、`show`、`create`、`update`、`brief`、`copy` |
| `navmark verify <item-id>` | 以 `shell: false` 安全执行仓库可信验证命令并写入 `host_attested` 宿主证明 |
| `navmark handoff <item-id>` | 一键记录 `latestProgress`、`nextStep` 与当前工作区指纹 |
| `navmark project <subcommand>` | 项目与可信验证命令管理：`list`、`show`、`commands list\|probe\|set` |
| `navmark sync` | 增量同步本地 Git 仓库、文档切片、跨仓依赖与知识主题大纲 |
| `navmark history <subcommand>` | 本机 AI 历史会话检索：`search <fts-query>`、`list`、`show <session-id>`、`sync` |
| `navmark knowledge <subcommand>` | 项目知识库查询：`search <query>`、`topics`、`read <source-id>` |
| `navmark rule <subcommand>` | 经验规则管理：`list`、`add`、`retire <id>`（别名：`navmark exp`） |
| `navmark plugins <subcommand>` | 插件管理、脚手架与合规自检：`list`、`init <目录> [--slots ...] [--register]`、`check [目录]` |
| `navmark tracker <subcommand>` | 外部工单评论预览、同步与历史记录：`comment <item-id> [--dry-run]`、`history` |
| `navmark doctor` | 全量健康诊断：SQLite 驱动、Schema、极速缓存、外部污染红线巡检与自愈（`--repair`） |
| `navmark export` / `backup` | 导出 Markdown/JSON 快照或执行 SQLite 在线热备份 |
| `navmark migrate-from-ppm` | 从旧版 `~/.ppm` 只读无损迁移数据至 `~/.navmark`（支持 `--dry-run` 零写入预览） |

---

## 插件扩展机制（`NavMarkPlugin` SDK）

> **完整技术规范**：**[NavMark 插件开发规范 v1（简体中文）](./docs/PLUGIN_SPEC.zh-CN.md)** · **[Plugin Specification v1 (English)](./docs/PLUGIN_SPEC.md)**

NavMark 内核保持 100% 厂商中立，同时提供纯服务端 TypeScript / ESM 插件接口（`navmark/plugin-sdk`）。插件**无需编写或编译任何前端 React 组件**——外部群聊/工单上下文、图片代理与关键信息字段均通过 Schema 驱动插槽（`ExternalOriginThread`、`SchemaKeyFact`、`TrackerCommentPreview`）在 Web 工作台自动渲染。

可通过 CLI 一键生成免编译 ESM 插件脚手架并执行独立合规自检（也可直接在 Web 工作台 `/system` 页面点击 **「✨ 复制 AI 插件开发指令」** 让本地 AI Agent 自动编写并挂载）：

```bash
navmark plugins init ~/navmark-plugins/acme-linear --slots brief,inbox,tracker
node ~/navmark-plugins/acme-linear/test.mjs
navmark plugins check ~/navmark-plugins/acme-linear
```

所有插件钩子均在 SQLite 核心写事务**外部**通过 `withPluginBoundary`（带独立 `AbortController` 超时熔断）隔离运行：外部系统超时或报错只会记录一条 `automation_step(status='warning')` 审计步骤，绝不阻塞或回滚本地台账。

---

## 安全与隐私边界

- **默认严格绑定本地回环**：`navmark serve` 默认仅绑定 `127.0.0.1:4790`，并对所有写接口实施 `Origin` / `Sec-Fetch-Site` CSRF 与 DNS Rebinding 防护；绑定非回环地址时强制要求 `NAVMARK_TOKEN`。
- **零 Shell 注入可信验证**：`navmark verify` 与 `navmark_verify_run` 仅通过 `execFile`（`shell: false`）执行项目白名单 `TrustedCommandSpec`，杜绝任意命令注入或伪造 `host_attested` 证明。
- **双通道敏感凭据脱敏**：Pass-1 在 Hook 落盘至 `~/.navmark/spool/` 之前即剥离私钥、Bearer/API Token、AWS/GitHub 密钥与高熵机密；Pass-2 在外发模型请求与工单评论前二次清洗。
- **零仓库入侵**：所有运行态文件均位于 `NAVMARK_HOME`（默认 `~/.navmark`），除非显式执行 `navmark connect --git`，否则绝不修改被管代码仓库中的任何文件。

### 可验证的网络外发白名单声明（CI AST 静态强制守护）

NavMark 测试套件（[`tests/security/privacyNetworkGuard.test.ts`](./tests/security/privacyNetworkGuard.test.ts)）会在 CI 中将 `src/` 下全部 `.ts` 源码解析为 AST，并对以下 5 个网络相关模块执行**双向精确匹配**——任何未经登记的 `fetch`、`http`、`net` 或 `curl`/`git fetch` 调用都会直接阻断 CI：

| 源码文件 | 用途 | 默认状态 |
| --- | --- | --- |
| `src/server/serve.ts` | 本地 Hono HTTP 服务（`@hono/node-server`），默认仅绑定 `127.0.0.1:4790` | 仅本地回环 |
| `src/cli/commands/init.ts` | `navmark init` 启动阶段探测本地 `http://127.0.0.1:4790/api/health` 就绪状态 | 仅本地回环 |
| `src/domain/aiProvider.ts` | 调用用户主动配置的 OpenAI 兼容 Brain AI 接口 | 默认关闭（`ai.mode = "disabled"`） |
| `src/indexer/summarize.ts` | 调用用户主动配置的 LLM 接口生成可选文档摘要 | 默认关闭（`ai.mode = "disabled"`） |
| `src/plugins/builtins/githubIssuesAdapter.ts` | 可选 GitHub Issues/PRs 工单同步与轮询适配器（访问 `api.github.com`） | 默认不启用；注：若配置了 `poll_repos` 或 `NAVMARK_GITHUB_REPOS` 且未提供 Token，将匿名轮询公开 `api.github.com` 接口 |

---

## 开源协议与素材致谢

- **源代码**：基于 **[Apache License 2.0](./LICENSE)** 开源发布。
- **3D 行星表面纹理（`web/public/planets/*.jpg`）**：源自 [Solar System Scope Textures](https://www.solarsystemscope.com/textures/)，遵循 **[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)** 许可协议，完整署名详见 [`NOTICE`](./NOTICE)、[`web/public/planets/NOTICE.txt`](./web/public/planets/NOTICE.txt) 及 Web 工作台「系统与插件」页面。
