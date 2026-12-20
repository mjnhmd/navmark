import { Hono, type Context } from 'hono';

import type { Db } from '../../db/index.js';
import {
  answerTuningNote,
  AUTOMATION_STEP_STAGES,
  createTuningNote,
  getAutomationOverview,
  getDailyAgentTokenLimit,
  getDailyTokenLimit,
  isValidTuningPriority,
  listAutomationRuns,
  listAutomationSteps,
  listTuningNotes,
  normalizeTuningPriority,
  setDailyAgentTokenLimit,
  setDailyTokenLimit,
  TUNING_CATEGORIES,
  TUNING_STATUSES,
  undoAutomationStep,
  updateTuningNote,
  type AutomationStepStageFilter,
  type TuningCategory,
  type TuningStatus,
} from '../../domain/automationAudit.js';
import {
  canonicalNegativeModule,
  listNegativeSamples,
  suggestedQuickTagsForModule,
  tagNegativeSample,
} from '../../domain/correctionLoop.js';
import { ValidationError } from '../../domain/errors.js';
import {
  computeDualTokenSummary,
  computeEvolutionPulse24h,
  computeEvolutionScorecard,
} from '../../domain/evolutionScorecard.js';
import { readInstallation } from '../../domain/installation.js';
import { getLastSelfHealReport } from '../../domain/selfHeal.js';
import type { AutomationEvidence, LocaleCode } from '../../domain/types.js';
import { isOwnMachineRequest } from '../access.js';
import { getActivePluginSurface, runSelfHealWithPlugins } from '../wave2Bridge.js';

type Body = Record<string, unknown>;

async function readBody(c: Context): Promise<Body> {
  try {
    const raw = await c.req.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not object');
    }
    return raw as Body;
  } catch {
    throw new ValidationError('Request body must be a JSON object');
  }
}

function localOnly(c: Context) {
  return c.json(
    {
      code: 'local_only',
      message: 'Automation mutations are restricted to local requests.',
    },
    403,
  );
}

