import { Hono, type Context } from 'hono';

import type { Db } from '../../db/index.js';
import { ConflictError, NotFoundError, ValidationError } from '../../domain/errors.js';
import { commitDetail, historyPage, itemBranchHistory } from '../../domain/gitHistory.js';
import { graphItemDetail, listRelations, saveRelation } from '../../domain/graph.js';
import { nowIso } from '../../domain/ids.js';
import { reindexItem } from '../../domain/items.js';
import { projectSummary, requireProject, setProjectFlags } from '../../domain/projects.js';
import { changeItemLinks, idempotentMutation, type LinkAction } from '../../domain/worklinks.js';
import type { ProjectRelationKind } from '../../shared/types.js';

type Body = Record<string, unknown>;

async function bodyOf(req: { json: () => Promise<unknown> }): Promise<Body> {
  try {
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not object');
    return body as Body;
  } catch {
    throw new ValidationError('Request body must be a JSON object');
  }
}

function recordProjectChange(
  db: Db,
  key: string,
  action: string,
  before: unknown,
  after: unknown,
): void {
  const project = requireProject(db, key);
  db.prepare(
    'INSERT INTO project_change(project_id, action, before_json, after_json, actor, created_at) VALUES(?, ?, ?, ?, ?, ?)',
  ).run(project.id, action, JSON.stringify(before), JSON.stringify(after), 'human', nowIso());
}

