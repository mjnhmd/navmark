import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';

export interface ProjectOverviewCardProps {
  overview: string | null;
  fallbackText: string;
}

/** 渲染行内 `code` 片段，不把原始反引号直接丢给用户看。 */
function renderInlineCode(text: string, keyPrefix: string): ReactNode[] {
  return text
    .split(/(`[^`]+`)/g)
    .filter((part) => part.length > 0)
    .map((part, idx) =>
      part.startsWith('`') && part.endsWith('`') ? (
        <code key={`${keyPrefix}-${idx}`} className="overview-inline-code mono">
          {part.slice(1, -1)}
        </code>
      ) : (
        <span key={`${keyPrefix}-${idx}`}>{part}</span>
      ),
    );
}

/** 清洗文档摘要里的机器证据锚点（如 [c0]、[c2]、[c7]-[c9]）与冗余前缀，让第一眼更像给人写的项目说明书。 */
export function parseProjectOverview(raw: string): { lead: string; bullets: string[] } {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\[c\d+\](?:\s*[-–~至]\s*\[c\d+\])*\s*/gi, '')
    .replace(/（命令代码块已剥离）/g, '')
    .trim();

  const lines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const paragraphs: string[] = [];
  const bullets: string[] = [];

  for (const line of lines) {
    const bulletMatch = line.match(/^[-*•·]\s*(.+)$/);
    if (bulletMatch?.[1]) {
      const clean = bulletMatch[1].trim();
      if (clean) bullets.push(clean);
    } else if (/^属仓库总览文档[。.]?$/.test(line)) {
      continue;
    } else {
      paragraphs.push(line);
    }
  }

  let lead = paragraphs.shift() ?? '';
  if (!lead && bullets.length > 0) {
    lead = bullets.shift() ?? '';
  }
  // 去掉开头过重的「`README.md`：」或「仓库说明（新仓库）：」前缀，直接把项目定位放第一位
  lead = lead
    .replace(/^`?(?:README|CLAUDE|AGENTS)(?:\.md)?`?[：:]\s*/i, '')
    .replace(/^仓库说明(?:（[^）]+）)?[：:]\s*/, '')
    .trim();

  // 把剩余普通段落也并进要点
  for (const extra of paragraphs) {
    bullets.push(extra);
  }

  return { lead, bullets };
}

/**
 * 项目概况人话卡：
 * - 第一眼先用 1~2 句干净的话说清「这个项目是干什么的」；
 * - 下面展示前 3 条结构化要点（渲染行内代码，剥离 [c2] 机器锚点）；
 * - 其余内容平滑折叠，绝不霸占第一屏把在办事项挤出视线。
 */
export function ProjectOverviewCard({ overview, fallbackText }: ProjectOverviewCardProps) {
  const { pick } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const raw = overview?.trim() || fallbackText;
  const { lead, bullets } = parseProjectOverview(raw);
  const previewLimit = 2;
  const hiddenCount = Math.max(0, bullets.length - previewLimit);
  const visibleBullets = expanded ? bullets : bullets.slice(0, previewLimit);

  return (
    <section className="project-overview-card" id="project-overview" aria-label={pick('Project overview', '项目概况')}>
      <div className="project-card-head">
        <div className="project-card-title-group">
          <span className="eyebrow">PROJECT OVERVIEW</span>
          <h2>{pick('Project overview & positioning', '项目定位与概况')}</h2>
        </div>
        {overview ? <span className="project-meta-pill">{pick('Doc summary', '文档摘要')}</span> : null}
      </div>

      {lead ? <p className="project-overview-lead">{renderInlineCode(lead, 'lead')}</p> : null}

      {visibleBullets.length > 0 ? (
        <ul className="project-overview-bullets">
          {visibleBullets.map((item, idx) => {
            const labelMatch = item.match(/^([\u4e00-\u9fffA-Za-z0-9 /·_-]{2,14})[：:]\s*(.+)$/);
            return (
              <li key={idx}>
                {labelMatch?.[1] && labelMatch[2] ? (
                  <>
                    <strong className="project-overview-bullet-key">{labelMatch[1]}</strong>
                    <span className="project-overview-bullet-val">
                      {renderInlineCode(labelMatch[2], `b-${idx}`)}
                    </span>
                  </>
                ) : (
                  <span className="project-overview-bullet-val">{renderInlineCode(item, `b-${idx}`)}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}

      {hiddenCount > 0 ? (
        <button
          type="button"
          className="project-overview-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded
            ? pick('Collapse details', '收起详细说明')
            : pick(
                `Show ${hiddenCount} more ${hiddenCount === 1 ? 'note' : 'notes'}`,
                `展开其余 ${hiddenCount} 条项目说明`,
              )}
        </button>
      ) : null}
    </section>
  );
}
