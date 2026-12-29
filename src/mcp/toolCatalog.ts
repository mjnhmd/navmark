/**
 * Single Source of Truth for NavMark's 6 Token-Budgeted MCP Tools & Resource Templates.
 *
 * Budget & Portability Invariants:
 * - Exact 6 tools in fixed order (`navmark_context`, `navmark_drilldown`, `navmark_item_claim`,
 *   `navmark_item_checkpoint`, `navmark_verify_run`, `navmark_feedback`).
 * - Total serialized `NAVMARK_MCP_TOOLS` JSON strictly `< 7,000` chars (`< 1,750` tokens).
 * - Each tool description is self-contained (`<= 420` chars, zero all-caps `MANDATORY`/`BLOCKED`)
 *   so hosts that defer or ignore `instructions` still pick the right tool cleanly.
 * - `NAVMARK_MCP_INSTRUCTIONS` (`<= 380` chars) covers workflow sequence + when NOT to call,
 *   without duplicating tool descriptions.
 */

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceEntry {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const NAVMARK_MCP_INSTRUCTIONS =
  'Workflow: call navmark_context before multi-file changes or unfamiliar modules, ' +
  'navmark_drilldown for cited refs or "doctor", navmark_item_claim/checkpoint to track work, ' +
  'and navmark_verify_run for host-attested checks. Skip NavMark for trivial single-file edits, ' +
  'syntax questions, or casual chat.';

export const NAVMARK_MCP_TOOLS: readonly McpToolSchema[] = [
  {
    name: 'navmark_context',
    description:
      'Fetch token-budgeted project memory before non-trivial work: active items & Runmark freshness, verified architecture topics, narrow-cue guardrail rules, and local coding history. Returns compact summaries with drilldownRef handles; use navmark_drilldown for full text.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Goal, symptom, file/module, or question (1-2000 chars).' },
        itemId: { type: 'string', description: 'Known item ID (e.g. BUG-0001) or tracker key.' },
        projectKey: { type: 'string', description: 'Repo key or alias; inferred from cwd when omitted.' },
        cwd: { type: 'string', description: 'Workspace path for repo lookup and Runmark freshness.' },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['ledger', 'knowledge', 'rules', 'history'] },
          description: 'Optional subset of sources (defaults to all four).',
        },
        maxChars: {
          type: 'integer',
          minimum: 4000,
          maximum: 40000,
          description: 'Response character budget (default 12000).',
        },
        relatedProjects: {
          type: 'string',
          enum: ['auto', 'off'],
          description: 'Intent-gated cross-repo contract routing (default auto).',
        },
      },
    },
  },
  {
    name: 'navmark_drilldown',
    description:
      'Read paginated full details for any handle returned by navmark_context: item:<id>, arch:<id>, arch:project:<key>, topic:<id>, doc:<id>, rule:<id>, session:<harness>:<id>, or "doctor" for a redacted health report. Reading rule:<id> records deterministic on-demand rule attribution.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['ref'],
      properties: {
        ref: {
          type: 'string',
          description:
            'Handle: item:BUG-0001, arch:BUG-0001, arch:project:key, topic:12, doc:45, rule:7, session:codex:id, or doctor.',
        },
        page: { type: 'integer', minimum: 1, description: '1-based page number (default 1).' },
        maxChars: { type: 'integer', minimum: 1000, maximum: 32000, description: 'Page budget (default 12000).' },
      },
    },
  },
  {
    name: 'navmark_item_claim',
    description:
      'Bind the current coding session and Git branch to an existing ledger item, or create a deduplicated bug/requirement item (returning open duplicates first unless forceCreate=true). Retroactively attaches fresh hook_attested checks from the session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['bind_existing', 'create_if_no_dup'] },
        itemId: { type: 'string', description: 'Existing item ID when mode is bind_existing.' },
        kind: { type: 'string', enum: ['bug', 'requirement'] },
        title: { type: 'string' },
        description: { type: 'string' },
        acceptance: { type: 'string' },
        reproductionSteps: { type: 'string' },
        trackerKey: { type: 'string', description: 'External issue key (e.g. owner/repo#42).' },
        cwd: { type: 'string' },
        forceCreate: { type: 'boolean', description: 'Create even when similar open items exist.' },
      },
    },
  },
  {
    name: 'navmark_item_checkpoint',
    description:
      'Persist optimistic-locked progress, next step, status, or bug root cause on a claimed item while automatically attaching the real Git branch, HEAD SHA, and dirty WorkspaceRunmark snapshot for clean handoffs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['itemId'],
      properties: {
        itemId: { type: 'string' },
        expectVersion: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['developing', 'pending_test', 'testing', 'pending_release', 'released'] },
        progress: { type: 'string' },
        nextStep: { type: 'string' },
        blockedReason: { type: ['string', 'null'] },
        impact: { type: 'string' },
        testFocus: { type: 'string' },
        rootCause: {
          type: 'object',
          additionalProperties: false,
          required: ['category', 'mechanism'],
          properties: {
            category: { type: 'string' },
            mechanism: { type: 'string' },
            avoidance: { type: 'string' },
            verification: { type: 'string' },
            state: { type: 'string', enum: ['draft', 'confirmed'] },
          },
        },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'navmark_verify_run',
    description:
      'Run human-configured repository trusted_commands (check/test) directly in the NavMark host (shell:false) and record tamper-proof host_attested results tied to the current code fingerprint. Any later edit automatically marks passed checks stale.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        itemId: { type: 'string', description: 'Item ID to record host_attested verification on.' },
        projectKey: { type: 'string' },
        cwd: { type: 'string' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['setup', 'check', 'test'] },
          description: 'Command kinds to execute (defaults to ["check", "test"]).',
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of trusted command labels.',
        },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
      },
    },
  },
  {
    name: 'navmark_feedback',
    description:
      'Log concrete self-evolution feedback when a rule helped/hurt/false-triggered, a knowledge topic went stale, or a debugging detour happened. Feeds Darwinian rule tuning without polluting prompts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['targetRef', 'signal', 'note'],
      properties: {
        targetRef: { type: 'string', description: 'Target handle: rule:<id>, topic:<id>, or item:<id>.' },
        signal: { type: 'string', enum: ['helped', 'hurt', 'false_trigger', 'topic_stale', 'detour'] },
        note: { type: 'string', description: 'Concise factual note (1-500 chars).' },
      },
    },
  },
];

export const NAVMARK_MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplate[] = [
  {
    uriTemplate: 'navmark://items/{itemId}',
    name: 'NavMark Item Handoff',
    description: 'Complete item handoff specification, verification checks, and root causes.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'navmark://rules/{projectKey}',
    name: 'NavMark Project Guardrail Rules',
    description: 'Two-tier narrow-cue experience rules index for a project.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'navmark://topics/{topicId}',
    name: 'NavMark Architecture Topic',
    description: 'Compiled or deterministic outline for a repository knowledge topic.',
    mimeType: 'text/markdown',
  },
];
