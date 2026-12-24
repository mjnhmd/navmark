/**
 * NavMark 3rd-Party Plugin Scaffolder (`navmark plugins init`) and
 * Standalone Conformance & Dry-Run Probe Validator (`navmark plugins check [target]`).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { ValidationError } from '../domain/errors.js';
import {
  expandTilde,
  readInstallation,
  writeInstallation,
  type InstallationPluginEntry,
} from '../domain/installation.js';
import type {
  BriefExtractionMaterials,
  NavMarkPlugin,
  NavMarkPluginFactory,
  PluginAuditStepInput,
  PluginContext,
  RuntimeContext,
} from '../shared/pluginSdk.js';
import { redactText } from '../shared/redactor.js';
import type { ItemDetail, LocalizedText } from '../shared/types.js';
import { resolvePluginImportTarget } from './registry.js';

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export const PLUGIN_SCAFFOLD_SLOTS = [
  'brief',
  'inbox',
  'tracker',
  'lifecycle',
  'learning',
  'runtime',
] as const;

export type PluginScaffoldSlot = (typeof PLUGIN_SCAFFOLD_SLOTS)[number];

const SLOT_ALIAS_MAP: Record<string, PluginScaffoldSlot> = {
  brief: 'brief',
  briefextractor: 'brief',
  'brief-extractor': 'brief',
  keyfacts: 'brief',
  'key-facts': 'brief',
  inbox: 'inbox',
  inboxsource: 'inbox',
  inboxsources: 'inbox',
  'inbox-source': 'inbox',
  tracker: 'tracker',
  issuetracker: 'tracker',
  issuetrackers: 'tracker',
  'issue-tracker': 'tracker',
  lifecycle: 'lifecycle',
  lifecyclepolicy: 'lifecycle',
  'lifecycle-policy': 'lifecycle',
  learning: 'learning',
  learningpolicy: 'learning',
  learningpolicies: 'learning',
  'learning-policy': 'learning',
  selfheal: 'learning',
  'self-heal': 'learning',
  runtime: 'runtime',
  agentruntime: 'runtime',
  agentruntimes: 'runtime',
  'agent-runtime': 'runtime',
};

const KNOWN_MANIFEST_KEYS = new Set([
  'id',
  'version',
  'displayName',
  'inboxSources',
  'issueTrackers',
  'agentRuntimes',
  'historyAdapters',
  'sessionEvaluators',
  'learningPolicies',
  'reranker',
  'briefExtractor',
  'lifecyclePolicy',
  'projectClassifier',
  'securityPolicy',
  'docProviders',
  'launchTargets',
  'quickTags',
]);

const SINGULAR_TYPO_HINTS: Record<string, string> = {
  inboxSource: 'inboxSources',
  issueTracker: 'issueTrackers',
  agentRuntime: 'agentRuntimes',
  historyAdapter: 'historyAdapters',
  sessionEvaluator: 'sessionEvaluators',
  learningPolicy: 'learningPolicies',
  docProvider: 'docProviders',
  launchTarget: 'launchTargets',
  quickTag: 'quickTags',
  name: 'displayName',
};

export function normalizeScaffoldSlots(rawSlots?: readonly string[]): PluginScaffoldSlot[] {
  if (!rawSlots || rawSlots.length === 0) {
    return ['brief'];
  }
  const out: PluginScaffoldSlot[] = [];
  for (const raw of rawSlots) {
    for (const part of raw.split(',')) {
      const token = part.trim().toLowerCase();
      if (!token) continue;
      if (token === 'all') {
        for (const s of PLUGIN_SCAFFOLD_SLOTS) {
          if (!out.includes(s)) out.push(s);
        }
        continue;
      }
      const mapped = SLOT_ALIAS_MAP[token];
      if (!mapped) {
        throw new ValidationError(
          `Unknown plugin slot '${part.trim()}'. Expected comma-separated values from: ${PLUGIN_SCAFFOLD_SLOTS.join(', ')}`,
        );
      }
      if (!out.includes(mapped)) {
        out.push(mapped);
      }
    }
  }
  return out.length > 0 ? out : ['brief'];
}

function derivePluginIdentifiers(dirPath: string): {
  pluginId: string;
  packageName: string;
  titleEn: string;
} {
  const rawBase = basename(dirPath).trim();
  const stripped = rawBase.replace(/^navmark-plugin-/i, '') || rawBase;
  let slug = stripped
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!slug || !/^[a-z0-9]/.test(slug)) {
    slug = slug ? `plugin-${slug}` : 'custom-plugin';
  }
  if (!PLUGIN_ID_PATTERN.test(slug)) {
    slug = 'custom-plugin';
  }
  const packageName = rawBase.toLowerCase().startsWith('navmark-plugin-')
    ? `navmark-plugin-${slug}`
    : `navmark-plugin-${slug}`;
  const titleEn =
    slug
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ') || 'Custom';
  return { pluginId: slug, packageName, titleEn };
}

function buildScaffoldIndexMjs(params: {
  pluginId: string;
  titleEn: string;
  slots: readonly PluginScaffoldSlot[];
}): string {
  const { pluginId, titleEn, slots } = params;
  const hasBrief = slots.includes('brief');
  const hasInbox = slots.includes('inbox');
  const hasTracker = slots.includes('tracker');
  const hasLifecycle = slots.includes('lifecycle');
  const hasLearning = slots.includes('learning');
  const hasRuntime = slots.includes('runtime');

  const blocks: string[] = [];

  if (hasBrief) {
    blocks.push(`    briefExtractor: {
      id: '${pluginId}-brief',
      extractKeyFacts(materials) {
        const corpus = [
          materials.item.title,
          materials.item.description,
          ...materials.untrustedFiles.map((f) => f.content),
        ].join('\\n');

        /** @type {import('navmark/plugin-sdk').NavMarkPlugin['briefExtractor'] extends { extractKeyFacts?: (...args: any[]) => infer R } ? R : never} */
        const facts = [];
        const seen = new Set();

        for (const match of corpus.matchAll(/\\b(ORD-\\d{4,12})\\b/g)) {
          const orderId = match[1];
          if (orderId && !seen.has(orderId)) {
            seen.add(orderId);
            facts.push({
              key: \`order:\${orderId}\`,
              label: { en: 'Order ID', 'zh-CN': '订单号' },
              value: orderId,
              tone: 'meta',
              priority: 85,
            });
          }
        }

        for (const match of corpus.matchAll(/\\b(trace[_-][A-Za-z0-9]{6,32})\\b/gi)) {
          const traceId = match[1];
          if (traceId && !seen.has(traceId)) {
            seen.add(traceId);
            facts.push({
              key: \`trace:\${traceId}\`,
              label: { en: 'Trace ID', 'zh-CN': '链路 Trace ID' },
              value: traceId,
              tone: 'domain',
              priority: 80,
            });
          }
        }

        return facts;
      },
      cleanSourceText(rawText) {
        return String(rawText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
      },
    },`);
  }

  if (hasInbox) {
    blocks.push(`    inboxSources: [
      {
        id: '${pluginId}-inbox',
        label: { en: '${titleEn} Signals', 'zh-CN': '${titleEn} 信号源' },
        async pollEvents(ctx) {
          const prevCursor = ctx.inbox.getCursor('${pluginId}-inbox', 'since');
          ctx.kv.set('last_poll_at', new Date().toISOString());
          // Replace with fetch(..., { signal: ctx.abortSignal }) against Slack / Feishu / Discord / PagerDuty
          return {
            events: [],
            signals: [],
            ...(prevCursor ? { cursors: { since: prevCursor } } : {}),
          };
        },
        async handleWebhook(_ctx, req) {
          const body = JSON.parse(req.rawBody || '{}');
          const nowMs = Date.now();
          const externalEventId = String(body.id || body.eventId || \`evt-\${nowMs}\`);
          const title = String(body.title || body.summary || 'Inbound Webhook Signal').trim();
          return {
            events: [
              {
                externalEventId,
                channelId: body.channelId ? String(body.channelId) : 'alerts',
                channelType: 'webhook',
                channelName: String(body.channelName || '${pluginId}-alerts'),
                sender: String(body.sender || 'webhook'),
                title,
                kind: body.kind === 'requirement' ? 'requirement' : 'bug',
                trackerKey: typeof body.trackerKey === 'string' ? body.trackerKey : null,
                firstTsMs: nowMs,
                lastTsMs: nowMs,
                messageCount: 1,
                inputFingerprint: \`\${externalEventId}:\${title}\`,
                payload: typeof body === 'object' && body !== null ? body : {},
              },
            ],
          };
        },
        async collectItemOrigins(_ctx, _item) {
          return [];
        },
        async onEventDispatched(ctx, payload) {
          ctx.kv.set('last_dispatched_session', payload.sessionId);
        },
      },
    ],`);
  } else {
    blocks.push(`    // Uncomment to ingest external signals from Slack, Feishu/Lark, Discord, or PagerDuty:
    // inboxSources: [
    //   {
    //     id: '${pluginId}-inbox',
    //     label: { en: '${titleEn} Signals', 'zh-CN': '${titleEn} 信号源' },
    //     async pollEvents(ctx) {
    //       const since = ctx.inbox.getCursor('${pluginId}-inbox', 'since');
    //       return { events: [], cursors: since ? { since } : {} };
    //     },
    //     async handleWebhook(ctx, req) {
    //       return { events: [] };
    //     },
    //   },
    // ],`);
  }

  if (hasTracker) {
    blocks.push(`    issueTrackers: [
      {
        id: '${pluginId}-tracker',
        label: { en: '${titleEn} Tracker', 'zh-CN': '${titleEn} 工单系统' },
        resolveBaseUrl() {
          return baseUrl;
        },
        extractKeys(texts) {
          const found = new Set();
          const pattern = new RegExp(\`\\\\b(\${ticketPrefix}-\\\\d+)\\\\b\`, 'g');
          for (const text of texts) {
            for (const match of String(text || '').matchAll(pattern)) {
              if (match[1]) found.add(match[1]);
            }
          }
          return [...found];
        },
        resolveLinks(item) {
          const keys = new Set();
          if (item.trackerKey) keys.add(item.trackerKey);
          const pattern = new RegExp(\`\\\\b(\${ticketPrefix}-\\\\d+)\\\\b\`, 'g');
          for (const match of String(item.description || '').matchAll(pattern)) {
            if (match[1]) keys.add(match[1]);
          }
          return [...keys].map((key) => ({
            trackerId: '${pluginId}-tracker',
            label: { en: '${titleEn} Issue', 'zh-CN': '${titleEn} 工单' },
            key,
            url: \`\${baseUrl}/\${encodeURIComponent(key)}\`,
          }));
        },
        async syncItemComment(_ctx, params) {
          const trackerKey = params.item.trackerKey;
          if (!trackerKey) {
            return {
              itemId: params.item.id,
              trackerKey: null,
              attempted: false,
              posted: false,
              dryRun: Boolean(params.dryRun),
              skippedReason: 'Item has no linked trackerKey',
            };
          }
          const commentBody =
            params.manualBody ||
            \`[NavMark] \${params.item.id} (\${params.item.status}): \${params.item.latestProgress || params.item.title}\`;
          return {
            itemId: params.item.id,
            trackerKey,
            attempted: true,
            posted: false,
            dryRun: true,
            reason: params.dryRun
              ? 'Dry-run comment preview ready'
              : 'Configure external tracker API token via process.env to post live comments',
            commentBody,
          };
        },
      },
    ],`);
  } else {
    blocks.push(`    // Uncomment to link external tickets (e.g. Linear ENG-123, GitLab, Shortcut):
    // issueTrackers: [
    //   {
    //     id: '${pluginId}-tracker',
    //     label: { en: 'Linear', 'zh-CN': 'Linear 工单' },
    //     extractKeys: (texts) =>
    //       [...new Set(texts.flatMap((t) => [...String(t).matchAll(/\\b(ENG-\\d+)\\b/g)].map((m) => m[1])))],
    //     resolveLinks: (item) =>
    //       item.trackerKey
    //         ? [{ trackerId: '${pluginId}-tracker', label: 'Linear', key: item.trackerKey, url: \`\${baseUrl}/\${item.trackerKey}\` }]
    //         : [],
    //   },
    // ],`);
  }

  if (hasLifecycle) {
    blocks.push(`    lifecyclePolicy: {
      id: '${pluginId}-lifecycle',
      evaluateDeterministic(_ctx, { openItems, gitSignals }) {
        const decisions = [];
        const releaseSubjects = gitSignals.flatMap((g) => g.releaseMerges.map((m) => m.subject));
        if (releaseSubjects.length === 0) return decisions;

        for (const item of openItems) {
          if (item.status === 'released') continue;
          const hit = releaseSubjects.find((subj) => subj.includes(item.id));
          if (hit) {
            decisions.push({
              itemId: item.id,
              proposedStatus: 'released',
              confidence: 'high',
              reason: \`Release merge commit referenced \${item.id}\`,
              signalSources: ['git_release_merge'],
              evidence: [{ label: 'Release Commit', detail: hit }],
            });
          }
        }
        return decisions;
      },
      buildPromptRules() {
        return 'Propose status=released only when a release tag or production merge commit explicitly references the item or ticket key.';
      },
    },`);
  }

  if (hasLearning) {
    blocks.push(`    learningPolicies: [
      {
        id: '${pluginId}-learning',
        label: { en: '${titleEn} Self-Learning Policy', 'zh-CN': '${titleEn} 自愈自学习规则' },
        consolidationRules: [
          {
            id: 'repeated-review-guardrail',
            module: 'agent_execution',
            sourceKinds: ['review_block'],
            minClusterSize: 2,
            targetCategory: 'prompt_hint',
            targetModule: 'agent_execution',
            priority: 'normal',
            injectToAi: true,
          },
        ],
        buildPromptGuidance(_ctx, { module }) {
          if (module === 'inbox') {
            return 'Add your organization-specific multi-repo routing boundaries here.';
          }
          return null;
        },
        evaluateExecution(_ctx, input) {
          // Example: emit host-guarded self-heal actions (reroute_project / retry_with_directive /
          // mark_item_blocked / record_learning_only) plus negative samples or learned policies.
          if (input.changedFiles.length === 0 && input.wrongRepository?.detected) {
            return null;
          }
          return null;
        },
      },
    ],`);
  }

  if (hasRuntime) {
    blocks.push(`    agentRuntimes: [
      {
        id: '${pluginId}-runtime',
        displayName: { en: '${titleEn} Agent Runtime', 'zh-CN': '${titleEn} Agent 运行时' },
        capabilities: {
          structuredOutput: 'cli_json_schema',
          supportsResume: false,
          enforcesReadOnlySandbox: true,
          managesOwnWorktree: false,
          openDesktopApp: false,
          archiveQuotaRelease: false,
          subSessionRoles: false,
          externalSessionSync: false,
        },
        async probeStatus() {
          return {
            installed: true,
            reachable: true,
            details: '${pluginId}-runtime ready',
          };
        },
        async executeStage(req) {
          if (req.abortSignal?.aborted) {
            throw new Error('Stage execution aborted');
          }
          throw new Error(
            'Implement executeStage() in index.mjs to spawn your custom headless CLI or remote agent runner.',
          );
        },
      },
    ],`);
  }

  const displayTitleEn = /\bplugin$/i.test(titleEn) ? titleEn : `${titleEn} Plugin`;
  const displayTitleZhBase = titleEn.replace(/\s+plugin$/i, '').trim() || titleEn;
  const optionsPreamble = `  const ticketPrefix = String(options.ticketPrefix || 'ENG').toUpperCase().replace(/[^A-Z0-9_]/g, '') || 'ENG';
  const baseUrl = String(options.baseUrl || 'https://linear.app/acme/issue').replace(/\\/+$/, '');`;

  return `/**
 * NavMark Plugin: ${displayTitleEn} (\`${pluginId}\`)
 *
 * Zero-build ESM plugin conforming to \`navmark/plugin-sdk\` v1.
 * - Run local smoke test : \`node ./test.mjs\`
 * - Run conformance check: \`navmark plugins check .\`
 */

/**
 * Zero-dependency factory helper (1:1 compatible with \`import { defineNavMarkPlugin } from 'navmark/plugin-sdk'\`).
 * @template [TConfig=Record<string, unknown>]
 * @param {import('navmark/plugin-sdk').NavMarkPlugin | import('navmark/plugin-sdk').NavMarkPluginFactory<TConfig>} pluginOrFactory
 */
export function defineNavMarkPlugin(pluginOrFactory) {
  return pluginOrFactory;
}

export default defineNavMarkPlugin((options = {}) => {
${optionsPreamble}

  /** @type {import('navmark/plugin-sdk').NavMarkPlugin} */
  const plugin = {
    id: '${pluginId}',
    version: '0.1.0',
    displayName: {
      en: '${displayTitleEn}',
      'zh-CN': '${displayTitleZhBase} 插件',
    },
${blocks.join('\n')}
  };

  return plugin;
});
`;
}

function buildScaffoldTestMjs(pluginId: string): string {
  return `/**
 * Zero-dependency smoke test for \`${pluginId}\` (\`node ./test.mjs\`).
 */

import assert from 'node:assert/strict';
import pluginExport from './index.mjs';

function createMockContext(id) {
  const kvMap = new Map();
  const cursors = new Map();
  return {
    pluginId: id,
    navmarkHome: '/tmp/navmark-plugin-smoke',
    abortSignal: AbortSignal.timeout(5_000),
    kv: {
      get: (key) => (kvMap.has(key) ? kvMap.get(key).value : null),
      set: (key, value) => kvMap.set(key, { value, updatedAt: new Date().toISOString() }),
      delete: (key) => kvMap.delete(key),
      list: (prefix = '') =>
        [...kvMap.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, entry]) => ({ key, value: entry.value, updatedAt: entry.updatedAt })),
    },
    audit: {
      recordStep: () => ({ id: 1 }),
      hasStepForTarget: () => false,
    },
    llm: {
      enabled: false,
      async complete() {
        throw new Error('Brain LLM is disabled in smoke test');
      },
    },
    inbox: {
      queryRecentSignals: () => [],
      getCursor: (src, key) => cursors.get(\`\${src}:\${key}\`) ?? null,
      setCursor: (src, key, val) => cursors.set(\`\${src}:\${key}\`, val),
    },
    git: {
      collectProjectSignals: async () => [],
    },
  };
}

const plugin = typeof pluginExport === 'function' ? await pluginExport({}) : pluginExport;

assert.equal(typeof plugin, 'object');
assert.match(plugin.id, /^[a-z0-9][a-z0-9_-]*$/);
assert.equal(typeof plugin.version, 'string');
assert.ok(plugin.displayName, 'displayName is required');

const ctx = createMockContext(plugin.id);

if (plugin.briefExtractor?.extractKeyFacts) {
  const facts = plugin.briefExtractor.extractKeyFacts({
    item: {
      id: 'BUG-001',
      kind: 'bug',
      title: 'Checkout timeout on ORD-2048',
      description: 'Investigate trace_9f8e7d6c5b4a in payment worker.',
      status: 'developing',
    },
    projectLabels: ['acme-api'],
    untrustedFiles: [],
    progressHistory: [],
    forensicHypothesis: null,
    rootCauses: [],
  });
  assert.ok(Array.isArray(facts), 'extractKeyFacts must return an array');
  assert.ok(facts.some((f) => f.value === 'ORD-2048'), 'expected Order ID key fact');
  assert.ok(facts.some((f) => f.value === 'trace_9f8e7d6c5b4a'), 'expected Trace ID key fact');
}

if (Array.isArray(plugin.inboxSources)) {
  for (const src of plugin.inboxSources) {
    if (src.pollEvents) {
      const polled = await src.pollEvents(ctx);
      assert.ok(Array.isArray(polled.events), 'pollEvents must return { events: [...] }');
    }
    if (src.handleWebhook) {
      const batch = await src.handleWebhook(ctx, {
        headers: { 'content-type': 'application/json' },
        rawBody: JSON.stringify({ id: 'smoke-1', title: 'Alert from PagerDuty', sender: 'pagerduty' }),
      });
      assert.equal(batch.events.length, 1);
    }
  }
}

if (Array.isArray(plugin.issueTrackers)) {
  for (const tracker of plugin.issueTrackers) {
    const keys = tracker.extractKeys(['Fixes ENG-101 and ENG-205']);
    assert.deepEqual(keys, ['ENG-101', 'ENG-205']);
    const links = tracker.resolveLinks({
      trackerType: tracker.id,
      trackerKey: 'ENG-101',
      trackerUrl: null,
      description: '',
    });
    assert.equal(links.length, 1);
    assert.ok(links[0].url?.includes('ENG-101'));
  }
}

if (plugin.lifecyclePolicy?.evaluateDeterministic) {
  const decisions = await plugin.lifecyclePolicy.evaluateDeterministic(ctx, {
    openItems: [{ id: 'REQ-001', status: 'pending_release' }],
    gitSignals: [
      {
        projectKey: 'github.com/acme/api',
        checkoutPath: '/tmp/api',
        currentBranch: 'main',
        defaultBranch: 'main',
        releaseMerges: [{ sha: 'abc1234', date: new Date().toISOString(), subject: 'release: ship REQ-001' }],
        mergedBranches: [],
        recentTags: [],
        recentCommits: [],
      },
    ],
    inboxSignals: [],
  });
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].proposedStatus, 'released');
}

if (Array.isArray(plugin.agentRuntimes)) {
  for (const rt of plugin.agentRuntimes) {
    const probe = await rt.probeStatus(ctx);
    assert.equal(typeof probe.installed, 'boolean');
    assert.equal(typeof probe.reachable, 'boolean');
  }
}

console.log(\`✓ NavMark plugin smoke test passed: \${plugin.id}@\${plugin.version}\`);
`;
}

function buildScaffoldReadme(params: {
  pluginId: string;
  packageName: string;
  titleEn: string;
  targetDir: string;
  slots: readonly PluginScaffoldSlot[];
}): string {
  return `# ${params.titleEn} (\`${params.packageName}\`)

Zero-build ESM plugin for **NavMark** (\`id: "${params.pluginId}"\`).

- **Active extension slots**: ${params.slots.map((s) => `\`${s}\``).join(', ')}
- **Entrypoint**: \`./index.mjs\` (no compilation or \`npm install\` required)

## Quickstart

\`\`\`bash
# 1. Run standalone smoke test
node ./test.mjs

# 2. Run NavMark plugin conformance & dry-run probe check
navmark plugins check "${params.targetDir}"
\`\`\`

## Register in NavMark

Add the plugin path to \`~/.navmark/config.json\` (or paste \`${params.targetDir}\` in Web Workbench \`/system\` -> **System & Plugins**):

\`\`\`json
{
  "plugins": [
    {
      "package": "${params.targetDir}",
      "options": {
        "ticketPrefix": "ENG",
        "baseUrl": "https://linear.app/acme/issue"
      }
    }
  ]
}
\`\`\`

## Security & Fault-Isolation Best Practices

1. **Never hardcode API tokens or secrets** in \`index.mjs\` or \`config.json\` — read tokens from \`process.env.*\` or a \`0600\` file under \`~/.navmark/secrets/\`.
2. **Forward \`ctx.abortSignal\`** to every outbound \`fetch(..., { signal: ctx.abortSignal })\` call so hooks respect \`withPluginBoundary\` timeout budgets.
3. **Use \`ctx.kv\`** (\`ctx.kv.get\` / \`ctx.kv.set\`) for isolated persistent state in NavMark's \`plugin_kv\` table.
`;
}

