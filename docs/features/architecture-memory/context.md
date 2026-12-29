# Feature Context: Architecture Memory & Evolution (P0)

## 1. User Goal
Enable NavMark to automatically extract, remember, verify, and hand off repository architecture boundaries and per-item architectural contracts across multi-agent sessions—preventing silent architectural drift without adding configuration bloat or heavy native runtime dependencies.

## 2. Requirements & Acceptance Criteria (v1.1 Converged Plan)
- **Zero-Dependency Lexical Scanner (`src/indexer/archScan.ts`)**:
  - Pure TypeScript single-pass polyglot module & dependency scanner (`ARCH_ANALYZER_VERSION = 'arch-lex-v3'`, zero native AST binaries) covering:
    1. **TS / JS / ArkTS / Vue SFC** (`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs/.ets/.vue`, `@/` `src` alias, workspace `package.json` `"name"` imports).
    2. **Android / Gradle + Maven + Kotlin / Java** (`settings.gradle[.kts]`, `build.gradle[.kts]` `project(':...')`, `pom.xml`, `.kt` / `.java` `package` & `import` cross-module and single-module subpackage resolution).
    3. **Flutter / Dart** (`pubspec.yaml` `name:` & local `path:` dependencies, `.dart` `import`/`export`/`part` `package:<pkg>/...` & relative directives, merging `<dartRoot>/(android|ios|macos|windows|linux)` host wrappers into their owning Flutter package).
  - Unifies main lexical scanning with nested `` `...${...}...` `` template expressions (accurately handling `/regex/` literals, comments, strings, and nested templates inside `${...}`), decodes `\xHH` / `\uHHHH` / `\u{...}` string escapes (failing closed into `coverageGaps` on malformed escapes), and preserves exact 1-based line numbers.
  - Enforces `workspaceRunmark` safety invariants: `lstatSync` rejects symlinks, skips files `> 5 MB` into `coverageGaps`, uses zero-syscall `Dirent` rejection on non-code binary/asset files, content-hashes scanned trees (`probeWorkspaceArchTree`) including gitignored generated source files, and stays completely out of `< 50 ms` `dist/hook-entry.mjs`.
- **Schema v7 & Single Source of Truth (`src/db/schema.ts`, `src/db/index.ts`)**:
  - Upgraded `SCHEMA_VERSION = 7` (`SQLITE_DQS=0` single-quoted SQL, backwards-compatible with minimal v6 test fixtures across both `better-sqlite3` and `node:sqlite`).
  - Added optional `check_spec_json TEXT` to `rule` so narrow-cue rules upgrade in-place into deterministic hard guardrails (`PATCH /api/rules/:id/check-spec`).
  - Added `arch_snapshot` (cached by `(project_id, code_fingerprint, analyzer_version)` with `${codeFp}@${treeDigest}` key and incremental per-file SHA-256 reuse) and `item_arch_contract` (`mode IN ('observe','enforce')`, `revision`, `base_branch`, `base_commit_sha`, `clauses_json`, `waivers_json`, `rejected_notes_json`).
- **4-State Evaluation & Fail-Closed Proofs (`src/domain/architecture.ts`)**:
  - 4 deterministic outcomes per active guardrail/clause: `pass | fail | pending_decision | waived`, paired with `fresh | stale`.
  - Baseline diffing against `baseCommitSha` / `merge-base` isolates pre-existing `baseline_debt` from new regressions without ever falling back to `HEAD` on unresolvable base refs (unresolvable base refs or missing local Git checkouts fail closed in `enforce` mode while remaining non-blocking in `observe` mode).
  - 6 deterministic assertion kinds: `forbid_builtin_modules`, `forbid_module_edge`, `require_module_edge`, `remove_module_edge` (with fail-closed `coverageGaps` enforcement on protected modules/globs), `require_readonly_capability` (unified `readonly_adapter:<file>` key across Web UI waivers and runtime pre-dispatch checks), and `command_with_test_anchor` (attested `TrustedCommandSpec` pass at current `codeFingerprint` + anti-`.skip` reward-hack detection).
