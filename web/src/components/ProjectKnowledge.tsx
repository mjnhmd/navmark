import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  describeError,
  getProjectKnowledge,
  getProjectTopics,
  getTopic,
  readKnowledge,
  searchKnowledge,
  sendTopicFeedback,
  type KnowledgeCategory,
  type KnowledgeChunk,
  type KnowledgeSearchResult,
  type KnowledgeSourceSummary,
  type ProjectRuleBrief,
  type TopicEvidence,
  type TopicSearchHit,
  type TopicView,
} from '../api';
import { writeBrowserClipboard } from '../clipboard';
import { useI18n } from '../i18n';

export type KnowledgeViewMode = 'docs' | 'topics' | 'rules' | 'noise';

export interface ProjectKnowledgeProps {
  projectKey: string;
  focusSourceId?: number | null;
  activeRules?: ProjectRuleBrief[];
  activeRuleCount?: number;
  modeRequest?: { mode: KnowledgeViewMode; seq: number } | null;
  onNavigateRules?: () => void;
  onNotice?: (message: string) => void;
}

const NOISE_CATEGORIES = new Set<KnowledgeCategory>(['agent', 'vendor']);
const CORE_CATEGORIES: KnowledgeCategory[] = ['rule', 'feature', 'design', 'other'];
const INDEX_PAGE_SIZE = 40;

type Selection =
  | { kind: 'doc'; sourceId: number; path: string; title: string; category?: KnowledgeCategory; chunkCount?: number; returnToTopicId?: number }
  | { kind: 'topic'; topicId: number }
  | { kind: 'rule'; ruleId: number }
  | { kind: 'search_doc'; hit: KnowledgeChunk }
  | { kind: 'search_topic'; hit: TopicSearchHit };

interface DocContentState {
  sourceId: number;
  path: string;
  text: string;
  nextOffset: number | null;
  loading: boolean;
  error: string | null;
}