export function createWorkRoutes(db: Db): Hono {
  const api = new Hono();

  api.get('/projects/:key/history', (c) =>
    c.json(
      historyPage(db, decodeURIComponent(c.req.param('key')), {
        branch: c.req.query('branch') || undefined,
        offset: Number(c.req.query('offset') ?? 0),
        limit: Number(c.req.query('limit') ?? 30),
        checkoutId: c.req.query('checkoutId') ? Number(c.req.query('checkoutId')) : undefined,
      }),
    ),
  );

  api.get('/projects/:key/commits/:sha', (c) =>
    c.json(
      commitDetail(
        db,
        decodeURIComponent(c.req.param('key')),
        c.req.param('sha'),
        c.req.query('checkoutId') ? Number(c.req.query('checkoutId')) : undefined,
      ),
    ),
  );

  api.get('/items/:id/branches/:branchId/history', (c) =>
    c.json(
      itemBranchHistory(
        db,
        decodeURIComponent(c.req.param('id')),
        Number(c.req.param('branchId')),
        Number(c.req.query('offset') ?? 0),
      ),
    ),
  );

  api.post('/items/:id/links', async (c) => {
    const body = await bodyOf(c.req);
    const expectVersion = body.expectVersion;
    if (typeof expectVersion !== 'number' || !Number.isInteger(expectVersion)) {
      throw new ValidationError('Link update requires integer expectVersion');
    }
    const { expectVersion: _ignored, ...input } = body;
    const itemId = decodeURIComponent(c.req.param('id'));
    try {
      return c.json({
        item: changeItemLinks(
          db,
          itemId,
          input as unknown as LinkAction,
          expectVersion,
          c.req.header('Idempotency-Key') ?? '',
        ),
      });
    } catch (err) {
      if (err instanceof ConflictError) {
        return c.json(
          {
            code: 'version_conflict',
            message: err.message,
            currentVersion: err.currentVersion,
            conflictingFields: err.conflictFields,
            item: graphItemDetail(db, itemId),
          },
          409,
        );
      }
      throw err;
    }
  });

  api.get('/items/:id/link-options', (c) => {
    const item = graphItemDetail(db, decodeURIComponent(c.req.param('id')));
    const keys = item.projects.map((p) => p.projectKey);
    const projects = keys.map((key) => requireProject(db, key));
    const branches = projects.flatMap((p) =>
      db
        .prepare(
          `SELECT DISTINCT b.name AS branchName, b.head_sha AS commitSha, p.project_key AS projectKey
             FROM branch b
             JOIN checkout c ON c.id = b.checkout_id
             JOIN project p ON p.id = c.project_id
            WHERE p.id = ?
            ORDER BY b.name`,
        )
        .all(p.id),
    );
    const sources = projects.flatMap((p) =>
      db
        .prepare(
          `SELECT id, kind, path, commit_sha AS commitSha, excerpt, ? AS projectKey
             FROM source
            WHERE project_id = ?
            ORDER BY id DESC LIMIT 200`,
        )
        .all(p.projectKey, p.id),
    );
    const candidates = db
      .prepare(
        `SELECT DISTINCT i.id, i.kind, i.title
           FROM item i
           JOIN item_project ip ON ip.item_id = i.id
          WHERE i.id <> ?
            AND ip.project_id IN (SELECT project_id FROM item_project WHERE item_id = ?)
          ORDER BY i.updated_at DESC LIMIT 100`,
      )
      .all(item.id, item.id);
    return c.json({
      branches,
      sources,
      candidates,
      note: 'Same-project items are listed for selection only and do not imply causation.',
    });
  });

  api.patch('/projects/:key/profile', async (c) => {
    const body = await bodyOf(c.req);
    const key = decodeURIComponent(c.req.param('key'));
    const project = idempotentMutation(
      db,
      `project.profile:${key}`,
      c.req.header('Idempotency-Key') ?? '',
      body,
      () => {
        const before = requireProject(db, key);
        if (body.expectUpdatedAt !== before.updatedAt) {
          throw new ConflictError('Project metadata has changed; refresh and retry.', 0, [
            'project',
          ]);
        }
        const displayName = body.displayName;
        const alias = body.alias;
        if (
          typeof displayName !== 'string' ||
          !displayName.trim() ||
          (alias !== undefined && alias !== null && typeof alias !== 'string')
        ) {
          throw new ValidationError('displayName must be non-empty and alias must be string or null');
        }
        const aliasTrimmed = typeof alias === 'string' ? alias.trim() : '';
        if (
          aliasTrimmed &&
          db
            .prepare('SELECT 1 FROM project WHERE lower(alias) = lower(?) AND id <> ?')
            .get(aliasTrimmed, before.id)
        ) {
          throw new ValidationError('This alias is already used by another project.');
        }
        const after = setProjectFlags(db, key, {
          displayName: displayName.trim(),
          alias: aliasTrimmed || null,
        });
        for (const row of db
          .prepare<{ item_id: string }>('SELECT item_id FROM item_project WHERE project_id = ?')
          .all(before.id)) {
          reindexItem(db, row.item_id);
        }
        recordProjectChange(db, key, 'profile', before, after);
        return projectSummary(db, after);
      },
    );
    return c.json({ project });
  });

  api.get('/projects/:key/changes', (c) => {
    const project = requireProject(db, decodeURIComponent(c.req.param('key')));
    return c.json({
      changes: db
        .prepare('SELECT * FROM project_change WHERE project_id = ? ORDER BY id DESC LIMIT 100')
        .all(project.id),
    });
  });

  const mutateRelation = async (c: Context, method: 'save' | 'remove') => {
    const body = await bodyOf(c.req);
    const id = Number(c.req.param('id'));
    return c.json(
      idempotentMutation(
        db,
        `relation:${id}:${method}`,
        c.req.header('Idempotency-Key') ?? '',
        body,
        () => {
          const old = listRelations(db).find((r) => r.id === id);
          if (!old) throw new NotFoundError('Project relation not found');
          if (JSON.stringify(old) !== JSON.stringify(body.expected)) {
            throw new ConflictError('Relation was modified; refresh before updating.', 0, [
              'relation',
            ]);
          }
          let after: ReturnType<typeof saveRelation> | null = null;
          if (method === 'save') {
            if (typeof body.label !== 'string') {
              throw new ValidationError('Relation label cannot be empty');
            }
            const source =
              typeof body.sourceProjectKey === 'string'
                ? body.sourceProjectKey
                : old.sourceProjectKey;
            const target =
              typeof body.targetProjectKey === 'string'
                ? body.targetProjectKey
                : old.targetProjectKey;
            const kind = (
              typeof body.kind === 'string' ? body.kind : old.kind
            ) as ProjectRelationKind;
            const note =
              typeof body.note === 'string' ? body.note : body.note === null ? null : old.note;
            const triggers = Array.isArray(body.triggers)
              ? body.triggers.filter((t): t is string => typeof t === 'string')
              : old.triggers;
            db.prepare('DELETE FROM project_relation WHERE id = ?').run(id);
            after = saveRelation(db, {
              sourceProjectKey: source,
              targetProjectKey: target,
              kind,
              label: body.label,
              note,
              triggers,
            });
          } else {
            db.prepare('DELETE FROM project_relation WHERE id = ?').run(id);
          }
          for (const key of new Set([
            old.sourceProjectKey,
            old.targetProjectKey,
            ...(after ? [after.sourceProjectKey, after.targetProjectKey] : []),
          ])) {
            recordProjectChange(db, key, `relation.${method}`, old, after);
          }
          return { relation: after, removed: method === 'remove' };
        },
      ),
    );
  };

  api.patch('/relations/:id', (c) => mutateRelation(c, 'save'));
  api.delete('/relations/:id', (c) => mutateRelation(c, 'remove'));

  return api;
}
