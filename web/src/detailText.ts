/**
 * 只按原文明示的结构拆分。拼接所有 raw 必须能得到输入，不能改写台账内容。
 */
export type DetailTextEntry = {
  kind: 'heading' | 'entry' | 'code';
  raw: string;
};

const brackets: Record<string, string> = {
  '(': ')',
  '（': '）',
  '[': ']',
  '【': '】',
  '{': '}',
  '《': '》',
  '「': '」',
  '『': '』',
  '“': '”',
  '‘': '’',
};

/**
 * 中文分号和连续的圈号通常分隔并列条目；括号、引号、行内代码里的内容保持整体。
 * 英文分号、句号和普通逗号可能是命令、路径或句子的组成部分，不作为边界。
 */
function splitInline(line: string): string[] {
  const parts: string[] = [];
  const stack: string[] = [];
  const firstNumber = line.match(/^[ \t]*(\d{1,2})[.．)][ \t]+/u);
  let nextNumber = firstNumber ? Number(firstNumber[1]) + 1 : null;
  let start = 0;
  let inBackticks = false;
  let inDoubleQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    const escaped = i > 0 && line[i - 1] === '\\';
    if (char === '`' && !escaped) {
      inBackticks = !inBackticks;
      continue;
    }
    if (inBackticks) continue;
    if (char === '"' && !escaped) {
      inDoubleQuotes = !inDoubleQuotes;
      continue;
    }
    if (inDoubleQuotes) continue;
    if (stack.at(-1) === char) {
      stack.pop();
      continue;
    }
    if (brackets[char]) {
      stack.push(brackets[char]!);
      continue;
    }
    if (stack.length) continue;

    if (char === '；') {
      const before = line.slice(start, i);
      const insideUrl = /(?:https?:\/\/|www\.)[^\s]*$/u.test(before);
      if (!insideUrl && before.trim() && line.slice(i + 1).trim()) {
        parts.push(line.slice(start, i + 1));
        start = i + 1;
      }
    } else if (/[①-⑳]/u.test(char) && /[\s：:；，、。]/u.test(line[i - 1] ?? '')) {
      if (line.slice(start, i).trim()) {
        parts.push(line.slice(start, i));
        start = i;
      }
    } else if (nextNumber !== null && /\d/u.test(char) && /[\s。；]/u.test(line[i - 1] ?? '')) {
      const marker = line.slice(i).match(/^(\d{1,2})[.．)][ \t]+/u);
      if (marker && Number(marker[1]) === nextNumber) {
        if (line.slice(start, i).trim()) parts.push(line.slice(start, i));
        start = i;
        nextNumber += 1;
      }
    }
  }
  parts.push(line.slice(start));
  return parts;
}

export function splitDetailText(text: string): DetailTextEntry[] {
  if (!text) return [];
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
  const entries: DetailTextEntry[] = [];
  let leadingWhitespace = '';
  let code: string | null = null;
  let fenceCharacter = '';
  let fenceLength = 0;

  const add = (raw: string, kind: DetailTextEntry['kind']) => {
    entries.push({ kind, raw: leadingWhitespace + raw });
    leadingWhitespace = '';
  };

  for (const line of lines) {
    if (code !== null) {
      code += line;
      const closing = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*(?:\r?\n|\r|$)/u);
      if (closing && closing[1]![0] === fenceCharacter && closing[1]!.length >= fenceLength) {
        add(code, 'code');
        code = null;
      }
      continue;
    }

    if (!line.trim()) {
      if (entries.length) entries[entries.length - 1]!.raw += line;
      else leadingWhitespace += line;
      continue;
    }

    const opening = line.match(/^[ \t]*(`{3,}|~{3,})/u);
    if (opening) {
      code = line;
      fenceCharacter = opening[1]![0]!;
      fenceLength = opening[1]!.length;
      continue;
    }

    for (const part of splitInline(line)) {
      if (!part) continue;
      add(part, /^[ \t]*#{1,6}[ \t]+/u.test(part) ? 'heading' : 'entry');
    }
  }

  if (code !== null) add(code, 'code');
  if (leadingWhitespace) add('', 'entry');
  return entries;
}