export interface ScaffoldPluginOptions {
  target: string;
  slots?: readonly string[];
  register?: boolean;
  force?: boolean;
  cwd?: string;
  userHome?: string;
}

export interface ScaffoldPluginResult {
  ok: true;
  pluginId: string;
  packageName: string;
  directory: string;
  slots: PluginScaffoldSlot[];
  files: string[];
  registered: boolean;
  configPath: string | null;
}

export function registerPluginInConfig(
  pluginPackageOrDir: string,
  options: { userHome?: string; pluginOptions?: Record<string, unknown> } = {},
): { configPath: string; added: boolean; plugins: InstallationPluginEntry[] } {
  const userHome = options.userHome ?? homedir();
  const install = readInstallation(userHome);
  const existing = install.config?.plugins ?? [];
  const normalizedTarget =
    pluginPackageOrDir.startsWith('~') || pluginPackageOrDir.startsWith('.') || pluginPackageOrDir.startsWith('/')
      ? expandTilde(pluginPackageOrDir, userHome)
      : pluginPackageOrDir.trim();

  const alreadyPresent = existing.some((entry) => {
    if (entry.package === pluginPackageOrDir.trim() || entry.package === normalizedTarget) {
      return true;
    }
    if (entry.package.startsWith('~') || entry.package.startsWith('.') || entry.package.startsWith('/')) {
      return expandTilde(entry.package, userHome) === normalizedTarget;
    }
    return false;
  });

  if (alreadyPresent) {
    return {
      configPath: install.configPath,
      added: false,
      plugins: existing,
    };
  }

  const nextEntry: InstallationPluginEntry = {
    package: normalizedTarget,
    ...(options.pluginOptions ? { options: options.pluginOptions } : {}),
  };
  const nextPlugins = [...existing, nextEntry];
  writeInstallation({ plugins: nextPlugins }, userHome);
  return {
    configPath: install.configPath,
    added: true,
    plugins: nextPlugins,
  };
}

