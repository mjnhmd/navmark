/**
 * Isomorphic deep-link builders and concise handoff launch instructions (shared between Node & Web UI).
 */

import type { BuiltinLaunchTarget, ItemKind, LaunchTarget, LocaleCode } from './types.js';

export const LAUNCH_TARGET_LABELS: Record<BuiltinLaunchTarget, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
};

export const LAUNCH_TARGET_HINTS: Record<BuiltinLaunchTarget, { en: string; 'zh-CN': string }> = {
  claude: {
    en: 'Open Claude Desktop (Code) with workspace folder and prefilled prompt (does not auto-send)',
    'zh-CN': '打开 Claude Desktop (Code) 并预填目录与指令；不会自动发送',
  },
  codex: {
    en: 'Open Codex Desktop with workspace path and prefilled prompt (does not auto-send)',
    'zh-CN': '打开 Codex Desktop 并预填目录与指令；不会自动发送',
  },
  cursor: {
    en: 'Open workspace folder in Cursor and copy handoff prompt to clipboard',
    'zh-CN': '在 Cursor 打开项目工作目录，并将交接指令复制到剪贴板',
  },
  windsurf: {
    en: 'Open workspace folder in Windsurf and copy handoff prompt to clipboard',
    'zh-CN': '在 Windsurf 打开项目工作目录，并将交接指令复制到剪贴板',
  },
};

export function codexThreadUrl(input: { path?: string | null; prompt: string }): string {
  const params = new URLSearchParams();
  if (input.path) params.set('path', input.path);
  params.set('prompt', input.prompt);
  return `codex://threads/new?${params.toString()}`;
}

export function codexResumeThreadUrl(sessionId: string): string {
  return `codex://threads/${encodeURIComponent(sessionId.trim())}`;
}

export function claudeCodeUrl(input: { folder?: string | null; prompt: string }): string {
  const params = new URLSearchParams();
  if (input.prompt) params.set('q', input.prompt);
  if (input.folder?.trim()) params.set('folder', input.folder.trim());
  return `claude://code/new?${params.toString()}`;
}

export function cursorOpenUrl(folder?: string | null): string {
  if (!folder?.trim()) return 'cursor://';
  const normalized = folder.trim().startsWith('/') ? folder.trim() : `/${folder.trim()}`;
  return `cursor://file${encodeURI(normalized)}`;
}

export function windsurfOpenUrl(folder?: string | null): string {
  if (!folder?.trim()) return 'windsurf://';
  const normalized = folder.trim().startsWith('/') ? folder.trim() : `/${folder.trim()}`;
  return `windsurf://file${encodeURI(normalized)}`;
}

export function buildBuiltinDeepLink(
  target: LaunchTarget,
  params: { cwd?: string | null; prompt?: string | null; sessionId?: string | null },
): string | null {
  const prompt = params.prompt ?? '';
  if (target === 'codex') {
    if (params.sessionId && !prompt) return codexResumeThreadUrl(params.sessionId);
    return codexThreadUrl({ path: params.cwd, prompt });
  }
  if (target === 'claude') {
    return claudeCodeUrl({ folder: params.cwd, prompt });
  }
  if (target === 'cursor') {
    return cursorOpenUrl(params.cwd);
  }
  if (target === 'windsurf') {
    return windsurfOpenUrl(params.cwd);
  }
  return null;
}

export function itemLaunchInstruction(
  input: {
    id: string;
    title: string;
    kind: ItemKind;
    projectKey: string | null;
    branch: string | null;
  },
  locale: LocaleCode = 'en',
): string {
  if (locale === 'zh-CN') {
    const kind = input.kind === 'bug' ? 'Bug' : '需求';
    const project = input.projectKey
      ? `项目 ${input.projectKey}${input.branch ? `，目标分支 ${input.branch}` : ''}。`
      : '该事项尚未关联项目，动手前请先确认工作目录。';
    return [
      `在 NavMark 接手${kind} ${input.id}「${input.title}」。`,
      project,
      `请先调用 MCP \`navmark_context\`（或执行 \`navmark item brief ${input.id}\`）读取验收条件、证据与下一步；文档或提交存在不等于验证通过。`,
      '动手前核对工作目录与分支；不要擅自切换分支或执行 git push。',
    ].join('\n');
  }

  const kind = input.kind === 'bug' ? 'bug' : 'requirement';
  const project = input.projectKey
    ? `Project: ${input.projectKey}${input.branch ? ` (target branch: ${input.branch})` : ''}.`
    : 'This item is not linked to a project yet; confirm the working directory first.';
  return [
    `Pick up NavMark ${kind} ${input.id}: "${input.title}".`,
    project,
    `Call MCP \`navmark_context\` with itemId="${input.id}" (or run \`navmark item brief ${input.id}\`) to inspect acceptance criteria, evidence, and next steps; cited docs/commits do not equal verified checks.`,
    'Verify working directory and branch before editing; do not switch branches or run git push autonomously.',
  ].join('\n');
}

