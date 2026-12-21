import type { DbAdapter } from './db';
import type { Store } from './store';
import { memorySuppressionReason } from './controls';
import {
  resolveGovernanceAccess,
  type GovernanceAccess,
  type GovernanceContext,
} from './scope-access';
import type { SemanticTimeBinding } from '../contracts/memory';

/**
 * 身份解析（Adapter 内部专用，只读）：
 *
 * - discovery（弱模式，HF18 语义保留）：id/subject/完整关键词精确
 *   相等，或旧正文谓语段边界匹配。只用于向用户展示候选，
 *   **不能生成 ExactGrant**；响应恒带 strict:false 标识。
 * - strict（HF19 §2.2/§4）：高风险确定性目标凭据。只认
 *   (1) exact subject：slot 与存储 subject_key 逐字相等（仅首尾
 *       ASCII 空白修剪），且位于合法可见 scope；
 *   (2) exact full text：slot 与整条旧正文逐字相等（仅首尾
 *       ASCII 空白修剪），或同主体本人前缀等价
 *       （我↔用户、我的↔用户的，其余每字不变），或谓语槽
 *       （slot 本身不带本人前缀、长度>=4）且完整记录恰为
 *       普通本人前缀（用户/我）+ 完全相同谓语。
 *   严格路径删除后缀/indexOf/剥主体片段/关键词匹配：室友记录
 *   「用户的室友每天五点起床」不匹配「我每天五点起床」，
 *   也不匹配谓语槽「每天五点起床」。
 *   规范化仅首尾 [\t\n\r ] 修剪：不做 NFKC、不删标点、不折叠
 *   内部空白、不改大小写，避免把不同稳定 ID/subject 合并。
 *   SQL 预筛与 JS 判定同口径：subject 用 subject_key=?，
 *   正文用 trim(text, char(9,10,13,32)) IN (变体...)，JS 再以
 *   同一修剪 + 变体集合逐字复核；JS 不产生 SQL 未覆盖的等价类。
 *   原始命中达到有界上限（截断、无法证明候选完整）一律
 *   unavailable，不以 Top-K 冒充唯一。
 *
 * 两模式均不回正文、不泄露不可见 scope/owner controls；
 * scope 可见性只来自服务端 sourceBindings 派生的 governance
 * （deriveGovernance），不信任 args 自报。active + 未被控制
 * 抑制才计入候选（与治理写事务内 binding assertion 同谓词）。
 */
export type IdentityResolveResult = {
  strict: false;
  status: 'unique' | 'ambiguous' | 'not_found' | 'unavailable';
  candidateCount: number;
  matchedBy?: 'id' | 'subject' | 'keyword' | 'reference';
  matchKind: null;
  target?: {
    memoryId: string;
    subjectKey: string;
    scope: string;
    scopeId: string;
    revision: number;
    authority: string;
    status: string;
    restoreEpoch: string;
  };
};

export type StrictMatchKind = 'exact_subject' | 'exact_text' | 'semantic_time';

export type StrictIdentityResolveResult = {
  strict: true;
  status: 'unique' | 'ambiguous' | 'not_found' | 'unavailable';
  /** unavailable 且因截断时为已见合格候选数（下界），非全集计数。 */
  candidateCount: number;
  matchKind: StrictMatchKind | null;
  target?: {
    id: string;
    /** 与 id 同值的兼容别名（弱模式 target 使用 memoryId）。 */
    memoryId: string;
    scope: string;
    scopeId: string;
    revision: number;
    authority: string;
    subjectKey: string;
    restoreEpoch: string;
  };
};

type Row = {
  id: string;
  scope: string;
  scope_id: string;
  subject_key: string;
  text: string;
  keywords_json: string;
  status: string;
  revision: number;
  authority: string;
  control_generation: number | null;
};

const RAW_LIMIT = 51;

/**
 * ECMAScript WhiteSpace + LineTerminator 全集（25 字符），与
 * String.prototype.trim/trimStart 的修剪集合逐字一致（HF28
 * T1-04 枚举全部 Unicode codepoint 验证）。语义预筛以绑定参数
 * 传给 SQLite ltrim(text, ?)，使 SQL 前导规整与
 * parseSemanticTimeStatement/classifySemanticCandidate 的 JS
 * trim 同口径；不得用 SQLite 默认 ltrim（仅 ASCII 空格）或
 * 固定原始开头替代。值为实际字符，源码以 \u 转义书写。
 */