export function scaffoldPlugin(options: ScaffoldPluginOptions): ScaffoldPluginResult {
  const rawTarget = options.target.trim();
  if (!rawTarget) {
    throw new ValidationError('Plugin name or target directory is required');
  }

  const userHome = options.userHome ?? homedir();
  const baseCwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const slots = normalizeScaffoldSlots(options.slots);
  const targetDir = rawTarget.startsWith('~')
    ? expandTilde(rawTarget, userHome)
    : resolve(baseCwd, rawTarget);

  if (existsSync(targetDir)) {
    const st = statSync(targetDir);
    if (!st.isDirectory()) {
      throw new ValidationError(`Target path exists and is not a directory: ${targetDir}`);
    }
    const entries = readdirSync(targetDir);
    if (entries.length > 0 && !options.force) {
      throw new ValidationError(
        `Target directory is not empty: ${targetDir} (pass --force to overwrite)`,
      );
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }

  const { pluginId, packageName, titleEn } = derivePluginIdentifiers(targetDir);

  const pkgJson = {
    name: packageName,
    version: '0.1.0',
    description: `Custom NavMark plugin (${pluginId})`,
    type: 'module',
    main: './index.mjs',
    exports: {
      '.': './index.mjs',
    },
    scripts: {
      test: 'node ./test.mjs',
    },
  };

  const pkgPath = join(targetDir, 'package.json');
  const indexPath = join(targetDir, 'index.mjs');
  const testPath = join(targetDir, 'test.mjs');
  const readmePath = join(targetDir, 'README.md');

  writeFileSync(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8');
  writeFileSync(indexPath, buildScaffoldIndexMjs({ pluginId, titleEn, slots }), 'utf8');
  writeFileSync(testPath, buildScaffoldTestMjs(pluginId), 'utf8');
  writeFileSync(
    readmePath,
    buildScaffoldReadme({ pluginId, packageName, titleEn, targetDir, slots }),
    'utf8',
  );

  let registered = false;
  let configPath: string | null = null;
  if (options.register) {
    const reg = registerPluginInConfig(targetDir, { userHome });
    registered = true;
    configPath = reg.configPath;
  }

  return {
    ok: true,
    pluginId,
    packageName,
    directory: targetDir,
    slots,
    files: [pkgPath, indexPath, testPath, readmePath],
    registered,
    configPath,
  };
}

// ============================================================================
// Standalone Conformance Validator & Isolated Mock Dry-Run Prober
// ============================================================================

export interface PluginCheckIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

export interface PluginDryRunProbe {
  slot: string;
  adapterId: string;
  hook: string;
  ok: boolean;
  durationMs: number;
  detail?: string;
}

export interface PluginCheckReport {
  ok: boolean;
  target: string;
  resolvedTarget: string | null;
  pluginId: string | null;
  version: string | null;
  displayName: LocalizedText | null;
  slots: {
    inboxSources: string[];
    issueTrackers: string[];
    agentRuntimes: string[];
    historyAdapters: string[];
    learningPolicies: string[];
    reranker: string | null;
    briefExtractor: string | null;
    lifecyclePolicy: string | null;
    projectClassifier: string | null;
    hasSecurityPolicy: boolean;
    docProviders: string[];
    launchTargets: string[];
    quickTagsCount: number;
  };
  issues: PluginCheckIssue[];
  probes: PluginDryRunProbe[];
}

function emptySlotSummary(): PluginCheckReport['slots'] {
  return {
    inboxSources: [],
    issueTrackers: [],
    agentRuntimes: [],
    historyAdapters: [],
    learningPolicies: [],
    reranker: null,
    briefExtractor: null,
    lifecyclePolicy: null,
    projectClassifier: null,
    hasSecurityPolicy: false,
    docProviders: [],
    launchTargets: [],
    quickTagsCount: 0,
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function validateLocalizedText(
  val: unknown,
  path: string,
  issues: PluginCheckIssue[],
): val is LocalizedText {
  if (typeof val === 'string') {
    if (!val.trim()) {
      issues.push({ severity: 'error', path, message: 'LocalizedText string cannot be empty' });
      return false;
    }
    return true;
  }
  if (isPlainObject(val)) {
    const enVal = typeof val.en === 'string' ? val.en.trim() : '';
    const zhVal = typeof val['zh-CN'] === 'string' ? val['zh-CN'].trim() : '';
    if (!enVal && !zhVal) {
      issues.push({
        severity: 'error',
        path,
        message: "LocalizedText object must contain non-empty 'en' and/or 'zh-CN' strings",
      });
      return false;
    }
    if (!enVal || !zhVal) {
      issues.push({
        severity: 'warning',
        path,
        message: "Recommend providing both 'en' and 'zh-CN' strings for full bilingual UI parity",
      });
    }
    return true;
  }
  issues.push({
    severity: 'error',
    path,
    message: "Expected a non-empty string or { en: string, 'zh-CN': string } object",
  });
  return false;
}

export function createIsolatedMockPluginContext(
  pluginId: string,
  abortSignal?: AbortSignal,
): RuntimeContext {
  const kvStore = new Map<string, { value: unknown; updatedAt: string }>();
  const cursorStore = new Map<string, string>();
  const auditSteps: PluginAuditStepInput[] = [];

  return {
    pluginId,
    navmarkHome: join(tmpdir(), `navmark-plugin-check-${pluginId}`),
    ...(abortSignal ? { abortSignal } : {}),
    kv: {
      get<T = unknown>(key: string): T | null {
        const hit = kvStore.get(key);
        return hit ? (hit.value as T) : null;
      },
      set(key: string, value: unknown): void {
        kvStore.set(key, { value, updatedAt: new Date().toISOString() });
      },
      delete(key: string): void {
        kvStore.delete(key);
      },
      list(prefix?: string) {
        const p = prefix ?? '';
        return [...kvStore.entries()]
          .filter(([k]) => k.startsWith(p))
          .map(([key, entry]) => ({
            key,
            value: entry.value,
            updatedAt: entry.updatedAt,
          }));
      },
    },
    audit: {
      recordStep(input: PluginAuditStepInput) {
        auditSteps.push(input);
        return { id: auditSteps.length };
      },
      hasStepForTarget(params) {
        return auditSteps.some(
          (s) =>
            s.action === params.action &&
            s.targetId === params.targetId &&
            (!params.module || s.module === params.module),
        );
      },
    },
    llm: {
      enabled: false,
      async complete() {
        throw new ValidationError(
          'Brain LLM is disabled in dry-run conformance check; guard calls with `if (ctx.llm.enabled)`',
        );
      },
    },
    inbox: {
      queryRecentSignals: () => [],
      getCursor: (src, key) => cursorStore.get(`${src}:${key}`) ?? null,
      setCursor: (src, key, val) => {
        cursorStore.set(`${src}:${key}`, String(val));
      },
    },
    git: {
      collectProjectSignals: async () => [],
    },
  };
}

function createSampleProbeItemDetail(): ItemDetail {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id: 'BUG-001',
    kind: 'bug',
    title: 'Sample dry-run check on ORD-2048',
    description: 'Dry-run probe description referencing ENG-101 and trace_9f8e7d6c5b4a.',
    status: 'developing',
    priority: 2,
    acceptance: null,
    latestProgress: 'Investigating',
    nextStep: 'Add unit test',
    blockedReason: null,
    impact: null,
    testFocus: null,
    reproductionSteps: null,
    trackerType: null,
    trackerKey: 'ENG-101',
    trackerUrl: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    projects: [],
    branches: [],
    historyLinks: [],
    evidence: [],
    revisions: [],
    attributions: [],
    rootCauses: [],
    itemRelations: [],
    bugOrigin: null,
    unverified: true,
  };
}

async function runTimedProbe<T>(
  probes: PluginDryRunProbe[],
  issues: PluginCheckIssue[],
  meta: { slot: string; adapterId: string; hook: string; issuePath: string; timeoutMs?: number },
  fn: (ctx: RuntimeContext) => Promise<T> | T,
  assertResult: (value: T) => string | void,
): Promise<void> {
  const timeoutMs = meta.timeoutMs ?? 2_500;
  const controller = new AbortController();
  const started = Date.now();
  let timer: NodeJS.Timeout | null = null;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Dry-run probe timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    const ctx = createIsolatedMockPluginContext(meta.adapterId, controller.signal);
    const val = await Promise.race([Promise.resolve().then(() => fn(ctx)), timeoutPromise]);
    const detail = assertResult(val);
    probes.push({
      slot: meta.slot,
      adapterId: meta.adapterId,
      hook: meta.hook,
      ok: true,
      durationMs: Date.now() - started,
      ...(detail ? { detail } : {}),
    });
  } catch (err) {
    const msg = redactText(err instanceof Error ? err.message : String(err)).slice(0, 320);
    probes.push({
      slot: meta.slot,
      adapterId: meta.adapterId,
      hook: meta.hook,
      ok: false,
      durationMs: Date.now() - started,
      detail: msg,
    });
    issues.push({
      severity: 'error',
      path: meta.issuePath,
      message: `Dry-run probe failed in ${meta.hook}(): ${msg}`,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function validatePluginManifest(
  rawManifest: unknown,
  options: { target: string; resolvedTarget?: string | null; runProbes?: boolean } = {
    target: 'inline',
  },
): Promise<PluginCheckReport> {
  const issues: PluginCheckIssue[] = [];
  const probes: PluginDryRunProbe[] = [];
  const slots = emptySlotSummary();

  if (!isPlainObject(rawManifest)) {
    issues.push({
      severity: 'error',
      path: 'export',
      message: 'Plugin default export (or factory return value) must be a plain NavMarkPlugin object',
    });
    return {
      ok: false,
      target: options.target,
      resolvedTarget: options.resolvedTarget ?? null,
      pluginId: null,
      version: null,
      displayName: null,
      slots,
      issues,
      probes,
    };
  }

  for (const key of Object.keys(rawManifest)) {
    if (!KNOWN_MANIFEST_KEYS.has(key)) {
      const hint = SINGULAR_TYPO_HINTS[key];
      issues.push({
        severity: hint ? 'error' : 'warning',
        path: key,
        message: hint
          ? `Unknown manifest field '${key}' — did you mean '${hint}'?`
          : `Unrecognized top-level property '${key}' on NavMarkPlugin manifest`,
      });
    }
  }

  let pluginId: string | null = null;
  if (typeof rawManifest.id !== 'string' || !rawManifest.id.trim()) {
    issues.push({
      severity: 'error',
      path: 'id',
      message: "Missing required string field 'id'",
    });
  } else if (!PLUGIN_ID_PATTERN.test(rawManifest.id)) {
    pluginId = rawManifest.id;
    issues.push({
      severity: 'error',
      path: 'id',
      message: `Invalid plugin id '${rawManifest.id}' — must match /^[a-z0-9][a-z0-9_-]*$/`,
    });
  } else {
    pluginId = rawManifest.id;
  }

  let version: string | null = null;
  if (typeof rawManifest.version !== 'string' || !rawManifest.version.trim()) {
    issues.push({
      severity: 'error',
      path: 'version',
      message: "Missing required non-empty string field 'version' (e.g. '0.1.0')",
    });
  } else {
    version = rawManifest.version.trim();
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      issues.push({
        severity: 'warning',
        path: 'version',
        message: `Version '${version}' is not standard semver (recommended: '0.1.0')`,
      });
    }
  }

  const displayNameValid = validateLocalizedText(rawManifest.displayName, 'displayName', issues);
  const displayName = displayNameValid ? (rawManifest.displayName as LocalizedText) : null;
  const runProbes = options.runProbes !== false;

  // 1. inboxSources
  if (rawManifest.inboxSources !== undefined) {
    if (!Array.isArray(rawManifest.inboxSources)) {
      issues.push({
        severity: 'error',
        path: 'inboxSources',
        message: "'inboxSources' must be an Array of InboxSourceAdapter objects",
      });
    } else {
      const seenIds = new Set<string>();
      for (let i = 0; i < rawManifest.inboxSources.length; i += 1) {
        const src = rawManifest.inboxSources[i];
        const base = `inboxSources[${i}]`;
        if (!isPlainObject(src)) {
          issues.push({ severity: 'error', path: base, message: 'Adapter must be an object' });
          continue;
        }
        if (typeof src.id !== 'string' || !PLUGIN_ID_PATTERN.test(src.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "Adapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else if (seenIds.has(src.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: `Duplicate inboxSource id '${src.id}'`,
          });
        } else {
          seenIds.add(src.id);
          slots.inboxSources.push(src.id);
        }
        validateLocalizedText(src.label, `${base}.label`, issues);

        const hookNames = [
          'pollEvents',
          'handleWebhook',
          'collectItemOrigins',
          'proxyAsset',
          'onEventDispatched',
        ] as const;
        let hookCount = 0;
        for (const h of hookNames) {
          if (src[h] !== undefined) {
            if (typeof src[h] !== 'function') {
              issues.push({
                severity: 'error',
                path: `${base}.${h}`,
                message: `'${h}' must be a function`,
              });
            } else {
              hookCount += 1;
            }
          }
        }
        if (hookCount === 0) {
          issues.push({
            severity: 'error',
            path: base,
            message:
              'InboxSourceAdapter must implement at least one method (pollEvents, handleWebhook, collectItemOrigins, proxyAsset, or onEventDispatched)',
          });
        }

        const adapterId = typeof src.id === 'string' && src.id ? src.id : `inbox-${i}`;
        if (runProbes && typeof src.pollEvents === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'inboxSources',
              adapterId,
              hook: 'pollEvents',
              issuePath: `${base}.pollEvents`,
            },
            (ctx) => (src.pollEvents as (c: PluginContext) => Promise<unknown>)(ctx),
            (res) => {
              if (!isPlainObject(res) || !Array.isArray(res.events)) {
                throw new Error('pollEvents() must resolve to { events: NormalizedInboxEventInput[], ... }');
              }
              return `events=${res.events.length}`;
            },
          );
        }
        if (runProbes && typeof src.collectItemOrigins === 'function') {
          const sample = createSampleProbeItemDetail();
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'inboxSources',
              adapterId,
              hook: 'collectItemOrigins',
              issuePath: `${base}.collectItemOrigins`,
              timeoutMs: 1_800,
            },
            (ctx) =>
              (
                src.collectItemOrigins as (
                  c: PluginContext,
                  item: Pick<ItemDetail, 'id' | 'title' | 'description' | 'trackerKey'>,
                ) => Promise<unknown>
              )(ctx, sample),
            (res) => {
              if (!Array.isArray(res)) {
                throw new Error('collectItemOrigins() must resolve to an Array of ExternalOriginThread');
              }
              return `threads=${res.length}`;
            },
          );
        }
      }
    }
  }

  // 2. issueTrackers
  if (rawManifest.issueTrackers !== undefined) {
    if (!Array.isArray(rawManifest.issueTrackers)) {
      issues.push({
        severity: 'error',
        path: 'issueTrackers',
        message: "'issueTrackers' must be an Array of IssueTrackerAdapter objects",
      });
    } else {
      for (let i = 0; i < rawManifest.issueTrackers.length; i += 1) {
        const tr = rawManifest.issueTrackers[i];
        const base = `issueTrackers[${i}]`;
        if (!isPlainObject(tr)) {
          issues.push({ severity: 'error', path: base, message: 'Adapter must be an object' });
          continue;
        }
        if (typeof tr.id !== 'string' || !PLUGIN_ID_PATTERN.test(tr.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "Adapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else {
          slots.issueTrackers.push(tr.id);
        }
        validateLocalizedText(tr.label, `${base}.label`, issues);

        for (const reqFn of ['extractKeys', 'resolveLinks'] as const) {
          if (typeof tr[reqFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${reqFn}`,
              message: `IssueTrackerAdapter is missing required method '${reqFn}()'`,
            });
          }
        }
        for (const optFn of [
          'resolveBaseUrl',
          'fetchIssue',
          'syncItemComment',
          'onSyncCheckpoint',
          'listCommentHistory',
        ] as const) {
          if (tr[optFn] !== undefined && typeof tr[optFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${optFn}`,
              message: `'${optFn}' must be a function`,
            });
          }
        }

        const adapterId = typeof tr.id === 'string' && tr.id ? tr.id : `tracker-${i}`;
        if (runProbes && typeof tr.extractKeys === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'issueTrackers',
              adapterId,
              hook: 'extractKeys',
              issuePath: `${base}.extractKeys`,
              timeoutMs: 500,
            },
            () => (tr.extractKeys as (texts: readonly string[]) => unknown)(['Fixes ENG-101 and ACME-42']),
            (res) => {
              if (!Array.isArray(res) || res.some((k) => typeof k !== 'string')) {
                throw new Error('extractKeys() must return string[]');
              }
              return `extracted=${res.length}`;
            },
          );
        }
        if (runProbes && typeof tr.resolveLinks === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'issueTrackers',
              adapterId,
              hook: 'resolveLinks',
              issuePath: `${base}.resolveLinks`,
              timeoutMs: 500,
            },
            () =>
              (
                tr.resolveLinks as (item: {
                  trackerType?: string | null;
                  trackerKey: string | null;
                  trackerUrl?: string | null;
                  description: string;
                }) => unknown
              )({
                trackerType: adapterId,
                trackerKey: 'ENG-101',
                trackerUrl: null,
                description: 'Fixes ENG-101',
              }),
            (res) => {
              if (!Array.isArray(res)) {
                throw new Error('resolveLinks() must return ExternalTrackerLink[]');
              }
              return `links=${res.length}`;
            },
          );
        }
      }
    }
  }

  // 3. agentRuntimes
  if (rawManifest.agentRuntimes !== undefined) {
    if (!Array.isArray(rawManifest.agentRuntimes)) {
      issues.push({
        severity: 'error',
        path: 'agentRuntimes',
        message: "'agentRuntimes' must be an Array of AgentRuntimePlugin objects",
      });
    } else {
      for (let i = 0; i < rawManifest.agentRuntimes.length; i += 1) {
        const rt = rawManifest.agentRuntimes[i];
        const base = `agentRuntimes[${i}]`;
        if (!isPlainObject(rt)) {
          issues.push({ severity: 'error', path: base, message: 'Runtime must be an object' });
          continue;
        }
        if (typeof rt.id !== 'string' || !PLUGIN_ID_PATTERN.test(rt.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "Runtime 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else {
          slots.agentRuntimes.push(rt.id);
        }
        validateLocalizedText(rt.displayName, `${base}.displayName`, issues);

        if (!isPlainObject(rt.capabilities)) {
          issues.push({
            severity: 'error',
            path: `${base}.capabilities`,
            message: "AgentRuntimePlugin is missing required 'capabilities' object",
          });
        } else {
          if (
            rt.capabilities.structuredOutput !== 'cli_json_schema' &&
            rt.capabilities.structuredOutput !== 'history_schema_validated'
          ) {
            issues.push({
              severity: 'error',
              path: `${base}.capabilities.structuredOutput`,
              message: "structuredOutput must be 'cli_json_schema' or 'history_schema_validated'",
            });
          }
          for (const flag of [
            'supportsResume',
            'enforcesReadOnlySandbox',
            'openDesktopApp',
            'archiveQuotaRelease',
            'subSessionRoles',
            'externalSessionSync',
          ] as const) {
            if (typeof rt.capabilities[flag] !== 'boolean') {
              issues.push({
                severity: 'error',
                path: `${base}.capabilities.${flag}`,
                message: `capabilities.${flag} must be a boolean`,
              });
            }
          }
        }

        for (const reqFn of ['probeStatus', 'executeStage'] as const) {
          if (typeof rt[reqFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${reqFn}`,
              message: `AgentRuntimePlugin is missing required method '${reqFn}()'`,
            });
          }
        }
        for (const optFn of [
          'sendMessage',
          'stopSession',
          'archiveSession',
          'openDesktopApp',
          'getQuotaSummary',
          'reclaimQuota',
          'listRecentSessions',
          'syncExternalSessions',
        ] as const) {
          if (rt[optFn] !== undefined && typeof rt[optFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${optFn}`,
              message: `'${optFn}' must be a function`,
            });
          }
        }

        const adapterId = typeof rt.id === 'string' && rt.id ? rt.id : `runtime-${i}`;
        if (runProbes && typeof rt.probeStatus === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'agentRuntimes',
              adapterId,
              hook: 'probeStatus',
              issuePath: `${base}.probeStatus`,
              timeoutMs: 5_000,
            },
            (ctx) => (rt.probeStatus as (c: RuntimeContext) => Promise<unknown>)(ctx),
            (res) => {
              if (
                !isPlainObject(res) ||
                typeof res.installed !== 'boolean' ||
                typeof res.reachable !== 'boolean'
              ) {
                throw new Error('probeStatus() must resolve to { installed: boolean, reachable: boolean }');
              }
              return `installed=${res.installed}, reachable=${res.reachable}`;
            },
          );
        }
      }
    }
  }

  // 4. historyAdapters
  if (rawManifest.historyAdapters !== undefined) {
    if (!Array.isArray(rawManifest.historyAdapters)) {
      issues.push({
        severity: 'error',
        path: 'historyAdapters',
        message: "'historyAdapters' must be an Array of HistoryAdapter objects",
      });
    } else {
      for (let i = 0; i < rawManifest.historyAdapters.length; i += 1) {
        const ha = rawManifest.historyAdapters[i];
        const base = `historyAdapters[${i}]`;
        if (!isPlainObject(ha)) {
          issues.push({ severity: 'error', path: base, message: 'HistoryAdapter must be an object' });
          continue;
        }
        if (typeof ha.harness !== 'string' || !ha.harness.trim()) {
          issues.push({
            severity: 'error',
            path: `${base}.harness`,
            message: "HistoryAdapter requires non-empty string 'harness'",
          });
        } else {
          slots.historyAdapters.push(ha.harness);
        }
        for (const reqFn of ['discoverFiles', 'shouldSkipRawLine', 'parseLine'] as const) {
          if (typeof ha[reqFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${reqFn}`,
              message: `HistoryAdapter is missing required method '${reqFn}()'`,
            });
          }
        }
        if (ha.sessionIdFromPath !== undefined && typeof ha.sessionIdFromPath !== 'function') {
          issues.push({
            severity: 'error',
            path: `${base}.sessionIdFromPath`,
            message: "'sessionIdFromPath' must be a function",
          });
        }
        if (runProbes && typeof ha.shouldSkipRawLine === 'function') {
          const adapterId = typeof ha.harness === 'string' && ha.harness ? ha.harness : `history-${i}`;
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'historyAdapters',
              adapterId,
              hook: 'shouldSkipRawLine',
              issuePath: `${base}.shouldSkipRawLine`,
              timeoutMs: 200,
            },
            () => (ha.shouldSkipRawLine as (head: string, len: number) => unknown)('{"type":"msg"}', 14),
            (res) => {
              if (typeof res !== 'boolean') {
                throw new Error('shouldSkipRawLine() must return a boolean');
              }
            },
          );
        }
      }
    }
  }

  // 5. reranker
  if (rawManifest.reranker !== undefined) {
    const rr = rawManifest.reranker;
    if (!isPlainObject(rr)) {
      issues.push({
        severity: 'error',
        path: 'reranker',
        message: "'reranker' must be a RerankerAdapter object",
      });
    } else {
      if (typeof rr.id !== 'string' || !PLUGIN_ID_PATTERN.test(rr.id)) {
        issues.push({
          severity: 'error',
          path: 'reranker.id',
          message: "RerankerAdapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
        });
      } else {
        slots.reranker = rr.id;
      }
      validateLocalizedText(rr.label, 'reranker.label', issues);
      for (const reqFn of ['isAvailable', 'rerank'] as const) {
        if (typeof rr[reqFn] !== 'function') {
          issues.push({
            severity: 'error',
            path: `reranker.${reqFn}`,
            message: `RerankerAdapter is missing required method '${reqFn}()'`,
          });
        }
      }
      if (runProbes && typeof rr.isAvailable === 'function') {
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'reranker',
            adapterId: typeof rr.id === 'string' ? rr.id : 'reranker',
            hook: 'isAvailable',
            issuePath: 'reranker.isAvailable',
            timeoutMs: 500,
          },
          (ctx) => (rr.isAvailable as (c: PluginContext) => unknown)(ctx),
          (res) => {
            if (typeof res !== 'boolean') {
              throw new Error('isAvailable() must return a boolean');
            }
            return `available=${res}`;
          },
        );
      }
    }
  }

  // 6. briefExtractor
  if (rawManifest.briefExtractor !== undefined) {
    const be = rawManifest.briefExtractor;
    if (!isPlainObject(be)) {
      issues.push({
        severity: 'error',
        path: 'briefExtractor',
        message: "'briefExtractor' must be a BriefExtractorAdapter object",
      });
    } else {
      if (typeof be.id !== 'string' || !PLUGIN_ID_PATTERN.test(be.id)) {
        issues.push({
          severity: 'error',
          path: 'briefExtractor.id',
          message: "BriefExtractorAdapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
        });
      } else {
        slots.briefExtractor = be.id;
      }
      if (be.extractKeyFacts !== undefined && typeof be.extractKeyFacts !== 'function') {
        issues.push({
          severity: 'error',
          path: 'briefExtractor.extractKeyFacts',
          message: "'extractKeyFacts' must be a function",
        });
      }
      if (be.cleanSourceText !== undefined && typeof be.cleanSourceText !== 'function') {
        issues.push({
          severity: 'error',
          path: 'briefExtractor.cleanSourceText',
          message: "'cleanSourceText' must be a function",
        });
      }
      if (be.systemPromptOverride !== undefined && !isPlainObject(be.systemPromptOverride)) {
        issues.push({
          severity: 'error',
          path: 'briefExtractor.systemPromptOverride',
          message: "'systemPromptOverride' must be an object",
        });
      }
      if (
        typeof be.extractKeyFacts !== 'function' &&
        typeof be.cleanSourceText !== 'function' &&
        !isPlainObject(be.systemPromptOverride)
      ) {
        issues.push({
          severity: 'error',
          path: 'briefExtractor',
          message:
            'BriefExtractorAdapter must define at least one of extractKeyFacts(), cleanSourceText(), or systemPromptOverride',
        });
      }

      const adapterId = typeof be.id === 'string' && be.id ? be.id : 'briefExtractor';
      if (runProbes && typeof be.extractKeyFacts === 'function') {
        const sampleMaterials: BriefExtractionMaterials = {
          item: createSampleProbeItemDetail(),
          projectLabels: ['acme-api'],
          untrustedFiles: [],
          progressHistory: [],
          forensicHypothesis: null,
          rootCauses: [],
        };
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'briefExtractor',
            adapterId,
            hook: 'extractKeyFacts',
            issuePath: 'briefExtractor.extractKeyFacts',
            timeoutMs: 500,
          },
          () => (be.extractKeyFacts as (m: BriefExtractionMaterials) => unknown)(sampleMaterials),
          (res) => {
            if (!Array.isArray(res)) {
              throw new Error('extractKeyFacts() must return SchemaKeyFact[]');
            }
            for (const fact of res) {
              if (
                !isPlainObject(fact) ||
                typeof fact.key !== 'string' ||
                typeof fact.value !== 'string' ||
                fact.label === undefined
              ) {
                throw new Error(
                  'Each SchemaKeyFact must include { key: string, label: LocalizedText, value: string }',
                );
              }
            }
            return `facts=${res.length}`;
          },
        );
      }
      if (runProbes && typeof be.cleanSourceText === 'function') {
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'briefExtractor',
            adapterId,
            hook: 'cleanSourceText',
            issuePath: 'briefExtractor.cleanSourceText',
            timeoutMs: 500,
          },
          () => (be.cleanSourceText as (raw: string) => unknown)('Sample text\n\n'),
          (res) => {
            if (typeof res !== 'string') {
              throw new Error('cleanSourceText() must return a string');
            }
          },
        );
      }
    }
  }

  // 7. lifecyclePolicy
  if (rawManifest.lifecyclePolicy !== undefined) {
    const lp = rawManifest.lifecyclePolicy;
    if (!isPlainObject(lp)) {
      issues.push({
        severity: 'error',
        path: 'lifecyclePolicy',
        message: "'lifecyclePolicy' must be a LifecyclePolicyAdapter object",
      });
    } else {
      if (typeof lp.id !== 'string' || !PLUGIN_ID_PATTERN.test(lp.id)) {
        issues.push({
          severity: 'error',
          path: 'lifecyclePolicy.id',
          message: "LifecyclePolicyAdapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
        });
      } else {
        slots.lifecyclePolicy = lp.id;
      }
      if (lp.evaluateDeterministic !== undefined && typeof lp.evaluateDeterministic !== 'function') {
        issues.push({
          severity: 'error',
          path: 'lifecyclePolicy.evaluateDeterministic',
          message: "'evaluateDeterministic' must be a function",
        });
      }
      if (lp.buildPromptRules !== undefined && typeof lp.buildPromptRules !== 'function') {
        issues.push({
          severity: 'error',
          path: 'lifecyclePolicy.buildPromptRules',
          message: "'buildPromptRules' must be a function",
        });
      }
      if (typeof lp.evaluateDeterministic !== 'function' && typeof lp.buildPromptRules !== 'function') {
        issues.push({
          severity: 'error',
          path: 'lifecyclePolicy',
          message:
            'LifecyclePolicyAdapter must implement evaluateDeterministic() and/or buildPromptRules()',
        });
      }
      const adapterId = typeof lp.id === 'string' && lp.id ? lp.id : 'lifecyclePolicy';
      if (runProbes && typeof lp.evaluateDeterministic === 'function') {
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'lifecyclePolicy',
            adapterId,
            hook: 'evaluateDeterministic',
            issuePath: 'lifecyclePolicy.evaluateDeterministic',
          },
          (ctx) =>
            (
              lp.evaluateDeterministic as (
                c: PluginContext,
                p: { openItems: unknown[]; gitSignals: unknown[]; inboxSignals: unknown[] },
              ) => unknown
            )(ctx, { openItems: [], gitSignals: [], inboxSignals: [] }),
          (res) => {
            if (!Array.isArray(res)) {
              throw new Error('evaluateDeterministic() must return LifecyclePolicyDecision[]');
            }
            return `decisions=${res.length}`;
          },
        );
      }
      if (runProbes && typeof lp.buildPromptRules === 'function') {
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'lifecyclePolicy',
            adapterId,
            hook: 'buildPromptRules',
            issuePath: 'lifecyclePolicy.buildPromptRules',
            timeoutMs: 500,
          },
          (ctx) => (lp.buildPromptRules as (c: PluginContext) => unknown)(ctx),
          (res) => {
            if (typeof res !== 'string') {
              throw new Error('buildPromptRules() must return a string');
            }
          },
        );
      }
    }
  }

  // 8. projectClassifier
  if (rawManifest.projectClassifier !== undefined) {
    const pc = rawManifest.projectClassifier;
    if (!isPlainObject(pc)) {
      issues.push({
        severity: 'error',
        path: 'projectClassifier',
        message: "'projectClassifier' must be a ProjectClassifierAdapter object",
      });
    } else {
      if (typeof pc.id !== 'string' || !PLUGIN_ID_PATTERN.test(pc.id)) {
        issues.push({
          severity: 'error',
          path: 'projectClassifier.id',
          message: "ProjectClassifierAdapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
        });
      } else {
        slots.projectClassifier = pc.id;
      }
      for (const optFn of [
        'classifyGroup',
        'friendlyProjectLabel',
        'buildRoutingHints',
        'cleanAssistantSnippet',
      ] as const) {
        if (pc[optFn] !== undefined && typeof pc[optFn] !== 'function') {
          issues.push({
            severity: 'error',
            path: `projectClassifier.${optFn}`,
            message: `'${optFn}' must be a function`,
          });
        }
      }
    }
  }

  // 9. securityPolicy
  if (rawManifest.securityPolicy !== undefined) {
    const sp = rawManifest.securityPolicy;
    if (!isPlainObject(sp)) {
      issues.push({
        severity: 'error',
        path: 'securityPolicy',
        message: "'securityPolicy' must be a PluginSecurityPolicy object",
      });
    } else {
      slots.hasSecurityPolicy = true;
      if (
        sp.preserveSignedMediaHost !== undefined &&
        typeof sp.preserveSignedMediaHost !== 'function'
      ) {
        issues.push({
          severity: 'error',
          path: 'securityPolicy.preserveSignedMediaHost',
          message: "'preserveSignedMediaHost' must be a function",
        });
      }
      if (sp.collectLiveSecrets !== undefined && typeof sp.collectLiveSecrets !== 'function') {
        issues.push({
          severity: 'error',
          path: 'securityPolicy.collectLiveSecrets',
          message: "'collectLiveSecrets' must be a function",
        });
      }
      if (
        sp.extraLeakPathGlobs !== undefined &&
        (!Array.isArray(sp.extraLeakPathGlobs) ||
          sp.extraLeakPathGlobs.some((g) => typeof g !== 'string'))
      ) {
        issues.push({
          severity: 'error',
          path: 'securityPolicy.extraLeakPathGlobs',
          message: "'extraLeakPathGlobs' must be an Array of glob strings",
        });
      }
      if (runProbes && typeof sp.collectLiveSecrets === 'function') {
        await runTimedProbe(
          probes,
          issues,
          {
            slot: 'securityPolicy',
            adapterId: pluginId ?? 'plugin',
            hook: 'collectLiveSecrets',
            issuePath: 'securityPolicy.collectLiveSecrets',
            timeoutMs: 300,
          },
          () =>
            (
              sp.collectLiveSecrets as (c: {
                homeDir: string;
                navmarkHome: string;
                env: Record<string, string | undefined>;
              }) => unknown
            )({
              homeDir: '/tmp/navmark-probe-home',
              navmarkHome: '/tmp/navmark-probe-home/.navmark',
              env: {},
            }),
          (res) => {
            if (!Array.isArray(res)) {
              throw new Error('collectLiveSecrets() must return SecretLiteralProbe[]');
            }
          },
        );
      }
    }
  }

  // 10. docProviders
  if (rawManifest.docProviders !== undefined) {
    if (!Array.isArray(rawManifest.docProviders)) {
      issues.push({
        severity: 'error',
        path: 'docProviders',
        message: "'docProviders' must be an Array of DocProviderDescriptor objects",
      });
    } else {
      for (let i = 0; i < rawManifest.docProviders.length; i += 1) {
        const dp = rawManifest.docProviders[i];
        const base = `docProviders[${i}]`;
        if (!isPlainObject(dp)) {
          issues.push({ severity: 'error', path: base, message: 'DocProvider must be an object' });
          continue;
        }
        if (typeof dp.id !== 'string' || !PLUGIN_ID_PATTERN.test(dp.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "DocProvider 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else {
          slots.docProviders.push(dp.id);
        }
        validateLocalizedText(dp.label, `${base}.label`, issues);
        if (typeof dp.matchUrl !== 'function') {
          issues.push({
            severity: 'error',
            path: `${base}.matchUrl`,
            message: "DocProviderDescriptor is missing required method 'matchUrl(url)'",
          });
        } else if (runProbes) {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'docProviders',
              adapterId: typeof dp.id === 'string' ? dp.id : `doc-${i}`,
              hook: 'matchUrl',
              issuePath: `${base}.matchUrl`,
              timeoutMs: 200,
            },
            () => (dp.matchUrl as (u: URL) => unknown)(new URL('https://docs.example.com/spec')),
            (res) => {
              if (typeof res !== 'boolean') {
                throw new Error('matchUrl() must return a boolean');
              }
            },
          );
        }
      }
    }
  }

  // 11. launchTargets
  if (rawManifest.launchTargets !== undefined) {
    if (!Array.isArray(rawManifest.launchTargets)) {
      issues.push({
        severity: 'error',
        path: 'launchTargets',
        message: "'launchTargets' must be an Array of LaunchTargetDescriptor objects",
      });
    } else {
      for (let i = 0; i < rawManifest.launchTargets.length; i += 1) {
        const lt = rawManifest.launchTargets[i];
        const base = `launchTargets[${i}]`;
        if (!isPlainObject(lt)) {
          issues.push({ severity: 'error', path: base, message: 'LaunchTarget must be an object' });
          continue;
        }
        if (typeof lt.id !== 'string' || !PLUGIN_ID_PATTERN.test(lt.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "LaunchTarget 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else {
          slots.launchTargets.push(lt.id);
        }
        validateLocalizedText(lt.label, `${base}.label`, issues);
        validateLocalizedText(lt.hint, `${base}.hint`, issues);
        if (lt.requiresCheckout !== undefined && typeof lt.requiresCheckout !== 'boolean') {
          issues.push({
            severity: 'error',
            path: `${base}.requiresCheckout`,
            message: "'requiresCheckout' must be a boolean",
          });
        }
        for (const optFn of ['buildDeepLink', 'launch'] as const) {
          if (lt[optFn] !== undefined && typeof lt[optFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${optFn}`,
              message: `'${optFn}' must be a function`,
            });
          }
        }
      }
    }
  }

  // 12. quickTags
  if (rawManifest.quickTags !== undefined) {
    if (!Array.isArray(rawManifest.quickTags)) {
      issues.push({
        severity: 'error',
        path: 'quickTags',
        message: "'quickTags' must be an Array of LocalizedText values",
      });
    } else {
      slots.quickTagsCount = rawManifest.quickTags.length;
      for (let i = 0; i < rawManifest.quickTags.length; i += 1) {
        validateLocalizedText(rawManifest.quickTags[i], `quickTags[${i}]`, issues);
      }
    }
  }

  // 12b. learningPolicies
  if (rawManifest.learningPolicies !== undefined) {
    if (!Array.isArray(rawManifest.learningPolicies)) {
      issues.push({
        severity: 'error',
        path: 'learningPolicies',
        message: "'learningPolicies' must be an Array of LearningPolicyAdapter objects",
      });
    } else {
      for (let i = 0; i < rawManifest.learningPolicies.length; i += 1) {
        const lp = rawManifest.learningPolicies[i];
        const base = `learningPolicies[${i}]`;
        if (!isPlainObject(lp)) {
          issues.push({
            severity: 'error',
            path: base,
            message: 'LearningPolicyAdapter must be an object',
          });
          continue;
        }
        if (typeof lp.id !== 'string' || !PLUGIN_ID_PATTERN.test(lp.id)) {
          issues.push({
            severity: 'error',
            path: `${base}.id`,
            message: "LearningPolicyAdapter 'id' must match /^[a-z0-9][a-z0-9_-]*$/",
          });
        } else {
          slots.learningPolicies.push(lp.id);
        }
        for (const optFn of ['buildPromptGuidance', 'evaluateExecution', 'runPatrol'] as const) {
          if (lp[optFn] !== undefined && typeof lp[optFn] !== 'function') {
            issues.push({
              severity: 'error',
              path: `${base}.${optFn}`,
              message: `'${optFn}' must be a function`,
            });
          }
        }
        if (lp.consolidationRules !== undefined && !Array.isArray(lp.consolidationRules)) {
          issues.push({
            severity: 'error',
            path: `${base}.consolidationRules`,
            message: "'consolidationRules' must be an Array of LearningConsolidationRule objects",
          });
        }
        const adapterId = typeof lp.id === 'string' && lp.id ? lp.id : `learning-${i}`;
        if (runProbes && typeof lp.buildPromptGuidance === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'learningPolicies',
              adapterId,
              hook: 'buildPromptGuidance',
              issuePath: `${base}.buildPromptGuidance`,
              timeoutMs: 500,
            },
            (ctx) =>
              (
                lp.buildPromptGuidance as (
                  c: PluginContext,
                  p: { module: 'inbox' | 'board' | 'agent_execution' | 'experience'; projectKey?: string | null },
                ) => unknown
              )(ctx, { module: 'inbox', projectKey: null }),
            (res) => {
              if (res !== null && res !== undefined && typeof res !== 'string') {
                throw new Error('buildPromptGuidance() must return a string or null');
              }
            },
          );
        }
        if (runProbes && typeof lp.evaluateExecution === 'function') {
          await runTimedProbe(
            probes,
            issues,
            {
              slot: 'learningPolicies',
              adapterId,
              hook: 'evaluateExecution',
              issuePath: `${base}.evaluateExecution`,
              timeoutMs: 1_000,
            },
            (ctx) =>
              (lp.evaluateExecution as (c: PluginContext, input: unknown) => unknown)(ctx, {
                runId: 'probe-run',
                stage: 'edit',
                origin: 'navmark_manual',
                item: null,
                inboxEventId: null,
                projectKey: 'github.com/acme/probe',
                repoRoot: '/tmp/probe',
                baseBranch: 'main',
                sessionId: 'probe-sess',
                summary: 'Dry-run probe',
                rawLastMessage: '',
                changedFiles: [],
                reviewVerdict: null,
                reviewFindings: [],
                wrongRepository: null,
                rerouteDepth: 0,
                registeredProjects: [],
              }),
            (res) => {
              if (res !== null && res !== undefined && !Array.isArray(res) && !isPlainObject(res)) {
                throw new Error(
                  'evaluateExecution() must return ExecutionLearningDecision | ExecutionLearningDecision[] | null',
                );
              }
            },
          );
        }
      }
    }
  }

  const totalCapabilities =
    slots.inboxSources.length +
    slots.issueTrackers.length +
    slots.agentRuntimes.length +
    slots.historyAdapters.length +
    slots.learningPolicies.length +
    (slots.reranker ? 1 : 0) +
    (slots.briefExtractor ? 1 : 0) +
    (slots.lifecyclePolicy ? 1 : 0) +
    (slots.projectClassifier ? 1 : 0) +
    (slots.hasSecurityPolicy ? 1 : 0) +
    slots.docProviders.length +
    slots.launchTargets.length +
    slots.quickTagsCount;

  if (totalCapabilities === 0) {
    issues.push({
      severity: 'warning',
      path: 'slots',
      message: 'Plugin does not declare any active extension slots yet',
    });
  }

  const ok = issues.every((i) => i.severity !== 'error');
  return {
    ok,
    target: options.target,
    resolvedTarget: options.resolvedTarget ?? null,
    pluginId,
    version,
    displayName,
    slots,
    issues,
    probes,
  };
}

