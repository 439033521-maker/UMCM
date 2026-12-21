/**
 * §6.1 检索底座分词（仅用于检索，原始字节不变）。
 * - NFKC + ASCII 小写
 * - 技术词最长匹配、无标点别名：c++→techcpp、c#→techcsharp、.net→techdotnet、node.js→technodejs
 * - 汉字 / 平假名 / 片假名逐字分隔（跨同类与混合连续片段都逐字）
 * - 英文数字保留连续词；标点为空格
 * - 精确检索用 spaced；相关性双字 grams 属 S2（memory_fts），本阶段不实现
 */

const TECH_WORDS: ReadonlyArray<{ pattern: string; token: string }> = [
  { pattern: 'node.js', token: 'technodejs' },
  { pattern: 'c++', token: 'techcpp' },
  { pattern: 'c#', token: 'techcsharp' },
  { pattern: '.net', token: 'techdotnet' },
];

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}\u{2a700}-\u{2ebef}]/u;
const HIRAGANA = /[\u3041-\u3096\u309d-\u309f]/u;
const KATAKANA = /[\u30a1-\u30fa\u30fd-\u30ff\u31f0-\u31ff\u{1b000}-\u{1b0ff}]/u;

function isCjk(ch: string): boolean {
  return HAN.test(ch) || HIRAGANA.test(ch) || KATAKANA.test(ch);
}

function isAsciiAlnum(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
}

function isBoundaryChar(ch: string | undefined): boolean {
  // 技术词边界只排除 ASCII 字母数字：中英日混排（如「学习C++编程」）必须能识别技术词，
  // 而 ASCII 词内（如 ac++、xnode.js）不得被切出技术词。
  return ch !== undefined && isAsciiAlnum(ch);
}

/** NFKC + ASCII 小写；不做任何标点处理。 */
export function normalizeText(input: string): string {
  return input.normalize('NFKC').replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export type TechSpan = { start: number; end: number; pattern: string; token: string };

/** 定位技术词出现位置：最长匹配、不重叠、左右不得紧邻 ASCII 字母数字。 */
export function techSpans(normalized: string): TechSpan[] {
  // 实机首轮缺陷修复：文本中不含任何技术词模式时不可能产生 span，
  // 直接返回空数组（4 次原生 indexOf 代替逐字符 JS 循环，逐行核对时收益明显）。
  let present = false;
  for (const w of TECH_WORDS) {
    if (normalized.includes(w.pattern)) {
      present = true;
      break;
    }
  }
  if (!present) return [];
  const spans: TechSpan[] = [];
  let i = 0;
  while (i < normalized.length) {
    let matched: { token: string; len: number } | null = null;
    for (const w of TECH_WORDS) {
      if (!normalized.startsWith(w.pattern, i)) continue;
      const prev = i > 0 ? normalized[i - 1] : undefined;
      const next = normalized[i + w.pattern.length];
      if (isBoundaryChar(prev) || isBoundaryChar(next)) continue;
      if (matched === null || w.pattern.length > matched.len) {
        matched = { token: w.token, len: w.pattern.length };
      }
    }
    if (matched !== null) {
      spans.push({
        start: i,
        end: i + matched.len,
        pattern: normalized.slice(i, i + matched.len),
        token: matched.token,
      });
      i += matched.len;
    } else {
      i += 1;
    }
  }
  return spans;
}

/** 把技术词替换为无标点别名；要求词边界，避免把 C++ 退化为 c。 */
export function canonicalizeTechWords(normalized: string): string {
  const spans = techSpans(normalized);
  if (spans.length === 0) return normalized;
  let out = '';
  let last = 0;
  for (const sp of spans) {
    out += normalized.slice(last, sp.start) + sp.token;
    last = sp.end;
  }
  return out + normalized.slice(last);
}

/** 生成检索 token 序列。 */
export function tokenize(input: string): string[] {
  const normalized = canonicalizeTechWords(normalizeText(input));
  const tokens: string[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf.length > 0) {
      tokens.push(buf);
      buf = '';
    }
  };
  for (const ch of normalized) {
    if (isCjk(ch)) {
      flush();
      tokens.push(ch);
    } else if (isAsciiAlnum(ch)) {
      buf += ch;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}

/** 写入 event_fts.spaced 的文本。 */
export function toSpaced(input: string): string {
  return tokenize(input).join(' ');
}

/** 按 UTF-8 字节上限截断到字符边界；返回截断后的文本与是否发生截断。 */
export function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return { text: input, truncated: false };
  let acc = 0;
  let end = 0;
  for (const ch of input) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (acc + size > maxBytes) break;
    acc += size;
    end += ch.length;
  }
  return { text: input.slice(0, end), truncated: true };
}

/**
 * 构造 FTS5 MATCH 表达式：把查询切成「连续 token 片段」，片段内用短语，片段之间 AND。
 * token 内的双引号转义，参数始终绑定，不拼接用户原文。
 */