const JS_TRIM_CHARS =
  '\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680'
  + '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A'
  + '\u2028\u2029\u202F\u205F\u3000\uFEFF';

/** 严格规范化：仅修剪首尾 ASCII 空白（与 SQL trim(text, char(9,10,13,32)) 同口径）。 */
export function strictTrim(value: string): string {
  return value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
}

/**
 * 严格完整正文变体集合：给定真人对象槽，生成可与整条旧正文
 * （修剪后）逐字相等的全部记录正文形式。集合有限（<=4），
 * SQL 以 IN (...) 预筛、JS 以同一集合复核，两侧同口径。
 */
export function strictIdentityTextVariants(rawSlot: string): string[] {
  const slot = strictTrim(rawSlot);
  if (slot.length === 0) return [];
  const out = new Set<string>([slot]);
  // 同主体本人前缀等价：只换主体词，其余每字（含否定/限定/标点）不变。
  for (const [from, to] of [
    ['我的', '用户的'],
    ['用户的', '我的'],
    ['我', '用户'],
    ['用户', '我'],
  ] as const) {
    if (slot.startsWith(from) && slot.length > from.length) {
      out.add(to + slot.slice(from.length));
    }
  }
  // 谓语槽：slot 不带本人前缀时，完整记录恰为普通本人前缀 + 谓语。
  // 记录多一字（附加主体/否定/条件）即不相等；slot 自带主体时
  // 不做此扩展，避免剥主体片段匹配。
  if (slot.length >= 4 && !slot.startsWith('我') && !slot.startsWith('用户')) {
    out.add(`用户${slot}`);
    out.add(`我${slot}`);
  }
  return [...out];
}

type ScopeClause = { clause: string; params: string[] };

/**
 * 可见 scope 子句：owner 全 scope（project/conversation 不限
 * scopeId）；adapter 仅 global + 真实绑定 project/conversation。
 * scopeHint 只收窄，不扩大。无可见 scope 返回 null（unavailable）。
 */
function visibleScopeClause(
  gov: GovernanceAccess,
  scopeHint: string | null,
): ScopeClause | null {
  const visible: { scope: string; scopeId: string }[] = [];
  if (gov.owner) {
    visible.push(
      { scope: 'global', scopeId: '*' },
      { scope: 'project', scopeId: '' },
      { scope: 'conversation', scopeId: '' },
    );
  } else {
    const allowed = gov.access.allowedScopes;
    if (allowed === null || allowed.has('global')) {
      visible.push({ scope: 'global', scopeId: '*' });
    }
    if (gov.access.projectId !== null
      && (allowed === null || allowed.has('project'))) {
      visible.push({ scope: 'project', scopeId: gov.access.projectId });
    }
    if (gov.access.conversationScopeId !== null
      && (allowed === null || allowed.has('conversation'))) {
      visible.push({
        scope: 'conversation',
        scopeId: gov.access.conversationScopeId,
      });
    }
  }
  const scopes = scopeHint === null
    ? visible
    : visible.filter((v) => v.scope === scopeHint);
  if (scopes.length === 0) return null;
  const clause = scopes.map((v) => (gov.owner && v.scope !== 'global'
    ? 'scope=?'
    : '(scope=? AND scope_id=?)')).join(' OR ');
  const params: string[] = [];
  for (const v of scopes) {
    if (gov.owner && v.scope !== 'global') params.push(v.scope);
    else params.push(v.scope, v.scopeId);
  }
  return { clause, params };
}

const ROW_COLUMNS = `id, scope, scope_id, subject_key, text, keywords_json,
            status, revision, authority, control_generation`;

/**
 * HF20 S2 严格候选全集的唯一定义：strict any 并集
 * （exact subject ∪ exact full text，按稳定 ID 去重）。
 * 严格读（identity-resolve mode=strict）与治理写事务内
 * binding assertion 共用本入口、同一谓词，禁止按命中类别
 * （exact_subject / exact_text）收窄复核集合——HF19 跨类别
 * 竞态正是读 any、写只复查一类所致。matchKind 只描述
 * 唯一候选的命中原因（同行双命中只计一次，优先
 * exact_subject），不决定候选谓词。同一 strictTrim、text
 * variants、合法可见 scope、active/控制抑制、RAW_LIMIT
 * 截断 unavailable 对读与写完全一致。
 */
