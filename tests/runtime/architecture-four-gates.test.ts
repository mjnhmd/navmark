import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriverKind } from '../../src/db/driver.js';
import { openDb, type Db } from '../../src/db/index.js';
import { getAgentSession } from '../../src/domain/agentSessions.js';
import { saveItemArchContract, saveItemArchWaiver } from '../../src/domain/architecture.js';
import { evolveBoardIntelligence, listLifecycleProposals } from '../../src/domain/boardIntelligence.js';
import { AppError } from '../../src/domain/errors.js';
import { addBranchLink, createItem, getItem } from '../../src/domain/items.js';
import { ackOutboxMessage, listOutboxMessages } from '../../src/domain/outbox.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { runAgentPipeline, type AgentRuntimePlugin } from '../../src/runtime/index.js';
import { createApp } from '../../src/server/app.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

function initGitRepo(repoDir: string, files: Record<string, string>): string {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@navmark.dev']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/four-gates.git']);
  git(['add', '.']);
  git(['commit', '-m', 'chore: init baseline']);
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).stdout.trim();
}

describe('4-Point Architecture Gate Closure (Pre-dispatch, Stage 5, Manual Session Commit, Board Lifecycle)', () => {
  let tempDir = '';
  let navHome = '';
  let agentHome = '';
  const origNav = process.env.NAVMARK_HOME;
  const origAgent = process.env.NAVMARK_AGENT_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-four-gates-'));
    navHome = join(tempDir, 'navmark-home');
    agentHome = join(tempDir, 'agent-home');
    mkdirSync(navHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    process.env.NAVMARK_HOME = navHome;
    process.env.NAVMARK_AGENT_HOME = agentHome;
  });

  afterEach(() => {
    if (origNav === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNav;
    if (origAgent === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = origAgent;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  for (const driver of DRIVERS) {
    it(`[${driver}] enforces Gate #1 (pre-dispatch pending_decision + Outbox ack decoupling A11), Gate #2 (managesOwnWorktree rebase + architecture_blocked), and Gate #3 (HTTP 409 manual commit block -> fix -> 200 commit) (A10-A12)`, async () => {
      const db = openDb(join(navHome, `gates-${driver.replace(':', '_')}.db`), { driver });
      try {
        const repoDir = join(tempDir, `repo-${driver.replace(':', '_')}`);
        const baseSha = initGitRepo(repoDir, {
          'src/shared/dto.ts': 'export interface Dto { id: string; }\n',
          'src/server/app.ts': "import type { Dto } from '../shared/dto.js';\nexport const d: Dto = { id: '1' };\n",
          'scripts/verify.mjs': 'process.exit(0);\n',
        });

        const proj = addProjectByRemote(db, 'https://github.com/acme-oss/four-gates.git');
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
           VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
        ).run(proj.id, realpathSync(repoDir), now, now, now);

        setProjectTrustedCommands(
          db,
          proj.projectKey,
          [{ kind: 'test', label: 'unit-test', executable: 'node', args: ['scripts/verify.mjs'] }],
          { actor: 'human' },
        );

        // Rule: forbid Node built-in modules in src/shared/**
        createRule(db, {
          projectKey: proj.projectKey,
          dimension: 'inv',
          title: 'Shared layer forbids Node built-ins',
          cue: 'shared dto browser',
          cueGlobs: ['src/shared/**'],
          checkSpec: {
            id: 'shared-no-builtins',
            title: 'Shared layer forbids Node built-ins',
            scopeGlobs: ['src/shared/**/*.ts'],
            assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
          },
          mechanism: 'Node built-ins break browser build',
          action: 'Keep Node modules out of src/shared',
          status: 'active',
        });

        const item = createItem(db, {
          kind: 'requirement',
          reuseId: 'REQ-0200',
          title: 'Update shared DTO types',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        // 1. Gate #1 + A11: Save conflicting clauses -> `pending_decision` rejects dispatch synchronously!
        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          mode: 'enforce',
          baseBranch: 'main',
          baseCommitSha: baseSha,
          clauses: [
            {
              id: 'req-edge',
              title: 'Require server -> shared',
              assert: { kind: 'require_module_edge', fromModule: 'src/server', toModule: 'src/shared' },
            },
            {
              id: 'forbid-edge',
              title: 'Forbid server -> shared',
              assert: { kind: 'forbid_module_edge', fromModule: 'src/server', toModule: 'src/shared' },
            },
          ],
        });

        let executeCalls = 0;
        const extWtDir = join(tempDir, `ext-wt-${driver.replace(':', '_')}`);
        const selfManagedRuntime: AgentRuntimePlugin = {
          id: 'mock-ext-wt',
          displayName: 'Mock External Worktree Runtime',
          capabilities: {
            structuredOutput: 'cli_json_schema',
            supportsResume: true,
            enforcesReadOnlySandbox: true,
            managesOwnWorktree: true,
            openDesktopApp: false,
            archiveQuotaRelease: false,
            subSessionRoles: true,
            externalSessionSync: false,
          },
          async probeStatus() {
            return { installed: true, reachable: true };
          },
          async executeStage<T>(req: { stage: string }) {
            executeCalls += 1;
            if (req.stage === 'edit') {
              // Materialize an isolated external worktree mid-stage (A10!) and introduce a forbidden Node builtin import
              spawnSync('git', ['worktree', 'add', '-b', 'feat/ext-wt', extWtDir, 'main'], {
                cwd: repoDir,
              });
              writeFileSync(
                join(extWtDir, 'src/shared/dto.ts'),
                "import { readFileSync } from 'fs';\nexport interface Dto { id: string; }\nexport const f = typeof readFileSync;\n",
              );
              return {
                externalSessionId: 'ext-main-1',
                worktreePathOverride: realpathSync(extWtDir),
                effectiveBaseBranch: 'main',
                structured: {
                  summary: 'Updated dto.ts',
                  openedRuleIds: [],
                  detours: [],
                } as unknown as T,
                rawLastMessage: 'Updated dto.ts',
                usage: { promptTokens: 100, completionTokens: 50, cachedTokens: 0, estimated: false },
              };
            }
            return {
              externalSessionId: 'ext-rev-1',
              structured: {
                verdict: 'pass',
                summary: 'Looks fine',
                findings: [],
                openedRuleIds: [],
              } as unknown as T,
              rawLastMessage: 'PASS',
              usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimated: false },
            };
          },
        };

        await expect(
          runAgentPipeline(db, {
            runtime: selfManagedRuntime,
            projectKey: proj.projectKey,
            repoRoot: realpathSync(repoDir),
            itemId: item.id,
            navmarkHome: navHome,
            homeDir: agentHome,
          }),
        ).rejects.toThrow(AppError);
        expect(executeCalls).toBe(0);

        // A11: Outbox received `decision_fork`; marking it `acked` only updates read state, does NOT unblock Gate #1!
        const outboxMsgs = listOutboxMessages(db, { itemId: item.id });
        expect(outboxMsgs.some((m) => m.category === 'decision_fork')).toBe(true);
        const decisionMsg = outboxMsgs.find((m) => m.category === 'decision_fork')!;
        const acked = ackOutboxMessage(db, decisionMsg.id, { actor: 'human' });
        expect(acked.status).toBe('acked');

        await expect(
          runAgentPipeline(db, {
            runtime: selfManagedRuntime,
            projectKey: proj.projectKey,
            repoRoot: realpathSync(repoDir),
            itemId: item.id,
            navmarkHome: navHome,
            homeDir: agentHome,
          }),
        ).rejects.toThrow(/unresolved decision/);

        // Resolve clause conflict -> now dispatch succeeds, tests & review pass,
        // BUT Gate #2 catches `import { readFileSync } from 'fs'` in the rebased external worktree!
        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          mode: 'enforce',
          clauses: [],
        });

        const runRes = await runAgentPipeline(db, {
          runtime: selfManagedRuntime,
          projectKey: proj.projectKey,
          repoRoot: realpathSync(repoDir),
          itemId: item.id,
          autoCommit: 'on_pass',
          enableForensic: false,
          enableReview: true,
          navmarkHome: navHome,
          homeDir: agentHome,
        });

        expect(runRes.allVerifyPassed).toBe(true);
        expect(runRes.finalReviewVerdict).toBe('pass');
        expect(runRes.status).toBe('architecture_blocked');
        expect(runRes.commitSha).toBeNull();
        expect(getAgentSession(db, 'ext-main-1')?.status).toBe('architecture_blocked');
        expect(getAgentSession(db, 'ext-main-1')?.archiveBlocked).toBe(true);

        // 3. Gate #3: Manual `POST /api/sessions/ext-main-1/commit` via Hono HTTP API is blocked with 409!
        const app = createApp(db);
        const blockedCommitResp = await app.request('http://127.0.0.1/api/sessions/ext-main-1/commit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'try bypass arch gate' }),
        });
        expect(blockedCommitResp.status).toBe(409);
        const blockedBody = (await blockedCommitResp.json()) as { code: string; message: string };
        expect(blockedBody.code).toBe('architecture_violation');

        // Fix the violation in the external worktree -> manual commit now succeeds with 200!
        writeFileSync(
          join(extWtDir, 'src/shared/dto.ts'),
          'export interface Dto { id: string; name?: string; }\n',
        );
        const cleanCommitResp = await app.request('http://127.0.0.1/api/sessions/ext-main-1/commit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'REQ-0200: clean browser-safe DTO update' }),
        });
        expect(cleanCommitResp.status).toBe(200);
        const cleanCommitJson = (await cleanCommitResp.json()) as { commitSha: string };
        expect(cleanCommitJson.commitSha).toMatch(/^[0-9a-f]{40}$/);
        expect(getAgentSession(db, 'ext-main-1')?.status).toBe('completed');
        expect(getAgentSession(db, 'ext-main-1')?.archiveBlocked).toBe(false);

        // Also verify Web GET `/api/items/:id/architecture` (without explicit workspaceDir) stays `fresh` (zero inputsFingerprint deadlock!)
        const webArchRes = await app.request(
          `http://127.0.0.1/api/items/${encodeURIComponent(item.id)}/architecture`,
        );
        expect(webArchRes.status).toBe(200);
        const webArchJson = (await webArchRes.json()) as {
          freshness: string;
          canReleaseGate: boolean;
        };
        expect(webArchJson.freshness).toBe('fresh');
        expect(webArchJson.canReleaseGate).toBe(true);
      } finally {
        db.close();
      }
    });

    it(`[${driver}] honors Web UI readonly_adapter waiver across Gate #1 Orca dispatch, recovers bug items from architecture_blocked via UI waiver without stale deadlock, and checks all projects on multi-project Gate #4`, async () => {
      const db = openDb(join(navHome, `regression-${driver.replace(':', '_')}.db`), { driver });
      try {
        // 1. Setup alpha & beta repos; link a multi-project bug item (with reproductionSteps!) to BOTH alpha & beta
        const alphaDir = join(tempDir, `alpha-${driver.replace(':', '_')}`);
        const betaDir = join(tempDir, `beta-${driver.replace(':', '_')}`);
        initGitRepo(alphaDir, {
          'src/shared/a.ts': 'export const a = 1;\n',
        });
        const betaBaseSha = initGitRepo(betaDir, {
          'src/runtime/adapters/orca.ts': [
            'export const orcaCapabilities = { enforcesReadOnlySandbox: false };',
            "export const mode = { requested: 'read-only', actual: 'full-access' };",
          ].join('\n'),
          'src/shared/dto.ts': 'export interface Dto { id: string; }\n',
          'scripts/verify.mjs': 'process.exit(0);\n',
        });

        const alphaProj = addProjectByRemote(db, 'https://github.com/acme-oss/alpha-app.git');
        const betaProj = addProjectByRemote(db, 'https://github.com/acme-oss/beta-core.git');
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
           VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
        ).run(alphaProj.id, realpathSync(alphaDir), now, now, now);
        const betaCo = db
          .prepare(
            `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
             VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
          )
          .run(betaProj.id, realpathSync(betaDir), now, now, now);

        setProjectTrustedCommands(
          db,
          betaProj.projectKey,
          [{ kind: 'test', label: 'unit-test', executable: 'node', args: ['scripts/verify.mjs'] }],
          { actor: 'human' },
        );

        const r102 = createRule(db, {
          projectKey: betaProj.projectKey,
          dimension: 'inv',
          title: 'RULE-102: Read-only review sandbox capability',
          cue: 'read-only review sandbox orca',
          cueGlobs: ['src/runtime/**'],
          checkSpec: {
            id: 'r102-cap',
            title: 'Pre-launch read-only sandbox capability',
            scopeGlobs: ['src/runtime/adapters/**/*.ts'],
            assert: { kind: 'require_readonly_capability', stage: 'review' },
          },
          mechanism: 'Adapter runs review in full-access',
          action: 'Waive or enforce sandbox',
          status: 'active',
        });
        const rShared = createRule(db, {
          projectKey: betaProj.projectKey,
          dimension: 'inv',
          title: 'Shared forbids Node builtins',
          cue: 'shared dto',
          cueGlobs: ['src/shared/**'],
          checkSpec: {
            id: 'beta-shared-no-node',
            title: 'Shared forbids Node builtins',
            scopeGlobs: ['src/shared/**'],
            assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
          },
          mechanism: 'Browser bundle safety',
          action: 'Remove node:*',
          status: 'active',
        });

        // Multi-project bug item linked to BOTH alpha (alphabetically first!) and beta (where enforce contract lives!)
        const bug = createItem(db, {
          kind: 'bug',
          reuseId: 'BUG-0999',
          title: 'Fix Orca review & DTO serialization',
          description: 'Crash during review stage',
          reproductionSteps: '1. Launch Orca review\n2. Observe full-access mode',
          projects: [{ projectKey: alphaProj.projectKey }, { projectKey: betaProj.projectKey }],
        }).item;

        addBranchLink(db, bug.id, {
          projectKey: betaProj.projectKey,
          branchName: 'fix/bug-0999',
          checkoutId: Number(betaCo.lastInsertRowid),
        });

        saveItemArchContract(db, bug.id, {
          projectKey: betaProj.projectKey,
          workspaceDir: betaDir,
          mode: 'enforce',
          baseBranch: 'main',
          baseCommitSha: betaBaseSha,
        });

        const app = createApp(db);

        // Waive RULE-102 via Web HTTP API (static workspace scan produces `readonly_adapter:src/runtime/adapters/orca.ts`)
        const uiWaiveRes = await app.request(
          `http://127.0.0.1/api/items/${encodeURIComponent(bug.id)}/architecture/waivers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectKey: betaProj.projectKey,
              targetId: `rule:${r102.id}`,
              reason: 'Waived in Web UI with post-run Runmark guard',
            }),
          },
        );
        expect(uiWaiveRes.status).toBe(200);

        // Launch pipeline with unsandboxed `orca` runtime (`enforcesReadOnlySandbox: false`):
        // Gate #1 MUST honor the Web UI waiver and dispatch cleanly!
        const orcaUnsandboxedRuntime: AgentRuntimePlugin = {
          id: 'orca',
          displayName: 'Mock Orca Runtime',
          capabilities: {
            structuredOutput: 'cli_json_schema',
            supportsResume: true,
            enforcesReadOnlySandbox: false,
            managesOwnWorktree: false,
            openDesktopApp: false,
            archiveQuotaRelease: false,
            subSessionRoles: true,
            externalSessionSync: false,
          },
          async probeStatus() {
            return { installed: true, reachable: true };
          },
          async executeStage<T>(req: { stage: string; cwd: string }) {
            if (req.stage === 'edit') {
              writeFileSync(
                join(req.cwd, 'src/shared/dto.ts'),
                "import { sep } from 'node:path';\nexport interface Dto { id: string; }\nexport const s = sep;\n",
                'utf8',
              );
              return {
                externalSessionId: 'orca-main-999',
                structured: { summary: 'Edited dto', openedRuleIds: [], detours: [] } as unknown as T,
                rawLastMessage: 'Edited dto',
                usage: { promptTokens: 50, completionTokens: 25, cachedTokens: 0, estimated: false },
              };
            }
            return {
              externalSessionId: `orca-${req.stage}-999`,
              structured: {
                verdict: 'pass',
                summary: 'OK',
                findings: [],
                openedRuleIds: [],
                rootCauseHypothesis: 'orca',
                evidenceFiles: [],
              } as unknown as T,
              rawLastMessage: 'OK',
              usage: { promptTokens: 40, completionTokens: 20, cachedTokens: 0, estimated: false },
            };
          },
        };

        const pipelineRes = await runAgentPipeline(db, {
          runtime: orcaUnsandboxedRuntime,
          projectKey: betaProj.projectKey,
          repoRoot: realpathSync(betaDir),
          itemId: bug.id,
          enableForensic: false,
          enableReview: true,
          autoCommit: 'on_pass',
          navmarkHome: navHome,
          homeDir: agentHome,
        });
        expect(pipelineRes.status).toBe('architecture_blocked');

        // Multi-project Gate #4 check BEFORE waiver: `alpha` is alphabetically first (`observe`),
        // `beta` is `enforce` and failing -> Gate #4 MUST NOT bypass `beta`'s contract!
        const multiBlocked = await evolveBoardIntelligence(db, {
          triggerSource: 'manual',
          autoApplyHighConfidence: true,
          gitSignals: [
            {
              projectKey: betaProj.projectKey,
              checkoutPath: realpathSync(betaDir),
              currentBranch: 'main',
              defaultBranch: 'main',
              releaseMerges: [{ sha: 'aaa1111', date: now, subject: 'Merge fix/bug-0999' }],
              mergedBranches: ['fix/bug-0999'],
              recentTags: [],
              recentCommits: [],
            },
          ],
          transport: async () => ({
            model: 'mock-brain',
            text: JSON.stringify({
              transitions: [
                {
                  itemId: bug.id,
                  proposedStatus: 'pending_release',
                  confidence: 'high',
                  reason: 'Merged fix/bug-0999',
                  signalSources: ['git_merge'],
                  evidence: [{ label: 'Merge', detail: 'aaa1111' }],
                },
              ],
            }),
          }),
        });
        expect(multiBlocked.autoAppliedTransitions).toEqual([]);
        expect(getItem(db, bug.id).status).toBe('developing');

        // Now waive `rShared` via Web HTTP API -> Web GET (without workspaceDir/projectKey!) MUST be `fresh` & `canReleaseGate: true`!
        const waiveSharedRes = await app.request(
          `http://127.0.0.1/api/items/${encodeURIComponent(bug.id)}/architecture/waivers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectKey: betaProj.projectKey,
              targetId: `rule:${rShared.id}`,
              reason: 'Approved temporary path shim for BUG-0999',
            }),
          },
        );
        expect(waiveSharedRes.status).toBe(200);

        const defaultGetRes = await app.request(
          `http://127.0.0.1/api/items/${encodeURIComponent(bug.id)}/architecture`,
        );
        expect(defaultGetRes.status).toBe(200);
        const defaultEval = (await defaultGetRes.json()) as {
          projectKey: string;
          overallStatus: string;
          freshness: string;
          canReleaseGate: boolean;
        };
        expect(defaultEval.projectKey).toBe(betaProj.projectKey);
        expect(defaultEval.overallStatus).toBe('waived');
        expect(defaultEval.freshness).toBe('fresh');
        expect(defaultEval.canReleaseGate).toBe(true);

        // And manual session commit via Gate #3 now succeeds immediately after UI waiver!
        const commitAfterWaiver = await app.request(
          'http://127.0.0.1/api/sessions/orca-main-999/commit',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'BUG-0999: commit with approved arch waiver' }),
          },
        );
        expect(commitAfterWaiver.status).toBe(200);
        expect(getAgentSession(db, 'orca-main-999')?.status).toBe('completed');
      } finally {
        db.close();
      }
    });

    it(`[${driver}] enforces Gate #4 in evolveBoardIntelligence across BOTH deterministic Git merges and Brain LLM high-confidence transitions (A13)`, async () => {
      const db = openDb(join(navHome, `board-${driver.replace(':', '_')}.db`), { driver });
      try {
        const repoDir = join(tempDir, `board-repo-${driver.replace(':', '_')}`);
        const baseSha = initGitRepo(repoDir, {
          'src/shared/dto.ts': 'export interface Dto { id: string; }\n',
        });

        const proj = addProjectByRemote(db, 'https://github.com/acme-oss/four-gates.git');
        const now = new Date().toISOString();
        const coInfo = db
          .prepare(
            `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
             VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
          )
          .run(proj.id, realpathSync(repoDir), now, now, now);

        const item = createItem(db, {
          kind: 'requirement',
          reuseId: 'REQ-0300',
          title: 'Add server -> shared edge before release',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        addBranchLink(db, item.id, {
          projectKey: proj.projectKey,
          branchName: 'feat/merged-early',
          checkoutId: Number(coInfo.lastInsertRowid),
        });

        // Require `src/server -> src/shared`, which does NOT exist yet (`fail`)
        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          mode: 'enforce',
          baseBranch: 'main',
          baseCommitSha: baseSha,
          clauses: [
            {
              id: 'must-have-server-edge',
              title: 'Require server -> shared dependency',
              assert: { kind: 'require_module_edge', fromModule: 'src/server', toModule: 'src/shared' },
            },
          ],
        });

        // Both deterministic gitSignals (`mergedBranches: ['feat/merged-early']`) AND mock Brain LLM
        // emit `confidence: 'high'` transition to `pending_release`!
        const resBlocked = await evolveBoardIntelligence(db, {
          triggerSource: 'manual',
          autoApplyHighConfidence: true,
          gitSignals: [
            {
              projectKey: proj.projectKey,
              checkoutPath: realpathSync(repoDir),
              currentBranch: 'main',
              defaultBranch: 'main',
              releaseMerges: [{ sha: 'abc1234', date: now, subject: 'Merge feat/merged-early' }],
              mergedBranches: ['feat/merged-early'],
              recentTags: [],
              recentCommits: [],
            },
          ],
          transport: async () => ({
            model: 'mock-brain',
            text: JSON.stringify({
              transitions: [
                {
                  itemId: item.id,
                  proposedStatus: 'pending_release',
                  confidence: 'high',
                  reason: 'Merged into main',
                  signalSources: ['git_merge'],
                  evidence: [{ label: 'Merge', detail: 'abc1234' }],
                },
              ],
            }),
          }),
        });

        // Must NOT auto-advance `item.status`! Downgraded to `pending` proposal!
        expect(resBlocked.autoAppliedTransitions).toEqual([]);
        expect(resBlocked.pendingProposalsCreated).toBe(1);
        expect(getItem(db, item.id).status).toBe('developing');
        const proposals = listLifecycleProposals(db, { state: 'pending' }).filter(
          (p) => p.itemId === item.id,
        );
        expect(proposals).toHaveLength(1);
        expect(proposals[0]?.reason).toContain('Arch gate hold');

        // Once explicitly waived (or satisfied), auto-advance proceeds normally!
        saveItemArchWaiver(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          targetId: 'clause:must-have-server-edge',
          reason: 'Deferred server wiring to REQ-0301',
        });

        const resReleased = await evolveBoardIntelligence(db, {
          triggerSource: 'manual',
          autoApplyHighConfidence: true,
          gitSignals: [
            {
              projectKey: proj.projectKey,
              checkoutPath: realpathSync(repoDir),
              currentBranch: 'main',
              defaultBranch: 'main',
              releaseMerges: [{ sha: 'def5678', date: now, subject: 'Merge feat/merged-early v2' }],
              mergedBranches: ['feat/merged-early'],
              recentTags: [],
              recentCommits: [],
            },
          ],
        });

        expect(resReleased.autoAppliedTransitions).toHaveLength(1);
        expect(getItem(db, item.id).status).toBe('pending_release');
      } finally {
        db.close();
      }
    });
  }
});
