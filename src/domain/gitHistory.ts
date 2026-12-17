import type { Db } from '../db/index.js';
import { gitOrThrow } from '../indexer/git.js';
import { NotFoundError, ValidationError } from './errors.js';
import { nowIso } from './ids.js';
import { getItemDetail } from './items.js';
import { redactText } from './projectKey.js';
import { requireProject } from './projects.js';
import type { CommitRecord, GitCommitDetail, GitHistoryPage } from './types.js';

const FORMAT = '%H%x1f%aN%x1f%aI%x1f%cI%x1f%P%x1f%s%x1e';
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;

export function validateSha(sha: string): string {
  if (!SHA.test(sha)) {
    throw new ValidationError('Commit identifier must be a full 40- or 64-char hex SHA');
  }
  return sha.toLowerCase();
}

export function validateRef(ref: string): string {
  if (
    !ref ||
    ref.length > 250 ||
    ref.startsWith('-') ||
    /[\s~^:?*[\]\\\x00-\x1f]/.test(ref) ||
    ref.includes('..') ||
    ref.includes('@{')
  ) {
    throw new ValidationError('Invalid Git ref / branch name');
  }
  return ref;
}

function checkouts(
  db: Db,
  key: string,
): { id: number; path: string; deviceId: string | null }[] {
  const project = requireProject(db, key);
  return db
    .prepare<{ id: number; path: string; deviceId: string | null }>(
      `SELECT id, COALESCE(local_path, path) AS path, device_id AS deviceId
         FROM checkout WHERE project_id = ? AND kind <> 'folder'
        ORDER BY state = 'ok' DESC,
                 (device_id IS NULL AND path NOT LIKE 'navmark-device://%') DESC,
                 kind = 'clone' DESC, id`,
    )
    .all(project.id);
}