export async function checkPluginTarget(
  rawTarget: string,
  options: {
    pluginOptions?: Record<string, unknown>;
    cwd?: string;
    userHome?: string;
    runProbes?: boolean;
  } = {},
): Promise<PluginCheckReport> {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return {
      ok: false,
      target: rawTarget,
      resolvedTarget: null,
      pluginId: null,
      version: null,
      displayName: null,
      slots: emptySlotSummary(),
      issues: [
        {
          severity: 'error',
          path: 'target',
          message: 'Plugin target path or package name cannot be empty',
        },
      ],
      probes: [],
    };
  }

  const userHome = options.userHome ?? homedir();
  let resolvedTarget: string;
  try {
    resolvedTarget = resolvePluginImportTarget(trimmed, userHome, {
      allowBareRelative: true,
      cwd: options.cwd,
    });
  } catch (err) {
    return {
      ok: false,
      target: trimmed,
      resolvedTarget: null,
      pluginId: null,
      version: null,
      displayName: null,
      slots: emptySlotSummary(),
      issues: [
        {
          severity: 'error',
          path: 'target',
          message: redactText(err instanceof Error ? err.message : String(err)),
        },
      ],
      probes: [],
    };
  }

  try {
    const importUrl = resolvedTarget.startsWith('file://')
      ? `${resolvedTarget}?check=${Date.now()}-${Math.random().toString(36).slice(2)}`
      : resolvedTarget;
    const imported = (await import(importUrl)) as Record<string, unknown>;
    const exported = imported.default ?? imported.plugin;
    if (exported === undefined) {
      return {
        ok: false,
        target: trimmed,
        resolvedTarget,
        pluginId: null,
        version: null,
        displayName: null,
        slots: emptySlotSummary(),
        issues: [
          {
            severity: 'error',
            path: 'export',
            message:
              "Module did not export a default NavMarkPlugin object/factory (`export default defineNavMarkPlugin(...)`) or named `plugin` export",
          },
        ],
        probes: [],
      };
    }

    const resolvedManifest: NavMarkPlugin | unknown =
      typeof exported === 'function'
        ? await (exported as NavMarkPluginFactory)(options.pluginOptions ?? {})
        : exported;

    return await validatePluginManifest(resolvedManifest, {
      target: trimmed,
      resolvedTarget,
      runProbes: options.runProbes,
    });
  } catch (err) {
    return {
      ok: false,
      target: trimmed,
      resolvedTarget,
      pluginId: null,
      version: null,
      displayName: null,
      slots: emptySlotSummary(),
      issues: [
        {
          severity: 'error',
          path: 'import',
          message: `Failed to load plugin module: ${redactText(err instanceof Error ? err.message : String(err))}`,
        },
      ],
      probes: [],
    };
  }
}

export async function checkConfiguredPlugins(
  options: { userHome?: string; runProbes?: boolean } = {},
): Promise<PluginCheckReport[]> {
  const userHome = options.userHome ?? homedir();
  const entries = readInstallation(userHome).config?.plugins ?? [];
  const reports: PluginCheckReport[] = [];
  for (const entry of entries) {
    reports.push(
      await checkPluginTarget(entry.package, {
        pluginOptions: entry.options,
        userHome,
        runProbes: options.runProbes,
      }),
    );
  }
  return reports;
}
