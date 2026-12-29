import { useCallback, useEffect, useState } from 'react';
import type {
  ArchCheckSpec,
  ArchContractMode,
  ArchEvalStatus,
  ItemArchitectureEvaluation,
} from '../../../src/shared/types';
import {
  describeError,
  getItemArchitectureApi,
  promoteItemClauseToRuleApi,
  saveItemArchitectureApi,
  saveItemArchitectureWaiverApi,
  sendAgentSessionMessageApi,
} from '../api';
import { useI18n } from '../i18n';

export interface ItemArchitectureCardProps {
  itemId: string;
  projectKey: string | null;
  activeSessionId: string | null;
  localLaunchEnabled?: boolean;
  onChanged?: () => void;
  onNotice?: (message: string) => void;
  onPrefillPrompt?: (prompt: string) => void;
}

export function ItemArchitectureCard({
  itemId,
  projectKey,
  activeSessionId,
  localLaunchEnabled = true,
  onChanged,
  onNotice,
  onPrefillPrompt,
}: ItemArchitectureCardProps) {
  const { t, pick } = useI18n();
  const [arch, setArch] = useState<ItemArchitectureEvaluation | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [waiveTargetId, setWaiveTargetId] = useState<string | null>(null);
  const [waiveReason, setWaiveReason] = useState('');
  const [addingClause, setAddingClause] = useState(false);
  const [clauseKind, setClauseKind] = useState<
    'forbid_module_edge' | 'require_module_edge' | 'remove_module_edge' | 'forbid_builtin_modules'
  >('forbid_module_edge');
  const [fromMod, setFromMod] = useState('');
  const [toMod, setToMod] = useState('');
  const [scopeGlob, setScopeGlob] = useState('src/shared/**');

  const load = useCallback(async () => {
    if (!itemId || !projectKey) {
      setArch(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getItemArchitectureApi(itemId, { projectKey });
      setArch(res);
      if (res.overallStatus === 'fail' || res.overallStatus === 'pending_decision') {
        setExpanded(true);
      }
    } catch (err) {
      setLoadError(describeError(err).text);
    } finally {
      setLoading(false);
    }
  }, [itemId, projectKey]);

  useEffect(() => {
    setExpanded(false);
    setWaiveTargetId(null);
    setWaiveReason('');
    setAddingClause(false);
    void load();
  }, [load]);

  if (!projectKey) return null;

  const statusTone = (st: ArchEvalStatus): 'ok' | 'danger' | 'warn' | 'muted' => {
    if (st === 'pass') return 'ok';
    if (st === 'fail') return 'danger';
    if (st === 'pending_decision') return 'warn';
    return 'muted';
  };

  const statusText = (st: ArchEvalStatus): string => {
    if (st === 'pass') return t('arch.status.pass');
    if (st === 'fail') return t('arch.status.fail');
    if (st === 'pending_decision') return t('arch.status.pending_decision');
    return t('arch.status.waived');
  };

  const handleToggleMode = async (nextMode: ArchContractMode) => {
    if (!arch) return;
    setBusy('mode');
    try {
      const updated = await saveItemArchitectureApi(itemId, {
        projectKey,
        ...(arch.revision > 0 ? { expectRevision: arch.revision } : {}),
        mode: nextMode,
      });
      setArch(updated);
      onNotice?.(
        nextMode === 'enforce'
          ? pick(
              'Enabled architecture enforcement gate for this item',
              '已开启本事项架构约束验收（未通过将阻断提交与自动推进）',
            )
          : pick('Switched to silent observation mode', '已切回静默观察模式'),
      );
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
      void load();
    } finally {
      setBusy(null);
    }
  };

  const handleSaveWaiver = async (targetId: string, revoke: boolean) => {
    setBusy(`waive:${targetId}`);
    try {
      const res = await saveItemArchitectureWaiverApi(itemId, {
        projectKey,
        targetId,
        reason: revoke ? undefined : waiveReason.trim(),
        revoke,
      });
      setArch(res.evaluation);
      setWaiveTargetId(null);
      setWaiveReason('');
      onNotice?.(
        revoke
          ? pick('Revoked architecture waiver', '已撤销架构豁免')
          : pick('Recorded architecture waiver', '已登记本事项架构豁免'),
      );
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusy(null);
    }
  };

  const handlePromoteClause = async (clauseId: string) => {
    setBusy(`promote:${clauseId}`);
    try {
      const res = await promoteItemClauseToRuleApi(itemId, {
        projectKey,
        promoteClauseId: clauseId,
      });
      setArch(res.evaluation);
      onNotice?.(
        pick(
          `Promoted to project guardrail RULE-${res.rule.id}`,
          `已升级为项目级硬护栏 RULE-${res.rule.id}`,
        ),
      );
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusy(null);
    }
  };

  const handleAddQuickClause = async (specOverride?: ArchCheckSpec) => {
    if (!arch) return;
    let newSpec: ArchCheckSpec;
    if (specOverride) {
      newSpec = specOverride;
    } else if (clauseKind === 'forbid_builtin_modules') {
      const cleanGlob = scopeGlob.trim() || 'src/shared/**';
      newSpec = {
        id: `no-node-${Date.now().toString(36)}`,
        title: pick(
          `Forbid Node built-ins in ${cleanGlob}`,
          `禁止 ${cleanGlob} 引入 Node 内置模块`,
        ),
        scopeGlobs: [cleanGlob],
        assert: { kind: 'forbid_builtin_modules', runtime: 'node' },
      };
    } else {
      const f = fromMod.trim();
      const to = toMod.trim();
      if (!f || !to) {
        onNotice?.(pick('Enter both source and target module IDs', '请填写引用方与被引用方模块名'));
        return;
      }
      const verb =
        clauseKind === 'forbid_module_edge'
          ? pick(`Forbid ${f} -> ${to}`, `禁止 ${f} → ${to} 依赖`)
          : clauseKind === 'require_module_edge'
            ? pick(`Require ${f} -> ${to}`, `要求 ${f} → ${to} 依赖`)
            : pick(`Remove all ${f} -> ${to}`, `彻底移除 ${f} → ${to} 依赖`);
      newSpec = {
        id: `${clauseKind.split('_')[0]}-${Date.now().toString(36)}`,
        title: verb,
        assert: { kind: clauseKind, fromModule: f, toModule: to },
      };
    }

    setBusy('add-clause');
    try {
      const nextClauses = [...arch.clauses.filter((c) => c.id !== newSpec.id), newSpec];
      const updated = await saveItemArchitectureApi(itemId, {
        projectKey,
        ...(arch.revision > 0 ? { expectRevision: arch.revision } : {}),
        clauses: nextClauses,
      });
      setArch(updated);
      setAddingClause(false);
      setFromMod('');
      setToMod('');
      setExpanded(true);
      onNotice?.(pick('Saved item architecture clause', '已保存事项架构约定'));
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveClause = async (clauseId: string) => {
    if (!arch) return;
    setBusy(`rm:${clauseId}`);
    try {
      const updated = await saveItemArchitectureApi(itemId, {
        projectKey,
        expectRevision: arch.revision,
        clauses: arch.clauses.filter((c) => c.id !== clauseId),
      });
      setArch(updated);
      onChanged?.();
    } catch (err) {
      onNotice?.(describeError(err).text);
    } finally {
      setBusy(null);
    }
  };

  const handleSendFixToSession = async (clauseTitle: string, detailText: string) => {
    const fixInstruction = pick(
      `[NavMark Architecture Gate · ${itemId} rev ${arch?.revision ?? 1}] Resolve architecture violation "${clauseTitle}": ${detailText}. Keep changes within agreed module boundaries and re-run verification.`,
      `[NavMark 架构核验返工 · ${itemId} v${arch?.revision ?? 1}] 请按架构约定修复「${clauseTitle}」：${detailText}。保持模块边界清晰并在修复后重跑验证。`,
    );
    if (activeSessionId && localLaunchEnabled) {
      setBusy('send-fix');
      try {
        await sendAgentSessionMessageApi(activeSessionId, fixInstruction);
        onNotice?.(
          pick(
            'Sent architecture rework instruction to active session',
            '已将架构偏差修正指令发回关联会话',
          ),
        );
        onChanged?.();
        return;
      } catch {
        // Fall back to prefilling launch prompt if runtime does not support interactive sendMessage
      } finally {
        setBusy(null);
      }
    }
    onPrefillPrompt?.(fixInstruction);
  };

  const headlineSummary = (): string => {
    if (loading && !arch) return t('app.loading');
    if (loadError && !arch) return loadError;
    if (!arch) return pick('Scanning workspace boundaries…', '正在分析工作区模块边界…');
    if (arch.evaluations.length === 0 && arch.undeclaredAddedEdges.length === 0) {
      return pick(
        'Scanned current workspace: no new cross-module dependencies or guardrail conflicts.',
        '已扫描当前工作区：无新增跨模块依赖，未触发架构护栏冲突。',
      );
    }
    if (arch.compact.topIssue) {
      return arch.compact.topIssue;
    }
    if (arch.undeclaredAddedEdges.length > 0) {
      const first = arch.undeclaredAddedEdges[0]!;
      return pick(
        `Observed ${arch.undeclaredAddedEdges.length} new module dependency edge(s) (${first.fromModule} → ${first.toModule}).`,
        `观察到 ${arch.undeclaredAddedEdges.length} 条新增跨模块依赖（${first.fromModule} → ${first.toModule}）。`,
      );
    }
    return pick(
      `Verified ${arch.evaluations.length} architecture boundary check(s).`,
      `已核对 ${arch.evaluations.length} 项架构护栏约定，可继续交付流程。`,
    );
  };

  return (
    <section
      className={`wb-section wb-arch-card${arch?.overallStatus === 'fail' ? ' is-fail' : arch?.overallStatus === 'pending_decision' ? ' is-pending' : ''}`}
      aria-label={t('arch.drawer.title')}
    >
      <div className="wb-section-head wb-arch-head">
        <div className="wb-arch-title-group">
          <h3>{t('arch.drawer.title')}</h3>
          {arch ? (
            <span className={`wb-verdict-pill wb-verdict-${statusTone(arch.overallStatus)}`}>
              {statusText(arch.overallStatus)}
            </span>
          ) : null}
          {arch?.freshness === 'stale' ? (
            <span className="badge badge-warn">{t('arch.freshness.stale')}</span>
          ) : null}
        </div>

        {arch ? (
          <div className="wb-arch-controls">
            <button
              type="button"
              className={`hub-chip-btn${arch.mode === 'enforce' ? ' is-active-gate' : ''}`}
              disabled={busy === 'mode'}
              title={pick(
                'Toggle whether unfulfilled guardrails block commit & auto-progression',
                '切换未满足的架构护栏是否硬阻断提交与看板自动流转',
              )}
              onClick={() =>
                void handleToggleMode(arch.mode === 'enforce' ? 'observe' : 'enforce')
              }
            >
              {arch.mode === 'enforce' ? t('arch.mode.enforce') : t('arch.mode.observe')}
            </button>
            <button
              type="button"
              className="hub-chip-btn"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? pick('Hide', '收起') : pick('Details', '展开明细')}
            </button>
          </div>
        ) : loadError ? (
          <div className="wb-arch-controls">
            <button
              type="button"
              className="hub-chip-btn"
              disabled={loading}
              onClick={() => void load()}
            >
              {pick('Retry', '重试')}
            </button>
          </div>
        ) : null}
      </div>

      <p className="wb-arch-headline">{headlineSummary()}</p>

      {expanded && arch ? (
        <div className="wb-arch-body">
          <div className="wb-arch-meta mono">
            <span>
              {pick('Base:', '基线：')} {arch.baseBranch || 'main'}
              {arch.effectiveMergeBaseSha ? ` @ ${arch.effectiveMergeBaseSha.slice(0, 8)}` : ''}
            </span>
            <span>rev {arch.revision}</span>
            <button
              type="button"
              className="hub-inline-link"
              disabled={loading}
              onClick={() => void load()}
            >
              {pick('Re-check', '重新核验')}
            </button>
            <button
              type="button"
              className="hub-inline-link"
              onClick={() => setAddingClause((v) => !v)}
            >
              {addingClause ? pick('Cancel', '取消') : pick('+ Add clause', '+ 添加约定')}
            </button>
          </div>

          {addingClause ? (
            <div className="wb-arch-clause-form">
              <div className="wb-arch-form-row">
                <select
                  className="input"
                  value={clauseKind}
                  onChange={(e) =>
                    setClauseKind(
                      e.target.value as
                        | 'forbid_module_edge'
                        | 'require_module_edge'
                        | 'remove_module_edge'
                        | 'forbid_builtin_modules',
                    )
                  }
                >
                  <option value="forbid_module_edge">
                    {pick('Forbid module dependency', '禁止跨模块依赖')}
                  </option>
                  <option value="require_module_edge">
                    {pick('Require module dependency', '要求具备模块依赖')}
                  </option>
                  <option value="remove_module_edge">
                    {pick('Remove existing module dependency', '彻底移除既有模块依赖')}
                  </option>
                  <option value="forbid_builtin_modules">
                    {pick('Forbid Node.js built-in modules', '禁止引入 Node 内置模块')}
                  </option>
                </select>
              </div>
              {clauseKind === 'forbid_builtin_modules' ? (
                <div className="wb-arch-form-row">
                  <input
                    className="input mono"
                    value={scopeGlob}
                    onChange={(e) => setScopeGlob(e.target.value)}
                    placeholder="src/shared/**"
                  />
                </div>
              ) : (
                <div className="wb-arch-form-row">
                  <input
                    className="input mono"
                    value={fromMod}
                    onChange={(e) => setFromMod(e.target.value)}
                    placeholder={pick('From (e.g. web/components)', '引用方 (如 web/components)')}
                  />
                  <span className="mono">→</span>
                  <input
                    className="input mono"
                    value={toMod}
                    onChange={(e) => setToMod(e.target.value)}
                    placeholder={pick('To (e.g. src/db)', '被引用方 (如 src/db)')}
                  />
                </div>
              )}
              <div className="wb-inline-confirm-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy === 'add-clause'}
                  onClick={() => void handleAddQuickClause()}
                >
                  {pick('Save clause', '保存约定')}
                </button>
              </div>
            </div>
          ) : null}

          {arch.evaluations.length > 0 ? (
            <ul className="wb-arch-clause-list">
              {arch.evaluations.map((ev) => (
                <li key={ev.targetId} className={`wb-arch-clause is-${ev.status}`}>
                  <div className="wb-arch-clause-top">
                    <div className="wb-arch-clause-title">
                      <span className={`wb-verdict-pill wb-verdict-${statusTone(ev.status)}`}>
                        {statusText(ev.status)}
                      </span>
                      <code className="mono wb-arch-target-id">
                        {ev.source === 'rule'
                          ? `RULE-${ev.ruleId}`
                          : ev.source === 'builtin_guard'
                            ? pick('AUTO', '自动防线')
                            : ev.clauseId}
                      </code>
                      <strong>{ev.title}</strong>
                    </div>
                    <div className="wb-arch-clause-actions">
                      {(ev.status === 'fail' || ev.status === 'pending_decision') &&
                      localLaunchEnabled ? (
                        <button
                          type="button"
                          className="hub-chip-btn"
                          disabled={busy === 'send-fix'}
                          onClick={() => void handleSendFixToSession(ev.title, ev.summary)}
                        >
                          {t('arch.action.sendToSession')}
                        </button>
                      ) : null}

                      {ev.status === 'waived' ? (
                        <button
                          type="button"
                          className="hub-chip-btn"
                          disabled={busy === `waive:${ev.targetId}`}
                          onClick={() => void handleSaveWaiver(ev.targetId, true)}
                        >
                          {t('arch.action.revokeWaiver')}
                        </button>
                      ) : ev.status === 'fail' || ev.status === 'pending_decision' ? (
                        <button
                          type="button"
                          className="hub-chip-btn"
                          onClick={() => {
                            setWaiveTargetId((curr) => (curr === ev.targetId ? null : ev.targetId));
                            setWaiveReason('');
                          }}
                        >
                          {t('arch.action.waive')}
                        </button>
                      ) : null}

                      {ev.source === 'item_clause' && ev.clauseId ? (
                        <>
                          <button
                            type="button"
                            className="hub-chip-btn"
                            disabled={busy === `promote:${ev.clauseId}`}
                            onClick={() => void handlePromoteClause(ev.clauseId!)}
                          >
                            {t('arch.action.promoteRule')}
                          </button>
                          <button
                            type="button"
                            className="hub-inline-link"
                            disabled={busy === `rm:${ev.clauseId}`}
                            onClick={() => void handleRemoveClause(ev.clauseId!)}
                          >
                            ×
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <p className="wb-arch-clause-summary">{ev.summary}</p>

                  {ev.violations.length > 0 && ev.status !== 'waived' ? (
                    <ul className="wb-arch-violations mono">
                      {ev.violations.slice(0, 6).map((v, idx) => (
                        <li key={`${v.key}-${idx}`}>
                          {v.file ? (
                            <strong>
                              {v.file}
                              {v.line ? `:${v.line}` : ''}:{' '}
                            </strong>
                          ) : null}
                          <span>{v.detail}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {waiveTargetId === ev.targetId ? (
                    <div className="wb-arch-waive-box">
                      <input
                        className="input"
                        value={waiveReason}
                        onChange={(e) => setWaiveReason(e.target.value)}
                        placeholder={pick(
                          'Explain why this exception is acceptable for this item…',
                          '填写本事项接受该例外的理由（若违规范围扩大将自动失效）…',
                        )}
                      />
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!waiveReason.trim() || busy === `waive:${ev.targetId}`}
                        onClick={() => void handleSaveWaiver(ev.targetId, false)}
                      >
                        {pick('Confirm waiver', '确认豁免')}
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          {arch.undeclaredAddedEdges.length > 0 ? (
            <div className="wb-arch-delta">
              <span className="wb-arch-delta-title">
                {pick('New cross-module edges:', '本次新增跨模块依赖：')}
              </span>
              <ul className="wb-arch-delta-list mono">
                {arch.undeclaredAddedEdges.map((edge) => (
                  <li key={`${edge.fromModule}->${edge.toModule}`}>
                    <span>
                      + {edge.fromModule} → {edge.toModule} ({edge.fileCount})
                    </span>
                    <button
                      type="button"
                      className="hub-inline-link"
                      onClick={() =>
                        void handleAddQuickClause({
                          id: `forbid-${edge.fromModule.replace(/\W+/g, '-')}-${edge.toModule.replace(/\W+/g, '-')}`,
                          title: pick(
                            `Forbid ${edge.fromModule} -> ${edge.toModule}`,
                            `禁止 ${edge.fromModule} → ${edge.toModule} 依赖`,
                          ),
                          assert: {
                            kind: 'forbid_module_edge',
                            fromModule: edge.fromModule,
                            toModule: edge.toModule,
                          },
                        })
                      }
                    >
                      {pick('Forbid this edge', '设为禁止边')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