export const STRICT_CANDIDATE_KIND = 'any' as const;
export function resolveStrictMemoryIdentity(
  db: DbAdapter,
  store: Store,
  input: {
    slot: string;
    scopeHint?: string | null;
    governance?: GovernanceContext;
    /** 仅接受全集口径 'any'；不提供按类别收窄的入口。 */
    kind?: typeof STRICT_CANDIDATE_KIND;
  },
): StrictIdentityResolveResult {
  const unavailable = (candidateCount = 0): StrictIdentityResolveResult => ({
    strict: true, status: 'unavailable', candidateCount, matchKind: null,
  });
  const slot = strictTrim(input.slot);
  if (slot.length === 0 || input.slot.length > 512) return unavailable();
  void input.kind; // 恒为 STRICT_CANDIDATE_KIND（any 并集）
  const gov = resolveGovernanceAccess(db, input.governance);
  const scope = visibleScopeClause(gov, input.scopeHint ?? null);
  if (scope === null) return unavailable();

  const qualified = new Map<string, { row: Row; kind: StrictMatchKind }>();
  let truncated = false;
  const collect = (rows: Row[], match: (row: Row) => StrictMatchKind | null) => {
    if (rows.length >= RAW_LIMIT) truncated = true;
    for (const row of rows) {
      const k = match(row);
      if (k === null) continue;
      if (memorySuppressionReason(db, store, row) !== null) continue;
      const prev = qualified.get(row.id);
      if (prev === undefined || (prev.kind !== 'exact_subject' && k === 'exact_subject')) {
        qualified.set(row.id, { row, kind: k });
      }
    }
  };

  {
    // 索引 exact subject + scope（memory_active_key 部分唯一索引）。
    const rows = db.all<Row>(
      `SELECT ${ROW_COLUMNS} FROM memories
       WHERE status='active' AND (${scope.clause}) AND subject_key=?
       LIMIT ?`,
      ...scope.params, slot, RAW_LIMIT,
    );
    collect(rows, (row) => (row.subject_key === slot ? 'exact_subject' : null));
  }
  {
    const variants = strictIdentityTextVariants(slot);
    const variantSet = new Set(variants);
    // 完整正文候选限界：trim 后逐字相等，LIMIT 截断即 unavailable；
    // 不用 LIKE 子串预筛（无后缀/片段语义、避免无界返还）。
    const rows = db.all<Row>(
      `SELECT ${ROW_COLUMNS} FROM memories
       WHERE status='active' AND (${scope.clause})
         AND trim(text, char(9,10,13,32)) IN (${variants.map(() => '?').join(',')})
       LIMIT ?`,
      ...scope.params, ...variants, RAW_LIMIT,
    );
    collect(rows, (row) => (variantSet.has(strictTrim(row.text)) ? 'exact_text' : null));
  }

  if (truncated) return unavailable(qualified.size);
  if (qualified.size === 0) {
    return { strict: true, status: 'not_found', candidateCount: 0, matchKind: null };
  }
  if (qualified.size > 1) {
    return {
      strict: true, status: 'ambiguous',
      candidateCount: qualified.size, matchKind: null,
    };
  }
  const { row, kind: matchKind } = [...qualified.values()][0] as {
    row: Row; kind: StrictMatchKind;
  };
  return {
    strict: true,
    status: 'unique',
    candidateCount: 1,
    matchKind,
    target: {
      id: row.id,
      memoryId: row.id,
      scope: row.scope,
      scopeId: row.scope_id,
      revision: row.revision,
      authority: row.authority,
      subjectKey: row.subject_key,
      restoreEpoch: store.restoreEpoch(),
    },
  };
}


/* ---------------- HF26 S2 有限语义时间绑定 ---------------- */

/**
 * 与 Adapter lib/authz.js parseSemanticTimeStatement 同口径的
 * 有限语法：整句恰为本人主体（用户/我）+ 可选常态限定 +
 * 时段时钟 + 谓词，或本人谓词时间名词式。时间规范化仅确定性
 * 表达（时段词 + 中文/阿拉伯时钟 -> 当日分钟数）；附加事实、
 * 否定、条件、临时、其他主体一律不匹配。不做 contains/
 * 相似度/去否定准入；谓词为真人解析的完整槽、逐字相等。
 */
