# NavMark (`navmark`)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13.0-brightgreen.svg)](https://nodejs.org)

**[English](./README.md) | [简体中文](./README.zh-CN.md)**

**NavMark** is a **local-first multi-repository engineering memory, anti-hallucination verification ledger, and session handoff plane** for AI coding agents (**Claude Code**, **Codex CLI**, **Gemini CLI**, **Cursor**, **Windsurf**).

Instead of bloating `CLAUDE.md` or `AGENTS.md` with static prose that drifts out of date within days, NavMark pairs **`<50ms` passive lifecycle hooks** (with zero-SQLite PreCompact/Recall continuity) and a **6-tool token-budgeted stdio MCP server** with a local SQLite FTS5 dual-index ledger and **Web Workbench 2.0** (`http://127.0.0.1:4790`). NavMark uses **zero `PreToolUse` hooks** and coexists cleanly with `context-mode`.

![NavMark 3D Solar System Multi-Repo Atlas (Dark CAD)](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/solar-atlas-dark.png)

---

## Interface Showcase (Web Workbench 2.0)

*All screenshots below are captured from a synthetic `acme-cloud/*` demo workspace with both Light CAD and Dark CAD engineering themes.*

### 1. CAD 5-Pillar Pipeline Overview (Dark CAD)
Live topology circuit connecting inbound signals, cognitive triage, the 5-stage delivery spine, agent worktree rack, narrow-cue rule feedback bus, and verified Wiki lineage:

![NavMark CAD 5-Pillar Pipeline Overview](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/pipeline-overview-dark.png)

### 2. Multi-Repo 5-Stage Workbench & Dual Token Ledger (Light CAD)
Track requirements and bugs across `Developing → Pending Test → Testing → Pending Release → Released` with orthogonal `Blocked` states, physically separated `Brain` vs `Agent` token ledgers, and one-click drawer inspection:

![NavMark 5-Stage Workbench Board](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/workbench-drawer-light.png)

### 3. 10-Second AI Autopilot & Universal MCP Settings Center (Light CAD)
Skip manual config forms — copy one host-adaptive setup prompt for Claude Code, Codex, Cursor, Windsurf, or any MCP client, or toggle connectors and `0600` managed API keys in one click:

