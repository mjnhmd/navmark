import { splitDetailText } from '../detailText';
import { useI18n } from '../i18n';

interface DetailTextProps {
  text: string;
}

/**
 * 只为阅读组织已有文本。原文仍由事项保存，复制与交接不经过这里。
 */
export function DetailText({ text }: DetailTextProps) {
  const { pick } = useI18n();
  const entries = splitDetailText(text);

  return (
    <ul className="detail-text-list">
      {entries.map((entry, index) => {
        // 段间换行由列表间距表达；代码块内部换行原样保留。
        const content = entry.raw.replace(/^[\r\n]+|[\r\n]+$/gu, '');
        if (!content.trim()) return null;

        if (entry.kind === 'code') {
          return (
            <li className="detail-text-entry detail-text-code" key={index}>
              <pre>{content}</pre>
            </li>
          );
        }

        const heading = entry.kind === 'heading'
          ? content.match(/^([ \t]*#{1,6}[ \t]+)([\s\S]*)$/u)
          : null;
        const date = !heading
          ? content.match(/^([ \t]*\d{4}-\d{2}-\d{2})(?=$|[\s：:])([\s\S]*)$/u)
          : null;
        const label = !heading && !date
          ? content.match(/^([ \t]*[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9 /·（）()_-]{0,13}：)([\s\S]*)$/u)
          : null;
        const bullet = !heading && !date && !label
          ? content.match(/^([ \t]*(?:[-*•·][ \t]+|\d{1,2}[.．)][ \t]+|\d{1,2}、[ \t]*|[①-⑳][ \t]*))([\s\S]*)$/u)
          : null;
        const prefix = date?.[1] ?? label?.[1] ?? bullet?.[1];
        const body = date?.[2] ?? label?.[2] ?? bullet?.[2] ?? content;

        return (
          <li className={`detail-text-entry${heading ? ' is-heading' : ''}${date ? ' is-dated' : ''}`} key={index}>
            {heading ? (
              <>
                <span className="detail-entry-key" aria-hidden="true">{pick('Section', '章节')}</span>
                <strong className="detail-entry-content">
                  <span className="sr-only">{heading[1]}</span>{heading[2]}
                </strong>
              </>
            ) : (
              <>
                <span className="detail-entry-key">{prefix ?? <span aria-hidden="true">·</span>}</span>
                <span className="detail-entry-content">{body}</span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
