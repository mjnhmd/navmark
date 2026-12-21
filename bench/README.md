# NavMark Reproducible Benchmarks

All benchmarks in `bench/run.mjs` run **100% locally and offline** with **zero API keys** and **zero network requests**, inside an isolated temporary workspace.

## How to Reproduce

```bash
# 1. Build dist/ and pre-built plugin bundles
npm run build

# 2. Run benchmark on default SQLite driver (better-sqlite3 when available)
node bench/run.mjs

# 3. Run benchmark on Node's built-in node:sqlite driver
NAVMARK_SQLITE_DRIVER=node node bench/run.mjs

# 4. Machine-readable JSON output
node bench/run.mjs --json
```

## What Is Measured

| Suite | What It Tests | Acceptance Bar |
| --- | --- | --- |
| **B1 · Hook Hot-Path Latency** | Spawns `dist/hook-entry.mjs` 5x across 6 lifecycle events (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `PreCompact`, `SessionStart(compact)`, post-compact Recall) | Zero SQLite/Hono imports; `<50ms` median on warm OS cache |
| **B2 · Multilingual FTS5 Retrieval + 50k Stress** | 24-query ground-truth corpus (`bench/fixtures/fts-eval.json`) covering English stemming, short/symbol tokens (`C#`, `C++`, `R`, `42`, `如何`), `camelCase`/`snake_case`, error codes (`ERR_CONN_RESET`, `TS2322`, `SQLITE_DQS`), paths, CJK, and 1-edit typos — comparing Legacy `unicode61 + AND` vs NavMark `Porter + Trigram + RRF + Fuzzy` — plus a 50,000-chunk high-frequency term latency test | Significant Recall@5 & MRR uplift over legacy `unicode61`, and sub-100ms stress queries |
| **B3 · 40-Step Session Compaction Continuity** | Feeds a 40-step debugging session (~48 KB raw payloads, bound `BUG-104`, parallel edits, cross-cwd `cd backend && npm test` failure + `cd frontend && npm test` pass) through `PreCompact` and Turn-boundary Recall | Bounded `<= 2,048 B` snapshot, `>95%` payload reduction, `100%` critical fact retention |
| **B4 · Anti-Hallucination Verification Guard** | Records `host_attested` passing verification bound to cryptographic `codeFingerprint`, edits 1 byte in the workspace, and verifies automatic `passed -> stale` downgrade + `metric_event(kind='stale_intercept')` recording | `100%` (`5/5`) interception rate |
