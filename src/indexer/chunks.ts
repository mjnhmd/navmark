/**
 * Markdown section chunking and multilingual FTS5 tokenizer (camelCase/snake_case + CJK bigrams).
 *
 * Shared by `doc_chunk_fts` and `history_message_fts`.
 */

export const CHUNK_MAX_CHARS = 2400;

export interface DocChunkInput {
  ordinal: number;
  heading: string;
  body: string;
}

const LATIN_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'are',
  'was',
  'were',
  'how',
  'what',
  'why',
  'when',
  'where',
  'which',
  'does',
  'did',
  'can',
  'should',
  'need',
  'into',
  'about',
  'using',
  'use',
  'used',
  'not',
  'but',
  'you',
  'your',
  'its',
  'their',
  'than',
  'then',
]);

const CJK_STOP_GRAMS = new Set([
  '什么',
  '怎么',
  '如何',
  '哪个',
  '哪里',
  '哪些',
  '是否',
  '这个',
  '那个',
  '现在',
  '应该',
  '需要',
  '时候',
  '可以',
  '怎样',
  '项目',
  '文档',
  '方案',
]);

/** Index-time tokenizer: retains term frequency for BM25 and emits both split & compact identifiers. */
export function tokenizeForIndex(text: string): string[] {
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const tokens: string[] = [];
  for (const word of expanded.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []) {
    const token = word.toLowerCase();
    if (token.length <= 1 || LATIN_STOP_WORDS.has(token)) continue;
    tokens.push(token);
    const compact = token.replace(/[_-]+/g, '');
    if (compact !== token && compact.length > 1) tokens.push(compact);
  }
  for (const num of text.match(/\b\d{3,}\b/g) ?? []) {
    tokens.push(num);
  }
  for (const segment of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (segment.length === 1) tokens.push(segment);
    for (let index = 0; index + 2 <= segment.length; index += 1) {
      const gram = segment.slice(index, index + 2);
      if (!CJK_STOP_GRAMS.has(gram)) tokens.push(gram);
    }
  }
  return tokens;
}

/** Query-time tokenizer: deduplicates tokens so repeated words do not skew query weights. */
export function tokenizeSearchText(text: string): string[] {
  return [...new Set(tokenizeForIndex(text))];
}

/** Split markdown document by `#` headings; oversize sections split along paragraph boundaries. */
export function splitDocChunks(
  body: string,
  fallbackTitle: string,
  maxChars = CHUNK_MAX_CHARS,
): DocChunkInput[] {
  const chunks: DocChunkInput[] = [];
  const headings: string[] = [];
  let lines: string[] = [];
  let ordinal = 0;

  const pushChunk = (heading: string, text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    for (const part of splitLongText(trimmed, maxChars)) {
      chunks.push({ ordinal: ordinal++, heading: heading || fallbackTitle, body: part });
    }
  };

  const flush = (): void => {
    if (lines.length === 0) return;
    pushChunk(headings.filter(Boolean).join(' / '), lines.join('\n'));
    lines = [];
  };

  for (const line of body.split('\n')) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!match) {
      lines.push(line);
      continue;
    }
    flush();
    const level = match[1]?.length ?? 1;
    headings.length = Math.max(level - 1, 0);
    headings[level - 1] = (match[2] ?? '').replace(/`/g, '');
  }
  flush();
  return chunks;
}

function splitLongText(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.trim()) parts.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n\s*\n/)) {
    if (current && current.length + paragraph.length + 2 > maxChars) flush();
    if (paragraph.length <= maxChars) {
      current += `${current ? '\n\n' : ''}${paragraph}`;
      continue;
    }
    flush();
    for (let offset = 0; offset < paragraph.length; offset += maxChars) {
      parts.push(paragraph.slice(offset, offset + maxChars));
    }
  }
  flush();
  return parts;
}
