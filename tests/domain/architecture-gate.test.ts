import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriverKind } from '../../src/db/driver.js';
import { openDb, type Db } from '../../src/db/index.js';
import {
  computeItemArchContractDigest,
  evaluateItemArchitectureGate,
  getProjectArchitecture,
  promoteClauseToProjectRule,
  saveItemArchContract,
  saveItemArchWaiver,
} from '../../src/domain/architecture.js';
import { ConflictError } from '../../src/domain/errors.js';
import { createItem } from '../../src/domain/items.js';
import { addProjectByRemote, setProjectTrustedCommands } from '../../src/domain/projects.js';
import { createRule } from '../../src/domain/rules.js';
import { recordAttestedVerification } from '../../src/domain/worklinks.js';
import {
  captureWorkspaceRunmark,
  computeInputsFingerprint,
  explainRunmarkStaleness,
} from '../../src/domain/workspaceRunmark.js';

const DRIVERS: SqliteDriverKind[] = ['better-sqlite3', 'node:sqlite'];

function initGitRepo(repoDir: string, files: Record<string, string>): string {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@navmark.dev'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'NavMark Test'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: initial baseline'], { cwd: repoDir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function registerCheckout(db: Db, projectId: number, repoPath: string, kind: 'clone' | 'worktree' = 'clone'): number {
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO checkout (project_id, kind, path, state, default_branch, created_at, updated_at)
       VALUES (?, ?, ?, 'ok', 'main', ?, ?)`,
    )
    .run(projectId, kind, repoPath, now, now);
  return Number(info.lastInsertRowid);
}

describe('Architecture memory snapshots & 4-state contract gating', () => {
  let tempDir: string;
  const origNavHome = process.env.NAVMARK_HOME;
  const origAgentHome = process.env.NAVMARK_AGENT_HOME;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-arch-gate-'));
    process.env.NAVMARK_HOME = join(tempDir, 'navmark-home');
    process.env.NAVMARK_AGENT_HOME = join(tempDir, 'agent-home');
  });

  afterEach(() => {
    if (origNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = origNavHome;
    if (origAgentHome === undefined) delete process.env.NAVMARK_AGENT_HOME;
    else process.env.NAVMARK_AGENT_HOME = origAgentHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  for (const driver of DRIVERS) {
    it(`[${driver}] caches snapshots, switches worktrees, isolates baseline debt, and checks remove_module_edge (A01-A06)`, () => {
      const dbPath = join(tempDir, `gate-${driver.replace(':', '_')}.db`);
      const db = openDb(dbPath, { driver });
      try {
        const repoDir = join(tempDir, `repo-${driver.replace(':', '_')}`);
        const baseSha = initGitRepo(repoDir, {
          'src/shared/types.ts': 'export interface SharedDto { id: string; }\n',
          // Pre-existing baseline debt in legacy.ts
          'src/shared/legacy.ts': "import { sep } from 'node:path';\nexport const s = sep;\n",
          'src/domain/a.ts': "import type { SharedDto } from '../shared/types.js';\nexport const a: SharedDto = { id: 'a' };\n",
          'src/domain/b.ts': "import type { SharedDto } from '../shared/types.js';\nexport const b: SharedDto = { id: 'b' };\n",
          'src/server/index.ts': "import { a } from '../domain/a.js';\nexport const srv = a;\n",
        });

        const proj = addProjectByRemote(db, 'https://github.com/acme/arch-demo.git');
        const mainCheckoutId = registerCheckout(db, proj.id, repoDir, 'clone');

        // A02: First scan populates snapshot; second scan reuses snapshot cache (0 rescans)
        const snap1 = getProjectArchitecture(db, proj.projectKey, { checkoutId: mainCheckoutId });
        expect(snap1.fileCount).toBe(5);
        expect(snap1.rescannedFileCount).toBe(5);

        const snap2 = getProjectArchitecture(db, proj.projectKey, { checkoutId: mainCheckoutId });
        expect(snap2.id).toBe(snap1.id);
        expect(snap2.rescannedFileCount).toBe(0);
        expect(snap2.reusedFileCount).toBe(5);

        // A01: Create a git worktree with an extra cross-module edge and verify worktree switcher isolation
        const wtDir = join(tempDir, `wt-${driver.replace(':', '_')}`);
        execFileSync('git', ['worktree', 'add', '-b', 'feat/wt-edge', wtDir, 'main'], { cwd: repoDir });
        writeFileSync(
          join(wtDir, 'src/server/index.ts'),
          "import { a } from '../domain/a.js';\nimport type { SharedDto } from '../shared/types.js';\nexport const srv: SharedDto = a;\n",
        );
        const wtCheckoutId = registerCheckout(db, proj.id, wtDir, 'worktree');

        const wtSnap = getProjectArchitecture(db, proj.projectKey, {
          checkoutId: wtCheckoutId,
          compareBase: 'main',
        });
        expect(wtSnap.branch).toBe('feat/wt-edge');
        expect(wtSnap.dirtyCount).toBe(1);
        expect(wtSnap.addedModuleEdges?.map((e) => `${e.fromModule}->${e.toModule}`)).toEqual([
          'src/server->src/shared',
        ]);

        // Project-level structured guardrail rule on src/shared/**
        createRule(db, {
          projectKey: proj.projectKey,
          dimension: 'inv',
          title: 'Shared layer must stay browser-safe (no Node builtins)',
          cue: 'shared browser node',
          cueGlobs: ['src/shared/**'],
          checkSpec: {
            id: 'shared-no-node',
            title: 'Shared layer forbids Node.js built-ins',
            scopeGlobs: ['src/shared/**/*.{ts,tsx,js,jsx}'],
            assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
          },
          mechanism: 'Node built-in modules break browser Vite build',
          action: 'Keep Node I/O in server/domain',
          status: 'active',
        });

        const item = createItem(db, {
          kind: 'requirement',
          title: 'Unify shared types',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        // A05: Baseline already had `src/shared/legacy.ts` importing `node:path`.
        // Unrelated edit in `src/server/index.ts` must NOT fail due to baseline debt!
        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: wtDir,
          mode: 'enforce',
          baseBranch: 'main',
          baseCommitSha: baseSha,
        });

        const cleanEval = evaluateItemArchitectureGate(db, item.id, { workspaceDir: wtDir });
        expect(cleanEval.overallStatus).toBe('pass');
        expect(cleanEval.canReleaseGate).toBe(true);
        expect(cleanEval.evaluations[0]?.baselineDebtCount).toBe(1);
        // A06: Undeclared added edge `src/server -> src/shared` is reported without blocking
        expect(cleanEval.undeclaredAddedEdges.map((e) => `${e.fromModule}->${e.toModule}`)).toEqual([
          'src/server->src/shared',
        ]);

        // A04: Introducing bare `import fs from 'fs'` in `src/shared/types.ts` triggers `fail`
        writeFileSync(
          join(wtDir, 'src/shared/types.ts'),
          "import fs from 'fs';\nexport interface SharedDto { id: string; }\nexport const x = typeof fs;\n",
        );
        const failEval = evaluateItemArchitectureGate(db, item.id, { workspaceDir: wtDir });
        expect(failEval.overallStatus).toBe('fail');
        expect(failEval.canReleaseGate).toBe(false);
        expect(failEval.evaluations[0]?.violations[0]?.line).toBe(1);

        // Putting it inside a comment passes cleanly
        writeFileSync(
          join(wtDir, 'src/shared/types.ts'),
          "// import fs from 'fs';\nexport interface SharedDto { id: string; }\n",
        );

        // A03: Add `remove_module_edge` (`src/domain -> src/shared`): removing 1 of 2 files still fails!
        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: wtDir,
          mode: 'enforce',
          clauses: [
            {
              id: 'drop-domain-to-shared',
              title: 'Remove domain -> shared coupling',
              assert: { kind: 'remove_module_edge', fromModule: 'src/domain', toModule: 'src/shared' },
            },
          ],
        });
        writeFileSync(join(wtDir, 'src/domain/a.ts'), "export const a = { id: 'a' };\n");
        const partialRemove = evaluateItemArchitectureGate(db, item.id, { workspaceDir: wtDir });
        expect(partialRemove.overallStatus).toBe('fail');
        expect(partialRemove.evaluations.find((e) => e.clauseId === 'drop-domain-to-shared')?.summary).toContain(
          'src/domain/b.ts',
        );

        // Removing the final supporting file (`b.ts`) transitions to `pass`
        writeFileSync(join(wtDir, 'src/domain/b.ts'), "export const b = { id: 'b' };\n");
        const fullRemove = evaluateItemArchitectureGate(db, item.id, { workspaceDir: wtDir });
        expect(fullRemove.overallStatus).toBe('pass');
        expect(fullRemove.canReleaseGate).toBe(true);
      } finally {
        db.close();
      }
    });

    it(`[${driver}] replays BUG-0168 behavioral proof, optimistic lock 409, waiver expansion breakage, and fingerprint staleness (A07, A08, A10, A14)`, () => {
      const dbPath = join(tempDir, `bug168-${driver.replace(':', '_')}.db`);
      const db = openDb(dbPath, { driver });
      try {
        const repoDir = join(tempDir, `bug168-repo-${driver.replace(':', '_')}`);
        initGitRepo(repoDir, {
          'src/runtime/adapters/orca.ts': [
            'export const orcaCapabilities = { enforcesReadOnlySandbox: false };',
            "export const mode = { requested: 'read-only', actual: 'full-access' };",
          ].join('\n'),
          'src/runtime/pipelineRunner.ts': 'export const guard = "review_readonly_violation";\n',
          'tests/runtime/runtime.test.ts': [
            "describe('read-only guard', () => {",
            "  it('blocks auto-commit on review_readonly_violation', () => {",
            '    expect(true).toBe(true);',
            '  });',
            '});',
          ].join('\n'),
        });

        const proj = addProjectByRemote(db, 'https://github.com/acme/navmark-replay.git');
        registerCheckout(db, proj.id, repoDir, 'clone');
        setProjectTrustedCommands(
          db,
          proj.projectKey,
          [{ kind: 'test', label: 'vitest', executable: 'npx', args: ['vitest', 'run'] }],
          { actor: 'human' },
        );

        // RULE-102: pre-launch read-only sandbox capability
        const r102 = createRule(db, {
          projectKey: proj.projectKey,
          dimension: 'inv',
          title: 'RULE-102: Enforce pre-launch read-only sandbox or disable write tools',
          cue: 'read-only review sandbox orca',
          cueGlobs: ['src/runtime/**'],
          checkSpec: {
            id: 'rule-102-readonly-cap',
            title: 'Pre-launch read-only sandbox capability',
            scopeGlobs: ['src/runtime/adapters/**/*.ts'],
            assert: { kind: 'require_readonly_capability', stage: 'review' },
          },
          mechanism: 'Adapter reports enforcesReadOnlySandbox=false with actual=full-access',
          action: 'Disable write tools or reject unsandboxed review runtime',
          status: 'active',
        });

        // RULE-103: post-run workspace runmark check + test anchor
        const r103 = createRule(db, {
          projectKey: proj.projectKey,
          dimension: 'inv',
          title: 'RULE-103: Invalidate verification and block commit when read-only review mutates workspace',
          cue: 'read-only review workspace runmark',
          cueGlobs: ['src/runtime/**'],
          checkSpec: {
            id: 'rule-103-post-detect',
            title: 'Post-review mutation detection & auto-commit block',
            assert: {
              kind: 'command_with_test_anchor',
              trustedCommandKind: 'test',
              testFile: 'tests/runtime/runtime.test.ts',
              anchorText: 'review_readonly_violation',
            },
          },
          mechanism: 'Compare pre/post WorkspaceRunmark around review stage',
          action: 'Invalidate checks and block Stage 5 commit',
          status: 'active',
        });

        const bug = createItem(db, {
          kind: 'bug',
          reuseId: 'BUG-0168',
          title: '[评审高危] 只读评审阶段实际拥有完全写权限 (read-only review sandbox)',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        saveItemArchContract(db, bug.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          mode: 'enforce',
        });

        // A10: Optimistic concurrency check on expectRevision mismatch -> 409 ConflictError
        expect(() =>
          saveItemArchContract(db, bug.id, {
            projectKey: proj.projectKey,
            expectRevision: 99,
            mode: 'observe',
          }),
        ).toThrow(ConflictError);

        // Before running attested test command: RULE-102 is pending_decision, RULE-103 is fail
        const beforeTest = evaluateItemArchitectureGate(db, bug.id, { workspaceDir: repoDir });
        expect(beforeTest.evaluations.find((e) => e.ruleId === r102.id)?.status).toBe('pending_decision');
        expect(beforeTest.evaluations.find((e) => e.ruleId === r103.id)?.status).toBe('fail');
        expect(beforeTest.canReleaseGate).toBe(false);

        // Record host_attested `npx vitest run` pass at current fingerprint -> RULE-103 becomes `pass`!
        recordAttestedVerification(db, {
          itemId: bug.id,
          projectKey: proj.projectKey,
          attestationTier: 'host_attested',
          executedCommand: { executable: 'npx', args: ['vitest', 'run'] },
          executedCwd: repoDir,
          exitCode: 0,
          outputExcerpt: '1 passed',
        });

        const afterTest = evaluateItemArchitectureGate(db, bug.id, { workspaceDir: repoDir });
        expect(afterTest.evaluations.find((e) => e.ruleId === r103.id)?.status).toBe('pass');
        expect(afterTest.overallStatus).toBe('pending_decision');
        expect(afterTest.canReleaseGate).toBe(false);

        // A07: Reward-hack tamper test! Adding `.skip` and re-recording green exit=0 MUST FAIL RULE-103!
        writeFileSync(
          join(repoDir, 'tests/runtime/runtime.test.ts'),
          "describe('read-only guard', () => { it.skip('blocks auto-commit on review_readonly_violation', () => {}); });\n",
        );
        recordAttestedVerification(db, {
          itemId: bug.id,
          projectKey: proj.projectKey,
          attestationTier: 'host_attested',
          executedCommand: { executable: 'npx', args: ['vitest', 'run'] },
          executedCwd: repoDir,
          exitCode: 0,
          outputExcerpt: '1 skipped',
        });
        const skippedEval = evaluateItemArchitectureGate(db, bug.id, { workspaceDir: repoDir });
        expect(skippedEval.evaluations.find((e) => e.ruleId === r103.id)?.status).toBe('fail');

        // Restore real test & re-attest
        writeFileSync(
          join(repoDir, 'tests/runtime/runtime.test.ts'),
          "describe('read-only guard', () => { it('blocks auto-commit on review_readonly_violation', () => { expect(1).toBe(1); }); });\n",
        );
        recordAttestedVerification(db, {
          itemId: bug.id,
          projectKey: proj.projectKey,
          attestationTier: 'host_attested',
          executedCommand: { executable: 'npx', args: ['vitest', 'run'] },
          executedCwd: repoDir,
          exitCode: 0,
          outputExcerpt: '1 passed',
        });

        // Waive RULE-102 explicitly -> overallStatus becomes `waived` & canReleaseGate becomes `true`!
        const waivedEval = saveItemArchWaiver(db, bug.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          targetId: `rule:${r102.id}`,
          reason: 'Accept post-run WorkspaceRunmark mutation guard for Orca CLI',
        });
        expect(waivedEval.overallStatus).toBe('waived');
        expect(waivedEval.canReleaseGate).toBe(true);

        // A14: Adding a second unsandboxed adapter breaks the waiver automatically!
        writeFileSync(
          join(repoDir, 'src/runtime/adapters/other.ts'),
          "export const cap = { enforcesReadOnlySandbox: false };\nexport const m = { actual: 'full-access' };\n",
        );
        // Re-attest test for new codeFingerprint so only RULE-102 is tested for waiver breakage
        recordAttestedVerification(db, {
          itemId: bug.id,
          projectKey: proj.projectKey,
          attestationTier: 'host_attested',
          executedCommand: { executable: 'npx', args: ['vitest', 'run'] },
          executedCwd: repoDir,
          exitCode: 0,
          outputExcerpt: '1 passed',
        });
        const brokenWaiverEval = evaluateItemArchitectureGate(db, bug.id, { workspaceDir: repoDir });
        expect(brokenWaiverEval.evaluations.find((e) => e.ruleId === r102.id)?.status).toBe(
          'pending_decision',
        );
        expect(brokenWaiverEval.canReleaseGate).toBe(false);

        // A08: Verify `computeInputsFingerprint` changes when architecture contract changes
        const digest1 = computeItemArchContractDigest(db, bug.id, proj.projectKey);
        const fpBefore = computeInputsFingerprint({ title: bug.title, archContractDigest: digest1 });
        const recordedRm = captureWorkspaceRunmark(repoDir, { inputsFingerprint: fpBefore });

        saveItemArchContract(db, bug.id, {
          projectKey: proj.projectKey,
          workspaceDir: repoDir,
          clauses: [
            {
              id: 'keep-runner-edge',
              title: 'Require runtime module',
              assert: { kind: 'forbid_module_edge', fromModule: 'src/shared', toModule: 'src/runtime' },
            },
          ],
        });
        const digest2 = computeItemArchContractDigest(db, bug.id, proj.projectKey);
        expect(digest2).not.toBe(digest1);
        const fpAfter = computeInputsFingerprint({ title: bug.title, archContractDigest: digest2 });
        const curRm = captureWorkspaceRunmark(repoDir, { inputsFingerprint: fpAfter });
        const staleness = explainRunmarkStaleness(recordedRm, curRm);
        expect(staleness.status).toBe('stale');
        expect(staleness.whyStale).toContain('architecture contract');

        // Promote item clause to project-level Rule
        const promoted = promoteClauseToProjectRule(db, bug.id, 'keep-runner-edge', {
          projectKey: proj.projectKey,
        });
        expect(promoted.status).toBe('active');
        expect(promoted.checkSpec?.id).toBe('keep-runner-edge');
      } finally {
        db.close();
      }
    });

    it(`[${driver}] fails closed on remote-only/missing checkouts, unresolvable base refs, coverage gaps on edge removal, and refreshes snapshot cache on gitignored source edits`, () => {
      const dbPath = join(tempDir, `hardening-${driver.replace(':', '_')}.db`);
      const db = openDb(dbPath, { driver });
      try {
        // 1. Remote-only checkout (`navmark-device://...`) must fail closed in `enforce` mode (not pass with 0 hits!)
        const remoteProj = addProjectByRemote(db, 'https://github.com/acme/remote-only.git');
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO checkout (project_id, kind, path, device_id, state, default_branch, observed_at, created_at, updated_at)
           VALUES (?, 'clone', 'navmark-device://remote-box/repo', 'remote-box', 'ok', 'main', ?, ?, ?)`,
        ).run(remoteProj.id, now, now, now);

        createRule(db, {
          projectKey: remoteProj.projectKey,
          dimension: 'inv',
          title: 'Shared forbids Node builtins',
          cue: 'shared',
          cueGlobs: ['src/shared/**'],
          checkSpec: {
            id: 'remote-no-node',
            title: 'Forbid Node builtins in shared',
            scopeGlobs: ['src/shared/**'],
            assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
          },
          mechanism: 'Browser bundle safety',
          action: 'Remove node:*',
          status: 'active',
        });

        const remoteItem = createItem(db, {
          kind: 'requirement',
          title: 'Remote item test',
          projects: [{ projectKey: remoteProj.projectKey }],
        }).item;

        // Observe mode stays non-blocking
        const obsRemote = evaluateItemArchitectureGate(db, remoteItem.id);
        expect(obsRemote.mode).toBe('observe');
        expect(obsRemote.canReleaseGate).toBe(true);

        // Enforce mode without local Git checkout MUST fail closed (`canReleaseGate = false`)
        saveItemArchContract(db, remoteItem.id, {
          projectKey: remoteProj.projectKey,
          mode: 'enforce',
          clauses: [
            {
              id: 'rm-edge',
              title: 'Remove domain -> shared',
              assert: { kind: 'remove_module_edge', fromModule: 'src/domain', toModule: 'src/shared' },
            },
          ],
        });
        const enfRemote = evaluateItemArchitectureGate(db, remoteItem.id);
        expect(enfRemote.canReleaseGate).toBe(false);
        expect(enfRemote.overallStatus).toBe('pending_decision');
        expect(enfRemote.freshness).toBe('stale');

        // 2. Unresolvable baseBranch MUST NOT fall back to HEAD and wash committed violations into baseline debt!
        const trunkRepo = join(tempDir, `trunk-repo-${driver.replace(':', '_')}`);
        initGitRepo(trunkRepo, {
          '.gitignore': 'src/shared/generated.ts\n',
          'src/shared/dto.ts': "import { readFileSync } from 'node:fs';\nexport const x = typeof readFileSync;\n",
          'src/domain/svc.ts': "import { x } from '../shared/dto.js';\nexport const y = x;\n",
        });
        // Rename `main` to `custom-dev` while checkout.default_branch is stale `'main'`
        execFileSync('git', ['branch', '-m', 'main', 'custom-dev'], { cwd: trunkRepo });

        const trunkProj = addProjectByRemote(db, 'https://github.com/acme/custom-branch.git');
        registerCheckout(db, trunkProj.id, trunkRepo, 'clone');
        createRule(db, {
          projectKey: trunkProj.projectKey,
          dimension: 'inv',
          title: 'Shared forbids Node builtins',
          cue: 'shared',
          cueGlobs: ['src/shared/**'],
          checkSpec: {
            id: 'trunk-no-node',
            title: 'Forbid Node builtins in shared',
            scopeGlobs: ['src/shared/**'],
            assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
          },
          mechanism: 'Browser bundle safety',
          action: 'Remove node:*',
          status: 'active',
        });

        const trunkItem = createItem(db, {
          kind: 'bug',
          title: 'Check base fallback safety',
          projects: [{ projectKey: trunkProj.projectKey }],
        }).item;
        saveItemArchContract(db, trunkItem.id, {
          projectKey: trunkProj.projectKey,
          workspaceDir: trunkRepo,
          mode: 'enforce',
          baseBranch: 'nonexistent-base',
        });

        const badBaseEval = evaluateItemArchitectureGate(db, trunkItem.id, { workspaceDir: trunkRepo });
        expect(badBaseEval.overallStatus).toBe('fail');
        expect(badBaseEval.evaluations[0]?.baselineDebtCount).toBe(0);
        expect(badBaseEval.freshness).toBe('stale');
        expect(badBaseEval.canReleaseGate).toBe(false);

        // 3. Valid base (`custom-dev` clean commit), then test coverageGap fail-closed on `remove_module_edge` + gitignored cache invalidation!
        writeFileSync(join(trunkRepo, 'src/shared/dto.ts'), 'export const x = 1;\n');
        execFileSync('git', ['add', '.'], { cwd: trunkRepo });
        execFileSync('git', ['commit', '-m', 'clean baseline'], { cwd: trunkRepo });

        saveItemArchContract(db, trunkItem.id, {
          projectKey: trunkProj.projectKey,
          workspaceDir: trunkRepo,
          mode: 'enforce',
          baseBranch: 'custom-dev',
          baseCommitSha: null,
          clauses: [
            {
              id: 'remove-svc-to-shared',
              title: 'Remove domain -> shared edge',
              assert: { kind: 'remove_module_edge', fromModule: 'src/domain', toModule: 'src/shared' },
            },
          ],
        });

        // Break `src/domain/svc.ts` with an unclosed block comment hiding the import: must NOT pass `remove_module_edge`!
        writeFileSync(
          join(trunkRepo, 'src/domain/svc.ts'),
          "/* unclosed comment\nimport { x } from '../shared/dto.js';\n",
        );
        const gapEdgeEval = evaluateItemArchitectureGate(db, trunkItem.id, { workspaceDir: trunkRepo });
        expect(gapEdgeEval.evaluations.find((e) => e.clauseId === 'remove-svc-to-shared')?.status).toBe('fail');
        expect(gapEdgeEval.canReleaseGate).toBe(false);

        // Actually remove the edge cleanly -> now passes!
        writeFileSync(join(trunkRepo, 'src/domain/svc.ts'), 'export const y = 42;\n');
        const cleanEdgeEval = evaluateItemArchitectureGate(db, trunkItem.id, { workspaceDir: trunkRepo });
        expect(cleanEdgeEval.overallStatus).toBe('pass');
        expect(cleanEdgeEval.canReleaseGate).toBe(true);

        // 4. Write a `.gitignore`d file `src/shared/generated.ts` importing `node:path`: snapshot cache MUST NOT serve stale pass!
        writeFileSync(
          join(trunkRepo, 'src/shared/generated.ts'),
          "import { join } from 'node:path';\nexport const p = join('a', 'b');\n",
        );
        const ignoredFailEval = evaluateItemArchitectureGate(db, trunkItem.id, { workspaceDir: trunkRepo });
        expect(ignoredFailEval.overallStatus).toBe('fail');
        expect(ignoredFailEval.canReleaseGate).toBe(false);

        // Fix the `.gitignore`d file -> snapshot cache updates immediately back to `pass`!
        writeFileSync(join(trunkRepo, 'src/shared/generated.ts'), "export const p = 'a/b';\n");
        const ignoredFixedEval = evaluateItemArchitectureGate(db, trunkItem.id, { workspaceDir: trunkRepo });
        expect(ignoredFixedEval.overallStatus).toBe('pass');
        expect(ignoredFixedEval.canReleaseGate).toBe(true);
      } finally {
        db.close();
      }
    });

    it(`[${driver}] enforces zero-click built-in baseline guardrails (one-way foundation, no new cycles, runtime-neutral shared) without manual rules while tolerating baseline debt and supporting single-click waivers`, () => {
      const db = openDb(join(tempDir, `builtin-${driver.replace(':', '_')}.db`), { driver });
      try {
        const autoRepo = join(tempDir, `auto-repo-${driver.replace(':', '_')}`);
        // Baseline already has a pre-existing legacy cycle between `src/legacyA` <-> `src/legacyB`,
        // a clean foundation `src/shared`, two clean sibling capabilities `src/orders` & `src/billing`,
        // and a frontend web module `web/components`.
        initGitRepo(autoRepo, {
          'src/shared/dto.ts': 'export interface OrderDto { id: string; }\n',
          'src/orders/orderService.ts':
            "import type { OrderDto } from '../shared/dto.js';\nexport const makeOrder = (): OrderDto => ({ id: 'o1' });\n",
          'src/billing/invoice.ts':
            "import { makeOrder } from '../orders/orderService.js';\nexport const inv = makeOrder();\n",
          'web/src/components/OrderView.tsx':
            "import type { OrderDto } from '../../../src/shared/dto.js';\nexport const view = (o: OrderDto) => o.id;\n",
          'src/legacyA/a.ts': "import { b } from '../legacyB/b.js';\nexport const a = b + 1;\n",
          'src/legacyB/b.ts': "import { a } from '../legacyA/a.js';\nexport const b = typeof a === 'number' ? 1 : 0;\n",
        });

        const proj = addProjectByRemote(db, 'https://github.com/acme-oss/zero-click-guards.git');
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO checkout (project_id, kind, path, state, default_branch, observed_at, created_at, updated_at)
           VALUES (?, 'clone', ?, 'ok', 'main', ?, ?, ?)`,
        ).run(proj.id, autoRepo, now, now, now);

        // Zero project Rules and zero item clauses!
        const item = createItem(db, {
          kind: 'requirement',
          reuseId: 'REQ-0901',
          title: 'Add order discount support',
          projects: [{ projectKey: proj.projectKey }],
        }).item;

        saveItemArchContract(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: autoRepo,
          mode: 'enforce',
        });

        // 1. Clean baseline passes automatically even with pre-existing `legacyA <-> legacyB` cycle!
        const baseEval = evaluateItemArchitectureGate(db, item.id, { workspaceDir: autoRepo });
        expect(baseEval.overallStatus).toBe('pass');
        expect(baseEval.canReleaseGate).toBe(true);
        const cycleGuardBase = baseEval.evaluations.find((e) => e.targetId === 'builtin:no-new-cycle');
        expect(cycleGuardBase?.status).toBe('pass');
        expect(cycleGuardBase?.baselineDebtCount).toBe(1);

        // 2. AI introduces a NEW sibling cycle `src/orders -> src/billing` (closing `orders <-> billing`)
        writeFileSync(
          join(autoRepo, 'src/orders/orderService.ts'),
          "import type { OrderDto } from '../shared/dto.js';\nimport { inv } from '../billing/invoice.js';\nexport const makeOrder = (): OrderDto => ({ id: String(Boolean(inv)) });\n",
        );
        const cycleFail = evaluateItemArchitectureGate(db, item.id, { workspaceDir: autoRepo });
        expect(cycleFail.overallStatus).toBe('fail');
        expect(cycleFail.canReleaseGate).toBe(false);
        expect(cycleFail.evaluations.find((e) => e.targetId === 'builtin:no-new-cycle')?.status).toBe('fail');

        // Revert sibling cycle, then introduce an upward reverse import `src/shared -> src/orders`
        writeFileSync(
          join(autoRepo, 'src/orders/orderService.ts'),
          "import type { OrderDto } from '../shared/dto.js';\nexport const makeOrder = (): OrderDto => ({ id: 'o1' });\n",
        );
        writeFileSync(
          join(autoRepo, 'src/shared/dto.ts'),
          "import { makeOrder } from '../orders/orderService.js';\nexport interface OrderDto { id: string; }\nexport const sample = makeOrder();\n",
        );
        const foundationFail = evaluateItemArchitectureGate(db, item.id, { workspaceDir: autoRepo });
        expect(foundationFail.overallStatus).toBe('fail');
        expect(foundationFail.canReleaseGate).toBe(false);
        expect(
          foundationFail.evaluations.find((e) => e.targetId === 'builtin:foundation-one-way')?.status,
        ).toBe('fail');
        // Single-owner deduplication: waiving `builtin:foundation-one-way` ONCE releases the gate without double-blocking!
        const waivedFoundation = saveItemArchWaiver(db, item.id, {
          projectKey: proj.projectKey,
          workspaceDir: autoRepo,
          targetId: 'builtin:foundation-one-way',
          reason: 'Temporary migration bridge approved by user',
        });
        expect(waivedFoundation.overallStatus).toBe('waived');
        expect(waivedFoundation.canReleaseGate).toBe(true);

        // 3. AI adds `node:fs` inside isomorphic `src/shared` -> caught automatically by `builtin:shared-no-node`!
        writeFileSync(
          join(autoRepo, 'src/shared/dto.ts'),
          "import { existsSync } from 'node:fs';\nexport interface OrderDto { id: string; }\nexport const ok = existsSync('.');\n",
        );
        const sharedNodeFail = evaluateItemArchitectureGate(db, item.id, { workspaceDir: autoRepo });
        expect(sharedNodeFail.overallStatus).toBe('fail');
        expect(sharedNodeFail.canReleaseGate).toBe(false);
        expect(
          sharedNodeFail.evaluations.find((e) => e.targetId === 'builtin:shared-no-node')?.status,
        ).toBe('fail');
      } finally {
        db.close();
      }
    });
  }
});
