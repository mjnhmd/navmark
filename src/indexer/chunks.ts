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

const SYMBOL_TOKEN_MAPPINGS: ReadonlyArray<{ pattern: RegExp; tag: string }> = [
  { pattern: /(?<![A-Za-z0-9_])c#(?![A-Za-z_+#])/gi, tag: 'symcsharp' },
  { pattern: /(?<![A-Za-z0-9_])c\+\+(?![A-Za-z_+#])/gi, tag: 'symcpp' },
  { pattern: /(?<![A-Za-z0-9_])f#(?![A-Za-z_+#])/gi, tag: 'symfsharp' },
  { pattern: /(?<![A-Za-z0-9_])g\+\+(?![A-Za-z_+#])/gi, tag: 'symgpp' },
  { pattern: /(?<![A-Za-z0-9_])\.net(?![A-Za-z0-9_])/gi, tag: 'symdotnet' },
];

/**
 * Additive History FTS5 tokenizer (preserves short tokens, symbols, numbers, camelCase, and CJK):
 * - Preserves single-char identifiers (e.g. `R`), symbol tokens (`C#`, `C++`, `F#`, `.NET`),
 *   `>= 2`-digit numbers (`42`, `404`), raw un-split identifiers (`retryQueue`, `TS2322`),
 *   and continuous CJK without CJK stopword dropping (so `如何` stays searchable).
 * - Additionally appends camelCase/snake_case splits and CJK bigrams for high recall.
 */
export function tokenizeHistoryForIndex(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];

  // 1. Canonical pure-alphanumeric tags for symbol-bearing tech tokens (`C#`, `C++`, `.NET`, etc.)
  for (const { pattern, tag } of SYMBOL_TOKEN_MAPPINGS) {
    const matches = text.match(pattern);
    if (matches) {
      for (let i = 0; i < matches.length; i += 1) {
        tokens.push(tag);
      }
    }
  }

  // 2. Standalone single-char ASCII identifiers (e.g. `R`, `C`, including CJK-adjacent `用R做分析`)
  const singleCharRe = /(?<![A-Za-z0-9_])([A-Za-z])(?![A-Za-z0-9_+#])/g;
  for (const m of text.matchAll(singleCharRe)) {
    if (m[1]) tokens.push(m[1].toLowerCase());
  }

  // 3. Raw identifiers (preserving un-split camelCase/alphanumeric like `retryQueue`, `TS2322`)
  for (const rawWord of text.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []) {
    const lower = rawWord.toLowerCase();
    if (lower.length >= 2) {
      tokens.push(lower);
    }
    const compact = lower.replace(/_+/g, '');
    if (compact !== lower && compact.length >= 2) {
      tokens.push(compact);
    }
  }

  // 4. Expanded camelCase / snake_case parts
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .replace(/_/g, ' ');
  for (const part of expanded.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []) {
    const lower = part.toLowerCase();
    if (lower.length >= 2) tokens.push(lower);
  }

  // 5. Numbers with >= 2 digits (`42`, `404`, `2322`)
  for (const num of text.match(/\b\d{2,}\b/g) ?? []) {
    tokens.push(num);
  }

  // 6. CJK segments (NO CJK stopword dropping — preserves `如何` etc. + emits bigrams)
  for (const segment of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (segment.length === 1) {
      tokens.push(segment);
      continue;
    }
    if (segment.length <= 6) {
      tokens.push(segment);
    }
    for (let i = 0; i + 2 <= segment.length; i += 1) {
      tokens.push(segment.slice(i, i + 2));
    }
  }

  return tokens;
}

/** Query-time deduplicated history tokenizer. */
export function tokenizeHistoryQuery(query: string): string[] {
  return [...new Set(tokenizeHistoryForIndex(query))].slice(0, 40);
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