export function buildMatchExpression(query: string): { expression: string; tokens: string[] } {
  const normalized = canonicalizeTechWords(normalizeText(query));
  const runs: string[][] = [];
  let current: string[] = [];
  let lastWasCjk = false;
  const push = (): void => {
    if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  };
  for (const ch of normalized) {
    if (isCjk(ch)) {
      // 相邻 CJK 字符视为同一连续片段（短语），保证「金融市场」按逐字短语匹配
      if (!lastWasCjk) push();
      current.push(ch);
      lastWasCjk = true;
    } else if (isAsciiAlnum(ch)) {
      if (lastWasCjk) push();
      const last = current[current.length - 1];
      if (last !== undefined && /^[a-z0-9]+$/.test(last)) current[current.length - 1] = last + ch;
      else current.push(ch);
      lastWasCjk = false;
    } else {
      push();
      lastWasCjk = false;
    }
  }
  push();
  const tokens = runs.flat();
  if (runs.length === 0) return { expression: '', tokens: [] };
  const phrases = runs.map((run) => '"' + run.map((t) => t.replace(/"/g, '""')).join(' ') + '"');
  return { expression: phrases.join(' AND '), tokens };
}

/** 原文级核对：规范化后的查询必须是规范化后正文的精确子串。 */
function matchesAt(spans: TechSpan[], qSpans: TechSpan[], qLen: number, pos: number): boolean {
  const end = pos + qLen;
  // 查询里的每个技术词，必须在原文同一偏移处以同一个技术词对齐
  for (const q of qSpans) {
    const aligned = spans.some((sp) => sp.start === pos + q.start && sp.end === pos + q.end && sp.pattern === q.pattern);
    if (!aligned) return false;
  }
  // 原文技术词不得与命中区间部分重叠：避免查询 c 命中 C++，查询 net 命中 .NET
  for (const sp of spans) {
    if (sp.start >= end || sp.end <= pos) continue;
    const aligned = qSpans.some((q) => pos + q.start === sp.start && sp.end === pos + q.end && sp.pattern === q.pattern);
    if (!aligned) return false;
  }
  return true;
}

/** 在归一化文本中定位第一个通过技术词对齐校验的精确出现位置；无则 -1。 */
export function findVerified(normalizedText: string, normalizedQuery: string): number {
  if (normalizedQuery.length === 0) return -1;
  const spans = techSpans(normalizedText);
  const qSpans = techSpans(normalizedQuery);
  let from = 0;
  for (;;) {
    const pos = normalizedText.indexOf(normalizedQuery, from);
    if (pos < 0) return -1;
    if (matchesAt(spans, qSpans, normalizedQuery.length, pos)) return pos;
    from = pos + 1;
  }
}

export function verifyExact(text: string, query: string): boolean {
  if (query.length === 0) return false;
  return findVerified(normalizeText(text), normalizeText(query)) >= 0;
}

export function excerpt(text: string, query: string, radius = 60): string {
  const normText = normalizeText(text);
  const normQuery = normalizeText(query);
  const idx = findVerified(normText, normQuery);
  if (idx < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + normQuery.length + radius);
  return text.slice(start, end);
}

/* ------------------------------------------------------------------ *
 * 实机首轮缺陷修复：批量核对时查询是常量，预先规范化并预算技术词 span，
 * 避免每行重复做查询规范化与技术词扫描（语义与 verifyExact/excerpt 完全一致）。
 * ------------------------------------------------------------------ */

export type PreparedQuery = {
  query: string;
  normalized: string;
  spans: TechSpan[];
};

export function prepareQuery(query: string): PreparedQuery {
  const normalized = normalizeText(query);
  return { query, normalized, spans: techSpans(normalized) };
}

export function findVerifiedPrepared(normalizedText: string, prepared: PreparedQuery): number {
  if (prepared.normalized.length === 0) return -1;
  const spans = techSpans(normalizedText);
  let from = 0;
  for (;;) {
    const pos = normalizedText.indexOf(prepared.normalized, from);
    if (pos < 0) return -1;
    if (matchesAt(spans, prepared.spans, prepared.normalized.length, pos)) return pos;
    from = pos + 1;
  }
}

export function verifyExactPrepared(text: string, prepared: PreparedQuery): boolean {
  if (prepared.normalized.length === 0) return false;
  return findVerifiedPrepared(normalizeText(text), prepared) >= 0;
}

export function excerptPrepared(text: string, prepared: PreparedQuery, radius = 60): string {
  const normText = normalizeText(text);
  const idx = findVerifiedPrepared(normText, prepared);
  if (idx < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + prepared.normalized.length + radius);
  return text.slice(start, end);
}

/* ------------------------------------------------------------------ *
 * §6.1 memory_fts 相关性索引（grams）：连续 CJK/假名片段生成重叠双字 token，
 * 孤立单字保留；英文、数字与技术词同 spaced 规则。仅作检索特征，不改原文。
 * ------------------------------------------------------------------ */

export function toGrams(input: string): string[] {
  const normalized = canonicalizeTechWords(normalizeText(input));
  const out: string[] = [];
  let word = '';
  let run: string[] = [];
  const flushWord = (): void => {
    if (word.length > 0) {
      out.push(word);
      word = '';
    }
  };
  const flushRun = (): void => {
    if (run.length === 1) {
      out.push(run[0] as string);
    } else if (run.length > 1) {
      for (let i = 0; i + 1 < run.length; i += 1) out.push((run[i] as string) + (run[i + 1] as string));
    }
    run = [];
  };
  for (const ch of normalized) {
    if (isCjk(ch)) {
      flushWord();
      run.push(ch);
    } else if (isAsciiAlnum(ch)) {
      flushRun();
      word += ch;
    } else {
      flushWord();
      flushRun();
    }
  }
  flushWord();
  flushRun();
  return out;
}

/** 写入 memory_fts.grams 的文本。 */
export function toGramText(input: string): string {
  return toGrams(input).join(' ');
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me', 'my',
  'of', 'on', 'or', 'please', 'that', 'the', 'this', 'to', 'was', 'we', 'what', 'when', 'where', 'which',
  'who', 'why', 'with', 'you', 'your',
]);

const STOP_GRAMS = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '在', '有', '和', '与', '就', '不', '也', '都', '这', '那',
  '要', '会', '说', '吗', '呢', '吧', '啊', '哦', '嗯', '请', '把', '被', '给', '让', '用', '做', '去', '来',
  '好', '一个', '一下', '什么', '怎么', '可以', '我们', '你们', '这个', '那个', '还是', '然后', '因为', '所以',
  '但是', '如果', '现在', '已经', '需要', '没有', '不是', '就是',
]);