const SEM_PERIOD_SRC = '(?:凌晨|清晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜里|深夜)';
const SEM_CN_NUM_SRC = '(?:零[一二两三四五六七八九]|十[一二两三四五六七八九]?'
  + '|[一二两三四五六七八九]十[一二两三四五六七八九]?|[一二两三四五六七八九]|零)';
const SEM_CLOCK_SRC = `(?:\\d{1,2}:\\d{2}|(?:${SEM_CN_NUM_SRC}|\\d{1,2})(?:点|时)`
  + `(?:半|一刻|三刻|整|(?:${SEM_CN_NUM_SRC}|\\d{1,2})分)?)`;
const SEM_HABITUAL_SRC = '(?:习惯|每天|通常|一般|总是|向来|一向|平时)';
const SEM_PREDICATE_BAD_RE = /(?:的|时间|时候|习惯|每天|通常|一般|总是|向来|一向|平时|今天|明天|昨天|临时|偶尔|不是|没有|不要|如果|假如|要是|的话|室友|朋友|家人|同事|他|她|它|后|前|点|分|时|早|晚|午|夜)/;

function semPredicateOk(p: string): boolean {
  return /^[\u4e00-\u9fff]{2,8}$/.test(p) && !SEM_PREDICATE_BAD_RE.test(p);
}
function semCnNumber(s: string): number | null {
  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (/^\d+$/.test(s)) return Number(s);
  if (s.startsWith('零')) return digits[s[1] as string] ?? null;
  const ten = s.indexOf('十');
  if (ten >= 0) {
    const hi = ten === 0 ? 1 : digits[s[ten - 1] as string];
    const lo = ten === s.length - 1 ? 0 : digits[s[ten + 1] as string];
    if (hi === undefined || lo === undefined) return null;
    return hi * 10 + lo;
  }
  return digits[s] ?? null;
}
function semMinutes(period: string, clock: string): number | null {
  let hour: number | null;
  let minute: number | null;
  const colon = /^(\d{1,2}):(\d{2})$/.exec(clock);
  if (colon !== null) {
    hour = Number(colon[1]);
    minute = Number(colon[2]);
  } else {
    const m = new RegExp(`^(${SEM_CN_NUM_SRC}|\\d{1,2})(?:点|时)`
      + `(半|一刻|三刻|整|(?:${SEM_CN_NUM_SRC}|\\d{1,2})分)?$`).exec(clock);
    if (m === null) return null;
    hour = semCnNumber(m[1] as string);
    const tail = m[2];
    minute = tail === undefined || tail === '整' ? 0
      : tail === '半' ? 30
        : tail === '一刻' ? 15
          : tail === '三刻' ? 45
            : semCnNumber((tail as string).slice(0, -1));
  }
  if (hour === null || minute === null || minute > 59) return null;
  if (period === '中午') {
    if (hour === 11) return 11 * 60 + minute;
    if (hour === 12) return 12 * 60 + minute;
    if (hour === 1) return 13 * 60 + minute;
    return null;
  }
  if (period === '夜里' || period === '深夜') {
    if (hour >= 10 && hour <= 11) return (hour + 12) * 60 + minute;
    if (hour >= 0 && hour <= 3) return hour * 60 + minute;
    return null;
  }
  const ranges: Record<string, [number, number, number]> = {
    凌晨: [0, 5, 0], 清晨: [4, 8, 0], 早晨: [4, 11, 0], 早上: [4, 11, 0],
    上午: [6, 11, 0], 下午: [1, 6, 12], 傍晚: [5, 8, 12], 晚上: [6, 11, 12],
  };
  const range = ranges[period];
  if (range === undefined || hour < range[0] || hour > range[1]) return null;
  return (hour + range[2]) * 60 + minute;
}

export type SemanticTimeStatement = {
  subject: 'self';
  predicate: string;
  minutes: number;
  period: string;
};