export function readProjectGit(
  db: Db,
  key: string,
  args: string[],
  checkoutId?: number,
): string {
  let error = 'Project has no readable local Git checkout';
  const options = checkouts(db, key).filter(
    (c) => checkoutId === undefined || c.id === checkoutId,
  );
  if (checkoutId !== undefined && !options.length) {
    throw new ValidationError('Checkout does not belong to selected project');
  }
  for (const { path, deviceId } of options) {
    if (deviceId) {
      error =
        'Checkout resides on a remote collector device; use remote repository links for diffs';
      continue;
    }
    try {
      return gitOrThrow(path, args, { root: path, timeoutMs: 15_000, osReadOnly: true });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  throw new ValidationError(redactText(error));
}

export function resolveGitBranch(
  db: Db,
  key: string,
  name: string,
  checkoutId?: number,
): { sha: string; checkoutId: number } {
  const ref = validateRef(name);
  for (const checkout of checkouts(db, key).filter(
    (c) => checkoutId === undefined || c.id === checkoutId,
  )) {
    if (checkout.deviceId) {
      const branch = db
        .prepare<{ head_sha: string | null }>(
          'SELECT head_sha FROM branch WHERE checkout_id = ? AND name = ?',
        )
        .get(checkout.id, name);
      if (branch?.head_sha) {
        return { sha: validateSha(branch.head_sha), checkoutId: checkout.id };
      }
      continue;
    }
    try {
      const sha = validateSha(
        readProjectGit(
          db,
          key,
          ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
          checkout.id,
        ).trim(),
      );
      return { sha, checkoutId: checkout.id };
    } catch {
      // try next clone
    }
  }
  throw new ValidationError('Branch not found in any registered checkout for this project');
}

export function parseCommitLog(
  text: string,
  projectKey: string,
  branch: string | null = null,
): CommitRecord[] {
  return text
    .split('\x1e')
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((record) => {
      const [sha, author, authoredAt, committedAt, parents, ...subject] = record.split('\x1f');
      if (!sha || !SHA.test(sha)) return [];
      return [
        {
          sha,
          author: redactText(author ?? ''),
          authoredAt: authoredAt || null,
          committedAt: committedAt || null,
          parents: (parents ?? '').split(' ').filter(Boolean),
          subject: redactText(subject.join('\x1f')),
          branch,
          observedAt: nowIso(),
          projectKey,
        },
      ];
    });
}

export function historyPage(
  db: Db,
  key: string,
  options: {
    branch?: string;
    offset?: number;
    limit?: number;
    tip?: string;
    base?: string;
    checkoutId?: number;
  } = {},
): GitHistoryPage {
  const project = requireProject(db, key);
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 30;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 1_000_000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new ValidationError('Invalid pagination parameters');
  }
  const branch = options.branch ? validateRef(options.branch) : undefined;
  const available = checkouts(db, key);
  const checkoutId = options.checkoutId ?? available[0]?.id;
  if (
    options.checkoutId !== undefined &&
    !available.some((c) => c.id === options.checkoutId)
  ) {
    throw new ValidationError('Checkout does not belong to selected project');
  }
  const read = (args: string[]) => readProjectGit(db, key, args, checkoutId);
  const scope = options.tip
    ? `${options.base ? `${validateRef(options.base)}..` : ''}${validateSha(options.tip)}`
    : (branch ?? '--all');
  try {
    const branches = read(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])
      .split('\n')
      .filter(Boolean)
      .filter((r) => !r.endsWith('/HEAD'));
    let revision = scope;
    if (options.base && options.tip) {
      const baseSha = read([
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${options.base}^{commit}`,
      ]).trim();
      revision = `${validateSha(baseSha)}..${validateSha(options.tip)}`;
    } else if (branch) {
      revision = validateSha(
        read(['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`]).trim(),
      );
    }
    const log = read([
      'log',
      '--date-order',
      `--skip=${offset}`,
      `--max-count=${limit + 1}`,
      `--format=${FORMAT}`,
      revision,
      '--',
    ]);
    const commits = parseCommitLog(log, project.projectKey, branch ?? null);
    return {
      commits: commits.slice(0, limit).map((c) => ({ ...c, checkoutId })),
      nextOffset: commits.length > limit ? offset + limit : null,
      branches,
      mode: 'local',
      warning: null,
      scope,
      checkouts: available,
      checkoutId,
    };
  } catch (error) {
    if ((options.tip || branch) && !available.some((checkout) => checkout.deviceId)) {
      throw error;
    }
    const filter = branch ? ' AND path = ?' : options.tip ? ' AND commit_sha = ?' : '';
    const rows = db
      .prepare<CommitRecord>(
        `SELECT commit_sha AS sha, excerpt AS subject, path AS branch, observed_at AS observedAt,
                id AS sourceId, ? AS projectKey
           FROM source
          WHERE kind = 'commit' AND project_id = ? AND commit_sha IS NOT NULL${filter}
          ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(
        project.projectKey,
        project.id,
        ...(branch ? [branch] : options.tip ? [options.tip] : []),
        limit + 1,
        offset,
      );
    const recordedBranches = db
      .prepare<{ name: string }>(
        'SELECT DISTINCT b.name FROM branch b JOIN checkout c ON c.id = b.checkout_id WHERE c.project_id = ? ORDER BY b.name',
      )
      .all(project.id);
    return {
      commits: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
      branches: recordedBranches.map((row) => row.name),
      mode: 'snapshot',
      warning: `Local Git unreadable; showing indexed snapshot only: ${redactText(error instanceof Error ? error.message : String(error))}`,
      scope: 'snapshot',
      checkouts: available,
      checkoutId,
    };
  }
}

export function commitDetail(
  db: Db,
  key: string,
  inputSha: string,
  checkoutId?: number,
): GitCommitDetail {
  const sha = validateSha(inputSha);
  const project = requireProject(db, key);
  if (
    checkouts(db, key)
      .filter((checkout) => checkoutId === undefined || checkout.id === checkoutId)
      .every((checkout) => checkout.deviceId)
  ) {
    const snapshot = storeCommitEvidence(db, key, sha, checkoutId).commit;
    return {
      ...snapshot,
      message: `${snapshot.subject}\n\n(Remote device snapshot; inspect full diff on remote Git host.)`,
      files: [],
      diff: '',
      truncated: false,
    };
  }
  const read = (args: string[]) => readProjectGit(db, key, args, checkoutId);
  const records = parseCommitLog(
    read(['show', '-s', `--format=${FORMAT}`, sha, '--']),
    project.projectKey,
  );
  const record = records[0];
  if (!record) throw new NotFoundError('Commit not found in local checkout');
  const message = redactText(read(['show', '-s', '--format=%B', sha, '--']).trim());
  const files = read([
    'diff-tree',
    '--no-commit-id',
    '--name-status',
    '-r',
    '--root',
    sha,
    '--',
  ]);
  const diff = redactText(
    read([
      'show',
      '--format=',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--stat',
      '--patch',
      '--find-renames',
      sha,
      '--',
    ]),
  );
  return {
    ...record,
    message,
    files: redactText(files).split('\n').filter(Boolean),
    diff: diff.slice(0, 240_000),
    truncated: diff.length > 240_000,
  };
}

export function storeCommitEvidence(
  db: Db,
  key: string,
  inputSha: string,
  checkoutId?: number,
): { sourceId: number; commit: CommitRecord } {
  const sha = validateSha(inputSha);
  const project = requireProject(db, key);
  const snapshot = db
    .prepare<{
      id: number;
      excerpt: string;
      path: string | null;
      observed_at: string;
      checkout_id: number | null;
      device_id: string | null;
    }>(
      `SELECT s.id, s.excerpt, s.path, s.observed_at, s.checkout_id, c.device_id
         FROM source s LEFT JOIN checkout c ON c.id = s.checkout_id
        WHERE s.project_id = ? AND s.kind = 'commit' AND s.commit_sha = ?
        LIMIT 1`,
    )
    .get(project.id, sha);
  if (
    checkoutId !== undefined &&
    !checkouts(db, key).some((checkout) => checkout.id === checkoutId)
  ) {
    throw new ValidationError('Checkout does not belong to selected project');
  }
  if (
    snapshot &&
    (snapshot.device_id || checkouts(db, key).every((checkout) => checkout.deviceId))
  ) {
    return {
      sourceId: snapshot.id,
      commit: {
        sha,
        subject: snapshot.excerpt,
        branch: snapshot.path,
        observedAt: snapshot.observed_at,
        projectKey: project.projectKey,
        checkoutId: checkoutId ?? snapshot.checkout_id ?? undefined,
        sourceId: snapshot.id,
      },
    };
  }
  const record = parseCommitLog(
    readProjectGit(db, key, ['show', '-s', `--format=${FORMAT}`, sha, '--'], checkoutId),
    project.projectKey,
  )[0];
  if (!record) throw new NotFoundError('Commit does not exist');
  const existing = db
    .prepare<{ id: number }>(
      "SELECT id FROM source WHERE project_id = ? AND kind = 'commit' AND commit_sha = ?",
    )
    .get(project.id, sha);
  if (existing) return { sourceId: existing.id, commit: record };
  const result = db
    .prepare(
      `INSERT INTO source (kind, project_id, commit_sha, excerpt, source_version, observed_at, state)
       VALUES ('commit', ?, ?, ?, ?, ?, 'available')`,
    )
    .run(project.id, sha, record.subject, sha, nowIso());
  return { sourceId: Number(result.lastInsertRowid), commit: record };
}

export function itemBranchHistory(db: Db, id: string, index: number, offset = 0): GitHistoryPage {
  const item = getItemDetail(db, id);
  const link = item.branches.find((b) => b.id === index);
  if (!link?.projectKey) throw new NotFoundError('Linked branch with project not found');
  let tip = link.commitSha;
  if (!tip) {
    tip = readProjectGit(
      db,
      link.projectKey,
      ['rev-parse', '--verify', '--end-of-options', `${validateRef(link.branchName)}^{commit}`],
      link.checkoutId ?? undefined,
    ).trim();
  }
  const project = requireProject(db, link.projectKey);
  const checkout = db
    .prepare<{ default_branch: string }>(
      `SELECT default_branch FROM checkout WHERE project_id = ? AND default_branch IS NOT NULL
        ORDER BY id = ? DESC, id LIMIT 1`,
    )
    .get(project.id, link.checkoutId ?? -1);
  let base: string | undefined;
  if (checkout?.default_branch && checkout.default_branch !== link.branchName) {
    for (const ref of [checkout.default_branch, `origin/${checkout.default_branch}`]) {
      try {
        base = validateSha(
          readProjectGit(
            db,
            link.projectKey,
            ['rev-parse', '--verify', '--end-of-options', `${validateRef(ref)}^{commit}`],
            link.checkoutId ?? undefined,
          ).trim(),
        );
        break;
      } catch {
        // try next baseline candidate
      }
    }
  }
  const result = historyPage(db, link.projectKey, {
    tip: validateSha(tip),
    base,
    offset,
    branch: checkouts(db, link.projectKey).some((co) => co.deviceId)
      ? link.branchName
      : undefined,
    checkoutId: link.checkoutId ?? undefined,
  });
  if (result.mode === 'snapshot') {
    return {
      ...result,
      warning: 'Showing indexed branch & commit snapshot only; use remote compare link for complete diff.',
    };
  }
  return {
    ...result,
    warning: base
      ? 'Showing commit range relative to local default branch baseline.'
      : 'No local baseline branch found; showing full branch ancestry.',
  };
}