export type RecallFragment = { token: string; kind: 'tech' | 'word' | 'gram' | 'char' };

/**
 * 自动召回查询片段：最多 12 个高区分度片段（去停用词，优先技术词、较长英文词、双字）。
 * 返回的 token 直接用于 memory_fts MATCH（OR 组合），不拼接用户原文。
 */
export function recallFragments(query: string, max = 12): RecallFragment[] {
  const normalized = canonicalizeTechWords(normalizeText(query));
  const techTokens = new Set(techSpans(normalized).map((s) => s.token));
  const grams = toGrams(query);
  const seen = new Set<string>();
  const fragments: RecallFragment[] = [];
  for (const g of grams) {
    if (seen.has(g)) continue;
    seen.add(g);
    if (STOP_GRAMS.has(g) || STOP_WORDS.has(g)) continue;
    const kind: RecallFragment['kind'] = techTokens.has(g)
      ? 'tech'
      : /^[a-z0-9]+$/.test(g)
        ? 'word'
        : g.length >= 2
          ? 'gram'
          : 'char';
    fragments.push({ token: g, kind });
  }
  const weight = (f: RecallFragment): number =>
    (f.kind === 'tech' ? 1000 : f.kind === 'word' ? 500 + f.token.length : f.kind === 'gram' ? 100 : 10) +
    f.token.length;
  fragments.sort((a, b) => weight(b) - weight(a) || a.token.localeCompare(b.token));
  return fragments.slice(0, max);
}

/**
 * R03：可靠完整匹配项。仅返回文件名、版本号、路径及带内部符号的技术标识符；
 * 普通自然语言不进入该路径，避免把长句 LIKE 当作精确检索。
 */
export function exactTerms(query: string): string[] {
  const normalized = normalizeText(query);
  const out = new Set<string>();
  const patterns = [
    /(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+/g,
    /\.[a-z0-9_.-]+\.[a-z0-9_.-]+/g,
    /\b(?:v)?\d+\.\d+(?:\.\d+)*(?:[-+][a-z0-9._-]+)?\b/g,
    /\b[a-z][a-z0-9_]*[-_.][a-z0-9_.-]*[a-z0-9_]\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of normalized.matchAll(pattern)) {
      const value = match[0].replace(/^[.,;:]+|[.,;:]+$/g, '');
      if (value.length >= 3 && value.length <= 160) out.add(value);
    }
  }
  // 同一查询中，较短片段若已被更长的完整标识符包含，则不重复进入精确路径。
  // 例如 v2.1.0 不应再派生 1.0，完整路径也不应再派生 basename。
  const values = [...out].sort((a, b) => b.length - a.length || a.localeCompare(b));
  return values.filter((value, index) => !values.some((other, otherIndex) => otherIndex < index && other.includes(value))).slice(0, 6);
}

/** memory_fts MATCH 表达式：片段 OR；token 内双引号转义，参数始终绑定。 */
export function buildRecallExpression(fragments: RecallFragment[]): string {
  return fragments.map((f) => `"${f.token.replace(/"/g, '""')}"`).join(' OR ');
}
