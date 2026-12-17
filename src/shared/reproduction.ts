import type { Item } from './types.js';

const REPRO_LABEL_RE =
  /^\s*(?:#{1,6}\s*)?(?:(?:steps?\s+to\s+reproduce|reproduction(?:\s+steps?)?|repro(?:\s+steps?)?)|(?:复现|重现)(?:路径|步骤|方法|过程)?)\s*[:：]\s*(.*)$/i;
const REPRO_HEADING_RE =
  /^\s*(?:#{1,6}\s*)?(?:(?:steps?\s+to\s+reproduce|reproduction(?:\s+steps?)?|repro(?:\s+steps?)?)|(?:复现|重现)(?:路径|步骤|方法|过程))\s*$/i;
const SECTION_STOP_RE =
  /^\s*(?:expected(?:\s+behavior|\s+result)?|actual(?:\s+behavior|\s+result)?|root\s+cause|impact|verification|notes?|预期结果|实际结果|问题现象|根因|原因|影响范围|验证结果|测试重点|修复方案|备注|证据|下一步)\s*[:：]/i;
const PLACEHOLDER_REPRO_RE =
  /^(?:(?:not\s+yet\s+reproduced|unable\s+to\s+reproduce|cannot\s+reproduce|tbd|n\/a)|(?:尚未|暂未|未能|无法|不能|没有|未|待)(?:成功)?(?:复现|重现))(?:[。！!，,；;：:.\s]|$)/i;

/**
 * Deterministically extract explicit reproduction steps from an item's dedicated field
 * or structured description block (supports both English and Chinese section headers).
 */
export function reproductionStepsOf(
  item: Pick<Item, 'kind' | 'description' | 'reproductionSteps'>,
): string | null {
  if (item.kind !== 'bug') return null;
  const recorded = item.reproductionSteps?.trim();
  if (recorded) return recorded;

  const lines = item.description.replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const labeled = REPRO_LABEL_RE.exec(line);
    const heading = REPRO_HEADING_RE.test(line);
    if (!labeled && !heading) continue;

    const parts: string[] = [];
    if (labeled?.[1]?.trim()) parts.push(labeled[1].trim());
    for (const following of lines.slice(index + 1)) {
      if (/^\s*#{1,6}\s+/.test(following)) break;
      if (SECTION_STOP_RE.test(following)) break;
      if (!following.trim()) {
        if (parts.length) break;
        continue;
      }
      parts.push(following.trim());
    }
    const result = parts.join('\n').trim();
    if (result && !PLACEHOLDER_REPRO_RE.test(result)) {
      return result;
    }
  }
  return null;
}