export function createAutomationRoutes(db: Db): Hono {
  const api = new Hono();

  api.get('/automation/overview', (c) => {
    const rawDays = c.req.query('days');
    const parsedDays = rawDays !== undefined && rawDays !== '' ? Number(rawDays) : 1;
    const days = Number.isFinite(parsedDays)
      ? Math.min(Math.max(Math.floor(parsedDays), 1), 90)
      : 1;
    const overview = getAutomationOverview(db, { days });
    const dualTokens = computeDualTokenSummary(db);
    return c.json({
      ...overview,
      dailyAgentTokenLimit: getDailyAgentTokenLimit(db),
      dualTokens,
    });
  });

  api.get('/automation/runs', (c) => {
    const module = c.req.query('module') || undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 40) || 40, 1), 200);
    return c.json({
      runs: listAutomationRuns(db, {
        ...(module && module !== 'all' ? { module } : {}),
        limit,
      }),
    });
  });

  api.get('/automation/steps', (c) => {
    const rawModule = c.req.query('module')?.trim() || undefined;
    const module = rawModule && rawModule !== 'all' ? rawModule : undefined;
    const rawStage = c.req.query('stage') || 'all';
    const stage: AutomationStepStageFilter =
      rawStage === 'all' || (AUTOMATION_STEP_STAGES as readonly string[]).includes(rawStage)
        ? (rawStage as AutomationStepStageFilter)
        : 'all';
    const runId = c.req.query('runId')?.trim() || undefined;
    const q = c.req.query('q')?.trim() || undefined;
    const days = c.req.query('days') ? Number(c.req.query('days')) : undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 80) || 80, 1), 500);
    const undoableOnly =
      c.req.query('undoableOnly') === '1' || rawStage === 'actionable';

    let steps = listAutomationSteps(db, {
      ...(module ? { module } : {}),
      stage,
      ...(runId ? { runId } : {}),
      ...(q ? { q } : {}),
      ...(days && Number.isFinite(days) && days > 0 ? { days } : {}),
      limit: undoableOnly ? 250 : limit,
    });
    if (undoableOnly) {
      steps = steps.filter((s) => s.canUndo).slice(0, limit);
    }
    return c.json({ steps });
  });

  api.post('/automation/steps/:id/undo', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Step ID must be a positive integer');
    }
    const body = await readBody(c).catch(() => ({} as Body));
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const undone = undoAutomationStep(db, id, { ...(reason ? { reason } : {}) });
    const surface = await getActivePluginSurface();
    const locale: LocaleCode = readInstallation().config?.locale ?? 'en';
    return c.json({
      ...undone,
      suggestedQuickTags: suggestedQuickTagsForModule(undone.step.module, {
        locale,
        pluginTags: surface.quickTags,
      }),
    });
  });

  api.patch('/automation/budget', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c);
    if (typeof body.dailyTokenLimit === 'number') {
      setDailyTokenLimit(db, body.dailyTokenLimit);
    }
    if (typeof body.dailyAgentTokenLimit === 'number') {
      setDailyAgentTokenLimit(db, body.dailyAgentTokenLimit);
    }
    return c.json({
      dailyTokenLimit: getDailyTokenLimit(db),
      dailyAgentTokenLimit: getDailyAgentTokenLimit(db),
      dualTokens: computeDualTokenSummary(db),
    });
  });

  api.get('/automation/tuning', (c) => {
    const rawStatus = c.req.query('status') || 'all';
    const status: TuningStatus | 'all' =
      rawStatus === 'all' || (TUNING_STATUSES as readonly string[]).includes(rawStatus)
        ? (rawStatus as TuningStatus | 'all')
        : 'all';
    const rawCategory = c.req.query('category')?.trim() || 'all';
    const category: TuningCategory | 'all' =
      rawCategory === 'all' || (TUNING_CATEGORIES as readonly string[]).includes(rawCategory)
        ? (rawCategory as TuningCategory | 'all')
        : 'all';
    const rawModule = c.req.query('module')?.trim() || undefined;
    const module = rawModule && rawModule !== 'all' ? rawModule : undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 60) || 60, 1), 200);
    return c.json({
      notes: listTuningNotes(db, {
        status,
        ...(category !== 'all' ? { category } : {}),
        ...(module ? { module } : {}),
        limit,
      }),
    });
  });

  api.post('/automation/tuning', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c);
    const category = String(body.category ?? 'improvement');
    if (!(TUNING_CATEGORIES as readonly string[]).includes(category)) {
      throw new ValidationError(`category must be one of: ${TUNING_CATEGORIES.join(', ')}`);
    }
    if (
      body.priority !== undefined &&
      (typeof body.priority !== 'string' || !isValidTuningPriority(body.priority))
    ) {
      throw new ValidationError('priority must be one of: low, normal, medium, high, critical');
    }
    const priority = normalizeTuningPriority(
      typeof body.priority === 'string' ? body.priority : undefined,
    );
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!title || !question) {
      throw new ValidationError('title and question are required');
    }
    const note = createTuningNote(db, {
      slug: typeof body.slug === 'string' ? body.slug : null,
      category: category as TuningCategory,
      module: typeof body.module === 'string' ? body.module : 'general',
      priority,
      title,
      contextText: typeof body.contextText === 'string' ? body.contextText : '',
      question,
      suggestedOptions: Array.isArray(body.suggestedOptions)
        ? body.suggestedOptions.filter((o): o is string => typeof o === 'string')
        : [],
      evidence: Array.isArray(body.evidence) ? (body.evidence as AutomationEvidence[]) : [],
      injectToAi: body.injectToAi !== false,
    });
    return c.json({ note }, 201);
  });

  api.post('/automation/tuning/:id/answer', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Tuning note ID must be a positive integer');
    }
    const body = await readBody(c);
    const answer = typeof body.answer === 'string' ? body.answer : '';
    const targetStatus =
      body.status === 'applied' || body.status === 'answered' ? body.status : undefined;
    const note = answerTuningNote(db, id, answer, {
      ...(typeof body.injectToAi === 'boolean' ? { injectToAi: body.injectToAi } : {}),
      ...(targetStatus ? { status: targetStatus } : {}),
    });
    return c.json({ note });
  });

  api.patch('/automation/tuning/:id', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Tuning note ID must be a positive integer');
    }
    const body = await readBody(c);
    const status =
      typeof body.status === 'string' && (TUNING_STATUSES as readonly string[]).includes(body.status)
        ? (body.status as TuningStatus)
        : undefined;
    const note = updateTuningNote(db, id, {
      ...(status ? { status } : {}),
      ...(typeof body.injectToAi === 'boolean' ? { injectToAi: body.injectToAi } : {}),
      ...('userAnswer' in body
        ? { userAnswer: typeof body.userAnswer === 'string' ? body.userAnswer : null }
        : {}),
    });
    return c.json({ note });
  });

  api.get('/automation/self-heal', (c) =>
    c.json({
      report: getLastSelfHealReport(db),
    }),
  );

  api.post('/automation/self-heal/run', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const body = await readBody(c).catch(() => ({} as Body));
    const report = await runSelfHealWithPlugins(db, {
      trigger: 'manual',
      dryRun: body.dryRun === true,
      allowEscalate: body.allowEscalate !== false,
      refreshLocalHistory: body.refreshLocalHistory === true,
    });
    return c.json({ report });
  });

  // ------------------------------------------------------------------ Evolution Cockpit & Ledgers
  api.get('/evolution/scorecard', (c) => {
    const windowDays = Number(c.req.query('windowDays') ?? 7) || 7;
    return c.json(computeEvolutionScorecard(db, { windowDays }));
  });

  api.get('/evolution/pulse', (c) => {
    const windowHours = Number(c.req.query('windowHours') ?? 24) || 24;
    return c.json(computeEvolutionPulse24h(db, { windowHours }));
  });

  api.get('/evolution/tokens', (c) => c.json(computeDualTokenSummary(db)));

  api.get('/evolution/negative-samples', (c) => {
    const rawModule = c.req.query('module') || undefined;
    const mod = canonicalNegativeModule(rawModule);
    const projectKey = c.req.query('projectKey') || undefined;
    const activeOnly = c.req.query('activeOnly') !== '0';
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    return c.json({
      samples: listNegativeSamples(db, {
        module: mod,
        projectKey: projectKey ?? null,
        activeOnly,
        limit,
      }),
    });
  });

  api.post('/evolution/negative-samples/:id/tag', async (c) => {
    if (!isOwnMachineRequest(c)) return localOnly(c);
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new ValidationError('Negative sample ID must be a positive integer');
    }
    const body = await readBody(c);
    const sample = tagNegativeSample(db, id, {
      ...('userTag' in body
        ? { userTag: typeof body.userTag === 'string' ? body.userTag : null }
        : {}),
      ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
    });
    return c.json({ sample });
  });

  return api;
}