![NavMark System & AI Autopilot Control Center](https://raw.githubusercontent.com/mjnhmd/navmark/main/docs/screenshots/settings-autopilot-light.png)

---

## Why NavMark?

| Challenge with Today's AI Coding Workflows | How NavMark Solves It |
| --- | --- |
| **Static `CLAUDE.md` / `memory-bank` files rot** and burn tokens on every prompt regardless of relevance. | **Zero-Prompt Architecture + Two-Tier Narrow-Cue Rules**: `navmark connect` writes **0 lines** into your repository's `CLAUDE.md` / `AGENTS.md`. Only `<= 3` narrow-cue Tier-A guardrails (`<= 450` chars) inject when files/cues match; Tier-B rules load on demand with causal `helped` / `hurt` attribution and automatic retirement tombstones. |
| **Agents claim "tests pass" without running them**, or edit files *after* running tests and ship broken code. | **Cryptographic `codeFingerprint` Verification Ledger**: Verifications are graded as `host_attested`, `hook_attested`, `human`, or `unattested`, bound to `(HEAD, stagedTree, unstagedContentHash)`. Any subsequent file edit automatically downgrades `passed` checks to `stale` (`superseded_by_edit`). |
| **Multi-repo context evaporates between sessions** and across tools (Claude Code morning -> Codex afternoon). | **Day-1 Cold-Start Indexing**: Indexes local Git topologies, 6-ecosystem cross-repo dependency graphs (`npm`, `Go`, `Cargo`, `Python`, `Maven/Gradle`, `git submodules`), Markdown architecture outlines, and existing `~/.claude` & `~/.codex` transcripts via SQLite FTS5. |
| **Cloud memory SaaS leaks source code** or breaks offline. | **100% Local-First & Zero-LLM Capable**: Runs entirely on `127.0.0.1:4790` under `~/.navmark`. Every core feature works offline with deterministic synthesis (`ai.mode = "disabled"`), with optional OpenAI-compatible LLM acceleration and two-pass credential scrubbing. |

---

## Try It in 30 Seconds (Zero API Key Required)

Requires **Node.js `>= 22.13.0`** (uses fast native `better-sqlite3` when prebuilds are available, and seamlessly falls back to Node's built-in `node:sqlite` with zero `node-gyp` compiler failures on macOS, Linux, and Windows).

```bash
# 1. Cold-start scan your code directory (<10s, zero LLM calls required):
#    - Indexes local Git repos, cross-repo dependency edges & FTS5 dual index (Porter + Trigram)
#    - Indexes recent ~/.claude & ~/.codex session transcripts
#    - Wires native MCP + <50ms lifecycle hooks & launches Web Workbench 2.0
npx navmark init ~/code

# 2. Inspect local verification guard, search hit-rate, compaction & token stats
npx navmark stats

# 3. Query project context, active items, and narrow-cue rules from your terminal
npx navmark context

# 4. Create an item, probe trusted repo commands, run host_attested verification & hand off
npx navmark item create --kind bug --title "Fix stale token refresh race" --project github.com/acme/api
npx navmark project commands probe github.com/acme/api --apply
npx navmark verify BUG-001
npx navmark handoff BUG-001 --progress "Isolated refresh mutex; unit suite attested" --next "Add integration test"
```

### Native Plugin Installation (Zero `node_modules` Required)

NavMark ships pre-built, self-contained native plugin manifests (zero `CLAUDE.md` / `GEMINI.md` / `AGENTS.md` prompt injection, zero `PreToolUse` hooks):

- **Claude Code**: `/plugin marketplace add mjnhmd/navmark` -> `/plugin install navmark@navmark-marketplace`
- **Gemini CLI**: `gemini extensions install https://github.com/mjnhmd/navmark`
- **Codex CLI**: Install from `.codex-plugin/plugin.json` or run `npx navmark connect --agents codex`
- **Direct config (all 5 hosts)**: `npx navmark connect --agents claude-code,codex,gemini-cli,cursor,windsurf`

---

## Reproducible Offline Benchmarks

All metrics below are measured locally with zero API keys and zero network calls via [`bench/run.mjs`](./bench/run.mjs) (`npm run build && node bench/run.mjs`; see [`bench/README.md`](./bench/README.md)):

| Benchmark | Metric | Measured Result (`better-sqlite3`, Node 22) |
| --- | --- | --- |
| **B1 · Hook Hot-Path** | 6 lifecycle events median (max event median) | **41.0 ms** (max **42.1 ms**, strictly `<50ms`, zero SQLite) |
| **B2 · Multilingual FTS5 (24 queries)** | Recall@5 · MRR (Legacy `unicode61+AND` vs NavMark `Porter+Trigram+RRF+Fuzzy`) | **20.8% / 0.208** -> **83.3% / 0.813** (`4.0x` Recall@5 uplift) |
| **B2 · 50k-Chunk Stress Test** | High-frequency terms (`error`, `const`, `function`, `return`) median / P95 | **54.0 ms** / **63.0 ms** |
| **B3 · 40-Step Session Compaction** | Raw tool transcript -> `<navmark_compaction_state>` bytes (fact retention) | **56,433 B -> 628 B** (**98.9%** reduction, **100%** critical facts retained) |
| **B4 · Anti-Hallucination Guard** | Post-pass 1-byte workspace edit -> `passed -> stale` interception | **5/5 (100%)** stale interceptions recorded |

---

## Web Workbench 2.0 Highlights

Open **`http://127.0.0.1:4790`** to explore **Web Workbench 2.0**:
- **CAD Pipeline Overview**: 5-pillar interactive topology circuit (`Signal Bus -> Cognitive Triage -> 5-Stage Spine & Worktree Rack -> 0ms Undo Archive -> Wiki Asset Lineage`).
- **3D Solar System & 2D Architecture Atlas**: Procedural WebGL planet map and cross-repository dependency graph.
- **Workbench & Right-Sliding Drawer**: 1-minute plain-language briefs, schema-driven external signal origins, worktree diff viewer, clean delta commit / safe rollback, and external issue tracker comment preview/sync.
- **Self-Evolution Cockpit**: Physically separated dual token ledgers (`navmark_brain != agent_runtime`), 30-day precision scorecard, causal rule attribution, and `0ms` zero-modal undo with negative-sample learning.
- **Bilingual & Dual-Theme CAD UI**: Instant `English` / `简体中文` switching and Light Silver / Dark Graphite CAD themes.

---

## Architecture Overview

```text
  Claude Code / Codex / Gemini CLI / Cursor / Windsurf
     │                                 │
     │ 1. <50ms Hook (dist/hook-entry) │ 2. Stdio MCP (navmark mcp)
     ▼                                 ▼
 ~/.navmark/cache/projects/*.json   6 Token-Budgeted Tools (<1,800 tokens total):
 ~/.navmark/spool/events/*.json      • navmark_context        • navmark_item_checkpoint
     │                               • navmark_drilldown      • navmark_verify_run
     │ Cooperative Single-Drainer    • navmark_item_claim     • navmark_feedback
     ▼                                 │
 ┌─────────────────────────────────────┴─────────────────────────────────────┐
 │                     NavMark Core (~/.navmark/data)                        │
 │  • navmark.db (WAL, FTS5): Projects, Items, Runmarks, Verifications,      │
 │    Topics, Narrow-Cue Rules, Session Harvests, Automation Audit, Inbox    │
 │  • history.db (WAL, FTS5): Local Claude Code & Codex Transcripts          │
 │  • Dual-Driver SQLite Adapter: better-sqlite3 primary / node:sqlite auto  │
 └─────────────────┬───────────────────────────────────────┬─────────────────┘
                   │                                       │
                   ▼                                       ▼
   Local Hono Server (127.0.0.1:4790)         Fault-Isolated NavMarkPlugin SDK
   + Web Workbench 2.0 (React 19 SPA)         • InboxSource (Webhook, GitHub Issues, ...)
                                              • IssueTracker (GitHub, Linear, Jira, ...)
                                              • AgentRuntime (claude-cli, codex-cli, ...)
                                              • Reranker / BriefExtractor / LifecyclePolicy
```

---

## CLI Reference

| Command | Description |
| --- | --- |
| `navmark init [dir]` | `<10s` 4-step Zero-LLM cold-start (`--no-connect`, `--no-serve`, `--no-open`, `--locale en\|zh-CN`) |
| `navmark serve` | Run the local HTTP API & Web Workbench 2.0 server on `127.0.0.1:4790` (`--port`, `--host`) |
| `navmark mcp` | Start the JSON-RPC 2.0 stdio MCP server (NDJSON & `Content-Length` framing) |
| `navmark connect` | Configure native MCP + `<50ms` lifecycle hooks for Claude Code, Codex, Gemini CLI, Cursor, Windsurf (`--agents`, `--git`, `--strict`, `--uninstall`, `--doctor`) |
| `navmark hook <Event>` | Run a fail-open lifecycle hook event against stdin JSON (used by Codex/Gemini/direct hook setups) |
| `navmark stats` | Print local verification guard, FTS5 search hit-rate, compaction continuity, rule win-rate & dual token ledger stats (`--days`, `--project`, `--json`) |
| `navmark context [project]` | Assemble compact project brief, active items, recent commits, and matched rules |
| `navmark resume [item-id]` | Output structured session handoff summary + staleness check for resuming work |
| `navmark item <subcommand>` | `list`, `show`, `create`, `update`, `brief`, `copy` |
| `navmark verify <item-id>` | Execute trusted repo `test`/`typecheck`/`lint`/`build` commands (`shell: false`) -> `host_attested` |
| `navmark handoff <item-id>` | Checkpoint `latestProgress`, `nextStep`, and workspace runmark in one command |
| `navmark project <subcommand>` | `list`, `show`, `commands list\|probe\|set` |
| `navmark sync` | Incremental Git, documentation, cross-repo dependency, and topic outline sync |
| `navmark history <subcommand>` | `search <fts-query>`, `list`, `show <session-id>`, `sync` |
| `navmark knowledge <subcommand>` | `search <query>`, `topics`, `read <source-id>` |
| `navmark rule <subcommand>` | `list`, `add`, `retire <id>` ( alias: `navmark exp` ) |
| `navmark plugins <subcommand>` | `list`, `init <dir> [--slots ...] [--register]`, `check [dir]` (standalone or configured plugin conformance) |
| `navmark tracker <subcommand>` | `comment <item-id> [--dry-run]`, `history [item-id]` |
| `navmark doctor` | Full health check: SQLite driver, schema, fast caches, agent surface redlines, self-heal (`--repair`) |
| `navmark export` / `backup` | Export ledger to Markdown/JSON (`--format md\|json`) or online SQLite backup |
| `navmark migrate-from-ppm` | Read-only lossless migration from legacy `~/.ppm` databases (`--dry-run` preview supported) |

---

## Extending NavMark (`NavMarkPlugin` SDK)

> **Full Specification**: **[Plugin Specification v1 (English)](./docs/PLUGIN_SPEC.md)** · **[NavMark 插件开发规范 v1 (简体中文)](./docs/PLUGIN_SPEC.zh-CN.md)**

NavMark's OSS core stays 100% vendor-neutral while exposing a typed server-side plugin SDK (`navmark/plugin-sdk`). Plugins require **zero custom frontend React builds** — external chat threads, screenshots, ticket links, and key facts render automatically through schema-driven Web Workbench slots (`ExternalOriginThread`, `SchemaKeyFact`, `TrackerCommentPreview`).

Scaffold and validate a zero-build ESM plugin in seconds (or click **"✨ Copy AI Plugin Builder Prompt"** in Web Workbench `/system`):

```bash
navmark plugins init ~/navmark-plugins/acme-linear --slots brief,inbox,tracker
node ~/navmark-plugins/acme-linear/test.mjs
navmark plugins check ~/navmark-plugins/acme-linear
```

```ts
import { defineNavMarkPlugin } from 'navmark/plugin-sdk';

export default defineNavMarkPlugin((options) => ({
  id: 'acme-linear-slack',
  version: '0.1.0',
  displayName: { en: 'Acme Linear & Slack', 'zh-CN': 'Acme Linear 与 Slack' },
  inboxSources: [
    {
      id: 'slack-triage',
      label: 'Slack Bug Triage',
      async handleWebhook(ctx, req) {
        // Normalize inbound webhook payload into InboxEventRecord items
        return { events: [] };
      },
      async onEventDispatched(ctx, { event, sessionId, origin }) {
        // Post-commit acknowledgement side-effect (isolated with AbortSignal timeout)
      },
    },
  ],
  issueTrackers: [
    {
      id: 'linear',
      label: 'Linear',
      extractKeys: (texts) =>
        texts.flatMap((t) => [...t.matchAll(/\b(ACME-\d+)\b/g)].map((m) => m[1]!)),
      resolveLinks: (item) =>
        item.trackerKey
          ? [
              {
                trackerId: 'linear',
                label: 'Linear',
                key: item.trackerKey,
                url: `https://linear.app/acme/issue/${item.trackerKey}`,
              },
            ]
          : [],
    },
  ],
}));
```

Register plugins in `~/.navmark/config.json`:

```json
{
  "plugins": [
    {
      "package": "navmark-plugin-linear",
      "options": { "teamKey": "ACME" }
    }
  ]
}
```

Every plugin hook executes **outside** core SQLite write transactions inside `withPluginBoundary` with per-hook `AbortController` timeouts — a slow or failing external integration degrades gracefully to an `automation_step(status='warning')` audit entry and never corrupts or blocks local ledger writes.

---

## Security & Local-First Privacy

- **Loopback-Only by Default**: `navmark serve` binds strictly to `127.0.0.1:4790` with `Origin` / `Sec-Fetch-Site` DNS-rebinding & CSRF protection on mutating routes. Non-loopback binding requires an explicit `NAVMARK_TOKEN` (`~/.navmark/auth.token`).
- **Zero-Shell Trusted Command Execution**: `navmark verify` and `navmark_verify_run` execute configured `TrustedCommandSpec` arrays via `execFile` (`shell: false`) — shell metacharacters or arbitrary agent command strings cannot mint `host_attested` proofs.
- **Two-Pass Credential Redaction**: Pass-1 strips PEM keys, Bearer/API tokens, AWS keys, GitHub PATs, and high-entropy secrets inside `hook-entry` *before* bytes hit `~/.navmark/spool/`; Pass-2 scrubs outbound prompts and external tracker comment previews.
- **Isolated Home & Zero Repo Pollution**: All state lives in `NAVMARK_HOME` (`~/.navmark` by default). NavMark never writes files inside your tracked Git repositories unless you explicitly opt into chained Git hooks (`navmark connect --git`).

### Verifiable Outbound Network Disclosure (AST-Enforced)

NavMark's CI test suite ([`tests/security/privacyNetworkGuard.test.ts`](./tests/security/privacyNetworkGuard.test.ts)) parses every `.ts` source file under `src/` into an AST and asserts **exact bidirectional equality** against the 5 network-capable files below — any unreviewed `fetch`, `http`, `net`, or `curl`/`git fetch` call fails CI:

| Source File | Purpose | Default Status |
| --- | --- | --- |
| `src/server/serve.ts` | Local Hono HTTP server (`@hono/node-server`) bound strictly to `127.0.0.1:4790` | Local loopback only |
| `src/cli/commands/init.ts` | Loopback `http://127.0.0.1:4790/api/health` readiness check during `navmark init` | Local loopback only |
| `src/domain/aiProvider.ts` | Calls user-configured OpenAI-compatible Brain AI endpoint | Disabled by default (`ai.mode = "disabled"`) |
| `src/indexer/summarize.ts` | Calls user-configured LLM endpoint for optional doc digest synthesis | Disabled by default (`ai.mode = "disabled"`) |
| `src/plugins/builtins/githubIssuesAdapter.ts` | Optional GitHub Issues/PRs tracker & polling adapter against `api.github.com` | Opt-in only; note: if `poll_repos` or `NAVMARK_GITHUB_REPOS` is configured without a token, it polls public `api.github.com` endpoints anonymously |

---

## Migrating from Legacy `ppm`

If you have an existing `~/.ppm` installation, preview and run a read-only migration into `~/.navmark` without touching or stopping your running `ppm` instance:

```bash
# Preview migration counts and foreign-key checks (0 bytes written)
navmark migrate-from-ppm --dry-run

# Perform lossless read-only migration into ~/.navmark
navmark migrate-from-ppm
```

---

## License & Asset Credits

- **Source Code**: Licensed under the **[Apache License 2.0](./LICENSE)**.
- **3D Planet Surface Textures (`web/public/planets/*.jpg`)**: Derived from [Solar System Scope Textures](https://www.solarsystemscope.com/textures/), licensed under **[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)**. Full attribution is included in [`NOTICE`](./NOTICE), [`web/public/planets/NOTICE.txt`](./web/public/planets/NOTICE.txt), and the Web Workbench System page.
