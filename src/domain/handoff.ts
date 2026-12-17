/**
 * Read-only QA / Release Handoff document builder (`buildHandoff`, `writeHandoff`).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Db } from '../db/index.js';
import { defaultExportDir } from './export.js';
import { renderHandoffHtml } from './handoffHtml.js';
import { listItems } from './items.js';
import { branchRemoteLinks, remoteKindOf } from './remoteLinks.js';
import type { ItemKind, ItemStatus } from './types.js';

export interface HandoffBranch {
  projectKey: string;
  projectLabel: string;
  repoUrl: string | null;
  branchName: string;
  branchUrl: string | null;
  commitSha: string | null;
  commitUrl: string | null;
  compareUrl: string | null;
  baseBranch: string | null;
  observedAt: string;
}

export interface HandoffEntry {
  id: string;
  kind: ItemKind;
  title: string;
  status: ItemStatus;
  priority: number;
  description: string;
  projects: string[];
  branches: HandoffBranch[];
  impact: string | null;
  testFocus: string | null;
  acceptance: string | null;
  latestProgress: string | null;
  nextStep: string | null;
  blockedReason: string | null;
  trackerKey: string | null;
  statusChangedAt: string | null;
  updatedAt: string;
}

export interface HandoffStats {
  total: number;
  requirements: number;
  bugs: number;
  withBranch: number;
  withoutBranch: number;
  projectCount: number;
  branchCount: number;
}

export interface HandoffDoc {
  generatedAt: string;
  status: ItemStatus;
  entries: HandoffEntry[];
  stats: HandoffStats;
  warnings: string[];
}

interface BranchRow {
  item_id: string;
  branch_name: string;
  commit_sha: string | null;
  observed_at: string;
  project_key: string | null;
  display_name: string | null;
  alias: string | null;
  remote_url: string | null;
  default_branch: string | null;
}

interface ProjectLinkRow {
  item_id: string;
  project_key: string;
  display_name: string;
  alias: string | null;
}

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function projectLabelOf(
  displayName: string | null,
  alias: string | null,
  projectKey: string,
): string {
  return trimmed(alias) ?? trimmed(displayName) ?? projectKey;
}

function buildBranch(row: BranchRow): HandoffBranch {
  const projectKey = trimmed(row.project_key) ?? 'unknown';
  const sha = trimmed(row.commit_sha);
  const links = branchRemoteLinks({
    remoteUrl: row.remote_url,
    defaultBranch: row.default_branch,
    branchName: row.branch_name,
    commitSha: sha,
  });
  return {
    projectKey,
    projectLabel: projectLabelOf(row.display_name, row.alias, projectKey),
    repoUrl: links.repoUrl,
    branchName: row.branch_name,
    branchUrl: links.branchUrl,
    commitSha: sha,
    commitUrl: links.commitUrl,
    compareUrl: links.compareUrl,
    baseBranch: links.baseBranch,
    observedAt: row.observed_at,
  };
}

export function buildHandoff(
  db: Db,
  options: { status?: ItemStatus; at?: string } = {},
): HandoffDoc {
  const status = options.status ?? 'pending_test';
  const generatedAt = options.at ?? new Date().toISOString();
  const items = listItems(db, { statuses: [status], limit: 1000 });
  const ids = items.map((item) => item.id);
  const placeholders = ids.map(() => '?').join(',');

  const branchRows =
    ids.length === 0
      ? []
      : db
          .prepare<BranchRow>(
            `SELECT ib.item_id, ib.branch_name, ib.commit_sha, ib.observed_at,
                    p.project_key, p.display_name, p.alias,
                    c.remote_url, c.default_branch
               FROM item_branch ib
               LEFT JOIN checkout c ON c.id = ib.checkout_id
               LEFT JOIN project p ON p.id = COALESCE(ib.project_id, c.project_id)
              WHERE ib.item_id IN (${placeholders})
              ORDER BY ib.item_id, ib.id`,
          )
          .all(...ids);

  const projectRows =
    ids.length === 0
      ? []
      : db
          .prepare<ProjectLinkRow>(
            `SELECT ip.item_id, p.project_key, p.display_name, p.alias
               FROM item_project ip JOIN project p ON p.id = ip.project_id
              WHERE ip.item_id IN (${placeholders})
              ORDER BY p.project_key`,
          )
          .all(...ids);

  const statusChangedRows =
    ids.length === 0
      ? []
      : db
          .prepare<{ item_id: string; at: string | null }>(
            `SELECT item_id, MAX(at) AS at FROM item_revision
              WHERE field = 'status' AND item_id IN (${placeholders})
              GROUP BY item_id`,
          )
          .all(...ids);

  const branchesByItem = new Map<string, HandoffBranch[]>();
  for (const row of branchRows) {
    const bucket = branchesByItem.get(row.item_id) ?? [];
    bucket.push(buildBranch(row));
    branchesByItem.set(row.item_id, bucket);
  }

  const projectsByItem = new Map<string, string[]>();
  for (const row of projectRows) {
    const bucket = projectsByItem.get(row.item_id) ?? [];
    bucket.push(projectLabelOf(row.display_name, row.alias, row.project_key));
    projectsByItem.set(row.item_id, bucket);
  }

  const statusChangedByItem = new Map<string, string>();
  for (const row of statusChangedRows) {
    if (row.at) statusChangedByItem.set(row.item_id, row.at);
  }

  const entries: HandoffEntry[] = items.map((item) => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    status: item.status,
    priority: item.priority,
    description: item.description,
    projects: projectsByItem.get(item.id) ?? [],
    branches: branchesByItem.get(item.id) ?? [],
    impact: trimmed(item.impact),
    testFocus: trimmed(item.testFocus),
    acceptance: trimmed(item.acceptance),
    latestProgress: trimmed(item.latestProgress),
    nextStep: trimmed(item.nextStep),
    blockedReason: trimmed(item.blockedReason),
    trackerKey: trimmed(item.trackerKey),
    statusChangedAt: statusChangedByItem.get(item.id) ?? null,
    updatedAt: item.updatedAt,
  }));

  const branchList = entries.flatMap((entry) => entry.branches);
  const projectKeys = new Set(branchList.map((branch) => branch.projectKey));
  for (const entry of entries) for (const name of entry.projects) projectKeys.add(name);

  const withBranch = entries.filter((entry) => entry.branches.length > 0).length;
  const withoutBranch = entries.length - withBranch;

  const warnings: string[] = [];
  if (withoutBranch > 0) {
    warnings.push(
      `${withoutBranch} / ${entries.length} item(s) have no linked branch recorded (use \`navmark item apply\` to attach branches).`,
    );
  }
  const noProject = entries.filter((entry) => entry.projects.length === 0).length;
  if (noProject > 0) {
    warnings.push(`${noProject} item(s) have no linked repository.`);
  }
  const unknownHosts = new Set(
    branchList
      .filter((branch) => branch.repoUrl !== null && remoteKindOf(branch.repoUrl) === 'unknown')
      .map((b) => b.repoUrl),
  );
  if (unknownHosts.size > 0) {
    warnings.push(
      `${unknownHosts.size} remote host(s) are not GitHub / GitLab / Gitee; branch & compare links omitted: ${[...unknownHosts].join(', ')}.`,
    );
  }
  const noBase = branchList.filter((branch) => branch.compareUrl === null).length;
  if (noBase > 0) {
    warnings.push(`${noBase} branch link(s) lack a default base branch for Diff URL generation.`);
  }
  const noTestFocus = entries.filter((entry) => entry.testFocus === null).length;
  if (noTestFocus > 0) {
    warnings.push(
      `${noTestFocus} / ${entries.length} item(s) have no testFocus filled (\`navmark item update --test-focus\`).`,
    );
  }

  return {
    generatedAt,
    status,
    entries,
    stats: {
      total: entries.length,
      requirements: entries.filter((entry) => entry.kind === 'requirement').length,
      bugs: entries.filter((entry) => entry.kind === 'bug').length,
      withBranch,
      withoutBranch,
      projectCount: projectKeys.size,
      branchCount: branchList.length,
    },
    warnings,
  };
}

export interface HandoffWriteResult {
  path: string;
  bytes: number;
  doc: HandoffDoc;
}

export function writeHandoff(
  db: Db,
  options: { status?: ItemStatus; out?: string; dir?: string; at?: string } = {},
): HandoffWriteResult {
  const at = options.at ?? new Date().toISOString();
  const doc = buildHandoff(db, { status: options.status, at });
  const html = renderHandoffHtml(doc);
  const dir = options.dir ?? defaultExportDir(at);
  mkdirSync(dir, { recursive: true });
  const path = options.out ?? resolve(dir, 'handoff.html');
  writeFileSync(path, html, 'utf8');
  return { path, bytes: Buffer.byteLength(html, 'utf8'), doc };
}