/** 存储正文整句语义解析（与 Adapter 同口径）；不成立返回 null。 */
export function parseSemanticTimeStatement(
  text: string,
): SemanticTimeStatement | null {
  const t = text.trim().replace(/\s+/g, ' ').replace(/[。！？.!?]+$/, '');
  if (t.length === 0 || t.length > 64) return null;
  if (/[，,；;、？?“”「」『』《》]/.test(t) || /(?<!\d):(?!\d)|：/.test(t)) return null;
  if (/(?:不是|没有|没|不|未|无|别|如果|假如|要是|的话|今天|明天|昨天|今早|明早|昨晚|临时|偶尔|这次|刚才|室友|朋友|家人|同事|他们|她们|他|她)/.test(t)) {
    return null;
  }
  const finish = (
    predicate: string, period: string, clock: string,
  ): SemanticTimeStatement | null => {
    if (!semPredicateOk(predicate)) return null;
    const minutes = semMinutes(period, clock);
    return minutes === null
      ? null : { subject: 'self', predicate, minutes, period };
  };
  let m = new RegExp(`^(?:用户|我)${SEM_HABITUAL_SRC}?(${SEM_PERIOD_SRC})`
    + `(${SEM_CLOCK_SRC})([\\u4e00-\\u9fff]{2,8})$`).exec(t);
  if (m !== null) return finish(m[3] as string, m[1] as string, m[2] as string);
  m = new RegExp(`^(?:用户|我)(?:的)?([\\u4e00-\\u9fff]{2,8})时间是`
    + `(${SEM_PERIOD_SRC})(${SEM_CLOCK_SRC})$`).exec(t);
  if (m !== null) return finish(m[1] as string, m[2] as string, m[3] as string);
  return null;
}

/**
 * 语义候选分类：strict=整句语义解析恰为同一谓词/旧值（可作
 * 目标）；broad=本人同谓词/旧值陈述但带额外尾巴（不可作目标，
 * 计入并集使歧义保守拒绝）；其他主体/临时/否定锚定不成立，
 * 不计入（室友记录不阻断本人更正）。同 subjectKey 记录由
 * 调用方另行并入并集（同 key 不同正文亦拒绝）。
 */
function classifySemanticCandidate(
  text: string,
  semantic: SemanticTimeBinding,
): 'strict' | 'broad' | null {
  const parsed = parseSemanticTimeStatement(text);
  if (parsed !== null && parsed.predicate === semantic.predicate
    && parsed.minutes === semantic.oldMinutes) {
    return 'strict';
  }
  // 整句谓词更长（如起床跑步）或带额外尾巴：仍按 broad 计入
  // 并集保守拒绝，不因 strict 解析出另一谓词而漏计歧义。
  const t = text.trim().replace(/\s+/g, ' ').replace(/[。！？.!?]+$/, '');
  const pred = semantic.predicate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [
    new RegExp(`^(?:用户|我)${SEM_HABITUAL_SRC}?(${SEM_PERIOD_SRC})`
      + `(${SEM_CLOCK_SRC})${pred}(.+)$`),
    new RegExp(`^(?:用户|我)(?:的)?${pred}时间是`
      + `(${SEM_PERIOD_SRC})(${SEM_CLOCK_SRC})(.+)$`),
  ];
  for (const re of forms) {
    const m = re.exec(t);
    if (m !== null && semMinutes(m[1] as string, m[2] as string) === semantic.oldMinutes) {
      return 'broad';
    }
  }
  return null;
}

/**
 * HF26 S2 语义严格候选全集唯一定义：可见 active、未被控制
 * 抑制中（整句语义同谓词/旧值 ∪ 本人同槽额外事实陈述 ∪
 * 同 subjectKey）按 ID 去重。严格读（identity-resolve
 * semantic）与治理写事务 binding assertion 共用本入口、
 * 同一谓词/scope/截断口径。原始命中达 RAW_LIMIT 截断即
 * unavailable，不以 Top-K 冒充唯一；唯一但非 strict 合格
 * （同 key 异正文/额外事实）返回 not_found，不冒充目标。
 */