function renderInline(text: string, keyPrefix: string) {
  return text
    .split(/(`[^`]+`)/g)
    .filter(Boolean)
    .map((part, index) =>
      part.startsWith('`') && part.endsWith('`') ? (
        <code key={`${keyPrefix}-${index}`}>{part.slice(1, -1)}</code>
      ) : (
        <span key={`${keyPrefix}-${index}`}>{part}</span>
      ),
    );
}

function stripCapabilityPrefix(title: string): { isCapability: boolean; cleanTitle: string } {
  const match = title.match(/^Capability:\s*(.+)$/i);
  if (match?.[1]) {
    return { isCapability: true, cleanTitle: match[1].trim() };
  }
  return { isCapability: false, cleanTitle: title };
}

function docDisplayTitle(doc: KnowledgeSourceSummary): string {
  return doc.headings[0] || doc.path.split('/').at(-1) || doc.path;
}

function TopicSummary({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/).filter((block) => block.trim());
  return (
    <div className="knowledge-topic-summary">
      {blocks.map((block, blockIndex) => {
        const lines = block.split('\n').filter((line) => line.trim());
        const heading = lines[0]?.match(/^#{2,4}\s+(.+)$/);
        const body = heading ? lines.slice(1) : lines;
        return (
          <section key={`block-${blockIndex}`}>
            {heading ? <h4>{heading[1]}</h4> : null}
            {body.every((line) => /^[-*]\s+/.test(line)) ? (
              <ul>
                {body.map((line, index) => (
                  <li key={`item-${index}`}>
                    {renderInline(line.replace(/^[-*]\s+/, ''), `${blockIndex}-${index}`)}
                  </li>
                ))}
              </ul>
            ) : (
              body.map((line, index) => (
                <p key={`line-${index}`}>{renderInline(line, `${blockIndex}-${index}`)}</p>
              ))
            )}
          </section>
        );
      })}
    </div>
  );
}

/**
 * Full-width Master-Detail Knowledge & Rules workspace:
 * - Single unified search box + segmented mode switch (Docs / Topics / Rules / Agent & Vendor).
 * - Left pane renders compact index with category filter pills and pagination.
 * - Right pane renders live document reader, topic outline + evidence, or full rule action.
 */
export function ProjectKnowledge({
  projectKey,
  focusSourceId = null,
  activeRules = [],
  activeRuleCount,
  modeRequest = null,
  onNavigateRules,
  onNotice,
}: ProjectKnowledgeProps) {
  const { t, pick } = useI18n();
  const [mode, setMode] = useState<KnowledgeViewMode>('docs');
  const [docCategory, setDocCategory] = useState<'all' | KnowledgeCategory>('all');
  const [query, setQuery] = useState('');
  const [docs, setDocs] = useState<KnowledgeSourceSummary[] | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [topics, setTopics] = useState<TopicView[] | null>(null);
  const [topicsError, setTopicsError] = useState<string | null>(null);
  const [indexLimit, setIndexLimit] = useState(INDEX_PAGE_SIZE);

  // Unified search state (FTS for docs/topics)
  const [searchResult, setSearchResult] = useState<KnowledgeSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Right-pane selection & reader states
  const [selection, setSelection] = useState<Selection | null>(null);
  const [docContent, setDocContent] = useState<DocContentState | null>(null);
  const [topicDetail, setTopicDetail] = useState<(TopicView & { evidence: TopicEvidence[] }) | null>(
    null,
  );
  const [topicLoading, setTopicLoading] = useState(false);
  const [feedback, setFeedback] = useState<Record<number, 'up' | 'down' | 'failed'>>({});

  const docReqRef = useRef(0);
  const topicReqRef = useRef(0);
  const focusedRef = useRef<number | null>(null);

  const categoryLabels: Record<KnowledgeCategory, string> = {
    rule: pick('Rules', '项目规则'),
    feature: pick('Features', '功能文档'),
    design: pick('Design', '设计与架构'),
    other: pick('Other', '其他文档'),
    agent: pick('Agent Config', 'Agent 配置'),
    vendor: pick('Vendor Docs', '依赖文档'),
  };

  useEffect(() => {
    if (!modeRequest) return;
    setMode(modeRequest.mode);
    setQuery('');
    setIndexLimit(INDEX_PAGE_SIZE);
    setSelection(null);
  }, [modeRequest?.seq]);

  const loadDocs = useCallback(async () => {
    try {
      const data = await getProjectKnowledge(projectKey);
      setDocs(data.docs);
      setDocsError(null);
    } catch (error) {
      setDocsError(describeError(error).text);
      setDocs([]);
    }
  }, [projectKey]);

  useEffect(() => {
    void loadDocs();
  }, [loadDocs]);

  useEffect(() => {
    let cancelled = false;
    void getProjectTopics(projectKey)
      .then((data) => {
        if (!cancelled) {
          setTopics(data.topics);
          setTopicsError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setTopics([]);
          setTopicsError(describeError(error).text);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectKey]);

  const loadDocText = useCallback(async (sourceId: number, pathHint: string) => {
    const req = ++docReqRef.current;
    setDocContent({
      sourceId,
      path: pathHint,
      text: '',
      nextOffset: null,
      loading: true,
      error: null,
    });
    try {
      const page = await readKnowledge(sourceId, { maxChars: 24_000 });
      if (req !== docReqRef.current) return;
      setDocContent({
        sourceId,
        path: page.path || pathHint,
        text: page.text,
        nextOffset: page.nextOffset,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (req !== docReqRef.current) return;
      setDocContent({
        sourceId,
        path: pathHint,
        text: '',
        nextOffset: null,
        loading: false,
        error: describeError(error).text,
      });
    }
  }, []);

  const loadMoreDoc = useCallback(async () => {
    if (!docContent || docContent.nextOffset === null || docContent.loading) return;
    const current = docContent;
    const req = ++docReqRef.current;
    setDocContent({ ...current, loading: true, error: null });
    try {
      const page = await readKnowledge(current.sourceId, {
        offset: current.nextOffset!,
        maxChars: 24_000,
      });
      if (req !== docReqRef.current) return;
      setDocContent({
        ...current,
        text: `${current.text}\n${page.text}`,
        nextOffset: page.nextOffset,
        loading: false,
      });
    } catch (error) {
      if (req !== docReqRef.current) return;
      setDocContent({ ...current, loading: false, error: describeError(error).text });
    }
  }, [docContent]);

  const loadTopicDetail = useCallback(async (topicId: number) => {
    const req = ++topicReqRef.current;
    setTopicLoading(true);
    setTopicDetail(null);
    try {
      const detail = await getTopic(topicId);
      if (req !== topicReqRef.current) return;
      setTopicDetail(detail);
      setTopicsError(null);
    } catch (error) {
      if (req !== topicReqRef.current) return;
      setTopicsError(describeError(error).text);
    } finally {
      if (req === topicReqRef.current) setTopicLoading(false);
    }
  }, []);

  const selectDoc = useCallback(
    (doc: KnowledgeSourceSummary, returnToTopicId?: number) => {
      setSelection({
        kind: 'doc',
        sourceId: doc.sourceId,
        path: doc.path,
        title: docDisplayTitle(doc),
        category: doc.category,
        chunkCount: doc.chunkCount,
        returnToTopicId,
      });
      void loadDocText(doc.sourceId, doc.path);
    },
    [loadDocText],
  );

  const selectSourceById = useCallback(
    (sourceId: number, pathHint: string, returnToTopicId?: number) => {
      const matched = docs?.find((d) => d.sourceId === sourceId);
      setSelection({
        kind: 'doc',
        sourceId,
        path: matched?.path || pathHint,
        title: matched ? docDisplayTitle(matched) : pathHint.split('/').at(-1) || pathHint,
        category: matched?.category,
        chunkCount: matched?.chunkCount,
        returnToTopicId,
      });
      void loadDocText(sourceId, matched?.path || pathHint);
    },
    [docs, loadDocText],
  );

  const selectTopic = useCallback(
    (topicId: number) => {
      setSelection({ kind: 'topic', topicId });
      void loadTopicDetail(topicId);
    },
    [loadTopicDetail],
  );

  // Handle deep-linked ?doc=sourceId
  useEffect(() => {
    if (focusSourceId === null || focusedRef.current === focusSourceId) return;
    if (docs === null) return;
    focusedRef.current = focusSourceId;
    const found = docs.find((d) => d.sourceId === focusSourceId);
    if (found && NOISE_CATEGORIES.has(found.category)) {
      setMode('noise');
    } else {
      setMode('docs');
      setDocCategory('all');
    }
    selectSourceById(focusSourceId, found?.path || '');
  }, [focusSourceId, docs, selectSourceById]);

  // Unified FTS search for docs & topics
  const trimmedQuery = query.trim();
  const useFtsSearch = Boolean(trimmedQuery) && (mode === 'docs' || mode === 'topics');

  useEffect(() => {
    if (!useFtsSearch) {
      setSearchResult(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchKnowledge(trimmedQuery, { project: projectKey, limit: 16, expand: 1200 })
        .then((data) => {
          if (!cancelled) {
            setSearchResult(data);
            setSearchError(null);
          }
        })
        .catch((error) => {
          if (!cancelled) setSearchError(describeError(error).text);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedQuery, useFtsSearch, projectKey]);

  const sortedCoreDocs = useMemo(() => {
    const priority = (doc: KnowledgeSourceSummary): number => {
      const lower = doc.path.toLowerCase();
      if (lower === 'readme.md') return 0;
      if (lower === 'claude.md') return 1;
      if (lower === 'agents.md') return 2;
      if (doc.category === 'rule') return 3;
      if (doc.category === 'feature') return 4;
      if (doc.category === 'design') return 5;
      return 6;
    };
    return (docs ?? [])
      .filter((d) => !NOISE_CATEGORIES.has(d.category))
      .sort((a, b) => {
        const diff = priority(a) - priority(b);
        return diff !== 0 ? diff : a.path.localeCompare(b.path);
      });
  }, [docs]);

  const noiseDocs = useMemo(
    () =>
      (docs ?? [])
        .filter((d) => NOISE_CATEGORIES.has(d.category))
        .sort((a, b) => a.path.localeCompare(b.path)),
    [docs],
  );

  const catCounts = useMemo(() => {
    const counts: Record<KnowledgeCategory, number> = {
      rule: 0,
      feature: 0,
      design: 0,
      other: 0,
      agent: 0,
      vendor: 0,
    };
    for (const d of docs ?? []) {
      counts[d.category] = (counts[d.category] ?? 0) + 1;
    }
    return counts;
  }, [docs]);

  const needle = trimmedQuery.toLowerCase();

  const visibleCoreDocs = useMemo(() => {
    const base =
      docCategory === 'all'
        ? sortedCoreDocs
        : sortedCoreDocs.filter((d) => d.category === docCategory);
    if (!needle) return base;
    return base.filter((d) =>
      `${d.path} ${d.headings.join(' ')}`.toLowerCase().includes(needle),
    );
  }, [sortedCoreDocs, docCategory, needle]);

  const visibleNoiseDocs = useMemo(() => {
    if (!needle) return noiseDocs;
    return noiseDocs.filter((d) =>
      `${d.path} ${d.headings.join(' ')}`.toLowerCase().includes(needle),
    );
  }, [noiseDocs, needle]);

  const visibleTopics = useMemo(() => {
    const list = topics ?? [];
    if (!needle) return list;
    return list.filter((topic) =>
      `${topic.title} ${topic.topicKey}`.toLowerCase().includes(needle),
    );
  }, [topics, needle]);

  const visibleRules = useMemo(() => {
    if (!needle) return activeRules;
    return activeRules.filter((r) =>
      `RULE-${r.id} ${r.title} ${r.action} ${r.dimension}`.toLowerCase().includes(needle),
    );
  }, [activeRules, needle]);

  // Auto-select first item when entering a tab/mode with nothing selected
  useEffect(() => {
    if (selection !== null || useFtsSearch) return;
    if (mode === 'docs' && visibleCoreDocs.length > 0) {
      selectDoc(visibleCoreDocs[0]!);
    } else if (mode === 'noise' && visibleNoiseDocs.length > 0) {
      selectDoc(visibleNoiseDocs[0]!);
    } else if (mode === 'topics' && visibleTopics.length > 0) {
      selectTopic(visibleTopics[0]!.id);
    } else if (mode === 'rules' && visibleRules.length > 0) {
      setSelection({ kind: 'rule', ruleId: visibleRules[0]!.id });
    }
  }, [
    mode,
    selection,
    useFtsSearch,
    visibleCoreDocs,
    visibleNoiseDocs,
    visibleTopics,
    visibleRules,
    selectDoc,
    selectTopic,
  ]);

  const rateTopic = async (topicId: number, helpful: boolean) => {
    try {
      await sendTopicFeedback(topicId, helpful);
      setFeedback((current) => ({ ...current, [topicId]: helpful ? 'up' : 'down' }));
    } catch {
      setFeedback((current) => ({ ...current, [topicId]: 'failed' }));
    }
  };

  const ruleTotal = activeRuleCount ?? activeRules.length;
  const ftsTopicHits = searchResult?.topicHits ?? [];
  const ftsDocHits = searchResult?.hits ?? [];

  const copyPath = async (p: string) => {
    const ok = await writeBrowserClipboard(p);
    onNotice?.(ok ? pick(`Copied ${p}`, `已复制路径 ${p}`) : pick('Copy failed', '复制失败'));
  };

  const renderReader = () => {
    if (!selection) {
      return (
        <div className="proj-kb-empty-reader">
          <p className="muted">
            {docs === null
              ? t('app.loading')
              : pick(
                  'Select a document, topic, or rule on the left to read it here.',
                  '在左侧选择任意文档、功能主题或经验规则，右侧直接预览内容。',
                )}
          </p>
        </div>
      );
    }

    if (selection.kind === 'doc') {
      const content = docContent?.sourceId === selection.sourceId ? docContent : null;
      return (
        <div className="proj-kb-reader-inner">
          <header className="proj-kb-reader-head">
            <div className="proj-kb-reader-badges">
              {selection.returnToTopicId ? (
                <button
                  type="button"
                  className="hub-chip-btn"
                  onClick={() => selectTopic(selection.returnToTopicId!)}
                >
                  ← {pick('Back to topic', '返回主题')}
                </button>
              ) : null}
              {selection.category ? (
                <span className="hub-mini-pill hub-pill-accent">
                  {categoryLabels[selection.category]}
                </span>
              ) : null}
              {selection.chunkCount ? (
                <span className="muted mono">
                  {selection.chunkCount} {pick('section(s)', '章节')}
                </span>
              ) : null}
            </div>
            <h2>{selection.title}</h2>
            <div className="proj-kb-reader-path-row">
              <code className="mono">{content?.path || selection.path}</code>
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => void copyPath(content?.path || selection.path)}
              >
                {t('common.copy')}
              </button>
            </div>
          </header>

          {content?.error ? (
            <div className="proj-kb-error-box" role="alert">
              <p className="knowledge-error">{content.error}</p>
              <button
                type="button"
                className="ghost-button"
                onClick={() => void loadDocText(selection.sourceId, selection.path)}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : null}

          {content?.loading && !content.text ? (
            <p className="muted">{t('app.loading')}</p>
          ) : (
            <pre className="proj-kb-pre">{content?.text || ''}</pre>
          )}

          {content && content.nextOffset !== null ? (
            <div className="proj-kb-reader-foot">
              <button
                type="button"
                className="btn btn-quiet"
                disabled={content.loading}
                onClick={() => void loadMoreDoc()}
              >
                {content.loading ? t('app.loading') : pick('Load more', '继续读取全文')}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    if (selection.kind === 'topic') {
      const listTopic = topics?.find((entry) => entry.id === selection.topicId) ?? null;
      const detail = topicDetail?.id === selection.topicId ? topicDetail : null;
      const headerTopic = detail ?? listTopic;
      const parsed = headerTopic ? stripCapabilityPrefix(headerTopic.title) : null;

      return (
        <div className="proj-kb-reader-inner">
          {headerTopic ? (
            <header className="proj-kb-reader-head">
              <div className="proj-kb-reader-badges">
                {parsed?.isCapability ? <span className="hub-mini-pill">CAPABILITY</span> : null}
                <span className={`topic-badge verification-${headerTopic.verification}`}>
                  {headerTopic.verification === 'verified'
                    ? headerTopic.codeRefs
                      ? pick('Code-verified', '引用已核对')
                      : pick('Doc-verified', '仅文档核对')
                    : headerTopic.verification === 'conflicted'
                      ? pick('Conflicted', '有冲突')
                      : headerTopic.generatedBy === 'deterministic_outline'
                        ? t('knowledge.deterministicOutline')
                        : pick('Unverified', '未验证')}
                </span>
                {headerTopic.summaryStale ? (
                  <span className="topic-badge is-warn">{pick('Stale', '需重算')}</span>
                ) : null}
                <span className="muted mono">
                  {pick(
                    `${headerTopic.evidenceCount} section(s)`,
                    `${headerTopic.evidenceCount} 处章节证据`,
                  )}
                </span>
              </div>
              <h2>{parsed?.cleanTitle || headerTopic.title}</h2>
              {parsed?.isCapability ? (
                <code className="mono proj-kb-subcode">{headerTopic.title}</code>
              ) : null}
            </header>
          ) : null}

          {topicLoading && !detail ? <p className="muted">{t('app.loading')}</p> : null}
          {topicsError ? <p className="knowledge-error">{topicsError}</p> : null}

          {detail ? (
            <>
              {detail.summary ? (
                <TopicSummary text={detail.summary} />
              ) : (
                <p className="muted">
                  {pick(
                    `Run \`navmark knowledge propose --project ${projectKey}\` to synthesize a deterministic outline.`,
                    `执行 \`navmark knowledge propose --project ${projectKey}\` 可立即生成确定性大纲。`,
                  )}
                </p>
              )}

              {detail.conflictNote ? (
                <p className="topic-conflict">
                  {pick('Conflict: ', '冲突：')}
                  {detail.conflictNote}
                </p>
              ) : null}

              <div
                className="topic-feedback proj-kb-feedback"
                role="group"
                aria-label={pick('Was this topic helpful?', '这个主题有用吗')}
              >
                <span className="muted">
                  {pick('Was this topic helpful?', '这个主题有用吗？')}
                </span>
                <button
                  type="button"
                  className={`hub-chip-btn${feedback[detail.id] === 'up' ? ' hub-chip-primary' : ''}`}
                  onClick={() => void rateTopic(detail.id, true)}
                >
                  👍 {pick('Helpful', '有用')}
                </button>
                <button
                  type="button"
                  className={`hub-chip-btn${feedback[detail.id] === 'down' ? ' hub-chip-primary' : ''}`}
                  onClick={() => void rateTopic(detail.id, false)}
                >
                  👎 {pick('Not helpful', '没用')}
                </button>
              </div>

              {detail.evidence.length > 0 ? (
                <div className="proj-kb-evidence-block">
                  <h3>
                    {pick('Source Evidence', '章节证据来源')}{' '}
                    <span className="hub-count mono">{detail.evidence.length}</span>
                  </h3>
                  <ul className="proj-kb-evidence-list">
                    {detail.evidence.map((ref) => (
                      <li key={`${ref.sourceId}:${ref.ordinal}`} className={ref.fresh ? '' : 'is-stale'}>
                        <span className={`topic-role role-${ref.role}`}>{ref.role}</span>
                        <div className="proj-kb-evidence-main">
                          <code className="mono">{ref.path}</code>
                          <span className="muted">{ref.heading}</span>
                        </div>
                        {!ref.fresh ? (
                          <span className="topic-badge is-warn">
                            {pick('Changed', '已变化')}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className="hub-chip-btn"
                          onClick={() => selectSourceById(ref.sourceId, ref.path, detail.id)}
                        >
                          {pick('Read', '读全文')}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      );
    }

    if (selection.kind === 'rule') {
      const rule = activeRules.find((r) => r.id === selection.ruleId) ?? null;
      if (!rule) return null;
      return (
        <div className="proj-kb-reader-inner">
          <header className="proj-kb-reader-head">
            <div className="proj-kb-reader-badges">
              <span className="hub-mini-pill hub-pill-warn mono">RULE-{rule.id}</span>
              <span className="hub-mini-pill">{rule.dimension.toUpperCase()}</span>
              {rule.helpedCount > 0 ? (
                <span className="muted mono">
                  {pick(`Helped ${rule.helpedCount}x`, `命中生效 ${rule.helpedCount} 次`)}
                </span>
              ) : null}
            </div>
            <h2>{rule.title}</h2>
          </header>

          <div className="proj-kb-rule-label">
            {pick('Actionable Rule Guideline', '执行准则')}
          </div>
          <div className="proj-kb-rule-action">{rule.action}</div>

          {onNavigateRules ? (
            <div className="proj-kb-reader-foot">
              <button type="button" className="btn btn-quiet" onClick={onNavigateRules}>
                {pick(
                  `Open full rule library (${ruleTotal}) ↗`,
                  `在自演进页查看全部 ${ruleTotal} 条规则 ↗`,
                )}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    if (selection.kind === 'search_topic') {
      const hit = selection.hit;
      return (
        <div className="proj-kb-reader-inner">
          <header className="proj-kb-reader-head">
            <div className="proj-kb-reader-badges">
              <span className="hub-mini-pill hub-pill-accent">{t('knowledge.topics')}</span>
              <span className="muted">
                {hit.freshness === 'stale'
                  ? pick('Stale', '需重算')
                  : hit.freshness === 'uncompiled'
                    ? pick('Uncompiled', '尚未编译')
                    : pick('Fresh', '证据新鲜')}
              </span>
            </div>
            <h2>{stripCapabilityPrefix(hit.title).cleanTitle}</h2>
          </header>
          <p className="proj-kb-hit-snippet">{hit.snippet}</p>
          {hit.evidenceGaps.length > 0 ? (
            <p className="muted">{hit.evidenceGaps.join('; ')}</p>
          ) : null}
          <div className="proj-kb-reader-foot">
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => selectTopic(hit.topicId)}
            >
              {pick('Open full topic outline →', '展开完整主题大纲 →')}
            </button>
          </div>
        </div>
      );
    }

    // search_doc
    const hit = selection.hit;
    return (
      <div className="proj-kb-reader-inner">
        <header className="proj-kb-reader-head">
          <div className="proj-kb-reader-badges">
            <span className="hub-mini-pill hub-pill-accent">{pick('Search match', '全文命中')}</span>
          </div>
          <h2>{hit.heading}</h2>
          <code className="mono proj-kb-subcode">{hit.path}</code>
        </header>
        <p className="proj-kb-hit-snippet">{hit.snippet}</p>
        {hit.context ? <pre className="proj-kb-pre">{hit.context}</pre> : null}
        <div className="proj-kb-reader-foot">
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => selectSourceById(hit.sourceId, hit.path)}
          >
            {pick('Read full document →', '读取完整文档 →')}
          </button>
        </div>
      </div>
    );
  };

  const renderIndexList = () => {
    if (useFtsSearch) {
      return (
        <div className="proj-kb-list-wrap">
          {searching && !searchResult ? (
            <p className="muted proj-kb-pad">{t('app.loading')}</p>
          ) : null}
          {searchError ? (
            <p className="knowledge-error proj-kb-pad">{searchError}</p>
          ) : null}
          {searchResult && ftsTopicHits.length === 0 && ftsDocHits.length === 0 ? (
            <p className="muted proj-kb-pad">
              {pick(
                'No direct evidence found. Try alternative keywords or run `navmark sync`.',
                '没有找到直接证据；可以换关键词或先执行 `navmark sync`。',
              )}
            </p>
          ) : null}
          <ul className="proj-kb-list">
            {ftsTopicHits.map((hit) => {
              const active =
                selection?.kind === 'search_topic' && selection.hit.topicId === hit.topicId;
              return (
                <li key={`thit-${hit.topicId}`}>
                  <button
                    type="button"
                    className={`proj-kb-row${active ? ' is-selected' : ''}`}
                    onClick={() => setSelection({ kind: 'search_topic', hit })}
                  >
                    <span className="proj-kb-row-top">
                      <span className="proj-kb-row-title">
                        {stripCapabilityPrefix(hit.title).cleanTitle}
                      </span>
                      <span className="hub-mini-pill">{pick('Topic', '主题')}</span>
                    </span>
                    <span className="proj-kb-row-sub">{hit.snippet}</span>
                  </button>
                </li>
              );
            })}
            {ftsDocHits.map((hit) => {
              const active =
                selection?.kind === 'search_doc' && selection.hit.id === hit.id;
              return (
                <li key={`dhit-${hit.id}`}>
                  <button
                    type="button"
                    className={`proj-kb-row${active ? ' is-selected' : ''}`}
                    onClick={() => setSelection({ kind: 'search_doc', hit })}
                  >
                    <span className="proj-kb-row-top">
                      <span className="proj-kb-row-title">{hit.heading}</span>
                    </span>
                    <code className="mono proj-kb-row-sub">{hit.path}</code>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      );
    }

    if (mode === 'docs' || mode === 'noise') {
      const list = mode === 'docs' ? visibleCoreDocs : visibleNoiseDocs;
      if (docs === null) return <p className="muted proj-kb-pad">{t('app.loading')}</p>;
      if (list.length === 0) {
        return (
          <p className="muted proj-kb-pad">
            {docs.length === 0 ? t('knowledge.emptyHint') : pick('No matching docs.', '无匹配文档。')}
          </p>
        );
      }
      return (
        <div className="proj-kb-list-wrap">
          <ul className="proj-kb-list">
            {list.slice(0, indexLimit).map((doc) => {
              const active = selection?.kind === 'doc' && selection.sourceId === doc.sourceId;
              return (
                <li key={doc.sourceId}>
                  <button
                    type="button"
                    className={`proj-kb-row${active ? ' is-selected' : ''}`}
                    onClick={() => selectDoc(doc)}
                  >
                    <span className="proj-kb-row-top">
                      <span className="proj-kb-row-title">{docDisplayTitle(doc)}</span>
                      <span className="mono proj-kb-row-count">
                        {doc.chunkCount}
                        {pick('s', '章')}
                      </span>
                    </span>
                    <code className="mono proj-kb-row-sub">{doc.path}</code>
                  </button>
                </li>
              );
            })}
          </ul>
          {list.length > indexLimit ? (
            <div className="proj-kb-more">
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => setIndexLimit((n) => n + INDEX_PAGE_SIZE)}
              >
                {pick(
                  `Load more (${Math.min(indexLimit, list.length)} / ${list.length})`,
                  `加载更多（已显示 ${Math.min(indexLimit, list.length)} / ${list.length}）`,
                )}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    if (mode === 'topics') {
      if (topics === null) return <p className="muted proj-kb-pad">{t('app.loading')}</p>;
      if (visibleTopics.length === 0) {
        return (
          <p className="muted proj-kb-pad">
            {pick('No synthesized topics for this project yet.', '该项目暂未生成知识主题。')}
          </p>
        );
      }
      return (
        <div className="proj-kb-list-wrap">
          <ul className="proj-kb-list">
            {visibleTopics.slice(0, indexLimit).map((topic) => {
              const active = selection?.kind === 'topic' && selection.topicId === topic.id;
              const { isCapability, cleanTitle } = stripCapabilityPrefix(topic.title);
              return (
                <li key={topic.id}>
                  <button
                    type="button"
                    className={`proj-kb-row${active ? ' is-selected' : ''}`}
                    onClick={() => selectTopic(topic.id)}
                  >
                    <span className="proj-kb-row-top">
                      <span className="proj-kb-row-title">{cleanTitle}</span>
                      <span className="mono proj-kb-row-count">
                        {topic.evidenceCount} {pick('ev', '证据')}
                      </span>
                    </span>
                    <span className="proj-kb-row-sub">
                      {isCapability ? 'CAP · ' : ''}
                      {topic.verification === 'verified'
                        ? pick('Verified', '已核对')
                        : topic.generatedBy === 'deterministic_outline'
                          ? t('knowledge.deterministicOutline')
                          : pick('Unverified', '未验证')}
                      {topic.summaryStale ? ` · ${pick('Stale', '需重算')}` : ''}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {visibleTopics.length > indexLimit ? (
            <div className="proj-kb-more">
              <button
                type="button"
                className="hub-chip-btn"
                onClick={() => setIndexLimit((n) => n + INDEX_PAGE_SIZE)}
              >
                {pick(
                  `Load more (${Math.min(indexLimit, visibleTopics.length)} / ${visibleTopics.length})`,
                  `加载更多主题（已显示 ${Math.min(indexLimit, visibleTopics.length)} / ${visibleTopics.length}）`,
                )}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    // rules mode
    if (visibleRules.length === 0) {
      return (
        <p className="muted proj-kb-pad">
          {pick('No active experience rules for this project yet.', '该项目暂无生效中的经验规则。')}
        </p>
      );
    }
    return (
      <div className="proj-kb-list-wrap">
        <ul className="proj-kb-list">
          {visibleRules.map((rule) => {
            const active = selection?.kind === 'rule' && selection.ruleId === rule.id;
            return (
              <li key={rule.id}>
                <button
                  type="button"
                  className={`proj-kb-row${active ? ' is-selected' : ''}`}
                  onClick={() => setSelection({ kind: 'rule', ruleId: rule.id })}
                >
                  <span className="proj-kb-row-top">
                    <code className="mono proj-kb-rule-id">RULE-{rule.id}</code>
                    <span className="mono proj-kb-row-count">{rule.dimension.toUpperCase()}</span>
                  </span>
                  <span className="proj-kb-row-title">{rule.title}</span>
                </button>
              </li>
            );
          })}
        </ul>
        {ruleTotal > activeRules.length && onNavigateRules ? (
          <div className="proj-kb-more">
            <button type="button" className="hub-chip-btn" onClick={onNavigateRules}>
              {pick(
                `Showing top ${activeRules.length} of ${ruleTotal} · View all ↗`,
                `已展示前 ${activeRules.length} / 共 ${ruleTotal} 条 · 查看全部 ↗`,
              )}
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section
      className="proj-kb-shell"
      id="project-knowledge"
      aria-label={pick('Project Knowledge and Rules', '项目知识与规则')}
    >
      <div className="proj-kb-toolbar">
        <div
          className="project-kind-switch"
          role="tablist"
          aria-label={pick('Knowledge view mode', '知识视图切换')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'docs'}
            className={mode === 'docs' ? 'is-active' : ''}
            onClick={() => {
              setMode('docs');
              setIndexLimit(INDEX_PAGE_SIZE);
              setSelection(null);
            }}
          >
            {pick('Docs', '项目文档')} <span className="mono">{sortedCoreDocs.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'topics'}
            className={mode === 'topics' ? 'is-active' : ''}
            onClick={() => {
              setMode('topics');
              setIndexLimit(INDEX_PAGE_SIZE);
              setSelection(null);
            }}
          >
            {t('knowledge.topics')} <span className="mono">{topics?.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'rules'}
            className={mode === 'rules' ? 'is-active' : ''}
            onClick={() => {
              setMode('rules');
              setIndexLimit(INDEX_PAGE_SIZE);
              setSelection(null);
            }}
          >
            {pick('Rules', '经验规则')} <span className="mono">{ruleTotal}</span>
          </button>
          {noiseDocs.length > 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'noise'}
              className={mode === 'noise' ? 'is-active' : ''}
              onClick={() => {
                setMode('noise');
                setIndexLimit(INDEX_PAGE_SIZE);
                setSelection(null);
              }}
            >
              {pick('Agent / Vendor', 'Agent / 依赖')} <span className="mono">{noiseDocs.length}</span>
            </button>
          ) : null}
        </div>

        <input
          className="proj-kb-search"
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndexLimit(INDEX_PAGE_SIZE);
          }}
          placeholder={pick(
            'Search docs, sections, topics, or rules…',
            '搜索文档路径、章节、功能主题或经验规则…',
          )}
          aria-label={pick('Search project knowledge', '检索项目知识')}
        />
      </div>

      {docsError ? <p className="knowledge-error proj-kb-pad">{docsError}</p> : null}

      <div className="proj-kb-split">
        <div className="proj-kb-index">
          {mode === 'docs' && !useFtsSearch && sortedCoreDocs.length > 0 ? (
            <div className="proj-kb-cats" role="group" aria-label={pick('Filter doc category', '按文档分类筛选')}>
              <button
                type="button"
                className={`project-filter-pill${docCategory === 'all' ? ' is-active' : ''}`}
                onClick={() => {
                  setDocCategory('all');
                  setIndexLimit(INDEX_PAGE_SIZE);
                }}
              >
                {pick('All', '全部')} <span className="mono">{sortedCoreDocs.length}</span>
              </button>
              {CORE_CATEGORIES.map((cat) => {
                const count = catCounts[cat];
                if (!count) return null;
                return (
                  <button
                    key={cat}
                    type="button"
                    className={`project-filter-pill${docCategory === cat ? ' is-active' : ''}`}
                    onClick={() => {
                      setDocCategory(cat);
                      setIndexLimit(INDEX_PAGE_SIZE);
                    }}
                  >
                    {categoryLabels[cat]} <span className="mono">{count}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {renderIndexList()}
        </div>

        <div className="proj-kb-reader">{renderReader()}</div>
      </div>
    </section>
  );
}
