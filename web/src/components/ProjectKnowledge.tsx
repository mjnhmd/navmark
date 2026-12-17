import { useCallback, useEffect, useRef, useState } from 'react';
import {
  describeError,
  getProjectKnowledge,
  getProjectTopics,
  getTopic,
  readKnowledge,
  searchKnowledge,
  sendTopicFeedback,
  type KnowledgeSearchResult,
  type KnowledgeSourceSummary,
  type TopicEvidence,
  type TopicView,
} from '../api';
import { useI18n } from '../i18n';

export interface ProjectKnowledgeProps {
  projectKey: string;
  focusSourceId?: number | null;
}

const NOISE_CATEGORIES = new Set(['agent', 'vendor']);
const TOPIC_PAGE_SIZE = 8;
const DOC_PAGE_SIZE = 5;

interface ReaderState {
  anchor: string;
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

export function ProjectKnowledge({ projectKey, focusSourceId = null }: ProjectKnowledgeProps) {
  const { t, pick } = useI18n();
  const [docs, setDocs] = useState<KnowledgeSourceSummary[] | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<KnowledgeSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [reader, setReader] = useState<ReaderState | null>(null);
  const [showNoise, setShowNoise] = useState(false);
  const [topics, setTopics] = useState<TopicView[] | null>(null);
  const [topicsError, setTopicsError] = useState<string | null>(null);
  const [topicFilter, setTopicFilter] = useState('');
  const [topicLimit, setTopicLimit] = useState(TOPIC_PAGE_SIZE);
  const [docLimits, setDocLimits] = useState<Record<string, number>>({});
  const [openTopicId, setOpenTopicId] = useState<number | null>(null);
  const [topicDetail, setTopicDetail] = useState<
    (TopicView & { evidence: TopicEvidence[] }) | null
  >(null);
  const [topicLoading, setTopicLoading] = useState(false);
  const [feedback, setFeedback] = useState<Record<number, 'up' | 'down' | 'failed'>>({});

  const categoryLabels: Record<string, string> = {
    rule: pick('Project Rules', '项目规则'),
    feature: pick('Feature & Specs', '功能文档'),
    design: pick('Architecture & ADR', '设计与架构'),
    other: pick('Other Docs', '其他文档'),
    agent: pick('Agent Config', 'Agent 配置'),
    vendor: pick('Vendor Docs', '依赖源码文档'),
  };

  const rateTopic = async (topicId: number, helpful: boolean) => {
    try {
      await sendTopicFeedback(topicId, helpful);
      setFeedback((current) => ({ ...current, [topicId]: helpful ? 'up' : 'down' }));
    } catch {
      setFeedback((current) => ({ ...current, [topicId]: 'failed' }));
    }
  };

  const sectionRef = useRef<HTMLElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const focusedSource = useRef<number | null>(null);
  const readerRequest = useRef(0);
  const pendingReaderScroll = useRef(false);

  const openReader = async (sourceId: number, pathHint: string, anchor: string) => {
    const req = ++readerRequest.current;
    pendingReaderScroll.current = true;
    setReader({
      anchor,
      sourceId,
      path: pathHint,
      text: '',
      nextOffset: null,
      loading: true,
      error: null,
    });
    try {
      const page = await readKnowledge(sourceId, { maxChars: 20_000 });
      if (req !== readerRequest.current) return;
      setReader({
        anchor,
        sourceId,
        path: page.path || pathHint,
        text: page.text,
        nextOffset: page.nextOffset,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (req !== readerRequest.current) return;
      setReader({
        anchor,
        sourceId,
        path: pathHint,
        text: '',
        nextOffset: null,
        loading: false,
        error: describeError(error).text,
      });
    }
  };

  const closeReader = () => {
    readerRequest.current += 1;
    pendingReaderScroll.current = false;
    setReader(null);
  };

  const toggleReader = (sourceId: number, path: string, anchor: string) => {
    if (reader?.anchor === anchor) {
      closeReader();
      return;
    }
    void openReader(sourceId, path, anchor);
  };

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

  const toggleTopic = async (topic: TopicView) => {
    if (openTopicId === topic.id) {
      setOpenTopicId(null);
      setTopicDetail(null);
      return;
    }
    setOpenTopicId(topic.id);
    setTopicDetail(null);
    setTopicLoading(true);
    try {
      const detail = await getTopic(topic.id);
      setTopicDetail(detail);
      setTopicsError(null);
    } catch (error) {
      setTopicsError(describeError(error).text);
    } finally {
      setTopicLoading(false);
    }
  };

  useEffect(() => {
    if (focusSourceId === null || focusedSource.current === focusSourceId) return;
    focusedSource.current = focusSourceId;
    sectionRef.current?.scrollIntoView({ block: 'start' });
    void openReader(focusSourceId, '', 'focus');
  }, [focusSourceId]);

  useEffect(() => {
    if (!reader || !pendingReaderScroll.current || (reader.anchor === 'focus' && reader.loading)) {
      return;
    }
    pendingReaderScroll.current = false;
    if (reader.anchor === 'focus') readerRef.current?.scrollIntoView({ block: 'start' });
    else readerRef.current?.querySelector('header')?.scrollIntoView({ block: 'nearest' });
  }, [reader?.anchor, reader?.sourceId, reader?.loading]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchKnowledge(trimmed, { project: projectKey, limit: 8, expand: 1200 })
        .then((data) => {
          if (!cancelled) {
            setResult(data);
            setSearchError(null);
          }
        })
        .catch((error) => {
          if (!cancelled) setSearchError(describeError(error).text);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, projectKey]);

  const loadMore = async () => {
    const offset = reader?.nextOffset ?? null;
    if (!reader || offset === null) return;
    const current = reader;
    const req = ++readerRequest.current;
    setReader({ ...current, loading: true, error: null });
    try {
      const page = await readKnowledge(current.sourceId, { offset, maxChars: 20_000 });
      if (req !== readerRequest.current) return;
      setReader({
        ...current,
        text: `${current.text}\n${page.text}`,
        nextOffset: page.nextOffset,
        loading: false,
      });
    } catch (error) {
      if (req !== readerRequest.current) return;
      setReader({ ...current, loading: false, error: describeError(error).text });
    }
  };

  const renderReader = (anchor: string) => {
    if (!reader || reader.anchor !== anchor) return null;
    return (
      <div
        className="knowledge-reader"
        role="region"
        aria-label={pick('Document Reader', '文档阅读')}
        ref={readerRef}
      >
        <header>
          <strong>{reader.path}</strong>
          <button className="ghost-button" onClick={closeReader}>
            {t('common.close')}
          </button>
        </header>
        <pre>{reader.text || (reader.loading ? t('app.loading') : '')}</pre>
        {reader.error ? (
          <p className="knowledge-error" role="alert">
            {reader.error}
          </p>
        ) : null}
        {reader.error && !reader.text ? (
          <button
            className="ghost-button"
            onClick={() => void openReader(reader.sourceId, reader.path, reader.anchor)}
          >
            {t('common.retry')}
          </button>
        ) : null}
        {reader.nextOffset !== null ? (
          <button className="ghost-button" disabled={reader.loading} onClick={() => void loadMore()}>
            {reader.loading ? t('app.loading') : pick('Load more', '继续读取')}
          </button>
        ) : null}
      </div>
    );
  };

  const topicNeedle = topicFilter.trim().toLowerCase();
  const filteredTopics = (topics ?? []).filter(
    (topic) => !topicNeedle || `${topic.title} ${topic.topicKey}`.toLowerCase().includes(topicNeedle),
  );

  return (
    <section
      className="project-knowledge"
      aria-label={pick('Project Knowledge', '项目知识')}
      ref={sectionRef}
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">PROJECT KNOWLEDGE</span>
          <h2>{pick('Project Knowledge', '项目知识')}</h2>
        </div>
        <span className="muted">
          {docs === null
            ? t('app.loading')
            : pick(`${docs.length} doc(s)`, `${docs.length} 份文档`)}
        </span>
      </div>

      <input
        className="knowledge-search"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('knowledge.searchPlaceholder')}
        aria-label={pick('Search project knowledge', '检索项目知识')}
      />

      {searchError ? <p className="muted knowledge-error">{searchError}</p> : null}
      {docsError ? <p className="muted knowledge-error">{docsError}</p> : null}
      {renderReader('focus')}

      {query.trim() ? (
        <div className="knowledge-results" aria-live="polite">
          {searching && !result ? <p className="muted">{t('app.loading')}</p> : null}
          {result && result.hits.length === 0 && (result.topicHits?.length ?? 0) === 0 ? (
            <p className="muted">
              {pick(
                'No direct evidence found. NavMark never guesses; try alternative keywords or run `navmark sync`.',
                '没有找到直接证据。库内无记录时不猜答案；可以换关键词或先执行 `navmark sync`。',
              )}
            </p>
          ) : null}
          {(result?.topicHits ?? []).map((hit) => (
            <article className="knowledge-hit" key={`topic:${hit.topicId}`}>
              <header>
                <strong>
                  {t('knowledge.topics')} · {hit.title}
                </strong>
                <span className="muted">
                  {hit.freshness === 'stale'
                    ? pick('Stale', '需重算')
                    : hit.freshness === 'uncompiled'
                      ? pick('Uncompiled', '尚未编译')
                      : pick('Fresh', '证据新鲜')}
                  {' · '}
                  {hit.verification === 'verified'
                    ? hit.codeRefs
                      ? pick('Code-verified', '引用已核对')
                      : pick('Doc-verified', '仅文档核对')
                    : hit.verification === 'conflicted'
                      ? pick('Conflicted', '有冲突')
                      : pick('Unverified', '未验证')}
                </span>
              </header>
              <p>{hit.snippet}</p>
              {hit.evidenceGaps.length ? (
                <p className="muted">{hit.evidenceGaps.join('; ')}</p>
              ) : null}
              {hit.sourceRefs
                .filter(
                  (ref, index, refs) =>
                    refs.findIndex((entry) => entry.sourceId === ref.sourceId) === index,
                )
                .map((ref, refIndex) => {
                  const anchorKey = `topic-hit:${hit.topicId}:${ref.sourceId}:${ref.ordinal ?? refIndex}`;
                  return (
                    <div key={`${ref.sourceId}:${ref.ordinal ?? refIndex}`}>
                      <button
                        className="ghost-button"
                        aria-expanded={reader?.anchor === anchorKey}
                        onClick={() => toggleReader(ref.sourceId, ref.path, anchorKey)}
                      >
                        {ref.fresh ? pick('Read source', '读来源') : pick('Inspect changed source', '核对已变化来源')}{' '}
                        · {ref.path}
                      </button>
                      {renderReader(anchorKey)}
                    </div>
                  );
                })}
              {hit.codeReferences.length ? (
                <details>
                  <summary>
                    {pick(
                      `Code citations (${hit.codeRefs})`,
                      `源码引用（${hit.codeRefs} 条）`,
                    )}
                  </summary>
                  {hit.codeReferences.map((ref) => (
                    <p key={`${ref.projectKey}:${ref.path}:${ref.line}`}>
                      <code>
                        {ref.projectKey} · {ref.path}:{ref.line}
                      </code>
                    </p>
                  ))}
                </details>
              ) : null}
              {hit.sourceRefsTruncated || hit.codeReferencesTruncated ? (
                <p className="muted">
                  {pick(
                    `Partial evidence shown; run \`navmark knowledge topic ${hit.topicId}\` for full citations.`,
                    `这里只显示部分证据，完整记录可执行 \`navmark knowledge topic ${hit.topicId}\` 查看。`,
                  )}
                </p>
              ) : null}
            </article>
          ))}
          {result?.hits.map((hit) => (
            <article className="knowledge-hit" key={hit.id}>
              <header>
                <strong>{hit.heading}</strong>
                <code>{hit.path}</code>
              </header>
              <p>{hit.snippet}</p>
              {hit.context ? (
                <details>
                  <summary>{pick('Adjacent sections', '相邻章节')}</summary>
                  <pre>{hit.context}</pre>
                </details>
              ) : null}
              <button
                className="ghost-button"
                aria-expanded={reader?.anchor === `hit:${hit.id}`}
                onClick={() => toggleReader(hit.sourceId, hit.path, `hit:${hit.id}`)}
              >
                {reader?.anchor === `hit:${hit.id}`
                  ? pick('Collapse', '收起')
                  : pick('Read full doc', '读全文')}
              </button>
              {renderReader(`hit:${hit.id}`)}
            </article>
          ))}
        </div>
      ) : (
        <div className="knowledge-groups">
          {topics !== null && topics.length > 0 ? (
            <section className="knowledge-topics" aria-label={t('knowledge.topics')}>
              <h3>
                {t('knowledge.topics')} <span className="muted">{topics.length}</span>
              </h3>
              {topics.length > 6 ? (
                <input
                  className="knowledge-search knowledge-topic-filter"
                  type="search"
                  value={topicFilter}
                  onChange={(event) => {
                    setTopicFilter(event.target.value);
                    setTopicLimit(TOPIC_PAGE_SIZE);
                    setOpenTopicId(null);
                    setTopicDetail(null);
                  }}
                  placeholder={pick('Filter topics…', '筛选功能主题…')}
                  aria-label={pick('Filter topics', '筛选功能主题')}
                />
              ) : null}
              <p className="muted knowledge-topics-hint">
                {pick(
                  'Topics are synthesized from section evidence (including zero-LLM deterministic chapter outlines) and automatically re-evaluated on every read.',
                  '主题由章节证据聚合生成（支持零 LLM 确定性章节大纲），失效状态在每次读取时自动重算。',
                )}
              </p>
              {topicsError ? <p className="muted knowledge-error">{topicsError}</p> : null}
              <ul className="knowledge-topic-list">
                {filteredTopics.slice(0, topicLimit).map((topic) => (
                  <li key={topic.id} className={openTopicId === topic.id ? 'is-open' : ''}>
                    <button
                      className="knowledge-topic-row"
                      aria-expanded={openTopicId === topic.id}
                      onClick={() => void toggleTopic(topic)}
                    >
                      <span className="knowledge-topic-title">{topic.title}</span>
                      <span className="knowledge-topic-badges">
                        <span className={`topic-badge verification-${topic.verification}`}>
                          {topic.verification === 'verified'
                            ? topic.codeRefs
                              ? pick('Code-verified', '引用已核对')
                              : pick('Doc-verified', '仅文档核对')
                            : topic.verification === 'conflicted'
                              ? pick('Conflicted', '有冲突')
                              : topic.generatedBy === 'deterministic_outline'
                                ? t('knowledge.deterministicOutline')
                                : pick('Unverified', '未验证')}
                        </span>
                        {topic.needsCompile ? (
                          <span className="topic-badge is-warn">
                            {pick('Needs compile', '待编译')}
                          </span>
                        ) : null}
                        {topic.summaryStale ? (
                          <span className="topic-badge is-warn">
                            {pick('Stale', '需重算')}
                          </span>
                        ) : null}
                        <span className="muted">
                          {pick(
                            `${topic.evidenceCount} section(s)`,
                            `${topic.evidenceCount} 处章节证据`,
                          )}
                        </span>
                      </span>
                    </button>
                    {openTopicId === topic.id ? (
                      <div className="knowledge-topic-detail">
                        {topicLoading && !topicDetail ? (
                          <p className="muted">{t('app.loading')}</p>
                        ) : null}
                        {topicDetail ? (
                          <>
                            {topicDetail.summary ? (
                              <TopicSummary text={topicDetail.summary} />
                            ) : (
                              <p className="muted">
                                {pick(
                                  `Run \`navmark knowledge propose --project ${projectKey}\` to synthesize a deterministic outline.`,
                                  `执行 \`navmark knowledge propose --project ${projectKey}\` 可立即生成确定性大纲。`,
                                )}
                              </p>
                            )}
                            {topicDetail.conflictNote ? (
                              <p className="topic-conflict">
                                {pick('Conflict: ', '冲突：')}
                                {topicDetail.conflictNote}
                              </p>
                            ) : null}
                            <div
                              className="topic-feedback"
                              role="group"
                              aria-label={pick('Was this topic helpful?', '这个主题有用吗')}
                            >
                              <span className="muted">
                                {pick('Was this topic helpful?', '这个主题有用吗？')}
                              </span>
                              <button
                                type="button"
                                className={`ghost-button${feedback[topicDetail.id] === 'up' ? ' is-active' : ''}`}
                                onClick={() => void rateTopic(topicDetail.id, true)}
                              >
                                👍 {pick('Helpful', '有用')}
                              </button>
                              <button
                                type="button"
                                className={`ghost-button${feedback[topicDetail.id] === 'down' ? ' is-active' : ''}`}
                                onClick={() => void rateTopic(topicDetail.id, false)}
                              >
                                👎 {pick('Not helpful', '没用')}
                              </button>
                            </div>
                            <ul className="knowledge-topic-evidence">
                              {topicDetail.evidence.map((ref) => {
                                const evKey = `${ref.sourceId}:${ref.ordinal}`;
                                const anchorKey = `evidence:${evKey}`;
                                return (
                                  <li key={evKey} className={ref.fresh ? '' : 'is-stale'}>
                                    <span className={`topic-role role-${ref.role}`}>{ref.role}</span>
                                    <code>{ref.path}</code>
                                    <span className="muted">{ref.heading}</span>
                                    {ref.fresh ? null : (
                                      <span className="topic-badge is-warn">
                                        {pick('Section changed', '章节已变化')}
                                      </span>
                                    )}
                                    <button
                                      className="ghost-button"
                                      aria-expanded={reader?.anchor === anchorKey}
                                      onClick={() =>
                                        toggleReader(ref.sourceId, ref.path, anchorKey)
                                      }
                                    >
                                      {reader?.anchor === anchorKey
                                        ? pick('Collapse', '收起')
                                        : pick('Read doc', '读全文')}
                                    </button>
                                    {renderReader(anchorKey)}
                                  </li>
                                );
                              })}
                            </ul>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {filteredTopics.length === 0 ? (
                <p className="muted">
                  {pick('No topics match filter.', '没有匹配的功能主题，请换一个关键词。')}
                </p>
              ) : null}
              {filteredTopics.length > TOPIC_PAGE_SIZE ? (
                <div className="knowledge-pagination">
                  {filteredTopics.length > topicLimit ? (
                    <>
                      <button
                        className="ghost-button"
                        onClick={() => setTopicLimit((limit) => limit + TOPIC_PAGE_SIZE)}
                      >
                        {pick(
                          `Show more (${Math.min(topicLimit, filteredTopics.length)} / ${filteredTopics.length})`,
                          `显示更多主题（已显示 ${Math.min(topicLimit, filteredTopics.length)} / ${filteredTopics.length}）`,
                        )}
                      </button>
                      <button
                        className="ghost-button"
                        onClick={() => setTopicLimit(filteredTopics.length)}
                      >
                        {pick('Show all', '显示全部主题')}
                      </button>
                    </>
                  ) : null}
                  {topicLimit > TOPIC_PAGE_SIZE ? (
                    <button
                      className="ghost-button"
                      onClick={() => {
                        if (
                          !filteredTopics
                            .slice(0, TOPIC_PAGE_SIZE)
                            .some((topic) => topic.id === openTopicId)
                        ) {
                          setOpenTopicId(null);
                          setTopicDetail(null);
                        }
                        setTopicLimit(TOPIC_PAGE_SIZE);
                      }}
                    >
                      {pick('Collapse list', '收起主题')}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {docs !== null && docs.length > 0 ? (
            <button className="ghost-button" onClick={() => setShowNoise((value) => !value)}>
              {showNoise
                ? pick('Hide agent / vendor docs', '收起 agent / 依赖文档')
                : pick(
                    `Show agent / vendor docs (${docs.filter((doc) => NOISE_CATEGORIES.has(doc.category)).length})`,
                    `显示 agent / 依赖文档（${docs.filter((doc) => NOISE_CATEGORIES.has(doc.category)).length}）`,
                  )}
            </button>
          ) : null}

          {Object.entries(categoryLabels).map(([category, label]) => {
            if (NOISE_CATEGORIES.has(category) && !showNoise) return null;
            const group = (docs ?? []).filter((doc) => doc.category === category);
            if (group.length === 0) return null;
            const limit = docLimits[category] ?? DOC_PAGE_SIZE;
            return (
              <section className="knowledge-group" key={category}>
                <h3>
                  {label} <span className="muted">{group.length}</span>
                </h3>
                <ul className="knowledge-docs">
                  {group.slice(0, limit).map((doc) => (
                    <li key={doc.sourceId}>
                      <div>
                        <code>{doc.path}</code>
                        <span className="muted">
                          {doc.chunkCount} {pick('section(s)', '章节')}
                          {doc.state === 'stale' ? pick(' · stale', ' · 过期版本') : ''}
                        </span>
                      </div>
                      <p className="muted">
                        {doc.headings.slice(0, 4).join(' · ') ||
                          pick('No section headings extracted', '未提取到章节标题')}
                      </p>
                      <button
                        className="ghost-button"
                        aria-expanded={reader?.anchor === `doc:${doc.sourceId}`}
                        onClick={() =>
                          toggleReader(doc.sourceId, doc.path, `doc:${doc.sourceId}`)
                        }
                      >
                        {reader?.anchor === `doc:${doc.sourceId}`
                          ? pick('Collapse', '收起')
                          : pick('Read', '阅读')}
                      </button>
                      {renderReader(`doc:${doc.sourceId}`)}
                    </li>
                  ))}
                </ul>
                {group.length > DOC_PAGE_SIZE ? (
                  <div className="knowledge-pagination">
                    {group.length > limit ? (
                      <>
                        <button
                          className="ghost-button"
                          onClick={() =>
                            setDocLimits((current) => ({
                              ...current,
                              [category]: (current[category] ?? DOC_PAGE_SIZE) + DOC_PAGE_SIZE,
                            }))
                          }
                        >
                          {pick(
                            `More ${label} (${Math.min(limit, group.length)} / ${group.length})`,
                            `显示更多${label}（已显示 ${Math.min(limit, group.length)} / ${group.length}）`,
                          )}
                        </button>
                        <button
                          className="ghost-button"
                          onClick={() =>
                            setDocLimits((current) => ({ ...current, [category]: group.length }))
                          }
                        >
                          {pick(`Show all ${label}`, `显示全部${label}`)}
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </section>
            );
          })}

          {docs !== null && docs.length === 0 && !docsError ? (
            <p className="muted">{t('knowledge.emptyHint')}</p>
          ) : null}
        </div>
      )}
    </section>
  );
}
