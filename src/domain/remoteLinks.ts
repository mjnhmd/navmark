/**
 * Deterministic remote repository URL derivation (repo home, branch tree, commit, and compare diff).
 *
 * Supports GitHub, GitLab (cloud & self-hosted `gitlab.*`), Gitea/Forgejo, Bitbucket, and Gitee.
 * Unknown hosts receive `repoUrl` only — never fabricated path layouts.
 */

import { parseRepoRef } from './projectKey.js';

export type RemoteHostKind = 'github' | 'gitlab' | 'gitee' | 'gitea' | 'bitbucket' | 'unknown';

export interface BranchRemoteLinks {
  repoUrl: string | null;
  branchUrl: string | null;
  commitUrl: string | null;
  compareUrl: string | null;
  baseBranch: string | null;
  compareNote: string | null;
}

export function repoBaseOf(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null;
  const ref = parseRepoRef(remoteUrl);
  return ref ? ref.remoteUrl : null;
}

export function remoteKindOf(repoUrl: string): RemoteHostKind {
  try {
    const host = new URL(repoUrl).hostname.toLowerCase();
    if (host === 'github.com' || host.endsWith('.github.com') || host.includes('github.')) {
      return 'github';
    }
    if (host === 'gitlab.com' || host.includes('gitlab')) {
      return 'gitlab';
    }
    if (host === 'gitee.com' || host.endsWith('.gitee.com')) {
      return 'gitee';
    }
    if (host === 'bitbucket.org' || host.includes('bitbucket')) {
      return 'bitbucket';
    }
    if (host === 'codeberg.org' || host.includes('gitea') || host.includes('forgejo')) {
      return 'gitea';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function encodeRefPath(ref: string): string {
  return ref
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function branchRemoteLinks(input: {
  remoteUrl: string | null | undefined;
  defaultBranch: string | null | undefined;
  branchName: string;
  commitSha?: string | null;
}): BranchRemoteLinks {
  const repoUrl = repoBaseOf(input.remoteUrl);
  const baseBranch = input.defaultBranch?.trim() || null;
  if (!repoUrl) {
    return {
      repoUrl: null,
      branchUrl: null,
      commitUrl: null,
      compareUrl: null,
      baseBranch,
      compareNote: 'No remote URL recorded',
    };
  }

  const kind = remoteKindOf(repoUrl);
  const branchEnc = encodeRefPath(input.branchName);
  const sha = input.commitSha?.trim() || null;

  if (kind === 'unknown') {
    return {
      repoUrl,
      branchUrl: null,
      commitUrl: null,
      compareUrl: null,
      baseBranch,
      compareNote: 'Unrecognized Git hosting provider; showing repository root URL only',
    };
  }

  let branchUrl: string | null = null;
  let commitUrl: string | null = null;
  let compareUrl: string | null = null;
  let compareNote: string | null = null;

  if (kind === 'gitlab') {
    branchUrl = `${repoUrl}/-/tree/${branchEnc}`;
    if (sha) commitUrl = `${repoUrl}/-/commit/${encodeURIComponent(sha)}`;
    if (baseBranch && baseBranch !== input.branchName) {
      compareUrl = `${repoUrl}/-/compare/${encodeRefPath(baseBranch)}...${branchEnc}`;
    }
  } else if (kind === 'github' || kind === 'gitee') {
    branchUrl = `${repoUrl}/tree/${branchEnc}`;
    if (sha) commitUrl = `${repoUrl}/commit/${encodeURIComponent(sha)}`;
    if (baseBranch && baseBranch !== input.branchName) {
      compareUrl = `${repoUrl}/compare/${encodeRefPath(baseBranch)}...${branchEnc}`;
    }
  } else if (kind === 'gitea') {
    branchUrl = `${repoUrl}/src/branch/${branchEnc}`;
    if (sha) commitUrl = `${repoUrl}/commit/${encodeURIComponent(sha)}`;
    if (baseBranch && baseBranch !== input.branchName) {
      compareUrl = `${repoUrl}/compare/${encodeRefPath(baseBranch)}...${branchEnc}`;
    }
  } else if (kind === 'bitbucket') {
    branchUrl = `${repoUrl}/src/${branchEnc}`;
    if (sha) commitUrl = `${repoUrl}/commits/${encodeURIComponent(sha)}`;
    if (baseBranch && baseBranch !== input.branchName) {
      compareUrl = `${repoUrl}/branches/compare/${branchEnc}%0D${encodeRefPath(baseBranch)}`;
    }
  }

  if (!baseBranch) {
    compareNote = 'Default branch unknown; compare link omitted';
  } else if (baseBranch === input.branchName) {
    compareNote = 'Branch equals default branch';
  }

  return {
    repoUrl,
    branchUrl,
    commitUrl,
    compareUrl,
    baseBranch,
    compareNote,
  };
}