export function projectLaunchInstruction(
  input: {
    projectKey: string;
    label: string;
    cwd: string | null;
  },
  locale: LocaleCode = 'en',
): string {
  if (locale === 'zh-CN') {
    return [
      `在 NavMark 接手项目 ${input.projectKey}（${input.label}）。`,
      `先调用 MCP \`navmark_context\`（或运行 \`navmark context "${input.projectKey}" --project ${input.projectKey}\`）了解当前事项、架构知识与历史会话。`,
      input.cwd ? `工作目录：${input.cwd}。` : '本机尚未登记该项目的本地检出路径，请先确认工作目录。',
      '不要擅自切换分支或改动 Git 远端状态。',
    ].join('\n');
  }

  return [
    `Work on project ${input.projectKey} (${input.label}) with NavMark.`,
    `Call MCP \`navmark_context\` for projectKey="${input.projectKey}" (or run \`navmark context "${input.projectKey}" --project ${input.projectKey}\`) to inspect active items, architecture topics, and session history.`,
    input.cwd ? `Working directory: ${input.cwd}.` : 'No local checkout is registered for this project yet; confirm the directory first.',
    'Do not switch branches or push to Git remotes autonomously.',
  ].join('\n');
}

export function inboxLaunchInstruction(
  input: {
    id: string;
    title: string;
    kindLabel: string;
    trackerKey: string | null;
    sender: string;
    summary: string;
    detailUrl: string;
  },
  locale: LocaleCode = 'en',
): string {
  if (locale === 'zh-CN') {
    const facts = [
      input.trackerKey ? `工单 ${input.trackerKey}。` : '',
      input.sender ? `来源 ${input.sender}。` : '',
      input.summary ? `摘要：${clip(input.summary, 240)}` : '',
    ].join('');
    return [
      `在 NavMark 处理${input.kindLabel}收件箱事件「${input.title}」。`,
      facts,
      `详情参考：${input.detailUrl}`,
      '改码前请先确认项目与分支，不要擅自切换分支或执行 git push。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const facts = [
    input.trackerKey ? `Issue: ${input.trackerKey}. ` : '',
    input.sender ? `Reporter: ${input.sender}. ` : '',
    input.summary ? `Summary: ${clip(input.summary, 240)}` : '',
  ]
    .join('')
    .trim();
  return [
    `Handle NavMark ${input.kindLabel} inbox event "${input.title}".`,
    facts,
    `Event detail: ${input.detailUrl}`,
    'Confirm repository and branch before editing; do not switch branches or run git push autonomously.',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface WorkflowLaunchInstructionInput {
  itemId: string;
  title: string;
  kind: ItemKind;
  projectKey: string | null;
  cwd: string | null;
  branch: string | null;
  lastSummary?: string | null;
  changedFiles?: string[];
  extraNote?: string | null;
}

const WORKFLOW_INSTRUCTION_MAX = 2400;

export function workflowLaunchInstruction(
  input: WorkflowLaunchInstructionInput,
  locale: LocaleCode = 'en',
): string {
  const header = itemLaunchInstruction(
    {
      id: input.itemId,
      title: input.title,
      kind: input.kind,
      projectKey: input.projectKey,
      branch: input.branch,
    },
    locale,
  ).split('\n');

  if (input.cwd) {
    header.splice(2, 0, locale === 'zh-CN' ? `工作目录：${input.cwd}` : `Working directory: ${input.cwd}`);
  }

  const body: string[] = [];
  const files = input.changedFiles ?? [];
  if (files.length > 0) {
    const preview = files.slice(0, 10).join(', ');
    const more =
      files.length > 10
        ? locale === 'zh-CN'
          ? ` 等 ${files.length} 个文件`
          : ` (+${files.length - 10} more)`
        : '';
    body.push(
      '',
      locale === 'zh-CN'
        ? `当前工作区改动（${files.length}）：${preview}${more}`
        : `Workspace changed files (${files.length}): ${preview}${more}`,
    );
  }
  if (input.lastSummary?.trim()) {
    body.push(
      '',
      locale === 'zh-CN'
        ? `最新进展摘要：${clip(input.lastSummary, 240)}`
        : `Latest progress: ${clip(input.lastSummary, 240)}`,
    );
  }
  if (input.extraNote?.trim()) {
    body.push(
      '',
      locale === 'zh-CN'
        ? `补充说明：${clip(input.extraNote, 400)}`
        : `Additional note: ${clip(input.extraNote, 400)}`,
    );
  }

  const headText = header.join('\n');
  const bodyBudget = Math.max(200, WORKFLOW_INSTRUCTION_MAX - headText.length - 2);
  const bodyText = body.length > 0 ? clipLines(body.join('\n'), bodyBudget) : '';
  return bodyText ? `${headText}\n${bodyText}` : headText;
}

export function pickLaunchCheckout<
  T extends {
    kind: string;
    state: string;
    path: string;
    exists?: boolean;
  },
>(checkouts: T[]): T | null {
  const usable = checkouts.filter((entry) => entry.exists !== false);
  const preferred = usable.filter((entry) => entry.state === 'ok' && entry.kind === 'clone');
  const healthy = usable.filter((entry) => entry.state === 'ok');
  return preferred[0] ?? healthy[0] ?? usable[0] ?? null;
}

function clip(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function clipLines(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1).trimEnd()}…` : trimmed;
}
