import { useEffect, useRef, useState } from 'react';
import { splitDetailText } from '../detailText';
import { useI18n } from '../i18n';
import { DetailText } from './DetailText';

/** 只收起长原文，不生成摘要，也不改变复制和交接数据。 */
export function ExpandableDetailText({ text, label }: { text: string; label: string }) {
  const { pick } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [expandable, setExpandable] = useState(text.length > 160 || splitDetailText(text).length > 3);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = content.current;
    if (!element) return;
    const measure = () => setExpandable(element.scrollHeight > parseFloat(getComputedStyle(document.documentElement).fontSize) * 14 + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  return <div className="expandable-detail-text">
    <div ref={content} className={expandable && !expanded ? 'detail-text-preview' : ''}><DetailText text={text} /></div>
    {expandable ? <button type="button" className="detail-text-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
      {expanded ? pick(`Collapse ${label}`, `收起${label}`) : pick(`Expand full ${label}`, `展开完整${label}`)}
    </button> : null}
  </div>;
}
