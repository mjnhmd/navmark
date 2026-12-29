import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ArchModuleEdge, ArchSnapshotView } from '../../../src/shared/types';
import { describeError, getProjectArchitectureApi } from '../api';
import { useI18n } from '../i18n';

export interface ProjectArchitecturePanelProps {
  projectKey: string;
  defaultBranch?: string | null;
}

export function ProjectArchitecturePanel({
  projectKey,
  defaultBranch,
}: ProjectArchitecturePanelProps) {
  const { t, pick } = useI18n();
  const [snapshot, setSnapshot] = useState<ArchSnapshotView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedCheckoutId, setSelectedCheckoutId] = useState<number | null>(null);
  const [compareWithBase, setCompareWithBase] = useState(false);
  const [runtimeOnly, setRuntimeOnly] = useState(false);
  const [selectedModuleId, setSelectedModuleId] = useState<string | null>(null);
  const [queryText, setQueryText] = useState('');

  const loadArchitecture = useCallback(
    async (opts: { forceRefresh?: boolean } = {}) => {
      if (opts.forceRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await getProjectArchitectureApi(projectKey, {
          checkoutId: selectedCheckoutId,
          compareBase: compareWithBase ? defaultBranch || 'main' : null,
          includeTypeEdges: !runtimeOnly,
          refresh: opts.forceRefresh === true,
        });
        setSnapshot(res);
        setError(null);
      } catch (err) {
        setError(describeError(err).text);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [projectKey, selectedCheckoutId, compareWithBase, defaultBranch, runtimeOnly],
  );

  useEffect(() => {
    setSelectedCheckoutId(null);
    setSelectedModuleId(null);
    setQueryText('');
  }, [projectKey]);

  useEffect(() => {
    void loadArchitecture();
  }, [loadArchitecture]);

  const filteredModules = useMemo(() => {
    if (!snapshot) return [];
    const q = queryText.trim().toLowerCase();
    return snapshot.modules.filter((m) => {
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.rootDir.toLowerCase().includes(q) ||
        (m.topicTitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [snapshot, queryText]);

  const visibleEdges = useMemo((): ArchModuleEdge[] => {
    if (!snapshot) return [];
    const combined: ArchModuleEdge[] = [
      ...snapshot.moduleEdges,
      ...(compareWithBase ? snapshot.removedModuleEdges ?? [] : []),
    ];
    const q = queryText.trim().toLowerCase();
    return combined.filter((edge) => {
      if (selectedModuleId) {
        if (edge.fromModule !== selectedModuleId && edge.toModule !== selectedModuleId) {
          return false;
        }
      }
      if (q) {
        return (
          edge.fromModule.toLowerCase().includes(q) ||
          edge.toModule.toLowerCase().includes(q) ||
          edge.sampleFiles.some(
            (sf) => sf.fromFile.toLowerCase().includes(q) || sf.toFile.toLowerCase().includes(q),
          )
        );
      }
      return true;
    });
  }, [snapshot, compareWithBase, selectedModuleId, queryText]);

  const checkouts = snapshot?.checkouts ?? [];

  return (
    <section
      className="proj-panel arch-intra-panel"
      aria-label={t('arch.intraRepo.title')}
    >
      <header className="proj-panel-head arch-intra-head">
        <div className="proj-panel-title">
          <span className="hub-dot hub-dot-accent" aria-hidden="true" />
          <h2>{t('arch.intraRepo.title')}</h2>
          {snapshot ? (
            <span className="hub-count mono">
              {pick(
                `${snapshot.modules.length} mod · ${snapshot.moduleEdges.length} edges`,
                `${snapshot.modules.length} 模块 · ${snapshot.moduleEdges.length} 依赖边`,
              )}
            </span>
          ) : null}
        </div>

        <div className="arch-toolbar">
          {checkouts.length > 0 ? (
            <label className="arch-select-wrap">
              <span className="arch-toolbar-label">{t('arch.checkout.label')}</span>
              <select
                className="input arch-checkout-select mono"
                value={selectedCheckoutId ?? snapshot?.checkoutId ?? checkouts[0]?.id ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedCheckoutId(val === '' ? null : Number(val));
                }}
              >
                {checkouts.map((co) => {
                  const tag = co.isManagedWorktree
                    ? 'worktree'
                    : co.kind === 'clone'
                      ? pick('primary', '主工作区')
                      : co.kind;
                  const dirtyPart =
                    co.dirtyCount > 0
                      ? pick(` · ${co.dirtyCount} dirty`, ` · ${co.dirtyCount} 脏文件`)
                      : '';
                  return (
                    <option key={co.id} value={co.id}>
                      [{tag}] {co.branch || 'detached'}
                      {co.headSha ? ` @ ${co.headSha.slice(0, 7)}` : ''}
                      {dirtyPart}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}

          <label className="arch-check-toggle">
            <input
              type="checkbox"
              checked={runtimeOnly}
              onChange={(e) => setRuntimeOnly(e.target.checked)}
            />
            <span>{t('arch.runtimeOnly')}</span>
          </label>

          {defaultBranch ? (
            <label className="arch-check-toggle">
              <input
                type="checkbox"
                checked={compareWithBase}
                onChange={(e) => setCompareWithBase(e.target.checked)}
              />
              <span>
                {t('arch.compare.base')} (<code className="mono">{defaultBranch}</code>)
              </span>
            </label>
          ) : null}

          <input
            type="search"
            className="input arch-filter-input"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder={pick('Filter module or file…', '筛选模块或文件…')}
            aria-label={pick('Filter module or file', '筛选模块或文件')}
          />

          <button
            type="button"
            className="hub-chip-btn"
            disabled={loading || refreshing}
            onClick={() => void loadArchitecture({ forceRefresh: true })}
          >
            {refreshing ? pick('Scanning…', '扫描中…') : t('arch.rescan')}
          </button>
        </div>
      </header>

      <div className="proj-panel-body">
        {error ? (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        ) : loading && !snapshot ? (
          <p className="muted">{t('app.loading')}</p>
        ) : !snapshot || snapshot.fileCount === 0 ? (
          <p className="hub-empty">
            {pick(
              'No TypeScript or JavaScript source modules scanned in the selected workspace.',
              '当前选中的工作树中未扫描到 TypeScript / JavaScript 源码模块。',
            )}
          </p>
        ) : (
          <>
            <div className="arch-meta-strip mono">
              <span>
                {pick('Branch:', '分支：')} <strong>{snapshot.branch || 'detached'}</strong>
                {snapshot.headSha ? ` (${snapshot.headSha.slice(0, 8)})` : ''}
              </span>
              <span>
                {pick('Files:', '源码文件：')} <strong>{snapshot.fileCount}</strong>
              </span>
              {snapshot.dirtyCount > 0 ? (
                <span className="arch-meta-warn">
                  {pick(
                    `${snapshot.dirtyCount} uncommitted file(s)`,
                    `${snapshot.dirtyCount} 个未提交文件`,
                  )}
                </span>
              ) : null}
              {compareWithBase ? (
                <span>
                  {pick('Delta:', '结构差量：')}{' '}
                  <strong className="arch-diff-add">
                    +{(snapshot.addedModuleEdges ?? []).length}
                  </strong>{' '}
                  /{' '}
                  <strong className="arch-diff-rem">
                    -{(snapshot.removedModuleEdges ?? []).length}
                  </strong>
                </span>
              ) : null}
              {snapshot.activeGuardrailRules.length > 0 ? (
                <span className="arch-meta-ok">
                  {pick(
                    `${snapshot.activeGuardrailRules.length} active hard guardrail(s)`,
                    `${snapshot.activeGuardrailRules.length} 条硬护栏生效中`,
                  )}
                </span>
              ) : null}
              {snapshot.coverageGaps.length > 0 ? (
                <span className="arch-meta-warn">
                  {pick(
                    `${snapshot.coverageGaps.length} coverage gap(s)`,
                    `${snapshot.coverageGaps.length} 处覆盖说明`,
                  )}
                </span>
              ) : null}
            </div>

            {snapshot.activeGuardrailRules.length > 0 ? (
              <div className="arch-guardrail-bar">
                <span className="arch-guardrail-label">
                  {pick('Active Guardrails:', '生效架构护栏：')}
                </span>
                {snapshot.activeGuardrailRules.map((rule) => (
                  <span
                    key={rule.id}
                    className="hub-mini-pill hub-pill-accent mono"
                    title={`${rule.title} — ${rule.action}`}
                  >
                    RULE-{rule.id} · {rule.checkSpec?.title || rule.title}
                  </span>
                ))}
              </div>
            ) : null}

            <div className="arch-grid">
              <div className="arch-col">
                <div className="arch-col-head">
                  <h3>{t('arch.modules')}</h3>
                  {selectedModuleId ? (
                    <button
                      type="button"
                      className="hub-inline-link"
                      onClick={() => setSelectedModuleId(null)}
                    >
                      {pick('Clear focus', '显示全部')}
                    </button>
                  ) : null}
                </div>
                <ul className="arch-module-list">
                  {filteredModules.map((mod) => {
                    const active = selectedModuleId === mod.id;
                    return (
                      <li key={mod.id}>
                        <button
                          type="button"
                          className={`arch-module-row${active ? ' is-selected' : ''}`}
                          onClick={() =>
                            setSelectedModuleId((curr) => (curr === mod.id ? null : mod.id))
                          }
                        >
                          <div className="arch-module-main">
                            <code className="mono arch-module-id">{mod.id}</code>
                            <span className="arch-module-sub mono">
                              {pick(`${mod.fileCount} files`, `${mod.fileCount} 文件`)}
                              {mod.topicTitle ? ` · ${mod.topicTitle}` : ''}
                            </span>
                          </div>
                          <div className="arch-module-counts mono">
                            <span title={pick('Incoming callers', '被其他模块引用数')}>
                              ← {mod.incomingCount}
                            </span>
                            <span title={pick('Outgoing dependencies', '引用其他模块数')}>
                              {mod.outgoingCount} →
                            </span>
                            {mod.activeRuleIds.length > 0 ? (
                              <span
                                className="arch-rule-dot"
                                title={`Guardrails: ${mod.activeRuleIds.map((id) => `RULE-${id}`).join(', ')}`}
                              >
                                {mod.activeRuleIds.length}R
                              </span>
                            ) : null}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div className="arch-col">
                <div className="arch-col-head">
                  <h3>
                    {t('arch.edges')}
                    {selectedModuleId ? (
                      <code className="mono arch-focus-tag"> · {selectedModuleId}</code>
                    ) : null}
                  </h3>
                  <span className="muted mono">{visibleEdges.length}</span>
                </div>

                {visibleEdges.length === 0 ? (
                  <p className="muted proj-rel-empty">
                    {pick('No matching cross-module edges.', '当前筛选下无跨模块依赖边。')}
                  </p>
                ) : (
                  <ul className="arch-edge-list">
                    {visibleEdges.map((edge) => {
                      const edgeKey = `${edge.fromModule}->${edge.toModule}:${edge.change ?? 'u'}`;
                      return (
                        <li
                          key={edgeKey}
                          className={`arch-edge-card${edge.change === 'added' ? ' is-added' : edge.change === 'removed' ? ' is-removed' : ''}`}
                        >
                          <details>
                            <summary className="arch-edge-summary">
                              <div className="arch-edge-pair mono">
                                <strong>{edge.fromModule}</strong>
                                <span className="arch-arrow">→</span>
                                <strong>{edge.toModule}</strong>
                                {edge.change === 'added' ? (
                                  <span className="arch-change-pill is-added">
                                    {pick('+Added', '＋新增')}
                                  </span>
                                ) : edge.change === 'removed' ? (
                                  <span className="arch-change-pill is-removed">
                                    {pick('-Removed', '－移除')}
                                  </span>
                                ) : null}
                              </div>
                              <div className="arch-edge-metrics mono">
                                <span>
                                  {pick(`${edge.fileCount} ref(s)`, `${edge.fileCount} 处引用`)}
                                </span>
                                {edge.typeOnlyCount > 0 ? (
                                  <span className="muted">
                                    ({edge.runtimeCount} val / {edge.typeOnlyCount} type)
                                  </span>
                                ) : null}
                              </div>
                            </summary>
                            <ul className="arch-sample-files mono">
                              {edge.sampleFiles.map((sf, idx) => (
                                <li key={`${sf.fromFile}-${sf.toFile}-${idx}`}>
                                  <span>
                                    {sf.fromFile}:{sf.line}
                                  </span>
                                  <span className="arch-arrow">→</span>
                                  <span>{sf.toFile}</span>
                                  {sf.typeOnly ? (
                                    <span className="arch-type-tag">type</span>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          </details>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {snapshot.coverageGaps.length > 0 ? (
                  <details className="arch-gaps-disclosure">
                    <summary>
                      {pick(
                        `Scan coverage notes (${snapshot.coverageGaps.length})`,
                        `扫描覆盖说明（${snapshot.coverageGaps.length} 项）`,
                      )}
                    </summary>
                    <ul className="arch-sample-files mono">
                      {snapshot.coverageGaps.slice(0, 20).map((g, idx) => (
                        <li key={`${g.path}-${idx}`}>
                          <span>
                            {g.path}
                            {g.line ? `:${g.line}` : ''}
                          </span>
                          <span className="muted">
                            [{g.reason}]{g.detail ? ` ${g.detail}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
