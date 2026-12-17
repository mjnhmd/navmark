# Contributing to NavMark

Thank you for contributing to **NavMark** (`navmark`)! This guide covers our architecture boundaries, dual-driver SQLite invariants, test isolation rules, and verification workflow.

---

## Development Prerequisites

- **Node.js `>= 22.13.0`** (required for built-in `node:sqlite` fallback testing alongside `better-sqlite3`).
- **Git `>= 2.30`** (used by indexer, worktree isolation, and workspace runmark fingerprinting tests).

```bash
npm install
npm run build
```

---

## Architecture & Module Boundaries

| Directory | Responsibility & Constraints |
| --- | --- |
| `src/shared/**` | Browser-safe shared types (`types.ts`), `NavMarkPlugin` SDK contracts (`pluginSdk.ts`), two-pass credential redactor (`redactor.ts`), and zero-dependency compile-time bilingual dictionaries (`i18n/en.ts`, `i18n/zh-CN.ts`). **Must never import `node:*` modules** so `web/` can typecheck against `src/shared/**` cleanly. |
| `src/db/**` | Dual-driver SQLite abstraction (`better-sqlite3` primary + `node:sqlite` automatic fallback), clean `SCHEMA_VERSION = 1` DDL (`schema.ts`), and `plugin_kv` helpers. |
| `src/domain/**` | Core deterministic ledger logic: items, projects, `codeFingerprint` verification ledger, knowledge topics, narrow-cue experience rules, causal attribution, session harvests, 0ms undo, and `migrateFromPpm`. **Zero vendor-specific business logic.** |
| `src/indexer/**` & `src/history/**` | Local Git repository scanner, 6-ecosystem cross-repo dependency parser, Markdown chunker, and local AI coding transcript FTS5 indexers (`~/.claude`, `~/.codex`). |
| `src/hooks/**` | Standalone `<50ms` lifecycle hook bundle (`dist/hook-entry.mjs`, zero SQLite dependency), cooperative `drain.lock` spool consumer, and `NAVMARK_AGENT_HOME`-isolated agent connector. |
| `src/mcp/**` | Zero-dependency JSON-RPC 2.0 stdio MCP server (`NDJSON` + `Content-Length`), 6 token-budgeted tools (`< 1,800` tokens total schema), 4 `navmark://` resources, and dormant-until-activity windowing. |
| `src/runtime/**` | Host-driven agent execution state machine, `GIT_CONFIG_COUNT` read-only git hooks guard (0 writes inside `<repo>/.git/`), quota-bounded worktree manager, and headless CLI adapters. |
| `src/plugins/**` | `PluginRegistry`, `withPluginBoundary` (`AbortController` timeouts), `PluginContext`, built-in OSS adapters (`webhook`, `github-issues`, `github`), and 3rd-party plugin scaffolder/checker (`scaffolder.ts`). See [`docs/PLUGIN_SPEC.md`](./docs/PLUGIN_SPEC.md) / [`docs/PLUGIN_SPEC.zh-CN.md`](./docs/PLUGIN_SPEC.zh-CN.md). |
| `src/server/**` & `src/cli/**` | Hono loopback server (`127.0.0.1:4790`) and `navmark` CLI commands. |
| `web/**` | React 19 + Vite + Three.js Web Workbench 2.0 SPA (bilingual `en` / `zh-CN`, Light/Dark CAD themes). |

---

## Critical Engineering Invariants

### 1. Dual-Driver SQLite Compatibility (`SQLITE_DQS=0`)
Node's built-in `node:sqlite` compiles SQLite with **`SQLITE_DQS=0`** (double-quoted string literals in SQL are syntax errors!).
- **Always use single quotes `'...'`** for SQL string literals (`WHERE status = 'developing'`), never double quotes (`WHERE status = "developing"`).
- Every PR **must pass both test suites**:
  ```bash
  npm test                  # Primary driver: better-sqlite3
  npm run test:node-sqlite  # Fallback driver: node:sqlite (NAVMARK_SQLITE_DRIVER=node)
  ```

### 2. Strict Test Isolation (`NAVMARK_HOME` & `NAVMARK_AGENT_HOME`)
Tests must **never** read from or write to the developer's real `~/.navmark`, `~/.claude`, `~/.codex`, `~/.cursor`, or `~/.codeium` directories, and must **never** bind fixed ports like `4790`:
- Always create temporary directories via `mkdtempSync(join(tmpdir(), 'navmark-test-'))` and set `process.env.NAVMARK_HOME` + `process.env.NAVMARK_AGENT_HOME` in `beforeEach` / `afterEach` (and remove temp directories on cleanup).
- Test HTTP endpoints using Hono's in-process `app.request(...)` or ephemeral port `0` (`127.0.0.1:0`), closing any server in `finally`.

### 3. Plugin Fault Isolation
- Never invoke an external `NavMarkPlugin` adapter inside an active SQLite `withTx(...)` transaction.
- Always wrap plugin calls with `withPluginBoundary` and an explicit timeout + fallback value so slow or failing third-party adapters never block core ledger mutations.
- Keep [`docs/PLUGIN_SPEC.md`](./docs/PLUGIN_SPEC.md) and [`docs/PLUGIN_SPEC.zh-CN.md`](./docs/PLUGIN_SPEC.zh-CN.md) 1:1 synchronized with `src/shared/pluginSdk.ts` and `src/plugins/boundary.ts`.

### 4. Bilingual i18n Key Parity
- `src/shared/i18n/zh-CN.ts` is typed as `TranslationDict` (`Record<keyof typeof en, string>`). Whenever you add a key to `src/shared/i18n/en.ts`, add its Simplified Chinese counterpart to `src/shared/i18n/zh-CN.ts` so `npm run typecheck` passes with zero errors.

### 5. `<50ms` Hook Cold-Start Budget
- `dist/hook-entry.mjs` (built via `node scripts/build-hook.mjs`) must remain a tiny standalone bundle with **zero SQLite imports**. Verify cold-start subprocess latency stays `< 50ms` whenever modifying `src/hooks/hookEntry.ts` or `src/hooks/gitFast.ts`.

---

## Pre-PR Verification Checklist

Run the full verification suite locally before opening a pull request:

```bash
# 1. Typecheck backend, tests, and Web Workbench 2.0
npm run typecheck
npx tsc -p web/tsconfig.json --noEmit

# 2. Build standalone hook bundle, backend dist/, and Web Workbench web/dist/
npm run build

# 3. Run unit & integration tests on BOTH SQLite drivers
npm test
npm run test:node-sqlite
```

---

## License

By contributing to NavMark, you agree that your contributions will be licensed under the **[Apache License 2.0](./LICENSE)**.