- **Multi-Agent Low-Budget Handoff (`plainBrief.ts`, `runContext.ts`, `mcp/tools.ts`)**:
  - Kept MCP strictly at 6 tools under `< 7,000` serialized schema chars (`< 1,750` tokens).
  - Resolved active item in `navmark_context` when `itemId` is omitted via `activeWin.itemId` -> unique open item bound to current non-main branch.
  - Whitelisted compact `archGate` inside `truncatePayloadToBudget` `fallback` (`maxChars = 4000`), materialized read-only `ARCHITECTURE.md` inside `buildRunContext` (covered by credential tripwire), aligned `computeInputsFingerprint` across `runContext.ts` and `workflow.ts`, and added `navmark_drilldown({ ref: "arch:<itemId>" | "arch:project:<projectKey>" })`.
- **4-Point Gate Closure**:
  1. Pre-dispatch synchronous check (`runAgentPipeline` entry) rejects `enforce` runs with unwaived `pending_decision` (`409 architecture_pending_decision` + `L2` Outbox `decision_fork`).
  2. Post-review / pre-Stage 5 gate in `pipelineRunner.ts` (compatible with `managesOwnWorktree` external worktree rebasing): skips auto-commit when `enforce` gate cannot release, settles session with `status = 'architecture_blocked'` & `archive_blocked = 1`, and emits `L2` Outbox `decision_fork`.
  3. Manual session commit gate in `commitCleanSessionChanges` (`POST /api/sessions/:id/commit`): blocks bypass with `409 architecture_violation` until fixed or explicitly `waived`, then transitions `architecture_blocked` session to `completed`.
  4. Multi-project lifecycle auto-advance gate in `evolveBoardIntelligence` (`boardIntelligence.ts`): checks all enforced contracts on multi-project items (`listItemArchContracts`) across both deterministic Git merge signals and Brain LLM high-confidence transitions, downgrading unfulfilled transitions to `pending` proposals.
- **Bilingual Web Workbench UI**:
  - `ProjectPage` (`Relations & Profile`): `ProjectArchitecturePanel` upgraded to an actionable layered architecture view:
    1. **Automated Architecture Health & Smell Diagnosis**: surfaces active guardrail violations, frontend-to-backend / foundation-to-entry boundary leaks, and mutual cyclic dependencies (`A ⇄ B`) prioritized by severity and fixability (progressively collapsed beyond top 2 warnings).
    2. **Zero-Click Built-In Baseline Anti-Regression Guardrails** (`evaluateItemArchitectureGate` + `navmark_context` zero-config probe): instead of making users manually click "Enable Guardrail" across 94 projects, 3 deterministic baseline guardrails run automatically without manual rules (`builtin:foundation-one-way`, `builtin:no-new-cycle`, `builtin:shared-no-node`), tolerating pre-existing baseline debt while catching newly introduced regressions and supporting 1-click waivers (`POST /api/projects/:key/architecture/guardrails` remains available for custom edge bans).
    3. **4-Tier Layered Swimlanes**: classifies modules into `Entry & Host Apps`, `Business & Capability Layer`, `Core Foundation & Shared Base`, and `Standalone Services & Tooling` with plain-language impact metrics (`N files · used by X · uses Y`) and click-to-highlight upstream callers (`↖`) & downstream dependencies (`↘`) + file:line inspector.
    4. **Merge-Base 3-Dot Branch Delta Tab**: `getProjectArchitecture` uses `resolveMergeBaseSha` (`merge-base(HEAD, baseRef)`) and `detectExistingDefaultBranch`, isolating true branch `+Added` / `-Decoupled` module couplings in a dedicated tab without false negatives from upstream commits on `main`/`master`.
  - `ItemWorkbenchDrawer`: `ItemArchitectureCard` with `observe | enforce` toggle, 4-state badges, quick clause editor, waiver flow, promote-to-project-rule flow, error retry recovery, and send-back-to-session rework instruction.

