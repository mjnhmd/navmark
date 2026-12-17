/**
 * Local AI coding-agent integration (`claude-code`, `codex`, `cursor`, `windsurf`).
 *
 * Strictly respects `NAVMARK_AGENT_HOME` so tests and isolated installs never touch real `~/` dotfiles.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  installAgentInstructions,
  type AgentTarget,
} from './agentInstructions.js';

export const SUPPORTED_AGENTS = ['claude-code', 'codex', 'cursor', 'windsurf'] as const;
export type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];

export const NAVMARK_SKILL = `---
name: navmark
description: NavMark multi-repo engineering memory, work-item ledger, local AI session history search, and anti-hallucination verification assistant. Use when starting feature/bug work, querying project architecture topics or narrow-cue guardrail rules, searching past Claude/Codex transcripts, or recording attested verification checks.
---

# NavMark Engineering Workflow Skill

1. **Load Work Context**:
   - \`navmark context "<question or goal>" --project <key|alias> --json\`
   - \`navmark context --item <REQ-xxxx|BUG-xxxx> --json\`
   - \`navmark resume --json\`
2. **Search Local Session History**:
   - \`navmark history search "<keywords>" --json\`
   - \`navmark history show <sessionId> --harness <claude|codex> --json\`
   - \`navmark history wip|how|fix|blame --json\`
3. **Query Guardrail Rules & Root Causes**:
   - \`navmark exp --q "<symptom or module>" --project <key> --json\`
4. **Update Ledger & Run Attested Verification**:
   - \`navmark item update <ID> --progress "<summary>" --next "<next>" --json\`
   - \`navmark verify <ID> --label "<trusted-command-label>" --json\`
`;

export function agentHome(): string {
  return process.env.NAVMARK_AGENT_HOME?.trim() || homedir();
}

export interface AgentConnectionTarget {
  name: SupportedAgent;
  agentsPath: string;
  skillPath: string | null;
  installed: boolean;
}

export interface AgentConnectionResult extends AgentConnectionTarget {
  agentsAction: 'appended' | 'replaced' | 'unchanged' | 'would-append' | 'would-replace';
  skillAction:
    | 'created'
    | 'updated'
    | 'unchanged'
    | 'would-create'
    | 'would-update'
    | 'not-applicable';
  current: boolean;
}

export function agentTargets(
  home = agentHome(),
  names: readonly SupportedAgent[] = ['claude-code', 'codex'],
): AgentConnectionTarget[] {
  return names.map((name): AgentConnectionTarget => {
    if (name === 'claude-code') {
      return {
        name,
        agentsPath: join(home, '.claude', 'CLAUDE.md'),
        skillPath: join(home, '.claude', 'skills', 'navmark', 'SKILL.md'),
        installed: existsSync(join(home, '.claude')),
      };
    }
    if (name === 'codex') {
      return {
        name,
        agentsPath: join(home, '.codex', 'AGENTS.md'),
        skillPath: join(home, '.codex', 'skills', 'navmark', 'SKILL.md'),
        installed: existsSync(join(home, '.codex')),
      };
    }
    if (name === 'cursor') {
      return {
        name,
        agentsPath: join(home, '.cursor', 'rules', 'navmark.mdc'),
        skillPath: null,
        installed: existsSync(join(home, '.cursor')),
      };
    }
    return {
      name,
      agentsPath: join(home, '.codeium', 'windsurf', 'memories', 'global_rules.md'),
      skillPath: null,
      installed: existsSync(join(home, '.codeium', 'windsurf')),
    };
  });
}

function writeSkill(
  path: string,
  content: string,
  dryRun: boolean,
  now = new Date(),
): 'created' | 'updated' | 'unchanged' | 'would-create' | 'would-update' {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (current === content) return 'unchanged';
  const action = current === null ? 'create' : 'update';
  if (dryRun) return action === 'create' ? 'would-create' : 'would-update';
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (current !== null) {
    const stamp = now.toISOString().replace(/\D/g, '').slice(0, 14);
    writeFileSync(`${path}.bak-${stamp}`, current, { mode: 0o600 });
  }
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, path);
  return action === 'create' ? 'created' : 'updated';
}

export function connectAgents(
  targets: AgentConnectionTarget[],
  options: { dryRun?: boolean; skillContent?: string } = {},
): AgentConnectionResult[] {
  if (!options.dryRun) {
    for (const target of targets) {
      mkdirSync(dirname(target.agentsPath), { recursive: true, mode: 0o700 });
    }
  }
  const agents = installAgentInstructions(
    targets.map((target): AgentTarget => ({ name: target.name, path: target.agentsPath })),
    { dryRun: options.dryRun },
  );
  return targets.map((target, index) => {
    const agent = agents[index]!;
    const skillAction = target.skillPath
      ? writeSkill(
          target.skillPath,
          options.skillContent ?? NAVMARK_SKILL,
          options.dryRun === true,
        )
      : 'not-applicable';
    return {
      ...target,
      agentsAction: agent.action,
      skillAction,
      current:
        agent.action === 'unchanged' &&
        (skillAction === 'unchanged' || skillAction === 'not-applicable'),
    };
  });
}
