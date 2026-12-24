import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';

export interface ProjectOverviewCardProps {
  overview: string | null;
  fallbackText: string;
}

/** Render inline backtick spans as monospace code chips. */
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

/** Strip machine citation anchors like [c2] and boilerplate prefixes from summary text. */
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
  lead = lead
    .replace(/^`?(?:README|CLAUDE|AGENTS)(?:\.md)?`?[：:]\s*/i, '')
    .replace(/^仓库说明(?:（[^）]+）)?[：:]\s*/, '')
    .trim();

  for (const extra of paragraphs) {
    bullets.push(extra);
  }

  return { lead, bullets };
}

/**
 * Compact collapsible project brief strip:
 * - Shows a 1-2 line positioning lead above the work list without pushing items below the fold.
 * - Architecture/module bullets stay collapsed behind a clean toggle until requested.
 */
export function ProjectOverviewCard({ overview, fallbackText }: ProjectOverviewCardProps) {
  const { pick } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const raw = overview?.trim() || fallbackText;
  const { lead, bullets } = parseProjectOverview(raw);

  return (
    <section
      className="proj-brief-strip"
      id="project-overview"
      aria-label={pick('Project overview', '项目概况')}
    >
      <div className="proj-brief-head">
        {lead ? (
          <p className="proj-brief-lead">
            <span className="proj-brief-badge">
              {overview ? pick('Overview', '项目定位') : pick('Summary', '概况')}
            </span>
            {renderInlineCode(lead, 'lead')}
          </p>
        ) : null}
        {bullets.length > 0 ? (
          <button
            type="button"
            className="proj-brief-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded
              ? pick('Hide notes ▴', '收起说明 ▴')
              : pick(
                  `Architecture (${bullets.length}) ▾`,
                  `架构说明（${bullets.length}）▾`,
                )}
          </button>
        ) : null}
      </div>

      {expanded && bullets.length > 0 ? (
        <ul className="proj-brief-bullets">
          {bullets.map((item, idx) => {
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
                  <span className="project-overview-bullet-val">
                    {renderInlineCode(item, `b-${idx}`)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