export function resolveSemanticTimeIdentity(
  db: DbAdapter,
  store: Store,
  input: {
    semantic: SemanticTimeBinding;
    scopeHint?: string | null;
    governance?: GovernanceContext;
  },
): StrictIdentityResolveResult {
  const unavailable = (candidateCount = 0): StrictIdentityResolveResult => ({
    strict: true, status: 'unavailable', candidateCount, matchKind: null,
  });
  const { semantic } = input;
  if (!semPredicateOk(semantic.predicate)
    || !Number.isInteger(semantic.oldMinutes)
    || semantic.oldMinutes < 0 || semantic.oldMinutes > 1439
    || semantic.subjectKey.trim().length === 0) {
    return unavailable();
  }
  const gov = resolveGovernanceAccess(db, input.governance);
  const scope = visibleScopeClause(gov, input.scopeHint ?? null);
  if (scope === null) return unavailable();
  const like = `%${semantic.predicate.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  // HF27 T1 + HF28 T1：SQL 只生成候选超集，最终判定恒由
  // classifySemanticCandidate（strict/broad）+ 同 key 并集 +
  // 抑制 + ID 去重完成。不得以正文固定原始开头（用户/我）
  // 预筛：parseSemanticTimeStatement 先 JS trim，任意 Unicode
  // 前导空白的同义记录仍可分类成功，固定开头会漏检竞争者并
  // 误判 unique（事务复查共用本入口亦漏检）。HF27 的宽超集
  // (subject_key=? OR text LIKE %谓词%) 虽不漏，但 50 条非本人
  // 开头的同谓词无关记录即可挤满 RAW_LIMIT 使唯一目标
  // unavailable。HF28 收紧为等价安全超集：同 key 恒并入
  // （不受谓词/前导条件限制）；语义分支要求谓词连续出现
  // （trim/空白规整不改变该连续文字）且以 JS_TRIM_CHARS
  // ltrim 规整前导后由「用户」或「我」开头——strict/broad
  // 分类成功必先 trim 再锚定用户/我，故不漏任何可分类行，
  // 非本人开头的无关行不再占用上限。原始命中达 RAW_LIMIT
  // 仍 unavailable，不以截断冒充唯一。
  const rows = db.all<Row>(
    `SELECT ${ROW_COLUMNS} FROM memories
     WHERE status='active' AND (${scope.clause})
       AND (subject_key=?
         OR (text LIKE ? ESCAPE '\\'
           AND (ltrim(text, ?) LIKE '用户%'
             OR ltrim(text, ?) LIKE '我%')))
     LIMIT ?`,
    ...scope.params, semantic.subjectKey, like,
    JS_TRIM_CHARS, JS_TRIM_CHARS, RAW_LIMIT,
  );
  if (rows.length >= RAW_LIMIT) return unavailable();
  const qualified = new Map<string, { row: Row; eligible: boolean }>();
  for (const row of rows) {
    const cls = classifySemanticCandidate(row.text, semantic);
    const sameKey = row.subject_key === semantic.subjectKey;
    if (cls === null && !sameKey) continue;
    if (memorySuppressionReason(db, store, row) !== null) continue;
    qualified.set(row.id, { row, eligible: cls === 'strict' });
  }
  if (qualified.size === 0) {
    return { strict: true, status: 'not_found', candidateCount: 0, matchKind: null };
  }
  if (qualified.size > 1) {
    return {
      strict: true, status: 'ambiguous',
      candidateCount: qualified.size, matchKind: null,
    };
  }
  const { row, eligible } = [...qualified.values()][0] as {
    row: Row; eligible: boolean;
  };
  if (!eligible) {
    return { strict: true, status: 'not_found', candidateCount: 1, matchKind: null };
  }
  return {
    strict: true,
    status: 'unique',
    candidateCount: 1,
    matchKind: 'semantic_time',
    target: {
      id: row.id,
      memoryId: row.id,
      scope: row.scope,
      scopeId: row.scope_id,
      revision: row.revision,
      authority: row.authority,
      subjectKey: row.subject_key,
      restoreEpoch: store.restoreEpoch(),
    },
  };
}

/* ---------------- discovery 弱模式（HF18 语义保留） ---------------- */

function slotVariants(slot: string): string[] {
  const out = new Set([slot]);
  const stripped = slot.replace(/^(?:我的|我|用户)/, '');
  if (stripped.length > 0) out.add(stripped);
  return [...out];
}

function matchKind(
  row: Row,
  slot: string,
): 'id' | 'subject' | 'keyword' | 'reference' | null {
  if (slot === row.id) return 'id';
  const variants = slotVariants(slot);
  const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
  if (variants.some((v) => norm(v) === norm(row.subject_key))) return 'subject';
  const refVariants = [...new Set([
    ...variants,
    ...variants.map((v) => v.replace(/(?:时间|日期|时刻)$/, '')),
  ])].filter((v) => v.length >= 2 && (v.length >= 4
    || /(?:时间|日期|时刻)$/.test(slot)));
  if (refVariants.length === 0) return null;
  let keywords: unknown;
  try {
    keywords = JSON.parse(row.keywords_json) as unknown;
  } catch {
    keywords = [];
  }
  if (Array.isArray(keywords)
    && keywords.some((k) => typeof k === 'string'
      && refVariants.some((v) => norm(v) === norm(k)))) {
    return 'keyword';
  }
  for (const v of refVariants) {
    if (norm(v) === norm(row.text)
      || norm(v) === norm(row.text.replace(/^(?:用户|我)/, ''))) {
      return 'reference';
    }
    let from = 0;
    for (;;) {
      const idx = row.text.indexOf(v, from);
      if (idx < 0) break;
      from = idx + 1;
      const after = row.text.slice(idx + v.length);
      if (after.length === 0 || /^[，。！？；：、,.!?;:]/.test(after)) {
        return 'reference';
      }
    }
  }
  return null;
}

export function resolveMemoryIdentity(
  db: DbAdapter,
  store: Store,
  input: {
    slot: string;
    scopeHint?: string | null;
    governance?: GovernanceContext;
    mode?: 'discovery' | 'strict';
  },
): IdentityResolveResult | StrictIdentityResolveResult {
  if (input.mode === 'strict') {
    return resolveStrictMemoryIdentity(db, store, input);
  }
  const slot = input.slot.trim();
  if (slot.length < 2 || slot.length > 256) {
    return { strict: false, status: 'unavailable', candidateCount: 0, matchKind: null };
  }
  const gov = resolveGovernanceAccess(db, input.governance);
  const scope = visibleScopeClause(gov, input.scopeHint ?? null);
  if (scope === null) {
    return { strict: false, status: 'unavailable', candidateCount: 0, matchKind: null };
  }
  const like = `%${slot.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const stripped = slot.replace(/^(?:我的|我|用户)/, '');
  const likeStripped = `%${stripped.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const coreSlot = stripped.replace(/(?:时间|日期|时刻)$/, '');
  const likeCore = `%${coreSlot.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rows = db.all<Row>(
    `SELECT ${ROW_COLUMNS}
     FROM memories
     WHERE status='active' AND (${scope.clause})
       AND (id=? OR subject_key=? OR subject_key=?
            OR text LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\'
            OR text LIKE ? ESCAPE '\\'
            OR keywords_json LIKE ? ESCAPE '\\'
            OR keywords_json LIKE ? ESCAPE '\\')
     LIMIT ?`,
    ...scope.params,
    slot,
    slot,
    stripped,
    like,
    likeStripped,
    likeCore,
    like,
    likeStripped,
    RAW_LIMIT,
  );
  const qualified: { row: Row; kind: NonNullable<ReturnType<typeof matchKind>> }[] = [];
  for (const row of rows) {
    const kind = matchKind(row, slot);
    if (kind === null) continue;
    if (memorySuppressionReason(db, store, row) !== null) continue;
    qualified.push({ row, kind });
  }
  if (rows.length >= RAW_LIMIT && qualified.length < 2) {
    // 原始命中截断：不能证明候选完整，不宣告唯一。
    return {
      strict: false, status: 'unavailable',
      candidateCount: qualified.length, matchKind: null,
    };
  }
  if (qualified.length === 0) {
    return { strict: false, status: 'not_found', candidateCount: 0, matchKind: null };
  }
  if (qualified.length > 1) {
    return {
      strict: false, status: 'ambiguous',
      candidateCount: qualified.length, matchKind: null,
    };
  }
  const { row, kind } = qualified[0] as (typeof qualified)[number];
  return {
    strict: false,
    status: 'unique',
    candidateCount: 1,
    matchedBy: kind,
    matchKind: null,
    target: {
      memoryId: row.id,
      subjectKey: row.subject_key,
      scope: row.scope,
      scopeId: row.scope_id,
      revision: row.revision,
      authority: row.authority,
      status: row.status,
      restoreEpoch: store.restoreEpoch(),
    },
  };
}