## 3. Independent Adversarial Review (Claude Opus 5.6) & Root-Cause Fixes
Reviewed by independent read-only Kettu session (`claude-code`, `aigw/claude-opus-5-6[1m]`, archived after verification). All 8 confirmed findings + 2 actionable optional improvements were verified against source and fixed with regression tests:
1. **Regex literals inside `${...}` template expressions + edge coverage-gap fail-closed**: Unified template expression scanning with the main lexer (`archScan.ts`, 0 `unterminated_syntax` gaps across all 273 NavMark source files) and added fail-closed `coverageGaps` checks on `forbid_module_edge` and `remove_module_edge`.
2. **Post-pipeline `inputsFingerprint` `stale` deadlock**: Unified `computeInputsFingerprint` title normalization in `runContext.ts` (`detail ? detail.title : title`), excluded waivers from normative `computeItemArchContractDigest`, and removed the stale `sessionPreRunmark.inputsFingerprint` comparison from live `evaluateItemArchitectureGate` so post-block fixes and UI waivers recover immediately.
3. **Missing / remote-only local checkout fail-open**: `enforce` mode now fails closed (`overallStatus = 'pending_decision'`, `freshness = 'stale'`, `canReleaseGate = false`) when no accessible local Git checkout exists, while `observe` mode stays non-blocking.
4. **Unresolvable base ref falling back to `HEAD`**: `resolveMergeBaseSha` never falls back to `headSha` (preventing committed violations from washing into `baselineDebtCount`) and marks `enforce` evaluations `stale` (`canReleaseGate = false`) when base ref or baseline commit snapshot is unavailable.
5. **UI vs runtime `require_readonly_capability` waiver key mismatch**: Unified violation keys to `readonly_adapter:<file>` whenever a matching repo adapter file exists so Web UI waivers unlock Gate #1 runtime dispatch while preserving multi-adapter waiver expansion breakage.
6. **Gitignored source file cache staleness**: Added `probeWorkspaceArchTree` content digest (`${codeFp}@${treeDigest}`) to `arch_snapshot` cache lookup so edits to gitignored generated files under `src/**` invalidate cached snapshots immediately.
7. **Multi-project item Gate #4 alphabetical project selection**: Added `listItemArchContracts` so Gate #4 checks every enforced project contract on multi-project items, and updated `resolveItemPrimaryProject` to prioritize projects with stored contracts, sessions, or branch links.
8. **Hex/Unicode string escape decoding in specifiers**: Decoded `\xHH`, `\uHHHH`, and `\u{...}` escapes in `extractModuleSpecifiers` and failed closed into `unterminated_syntax` on malformed escapes.
9. **UI load-error retry**: Added explicit error display and Retry button to `ItemArchitectureCard`.

## 4. Verification Evidence & Status
- **Status**: Completed & verified (P0 Batches 1–3 + Claude Opus 5.6 review fixes).
- **Evidence**:
  - `npm run typecheck` (`tsconfig.json`, `web/tsconfig.json`, `tsconfig.test.json`): Exit 0.
  - `npm run build` (`build:server`, `build:hook`, `build:plugins`, `build:web`): Exit 0.
  - `dist/hook-entry.mjs`: `48,602` bytes, zero SQLite/scanner leakage, median cold-start `36.68 ms < 50 ms`.
  - Dual-driver full test suites (`npm test` on `better-sqlite3` and `npm run test:node-sqlite` on `node:sqlite`): all 53 test files (including 5 new architecture test suites, 21 new dual-driver tests) passing.
  - Kettu Browser live verification: `ProjectPage -> Relations & Profile` (`ProjectArchitecturePanel`) and `ItemWorkbenchDrawer` (`ItemArchitectureCard`) rendered cleanly with zero console errors.
