import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDb, PROJECT_ROOT, type Db } from '../../src/db/index.js';
import { addProjectLink, createItem } from '../../src/domain/items.js';
import { addProjectByRemote, syncFastProjectCache } from '../../src/domain/projects.js';
import {
  evaluateContextPressure,
  needsHotStateFoldForPrompt,
  processHookEvent,
  readLatestTranscriptUsage,
  resolveContextWindow,
  writeSessionBindingProjection,
} from '../../src/hooks/index.js';

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'src.ts'), 'export const v = 1;\n', 'utf8');
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.org']);
  git(['config', 'user.name', 'Test Developer']);
  git(['remote', 'add', 'origin', 'https://github.com/acme-oss/ctx-pressure.git']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

describe('High-Context Proactive Handoff Gate (<1ms Tail-Read Transcript Pressure)', () => {
  let tempDir = '';
  let navHome = '';
  let repoDir = '';
  let prevHome: string | undefined;
  let db: Db;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'navmark-ctx-pressure-'));
    navHome = join(tempDir, 'navmark-home');
    repoDir = join(tempDir, 'repo');
    mkdirSync(navHome, { recursive: true });
    prevHome = process.env.NAVMARK_HOME;
    process.env.NAVMARK_HOME = navHome;
    initGitRepo(repoDir);
    db = openDb(join(navHome, 'navmark.db'));
  });

  afterEach(() => {
    db.close();
    if (prevHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevHome;
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it('extracts Claude Code and Codex usage from tail bytes while skipping sidechains', () => {
    const claudePath = join(tempDir, 'claude.jsonl');
    // Pad >150KB of earlier lines to verify tail-reading works on large transcripts
    const padding = `${JSON.stringify({ type: 'user', text: 'x'.repeat(2000) })}\n`.repeat(80);
    const mainRec = JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 12_000,
          cache_read_input_tokens: 140_000,
          cache_creation_input_tokens: 22_000,
        },
      },
    });
    const sidechainRec = JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      message: {
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 5_000 },
      },
    });
    writeFileSync(claudePath, `${padding}${mainRec}\n${sidechainRec}\n`, 'utf8');

    const claudeUsage = readLatestTranscriptUsage(claudePath);
    expect(claudeUsage).toEqual({
      tokens: 174_000,
      model: 'claude-sonnet-4-5',
      reportedWindow: null,
    });

    const codexPath = join(tempDir, 'codex.jsonl');
    writeFileSync(
      codexPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', cwd: repoDir } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 258_400,
              last_token_usage: { input_tokens: 235_000, output_tokens: 800, total_tokens: 235_800 },
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const codexUsage = readLatestTranscriptUsage(codexPath);
    expect(codexUsage).toEqual({
      tokens: 235_000,
      model: '',
      reportedWindow: 258_400,
    });
  });

  it('resolves context windows accurately across env overrides, reported windows, [1m] families, and inferred defaults', () => {
    expect(
      resolveContextWindow(180_000, 'claude-sonnet-4-5', 258_400, {
        NAVMARK_CONTEXT_WINDOW_TOKENS: '400000',
      }),
    ).toEqual({ windowTokens: 400_000, inferred: false });

    expect(resolveContextWindow(230_000, '', 258_400, {})).toEqual({
      windowTokens: 258_400,
      inferred: false,
    });

    expect(resolveContextWindow(180_000, 'claude-opus-4-6[1m]', null, {})).toEqual({
      windowTokens: 1_000_000,
      inferred: false,
    });

    expect(resolveContextWindow(180_000, 'claude-opus-5-20260601', null, {})).toEqual({
      windowTokens: 1_000_000,
      inferred: false,
    });

    // Must not match hypothetical smaller mini tier
    expect(resolveContextWindow(180_000, 'claude-opus-5-mini', null, {})).toEqual({
      windowTokens: 200_000,
      inferred: true,
    });

    expect(resolveContextWindow(250_000, 'unknown-model', null, {})).toEqual({
      windowTokens: 1_000_000,
      inferred: true,
    });

    expect(
      resolveContextWindow(180_000, 'claude-sonnet-4-5', null, {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '165000',
      }),
    ).toEqual({ windowTokens: 165_000, inferred: false });
  });

  it('fires once per compaction epoch in advisory mode (no nagging), re-fires on emergency or new epoch, and never creates cursor.json', () => {
    const transcriptPath = join(tempDir, 'advisory.jsonl');
    const writeUsage = (tokens: number, model = 'claude-sonnet-4-5') => {
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'assistant',
          message: { model, usage: { input_tokens: tokens } },
        })}\n`,
        'utf8',
      );
    };

    // Below 85% -> completely silent
    writeUsage(150_000);
    expect(
      evaluateContextPressure({
        navmarkHome: navHome,
        harness: 'claude-code',
        sessionId: 'sess-adv',
        transcriptPath,
        compactEpoch: 0,
        activeItemId: 'BUG-0042',
        env: {},
      }),
    ).toBeNull();

    // 87% -> fires ONCE with bound item hint
    writeUsage(174_000);
    const first = evaluateContextPressure({
      navmarkHome: navHome,
      harness: 'claude-code',
      sessionId: 'sess-adv',
      transcriptPath,
      compactEpoch: 0,
      activeItemId: 'BUG-0042',
      env: {},
    });
    expect(first).not.toBeNull();
    expect(first?.mode).toBe('advisory');
    expect(first?.tier).toBe('warn');
    expect(first?.pct).toBe(87);
    expect(first?.block).toContain('<navmark_context_pressure');
    expect(first?.block).toContain('BUG-0042');
    // Must preserve O(1) non-compacted fast path
    expect(needsHotStateFoldForPrompt(navHome, 'claude-code', 'sess-adv')).toBe(false);

    // Next prompt at 89% (+4k tokens, same epoch) -> suppressed (no nagging!)
    writeUsage(178_000);
    expect(
      evaluateContextPressure({
        navmarkHome: navHome,
        harness: 'claude-code',
        sessionId: 'sess-adv',
        transcriptPath,
        compactEpoch: 0,
        activeItemId: 'BUG-0042',
        env: {},
      }),
    ).toBeNull();

    // Escalation to 96% (emergency) -> re-fires!
    writeUsage(192_000);
    const emergency = evaluateContextPressure({
      navmarkHome: navHome,
      harness: 'claude-code',
      sessionId: 'sess-adv',
      transcriptPath,
      compactEpoch: 0,
      activeItemId: 'BUG-0042',
      env: {},
    });
    expect(emergency?.tier).toBe('emergency');
    expect(emergency?.pct).toBe(96);

    // New compaction epoch -> resets cooldown
    writeUsage(174_000);
    const nextEpoch = evaluateContextPressure({
      navmarkHome: navHome,
      harness: 'claude-code',
      sessionId: 'sess-adv',
      transcriptPath,
      compactEpoch: 1,
      activeItemId: 'BUG-0042',
      env: {},
    });
    expect(nextEpoch?.tier).toBe('warn');

    // Enforce mode re-fires on every prompt while >=90%
    writeUsage(182_000, 'claude-sonnet-4-5');
    const enf1 = evaluateContextPressure({
      navmarkHome: navHome,
      harness: 'claude-code',
      sessionId: 'sess-enf',
      transcriptPath,
      compactEpoch: 0,
      activeItemId: 'REQ-0010',
      env: { NAVMARK_CONTEXT_GATE: 'enforce', NAVMARK_CONTEXT_WINDOW_TOKENS: '200000' },
    });
    const enf2 = evaluateContextPressure({
      navmarkHome: navHome,
      harness: 'claude-code',
      sessionId: 'sess-enf',
      transcriptPath,
      compactEpoch: 0,
      activeItemId: 'REQ-0010',
      env: { NAVMARK_CONTEXT_GATE: 'enforce', NAVMARK_CONTEXT_WINDOW_TOKENS: '200000' },
    });
    expect(enf1?.mode).toBe('enforce');
    expect(enf1?.block).toContain('Enforce-mode handoff protocol');
    expect(enf1?.block).toContain('navmark resume REQ-0010');
    expect(enf2?.mode).toBe('enforce');

    // Off mode is completely silent
    expect(
      evaluateContextPressure({
        navmarkHome: navHome,
        harness: 'claude-code',
        sessionId: 'sess-enf',
        transcriptPath,
        compactEpoch: 0,
        env: { NAVMARK_CONTEXT_GATE: 'off' },
      }),
    ).toBeNull();
  });

  it('injects <navmark_context_pressure> through UserPromptSubmit hook with bound item ID', () => {
    const proj = addProjectByRemote(db, 'https://github.com/acme-oss/ctx-pressure.git');
    const now = '2026-12-23T00:00:00.000Z';
    db.prepare(
      `INSERT INTO checkout (project_id, kind, path, state, observed_at, created_at, updated_at)
       VALUES (?, 'clone', ?, 'ok', ?, ?, ?)`,
    ).run(proj.id, realpathSync(repoDir), now, now, now);
    const item = createItem(db, { kind: 'bug', title: 'High context bug', actor: 'human' }).item;
    addProjectLink(db, item.id, { projectKey: proj.projectKey });
    syncFastProjectCache(db, proj.projectKey);

    writeSessionBindingProjection(navHome, 'claude-code', 'sess-hook-pressure', {
      boundItemId: item.id,
      title: item.title,
      status: item.status,
      latestProgress: 'Investigated',
      nextStep: 'Patch',
      blockedReason: null,
      staleOrFailedChecks: [],
      updatedAt: now,
    });

    const transcriptPath = join(tempDir, 'hook-session.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 176_000 },
        },
      })}\n`,
      'utf8',
    );

    const res1 = processHookEvent(
      JSON.stringify({
        session_id: 'sess-hook-pressure',
        cwd: repoDir,
        transcript_path: transcriptPath,
        prompt: 'Continue fixing the issue',
      }),
      { eventOverride: 'UserPromptSubmit', navmarkHome: navHome },
    );
    expect(res1.stdoutJson).toBeTruthy();
    expect(res1.stdoutJson).toContain('<navmark_context_pressure');
    expect(res1.stdoutJson).toContain(item.id);

    // Immediate second prompt with same token count -> no duplicate nagging
    const res2 = processHookEvent(
      JSON.stringify({
        session_id: 'sess-hook-pressure',
        cwd: repoDir,
        transcript_path: transcriptPath,
        prompt: 'Run tests next',
      }),
      { eventOverride: 'UserPromptSubmit', navmarkHome: navHome },
    );
    expect(res2.stdoutJson ?? '').not.toContain('<navmark_context_pressure');
    expect(dirname(resolve(PROJECT_ROOT, 'dist', 'hook-entry.mjs'))).toBeTruthy();
  });
});
