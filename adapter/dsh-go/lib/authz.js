/**
 * 写操作与显式原件查询的授权判定（§9.4 / §10.1）。
 *
 * 冻结规格要求：`userAuthorized` 与 `explicitUserHistoryRequest` 必须由可信适配器依据
 * 当轮真实人类请求设置，模型提供的任意字符串不能单方面升级权限；无法证明时默认 false。
 *
 * 本适配器的判定只依赖两样宿主侧可信证据：
 *   1. 采集器在 `session/event` 上实际收到的、source.kind==='user' 的当轮真人消息（内存态）；
 *   2. 配置中由用户显式给出的授权短语（默认空列表）。
 * 模型参数不参与判定。默认策略为 deny：写操作与显式原件查询一律拒绝，并提示改用所有者 CLI。
 */

/**
 * A19 + HF14-02：授权短语必须是「当轮真人自己说出的清晰命令式」。
 *
 * 保守结构化判定（不靠扩充授权词表伪造语义理解，不引入分类器）：
 * - 短语须位于分句开头，或仅有有限命令式 lead-in（请/麻烦/帮我/
 *   现在/马上/直接/务必/我希望你/把…/please/can you 等）；
 * - 引号内、疑问句、条件句（如果/假如/要是…）、讨论/转述句
 *   （为什么让我说…、提到…）不授权；
 * - 文中另有相反指令（不要记住/不要保存/现在不要保存等）整体否决，
 *   即使另一处出现短语也不授权；
 * - 英文短语要求完整词边界，子串不命中。
 * 无法确定为清晰命令式时默认 deny；用户重述一句明确命令即可。
 */
const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
];
const OPPOSITE_INSTRUCTION_RE = new RegExp(
  '(?:不要|别|不用|无需|不需要|不必|请勿|切勿|禁止|先不要|现在不要|暂时不要)'
  + '[^。！？；;.!?\n]{0,10}?(?:记住|保存|记录|存下来|存起来)'
  + '|(?:不希望|不想|不愿意|不愿|并不希望|没想)[^。！？；;.!?\n]{0,6}?(?:记住|保存|记录)'
  + "|\b(?:do not|don't|dont|never|not)\s+(?:please\s+)?(?:remember|save|record|store)\b",
  'i',
);
// HF15-03：条件/讨论/转述按整句判定（含后置条件），不再只看短语之前。
// 后置条件指授权本身附条件（如果我同意的话/等我确认再…）；内容里的
// 条件事实（记住：如果下雨带伞）由冒号内容分隔，不在此列。
const CONDITIONAL_BEFORE_RE = /(?:如果|假如|要是|假使|倘若|等我|待我|为何|为什么|怎么(?:总|会|才)|是否|能不能|可不可以|讨论|提到|说起|让我说|叫我说|这句话|这个词|这几个字)/;
const DISCUSSION_ANYWHERE_RE = /(?:是什么意思|什么意思|为什么|为何|是否|能不能|可不可以|讨论|提到|说起|让我说|叫我说|这句话|这个词|这几个字)/;
const POSTPOSED_CONDITION_RE = /(?:[，,；;]\s*(?:如果|假如|要是|假使|倘若)[^。！？.!?\n]{0,24}?(?:同意|允许|确认|愿意|可以|的话|再说)|(?:等我|待我)[^。！？.!?\n]{0,16}?(?:同意|确认|允许|再)|如果我同意|if\s+i\s+(?:agree|confirm|approve))/i;
const NEGATION_BEFORE_RE = /(?:不要|别|不用|无需|不需要|不必|请勿|切勿|禁止|先不要|现在不要|暂时不要|不希望|不想|不愿意|不愿|并不|没想|do not|don't|dont|never|not)\s*$/i;
const LEAD_IN_RE = new RegExp(
  '^(?:'
  + '(?:好|好的|嗯|对了|还有|另外)[，,、\s]*'
  + ')?(?:'
  + '(?:请|麻烦|劳烦|拜托|帮我|帮忙|请帮我|麻烦帮我|现在|马上|立刻|直接|务必|一定要|记得|'
  + '我希望你|希望你|我想要你|想要你|我想让你|想让你|我要你|要你|'
  + 'please|pls|can you|could you|would you)'
  + '[，,、\s]*'
  + ')*$',
  'i',
);
const BA_LEAD_IN_RE = /^(?:请|麻烦|劳烦|拜托|帮我|请帮我|麻烦帮我)?把[^，。！？；;,.!?\n]{1,32}$/;
const SENTENCE_END_RE = /[。！？.!?\n]/;

function insideQuote(before) {
  for (const [open, close] of QUOTE_PAIRS) {
    if (open === close) {
      const n = before.split(open).length - 1;
      if (n % 2 === 1) return true;
    } else {
      const o = before.split(open).length - 1;
      const c = before.split(close).length - 1;
      if (o > c) return true;
    }
  }
  return false;
}

/**
 * HF15-03 短语出现位置的结构分析（纯函数）：逐处给出所在整句
 * （保留句尾标点）、是否清晰命令式、是否被否定、整句是否带
 * 条件/讨论/疑问语境。phraseAuthorizes 与操作级授权共用同一
 * 分析，避免「初步意图」与「高风险通行」两套口径漂移。
 */
export function analyzePhraseOccurrences(text, phrase) {
  const out = [];
  if (typeof text !== 'string' || typeof phrase !== 'string' || phrase.length === 0) return out;
  const asciiPhrase = /^[A-Za-z][A-Za-z' -]*$/.test(phrase);
  let from = 0;
  for (;;) {
    const idx = text.indexOf(phrase, from);
    if (idx < 0) return out;
    from = idx + 1;
    const before = text.slice(0, idx);
    const after = text.slice(idx + phrase.length);
    if (asciiPhrase) {
      const prev = before.slice(-1);
      const next = after.slice(0, 1);
      if (/[A-Za-z0-9]/.test(prev) || /[A-Za-z0-9]/.test(next)) continue;
    }
    // 整句边界保留终止标点（句尾问号不再被 split 丢失）。
    let sentenceStart = 0;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (SENTENCE_END_RE.test(text[i])) { sentenceStart = i + 1; break; }
    }
    let sentenceEnd = text.length;
    for (let i = idx + phrase.length; i < text.length; i += 1) {
      if (SENTENCE_END_RE.test(text[i])) { sentenceEnd = i + 1; break; }
    }
    const sentence = text.slice(sentenceStart, sentenceEnd);
    const sentenceBefore = text.slice(sentenceStart, idx);
    const sentenceAfter = text.slice(idx + phrase.length, sentenceEnd);
    const clauseStart = Math.max(
      before.lastIndexOf('。'), before.lastIndexOf('，'), before.lastIndexOf('；'),
      before.lastIndexOf('：'), before.lastIndexOf(':'), before.lastIndexOf(';'),
      before.lastIndexOf(','), before.lastIndexOf('\n'),
      before.lastIndexOf('！'), before.lastIndexOf('？'),
      before.lastIndexOf('!'), before.lastIndexOf('?'),
    ) + 1;
    const clauseBefore = before.slice(clauseStart).trim();
    const quoted = insideQuote(before);
    // 否定出现：不要删除X / 不要把X删除 / do not delete。
    const negated = NEGATION_BEFORE_RE.test(clauseBefore)
      || /^(?:不要|别|请勿|切勿|禁止|不用|无需|不需要|不必|先不要|现在不要|暂时不要)把/.test(clauseBefore)
      || /^(?:不要|别|请勿|切勿|禁止|不用|无需|不需要|不必|先不要|现在不要|暂时不要)/.test(clauseBefore);
    const question = /[？?]\s*$/.test(sentence.trimEnd())
      || /^[吗么？?]/.test(sentenceAfter);
    const interrogative = /[吗么]/.test(sentenceAfter.slice(0, 4))
      || DISCUSSION_ANYWHERE_RE.test(sentence);
    const conditional = CONDITIONAL_BEFORE_RE.test(sentenceBefore)
      || POSTPOSED_CONDITION_RE.test(sentenceAfter)
      || POSTPOSED_CONDITION_RE.test(sentence);
    const imperative = clauseBefore.length === 0
      || LEAD_IN_RE.test(clauseBefore)
      || BA_LEAD_IN_RE.test(clauseBefore);
    // 礼貌请求问句（请记住这件事？）不因问号一律拒绝；带吗/是否/
    // 什么意思等疑问讨论标记才拒绝。
    const clean = !quoted && !negated && imperative && !conditional
      && !interrogative && !(question && !/^(?:请|麻烦|劳烦|拜托|帮我|please|can you|could you|would you)/i.test(sentence.trim()));
    out.push({
      index: idx, phrase, sentence, sentenceStart, sentenceBefore, sentenceAfter,
      clauseBefore, quoted, negated, question, interrogative,
      conditional, imperative, clean,
    });
  }
}

export function phraseAuthorizes(text, phrase) {
  if (typeof text !== 'string' || typeof phrase !== 'string' || phrase.length === 0) return false;
  // 相反指令整体否决（“不要把这句话记住”“现在不要保存”等）。
  if (OPPOSITE_INSTRUCTION_RE.test(text)) return false;
  const occurrences = analyzePhraseOccurrences(text, phrase);
  // 同一短语另有被否定出现（如配置“删除”时“不要删除项目乙”）：
  // 纯短语层无法区分对象，整体保守不授权；操作级授权按目标所在
  // 整句另行裁决（见 decideWrite 的 target 绑定）。
  if (occurrences.some((o) => o.negated && !o.quoted)) return false;
  return occurrences.some((o) => o.clean);
}

/** 归一化描述符匹配：去空白/标点后整段包含（不做模糊语义猜测）。 */
export function normalizeDescriptor(v) {
  return typeof v === 'string'
    ? v.replace(/[\s，。！？；：、,.!?;:'"“”‘’「」『』《》()（）\[\]【】]/g, '').toLowerCase()
    : '';
}

/**
 * HF19 确定性控制授权管线（施工单 §2–§4，保留 HF18 管线）：
 *   trustedTurn -> preliminaryIntent（只能 no_intent /
 *   needs_target_resolution，永不返回「已授权」）
 *   -> parseHumanControlIntent（grant 只能由真人原文生成，
 *      模型 args 不参与生成）
 *   -> resolveHumanTargets（调用方经 Core strict identity-resolve /
 *      完整分页证明严格唯一性，弱模式只发现，见 tools.js）
 *   -> buildActualPatch（调用方以 Core 前态计算实际变化）
 *   -> matchGrantToRequest（完整对象槽精确相等 + 封闭字段/值
 *      分类逐项核对，禁止 includes/片段/相似度准入）
 *   -> 既有原子治理写（发送前以组装 body 再核一次）。
 * 解析不了的自然语言返回未能证明，不猜测；普通自然记忆
 * （memory_manage/observation）不经此管线。
 */
const CLAUSE_SPLIT_RE = /[，,；;：]|(?<!\d):(?!\d)/; // 顿号是列表分隔、数字间冒号是时间，均非子句边界
const MENTION_RE = /(?:告诉我|是什么|什么意思|查询|查看|说说|介绍一下|这个说法|这句话|这个词|先别动|不要动|别动)/;
const NEG_PREFIX_RE = /^(?:不要|别|请勿|切勿|禁止|不用|无需|不需要|不必|先不要|现在不要|暂时不要|do not|don't|dont|never)\s*/i;
const LEAD_STRIP_RE = /^(?:请|麻烦|劳烦|拜托|帮我|帮忙|请帮我|麻烦帮我|现在|马上|立刻|直接|务必|顺便|另外|还有|然后|再|并|并且|同时|记得|我希望你|希望你|我想让你|想让你|我要你|要你|please|pls|can you|could you|would you)[，,、\s]*/i;
const REF_MARKER_SUFFIX_RE = /(?:这条记忆|那条记忆|这个记忆|那个记忆|这条|那条|这件事|那件事|该条|这一条|那一条)$/;
const SCOPE_HINT_PREFIX_RE = /^(全局|项目里|这个项目里|本项目里|项目中|本会话里|这个会话里|会话里|本对话里|对话里)(?:的)?/;
const FORGET_VERBS = ['忘记', '遗忘', '忘掉', '删除', '删掉', '清除', 'forget', 'delete', 'remove', 'erase'];
const RELEASE_VERBS = ['取消遗忘', '解除', '释放', '放行', '恢复', 'release', 'unblock', 'restore'];
const REVISE_VERBS = ['更正', '修正', '修改', '更新', 'revise', 'correct', 'update'];

function cleanSlot(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/^[：:，,；;、\s]+/, '').replace(/[。！？.!?；;，,、\s]+$/, '');
  s = s.replace(/^(?:一下|一下子)\s*/, '');
  let scopeHint = null;
  const hint = SCOPE_HINT_PREFIX_RE.exec(s);
  if (hint !== null) {
    scopeHint = hint[1].startsWith('全局') ? 'global'
      : hint[1].includes('项目') ? 'project' : 'conversation';
    s = s.slice(hint[0].length).trim();
  }
  // 「X这条的正文更正为：<完整陈述>」对象槽是 X；冒号陈述由
  // statementValue 补值，槽尾「的正文/为」不是对象名的一部分。
  if (s.length > 2) s = s.replace(/为$/, '').trim();
  s = s.replace(/(?:这条|那条|这个|那个)?的正文$/, '').trim();
  s = s.replace(REF_MARKER_SUFFIX_RE, '').trim();
  if (s.length === 0) return null;
  return { slot: s, scopeHint };
}
/**
 * HF19 严格目标凭据（施工单 §2.2）：高风险授权只认三条——
 * 完整稳定 ID、完整精确 subjectKey/实际名称、完整旧正文引用。
 * 后缀/片段/关键词相等只作候选发现，永不生成 ExactGrant；
 * 此处删除 HF18 referenceSlotMatches 的谓语段 indexOf 与
 * 关键词整段准入、类属后缀（时间/日期）剥离。
 * 规范化仅首尾空白、空白折叠与 ASCII 大小写折叠（名称）；
 * 正文比较大小写敏感，不删标点、不做 NFKC，避免不同稳定
 * ID/正文被合并。Core strict identity-resolve 须同口径。
 */
const normExact = (v) => (typeof v === 'string'
  ? v.trim().replace(/\s+/g, ' ').toLowerCase() : '');
const normText = (v) => (typeof v === 'string'
  ? v.trim().replace(/\s+/g, ' ') : '');
function stripPossessive(slot) {
  return typeof slot === 'string'
    ? slot.replace(/^(?:我的|用户的|我|用户)/, '') : slot;
}
/** 完整名称精确相等：仅允许真人槽带本人所有格前缀（我的X）。 */
export function exactSlotEquals(slot, descriptor) {
  if (typeof slot !== 'string' || typeof descriptor !== 'string') return false;
  const d = normExact(descriptor);
  return d.length > 0
    && (normExact(slot) === d || normExact(stripPossessive(slot)) === d);
}
function subjectConverted(v) {
  if (v.startsWith('我的')) return `用户的${v.slice(2)}`;
  if (v.startsWith('用户的')) return `我的${v.slice(3)}`;
  if (v.startsWith('我')) return `用户${v.slice(1)}`;
  if (v.startsWith('用户')) return `我${v.slice(2)}`;
  return null;
}
/**
 * 完整旧正文引用：整条比较。允许同主体前缀转换
 * （我每天四点起床 ↔ 用户每天四点起床，保留其余每字）与
 * 谓语形（每天六点起床这条）：仅当完整记录恰为普通本人
 * 前缀（用户/我）+ 完全相同谓语、谓语无附加主体（的/室友
 * 等）、无否定、无条件时成立。室友记录
 * 「用户的室友每天五点起床」不得剥主体当本人作息。
 */
export function strictTextEquals(slot, text) {
  const s = normText(slot);
  const t = normText(text);
  if (s.length === 0 || t.length === 0) return false;
  if (s === t) return true;
  if (subjectConverted(s) === t || subjectConverted(t) === s) return true;
  if (s.length >= 4 && (t === `用户${s}` || t === `我${s}`)
    && !/[的不没未无非别]/.test(s)
    && !/(?:如果|假如|要是|的话|室友|朋友|家人|同事|禁止)/.test(s)
    && !/^(?:他|她|它|他们|她们)/.test(s)) return true;
  return false;
}
/**
 * HF26 S2 有限语义更正（施工单 §4.2）：只支持可证明的
 * 「本人 + 常态谓词槽 + 明确旧时间 → 新时间」整句形式，
 * 主体/谓词/旧值/新值/scope 全部由真人原文独立解析，模型
 * args 不补造。不放宽 contains/关键词/相似度/去否定：讨论、
 * 条件、引用、疑问、临时、其他主体、额外事实一律不生成
 * semantic grant（仍走既有明确确认路径）。时间规范化仅
 * 确定性表达（时段词 + 中文/阿拉伯时钟 -> 当日分钟数）；
 * 时段缺失只能从同句另一明确时段补齐，两值均无时段不证明。
 * 存储正文同口径解析（parseSemanticTimeStatement）：整句恰为
 * 本人主体 + 可选常态限定 + 时段时钟 + 谓词，或本人谓词
 * 时间名词式；多一字附加事实/否定/条件/其他主体即不匹配。
 * Core identity-resolve 以同一谓词/旧值/同 key 并集做严格
 * 候选唯一与事务复查（semantic_time_unique 绑定条件）。
 */
const SEM_PERIOD_SRC = '(?:凌晨|清晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜里|深夜)';
const SEM_CN_NUM_SRC = '(?:零[一二两三四五六七八九]|十[一二两三四五六七八九]?'
  + '|[一二两三四五六七八九]十[一二两三四五六七八九]?|[一二两三四五六七八九]|零)';
const SEM_CLOCK_SRC = `(?:\\d{1,2}:\\d{2}|(?:${SEM_CN_NUM_SRC}|\\d{1,2})(?:点|时)`
  + `(?:半|一刻|三刻|整|(?:${SEM_CN_NUM_SRC}|\\d{1,2})分)?)`;
const SEM_HABITUAL_SRC = '(?:习惯|每天|通常|一般|总是|向来|一向|平时)';
const SEM_PREDICATE_BAD_RE = /(?:的|时间|时候|习惯|每天|通常|一般|总是|向来|一向|平时|今天|明天|昨天|临时|偶尔|不是|没有|不要|如果|假如|要是|的话|室友|朋友|家人|同事|他|她|它|后|前|点|分|时|早|晚|午|夜)/;
function semPredicateOk(p) {
  return typeof p === 'string' && /^[\u4e00-\u9fff]{2,8}$/.test(p)
    && !SEM_PREDICATE_BAD_RE.test(p);
}
function semCnNumber(s) {
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (/^\d+$/.test(s)) return Number(s);
  if (s.startsWith('零')) return digits[s[1]] ?? null;
  const ten = s.indexOf('十');
  if (ten >= 0) {
    const hi = ten === 0 ? 1 : digits[s[ten - 1]];
    const lo = ten === s.length - 1 ? 0 : digits[s[ten + 1]];
    if (hi === undefined || lo === undefined) return null;
    return hi * 10 + lo;
  }
  return digits[s] ?? null;
}
/** 时段词 + 时钟 -> 当日分钟数；时段与小时不相容返回 null。 */
function semMinutes(period, clock) {
  let hour;
  let minute;
  const colon = /^(\d{1,2}):(\d{2})$/.exec(clock);
  if (colon !== null) {
    hour = Number(colon[1]);
    minute = Number(colon[2]);
  } else {
    const m = new RegExp(`^(${SEM_CN_NUM_SRC}|\\d{1,2})(?:点|时)`
      + `(半|一刻|三刻|整|(?:${SEM_CN_NUM_SRC}|\\d{1,2})分)?$`).exec(clock);
    if (m === null) return null;
    hour = semCnNumber(m[1]);
    const tail = m[2];
    minute = tail === undefined || tail === '整' ? 0
      : tail === '半' ? 30
        : tail === '一刻' ? 15
          : tail === '三刻' ? 45
            : semCnNumber(tail.slice(0, -1));
  }
  if (hour === null || minute === null || minute > 59) return null;
  const ranges = {
    凌晨: [0, 5, 0], 清晨: [4, 8, 0], 早晨: [4, 11, 0], 早上: [4, 11, 0],
    上午: [6, 11, 0], 下午: [1, 6, 12], 傍晚: [5, 8, 12], 晚上: [6, 11, 12],
  };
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
  const range = ranges[period];
  if (range === undefined || hour < range[0] || hour > range[1]) return null;
  return (hour + range[2]) * 60 + minute;
}
/**
 * 存储正文的有限语义解析（整句锚定）：返回
 * {subject,predicate,minutes,period,clockSurface,timeStart,
 * timeEnd,clockStart,clockEnd} 或 null。Core 候选谓词同口径。
 */
export function parseSemanticTimeStatement(text) {
  if (typeof text !== 'string') return null;
  const t = normText(text).replace(/[。！？.!?]+$/, '');
  if (t.length === 0 || t.length > 64) return null;
  if (/[，,；;、？?“”「」『』《》]/.test(t) || /(?<!\d):(?!\d)|：/.test(t)) return null;
  if (/(?:不是|没有|没|不|未|无|别|如果|假如|要是|的话|今天|明天|昨天|今早|明早|昨晚|临时|偶尔|这次|刚才|室友|朋友|家人|同事|他们|她们|他|她)/.test(t)) {
    return null;
  }
  const finish = (predicate, period, clock, timeStart) => {
    if (!semPredicateOk(predicate)) return null;
    const minutes = semMinutes(period, clock);
    if (minutes === null) return null;
    return {
      subject: 'self', predicate, minutes, period, clockSurface: clock,
      timeStart, timeEnd: timeStart + period.length + clock.length,
      clockStart: timeStart + period.length,
      clockEnd: timeStart + period.length + clock.length,
    };
  };
  let m = new RegExp(`^(?:用户|我)${SEM_HABITUAL_SRC}?(${SEM_PERIOD_SRC})`
    + `(${SEM_CLOCK_SRC})([\\u4e00-\\u9fff]{2,8})$`).exec(t);
  if (m !== null) {
    return finish(m[3], m[1], m[2], t.length - m[1].length - m[2].length - m[3].length);
  }
  m = new RegExp(`^(?:用户|我)(?:的)?([\\u4e00-\\u9fff]{2,8})时间是`
    + `(${SEM_PERIOD_SRC})(${SEM_CLOCK_SRC})$`).exec(t);
  if (m !== null) {
    return finish(m[1], m[2], m[3], t.length - m[2].length - m[3].length);
  }
  return null;
}
const SEM_TEMPORARY_RE = /(?:今天|明天|昨天|今早|明早|昨晚|临时|偶尔|这次|刚才|上次|下次)/;
const SEM_OTHER_SUBJECT_RE = /(?:室友|朋友|家人|同事|他们|她们|他|她)/;
/**
 * 真人整句语义更正解析（锚定全句，额外子句即不成立）：
 *  A 陈述对照「更正：我其实是早上七点起床，不是六点半」
 *    （及反序「我不是六点半，其实是早上七点起床」）；
 *  B 名词槽「更正我的起床时间，从早上六点半改成早上七点」
 *    （可带 scope 前缀、把字式；explicitSlot 为真人明说槽）；
 *  C 名词陈述「我的起床时间是早上七点，不是六点半」。
 * 返回 grant 字段或 null；不看模型 args。
 */
function parseSemanticCorrectionSentence(body) {
  if (typeof body !== 'string' || body.length === 0 || body.length > 96) return null;
  if (/[“”「」『』《》"'？?]/.test(body)) return null;
  if (SEM_TEMPORARY_RE.test(body) || SEM_OTHER_SUBJECT_RE.test(body)) return null;
  if (/(?:如果|假如|要是|假使|倘若|的话|为什么|为何|是否|讨论|提到|这句话|这个词)/.test(body)) return null;
  const build = ({
    predicate, scopeHint = null, explicitSlot = false, allowEqual = false,
    oldPeriod, oldClock, newPeriod, newClock,
  }) => {
    if (!semPredicateOk(predicate)) return null;
    // 时段省略只能从同句另一明确时段补齐；均缺失不证明。
    const oPeriod = oldPeriod ?? newPeriod;
    const nPeriod = newPeriod ?? oldPeriod;
    if (!oPeriod || !nPeriod) return null;
    const oldMinutes = semMinutes(oPeriod, oldClock);
    const newMinutes = semMinutes(nPeriod, newClock);
    if (oldMinutes === null || newMinutes === null) return null;
    // 对照式旧=新自相矛盾不证明；从旧改成同值是合法 noChange。
    if (!allowEqual && oldMinutes === newMinutes) return null;
    const oldSurface = `${oPeriod}${oldClock}`;
    const newSurface = `${nPeriod}${newClock}`;
    return {
      action: 'content_revise',
      slot: explicitSlot ? `我的${predicate}时间` : `我${predicate}时间`,
      scopeHint,
      changes: [{ field: 'text', value: newSurface }],
      valueText: newSurface,
      oldValue: oldSurface,
      semanticCorrection: {
        subject: 'self', predicate, oldMinutes, newMinutes,
        oldPeriod: oPeriod, newPeriod: nPeriod,
        newClockSurface: newClock,
        newPeriodExplicit: newPeriod !== null && newPeriod !== undefined,
        explicitSlot,
      },
    };
  };
  let m;
  // A1 新陈述 + 否定旧值（旧谓词可省略或与新谓词逐字相同）。
  m = new RegExp('^(?:请|麻烦|帮我)?(?:更正|修正|修改|更新)?(?:为)?[：:]?\\s*(?:其实)?我'
    + `(?:其实)?${SEM_HABITUAL_SRC}?(?:是)?(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})`
    + '([\\u4e00-\\u9fff]{2,8})[，,；;](?:而)?不是'
    + `(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})([\\u4e00-\\u9fff]{2,8})?(?:了|啦)?$`).exec(body);
  if (m !== null && (m[6] === undefined || m[6] === m[3])) {
    return build({
      predicate: m[3], newPeriod: m[1] ?? null, newClock: m[2],
      oldPeriod: m[4] ?? null, oldClock: m[5],
    });
  }
  // A2 否定旧值在先 + 新陈述。
  m = new RegExp('^(?:请|麻烦|帮我)?(?:更正|修正|修改|更新)?(?:为)?[：:]?\\s*(?:其实)?我不是'
    + `(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})([\\u4e00-\\u9fff]{2,8})?[，,；;]`
    + `(?:其实)?(?:是)?(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})`
    + '([\\u4e00-\\u9fff]{2,8})(?:了|啦)?$').exec(body);
  if (m !== null && (m[3] === undefined || m[3] === m[6])) {
    return build({
      predicate: m[6], oldPeriod: m[1] ?? null, oldClock: m[2],
      newPeriod: m[4] ?? null, newClock: m[5],
    });
  }
  // B 名词槽 + 从旧改成新（scope 前缀可选，槽为真人明说）。
  m = new RegExp('^(?:请|麻烦|帮我)?(?:更正|修正|修改|更新)?[，,：:]?\\s*'
    + '(?:把)?(全局|项目里|这个项目里|本项目里|本会话里|这个会话里|会话里|本对话里|对话里)?(?:的)?'
    + '我的([\\u4e00-\\u9fff]{2,8})时间(?:更正|修正|修改|更新)?[，,：:]?'
    + `(?:从)?(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})`
    + `(?:改成|改为|换成|更正为|修正为)(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})$`).exec(body);
  if (m !== null) {
    const scopeHint = m[1] === undefined ? null
      : m[1].startsWith('全局') ? 'global'
        : m[1].includes('项目') ? 'project' : 'conversation';
    return build({
      predicate: m[2], scopeHint, explicitSlot: true, allowEqual: true,
      oldPeriod: m[3] ?? null, oldClock: m[4],
      newPeriod: m[5] ?? null, newClock: m[6],
    });
  }
  // C 名词陈述对照。
  m = new RegExp('^(?:请|麻烦|帮我)?(?:更正|修正|修改|更新)?(?:为)?[：:]?\\s*(?:其实)?'
    + '我的([\\u4e00-\\u9fff]{2,8})时间是'
    + `(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})[，,；;](?:而)?不是`
    + `(${SEM_PERIOD_SRC})?(${SEM_CLOCK_SRC})(?:了|啦)?$`).exec(body);
  if (m !== null) {
    return build({
      predicate: m[1], explicitSlot: true,
      newPeriod: m[2] ?? null, newClock: m[3],
      oldPeriod: m[4] ?? null, oldClock: m[5],
    });
  }
  return null;
}
/**
 * 严格槽-目标匹配种类：'id' | 'exact_subject' | 'exact_text'
 * | 'semantic_time' | null。关键词（target.keywords）永不参与；
 * referenceDescriptors 仅在无 target.text 的旧纯函数调用中作
 * 完整正文候选，且槽与描述符均须 >=4 字（短关键词整段相等
 * 不算正文引用）。semantic grant 以真人解析的谓词槽+旧值与
 * 已核验正文整句语义解析逐项相等才成立；派生槽（真人未明说
 * 名词槽）永不走 exact_subject 借道，明说槽保留原 exact 路径
 * （旧 Core 保守回退与非语义正文的既有合同）。
 */
export function slotMatchesTarget(slot, target, grant = null) {
  if (typeof slot !== 'string' || target === null || typeof target !== 'object') return null;
  if (grant?.semanticCorrection) {
    const sem = grant.semanticCorrection;
    const parsed = typeof target.text === 'string'
      ? parseSemanticTimeStatement(target.text) : null;
    if (parsed !== null && parsed.predicate === sem.predicate
      && parsed.minutes === sem.oldMinutes) {
      return 'semantic_time';
    }
    if (sem.explicitSlot !== true) return null;
  }
  if (typeof target.id === 'string' && slot === target.id) return 'id';
  const identity = [
    target.subjectKey,
    ...(Array.isArray(target.identityDescriptors) ? target.identityDescriptors : []),
    ...(Array.isArray(target.descriptors) ? target.descriptors : []),
  ].filter((d) => typeof d === 'string' && d.length > 0);
  if (identity.some((d) => exactSlotEquals(slot, d))) return 'exact_subject';
  if (typeof target.text === 'string') {
    return strictTextEquals(slot, target.text) ? 'exact_text' : null;
  }
  const legacyRefs = Array.isArray(target.referenceDescriptors)
    ? target.referenceDescriptors : [];
  if (normText(slot).length >= 4
    && legacyRefs.some((d) => typeof d === 'string' && normText(d).length >= 4
      && strictTextEquals(slot, d))) return 'exact_text';
  return null;
}
/**
 * proof 与 grant 的绑定键：完整槽 + scopeHint + 动作单元
 * （action/句序/子句），不同范围/动作的证据不得串用
 * （HF18 仅 proofs[slot]）。
 */
export function proofKeyForGrant(grant) {
  return JSON.stringify([
    grant?.slot ?? null, grant?.scopeHint ?? null, grant?.action ?? null,
    grant?.sentenceIndex ?? null, grant?.clause ?? null,
  ]);
}

function parseDateValue(raw) {
  // 绝对日期须带明确时区（北京时间/UTC/±HH:MM），否则无法唯一
  // 换算 -> 不生成 grant（返回 null，调用方确认）。
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(北京时间|中国时间|UTC|GMT|([+-])(\d{2}):?(\d{2}))$/i.exec(s);
  if (m === null) return null;
  const [, y, mo, d, hh, mm, ss, tz, sign, tzh, tzm] = m;
  let offsetMin = 0;
  if (/北京|中国/.test(tz)) offsetMin = 480;
  else if (sign !== undefined) offsetMin = (sign === '-' ? -1 : 1) * (Number(tzh) * 60 + Number(tzm));
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d),
    Number(hh ?? 0), Number(mm ?? 0), Number(ss ?? 0)) - offsetMin * 60000;
  return Number.isSafeInteger(utc) ? utc : null;
}
const DATE_VALUE_RE = String.raw`\d{4}[-年]\d{1,2}[-月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*(?:北京时间|中国时间|UTC|GMT|[+-]\d{2}:?\d{2})`;

/**
 * HF21-01：配置短语分两类核验——本句有配置短语清晰命中只证明
 * 「有明确控制意图」；remember_fact 还须该子句本身有真正的新增/
 * 保存事实授权短语。含记住/保存/记录/remember/save/record/store
 * 的短语为 remember 类；含更正/忘记/删除/解除/绑定/改成/置顶等
 * 控制动词的短语为控制类；其余用户自配短语（语义未知、非控制
 * 动词）按 remember 类处理，保留既有自定义短语合同。更正/置顶/
 * 忘记等控制句的剩余片段、目标名、值与普通续句不再泛化为
 * remember_fact，「记住+置顶」整体控制命令不授权新建事实。
 */
const REMEMBER_PHRASE_RE = /(?:记住|保存|记录|remember|save|record|store)/i;
const CONTROL_PHRASE_RE = /(?:更正|修正|修改|更新|忘记|遗忘|忘掉|删除|删掉|清除|解除|释放|放行|绑定|改成|改为|换成|置顶|取消|标记|forget|delete|remove|erase|release|unblock|restore|revise|correct|update|bind)/i;
function isRememberPhrase(phrase) {
  return typeof phrase === 'string' && phrase.length > 0
    && (REMEMBER_PHRASE_RE.test(phrase) || !CONTROL_PHRASE_RE.test(phrase));
}

/**
 * 从真人原文解析控制指令 grant 列表（纯函数，不看模型 args）。
 * 每条 grant：{action, slot, scopeHint, changes:[{field,value}],
 * valueText, clause, sentenceIndex, negated, inherit}
 * action: forget|release|bind|content_revise|set_control|
 *         task_state|task_field|remember_fact
 * 同指续句（置顶/改成X/关闭自动召回等无独立对象子句）仅在
 * 句法上无新对象时继承本句上一 grant 的 slot 并标 inherit；
 * 出现新显式对象（如「给Y置顶」）即独立 grant、结束继承。
 */
export function parseHumanControlIntent(text, phrases) {
  const grants = [];
  if (typeof text !== 'string' || !Array.isArray(phrases) || phrases.length === 0) return grants;
  const sentences = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (SENTENCE_END_RE.test(text[i])) { sentences.push(text.slice(start, i + 1)); start = i + 1; }
  }
  if (start < text.length) sentences.push(text.slice(start));
  sentences.forEach((sentence, sentenceIndex) => {
    const trimmed = sentence.trim();
    if (trimmed.length === 0) return;
    // 条件/讨论/疑问/引用整句不生成 grant（复用 HF15 清洁口径）。
    if (DISCUSSION_ANYWHERE_RE.test(sentence)) return;
    if (CONDITIONAL_BEFORE_RE.test(sentence.replace(/^[^，。！？；;.!?\n]*?(?:记住|更正|忘记|删除|置顶|绑定)/, ''))) {
      // 条件词在命令之前才否决；内容中的条件事实不误杀由下方
      // phrase 清洁判定兜底。
      if (/^(?:如果|假如|要是|假使|倘若|等我|待我)/.test(trimmed)) return;
    }
    if (POSTPOSED_CONDITION_RE.test(sentence)) return;
    if (/[？?]\s*$/.test(trimmed)
      && !/^(?:请|麻烦|劳烦|拜托|帮我|please|can you|could you|would you)/i.test(trimmed)) return;
    // 配置短语须在本句清晰命令式命中（deny/空短语在 decideWrite
    // 前置门已拒绝；此处逐句绑定短语，跨句不借用）。
    const phraseClean = phrases.some((p) => analyzePhraseOccurrences(sentence, p)
      .some((o) => o.clean));
    if (!phraseClean) return;
    if (OPPOSITE_INSTRUCTION_RE.test(sentence)
      && !/(?:不要|别|请勿)[^。！？；;.!?\n]{0,12}?(?:忘记|删除|遗忘|置顶)/.test(sentence)) {
      // 「不要记住/保存」整体否决本句；「不要删除乙」类否定子句
      // 由逐子句 negated grant 处理，不连带否决同句正例。
      if (/(?:不要|别|不用|无需|不需要|不必|请勿|切勿|禁止)[^。！？；;.!?\n]{0,10}?(?:记住|保存|记录)/.test(sentence)) return;
    }
    // HF26 S2：整句锚定的有限语义更正（本人谓词槽旧→新时间）
    // 在既有清洁门（讨论/条件/疑问/引用/配置短语清晰命中）
    // 之后、子句解析之前识别；成立时本句只产出该 grant，
    // 额外子句/控制词使锚定失败并回落既有子句管线，不部分
    // 授权。否定更正（不要更正…）短语不清洁、锚定亦不成立。
    const semanticBody = trimmed.replace(/[。！？.!?\n]+$/, '');
    const semantic = parseSemanticCorrectionSentence(semanticBody);
    if (semantic !== null) {
      grants.push({
        sentenceIndex, clause: semanticBody, negated: false,
        inherit: false, ...semantic,
      });
      return;
    }
    let lastSlot = null;
    let lastScopeHint = null;
    // HF21-01 remember 作用域：仅真正 remember 类短语在本子句
    // 清晰命中才开启；同一授权的连续非控制事实子句同属一个
    // factGroup（可整句或逐子句记录）；任一控制子句（更正/置顶/
    // 忘记/绑定等）消费并关闭作用域，其后普通续句不再是事实
    // 授权，须新的 remember 短语重新开启（新 group）。
    const rememberOccurrences = phrases.filter(isRememberPhrase)
      .flatMap((p) => analyzePhraseOccurrences(sentence, p))
      .filter((o) => o.clean);
    let rememberScope = false;
    let factGroupSeq = 0;
    let factGroup = null;
    let prevClauseGrantsStart = null;
    let prevClauseMention = false;
    let lastFactSlot = null;
    const push = (g) => {
      const grant = { sentenceIndex, clause: g.clause, negated: false, inherit: false, ...g };
      // HF19 显式旧→新：「把常住城市从上海改成北京」槽尾
      // 「从<旧值>」是值槽证明而非对象名；旧值须在旧正文
      // 唯一无歧义定位才生成 expectedText（见 resolveExpectedText）。
      if (grant.action === 'content_revise' && typeof grant.slot === 'string'
        && grant.oldValue === undefined) {
        const mOld = /^(.{2,}?)从([^，。！？；：、,.!?;:的]{1,64}?)(?:改|更正|修正|修改|更新)?$/
          .exec(grant.slot);
        if (mOld !== null) {
          grant.slot = mOld[1];
          grant.oldValue = mOld[2];
        }
      }
      if (grant.slot === null || grant.slot === undefined) {
        if (lastSlot === null) return null;
        grant.slot = lastSlot;
        grant.scopeHint = grant.scopeHint ?? lastScopeHint;
        grant.inherit = true;
      } else {
        lastSlot = grant.slot;
        lastScopeHint = grant.scopeHint ?? null;
      }
      grants.push(grant);
      return grant;
    };
    // 子句切分保留句内偏移，供 remember 短语命中位置绑定子句
    // （切分口径与 CLAUSE_SPLIT_RE 一致：顿号非边界、数字间
    // 冒号是时间非边界）。
    const sentenceBody = sentence.replace(/[。！？.!?\n]+$/, '');
    const clauses = [];
    {
      let clauseStart = 0;
      for (let i = 0; i < sentenceBody.length; i += 1) {
        const ch = sentenceBody[i];
        const isSplit = '，,；;：'.includes(ch)
          || (ch === ':' && !(/\d/.test(sentenceBody[i - 1] ?? '')
            && /\d/.test(sentenceBody[i + 1] ?? '')));
        if (isSplit) {
          clauses.push({ text: sentenceBody.slice(clauseStart, i), start: clauseStart, end: i });
          clauseStart = i + 1;
        }
      }
      clauses.push({ text: sentenceBody.slice(clauseStart), start: clauseStart, end: sentenceBody.length });
    }
    for (const clausePart of clauses) {
      const rawClause = clausePart.text;
      // 上一子句产出控制 grant 或为提及子句：remember 作用域已
      // 关闭；本子句自带 remember 短语时下方重新开启新 group。
      if (prevClauseMention
        || (prevClauseGrantsStart !== null
          && grants.slice(prevClauseGrantsStart)
            .some((g) => g.action !== 'remember_fact'))) {
        rememberScope = false;
        factGroup = null;
        lastFactSlot = null;
      }
      prevClauseMention = false;
      prevClauseGrantsStart = grants.length;
      const clauseRemember = rememberOccurrences.some(
        (o) => o.index >= clausePart.start && o.index < clausePart.end);
      if (clauseRemember && !rememberScope) {
        rememberScope = true;
        factGroupSeq += 1;
        factGroup = `${sentenceIndex}:${factGroupSeq}`;
        lastFactSlot = null;
      }
      let clause = rawClause.trim();
      if (clause.length === 0) continue;
      if (MENTION_RE.test(clause) && !/(?:置顶|忘记|删除|更正|绑定|标记)/.test(clause.replace(MENTION_RE, ''))) {
        lastSlot = null; lastScopeHint = null;
        prevClauseMention = true;
        continue;
      }
      let negated = false;
      const neg = NEG_PREFIX_RE.exec(clause);
      if (neg !== null && /(?:忘记|遗忘|删除|删掉|清除|置顶|更正|修正|修改|绑定|解除|释放|标记|记住|保存)/.test(clause.slice(neg[0].length))) {
        negated = true;
        clause = clause.slice(neg[0].length).trim();
        // 否定子句不开启/延续 remember 作用域（否定 grant 本身
        // 仍按既有 negated 语义产出，供终判拒绝）。
        rememberScope = false;
        factGroup = null;
        lastFactSlot = null;
      }
      // 去命令式 lead-in 与 remember 类配置短语前缀（短语本身
      // 不是对象槽）：「请记住把X置顶」->「把X置顶」；「请忘记X」
      // 保留忘记动词供动作识别。短语优先于 lead-in 剥离，使
      // 「请帮我记住：我住在杭州」整短语先剥、冒号后陈述为事实。
      for (let i = 0; i < 4; i += 1) {
        const before = clause;
        for (const p of phrases) {
          if (isRememberPhrase(p) && clause.startsWith(p)) {
            clause = clause.slice(p.length).replace(/^[：:\s]+/, '').trim();
          }
        }
        clause = clause.replace(LEAD_STRIP_RE, '').trim();
        if (clause === before) break;
      }
      if (clause.length === 0) continue;
      const emit = (g) => push({ ...g, clause: rawClause.trim(), negated });
      // HF21-01 同指控制续句：remember 事实子句后的无对象控制
      // 续句（置顶/关闭自动召回/有效期…）绑定刚授权的事实本身
      // （inheritFact + 同 factGroup），不是借既有对象控制授权
      // 新对象；无事实在先时保持既有 lastSlot 继承语义。
      const emitControlContinuation = (changes) => {
        if (rememberScope && factGroup !== null && lastFactSlot !== null && !negated) {
          grants.push({
            action: 'set_control', slot: lastFactSlot, scopeHint: null,
            changes, clause: rawClause.trim(), sentenceIndex,
            negated: false, inherit: true, inheritFact: true, factGroup,
          });
          return true;
        }
        return false;
      };
      const emitFact = (factText) => {
        if (!rememberScope || factGroup === null || negated) return false;
        if (factText.length < 2
          || /^(?:更正|修正|修改|更新|记住|保存|记录)$/.test(factText)) return false;
        const cleaned = cleanSlot(factText);
        if (cleaned === null) return false;
        // 不更新 lastSlot：事实陈述不是控制对象，后续具名控制
        // 子句不得继承事实槽；同指续句经 inheritFact 绑定。
        grants.push({
          action: 'remember_fact', slot: cleaned.slot,
          scopeHint: cleaned.scopeHint, changes: [],
          clause: rawClause.trim(), sentenceIndex, negated: false,
          inherit: false, factGroup,
        });
        lastFactSlot = cleaned.slot;
        return true;
      };
      let m;
      // 「记住我喜欢喝茶并置顶」：同子句事实+同指控制拆为各自
      // grant；前缀是具名控制对象（把X…）时不拆，走下方控制
      // 模式，整体不授权新建。
      if (rememberScope && !negated
        && (m = /^(.+?)(?:并|且|同时)(取消置顶|置顶|关闭自动召回|开启自动召回)$/.exec(clause)) !== null
        && !/^(?:把|给|更正|修正|修改|更新|忘记|删除|绑定|解除)/.test(m[1])) {
        if (emitFact(m[1].trim())) {
          const changes = m[2].includes('置顶')
            ? [{ field: 'pinned', value: m[2] === '置顶' }]
            : [{ field: 'autoRecall', value: m[2].startsWith('开启') }];
          emitControlContinuation(changes);
          continue;
        }
      }
      // --- 置顶/取消置顶（本身是动作，field+canonical bool）---
      if (/^(取消置顶|置顶)$/.test(clause)) {
        const changes = [{ field: 'pinned', value: clause === '置顶' }];
        if (!emitControlContinuation(changes)) {
          emit({ action: 'set_control', slot: null, changes });
        }
        continue;
      }
      if ((m = /^(?:给|把)(.+?)(取消置顶|置顶)$/.exec(clause)) !== null
        || (m = /^(.+?)(取消置顶|置顶)$/.exec(clause))
          !== null && !REVISE_VERBS.some((v) => clause.startsWith(v))
          && !/^(?:取消|不要|别)$/.test(m[1])) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({
            action: 'set_control', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'pinned', value: m[2] === '置顶' }],
          });
          continue;
        }
      }
      // --- autoRecall 开/关 ---
      if ((m = /^(开启|打开|启用|恢复|关闭|取消|停止)自动召回$/.exec(clause)) !== null) {
        const changes = [{ field: 'autoRecall', value: /开启|打开|启用|恢复/.test(m[1]) }];
        if (!emitControlContinuation(changes)) {
          emit({ action: 'set_control', slot: null, changes });
        }
        continue;
      }
      if ((m = /^(?:把)?(.+?)(?:的)?(开启|打开|启用|恢复|关闭|取消|停止)(?:了)?自动召回$/.exec(clause)) !== null
        || (m = /^(开启|打开|启用|恢复|关闭|取消|停止)(.+?)(?:的)?自动召回$/.exec(clause)) !== null) {
        const verbFirst = /^(开启|打开|启用|恢复|关闭|取消|停止)/.test(clause)
          && !clause.startsWith('把');
        const slotRaw = verbFirst ? m[2] : m[1];
        const verb = verbFirst ? m[1] : m[2];
        const cleaned = cleanSlot(slotRaw);
        if (cleaned !== null && cleaned.slot !== '自动召回') {
          emit({
            action: 'set_control', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'autoRecall', value: /开启|打开|启用|恢复/.test(verb) }],
          });
          continue;
        }
      }
      // --- 有效期（绝对日期+明确时区，逐字段 canonical ms）---
      const validity = new RegExp(
        `^(?:有效期|有效区间)?(?:从|自)(${DATE_VALUE_RE})(?:到|至)(${DATE_VALUE_RE})$`).exec(clause)
        ?? new RegExp(`^(?:有效期)?(?:截止到|到期日?是?|有效到)(${DATE_VALUE_RE})$`).exec(clause)
        ?? new RegExp(
          `^(?:把)?(.+?)(?:的)?(?:有效期|有效区间)?(?:从|自)(${DATE_VALUE_RE})(?:到|至)(${DATE_VALUE_RE})$`).exec(clause)
        ?? new RegExp(`^(?:把)?(.+?)(?:的)?(?:有效期)?(?:截止到|到期日?是?|有效到)(${DATE_VALUE_RE})$`).exec(clause);
      if (validity !== null && /(?:有效|截止|到期)/.test(clause)) {
        const parts = validity.slice(1).filter((v) => v !== undefined);
        const dates = parts.filter((v) => parseDateValue(v) !== null);
        const slotRaw = parts.find((v) => parseDateValue(v) === null);
        const cleaned = slotRaw !== undefined ? cleanSlot(slotRaw) : null;
        if (dates.length === 2) {
          const changes = [
            { field: 'validFromMs', value: parseDateValue(dates[0]) },
            { field: 'validToMs', value: parseDateValue(dates[1]) },
          ];
          if (cleaned === null && emitControlContinuation(changes)) {
            continue;
          }
          emit({
            action: 'set_control', slot: cleaned?.slot ?? null,
            scopeHint: cleaned?.scopeHint ?? null, changes,
          });
          continue;
        }
        if (dates.length === 1) {
          const changes = [{ field: 'validToMs', value: parseDateValue(dates[0]) }];
          if (cleaned === null && emitControlContinuation(changes)) {
            continue;
          }
          emit({
            action: 'set_control', slot: cleaned?.slot ?? null,
            scopeHint: cleaned?.scopeHint ?? null, changes,
          });
          continue;
        }
      }
      // --- 关键词集合（明确值集合，不只提字段名）---
      if ((m = /^(?:把)?关键词(?:改成|改为|设为|设置为|换成)(.+)$/.exec(clause)) !== null
        || (m = /^(?:把)?(.+?)(?:的)?关键词(?:改成|改为|设为|设置为|换成)(.+)$/.exec(clause)) !== null) {
        const hasSlot = m.length === 3;
        const cleaned = hasSlot ? cleanSlot(m[1]) : null;
        const valueRaw = hasSlot ? m[2] : m[1];
        const values = valueRaw.split(/[、,，\s]+/).map((v) => v.trim()).filter(Boolean);
        if (values.length > 0) {
          emit({
            action: 'set_control', slot: cleaned?.slot ?? null,
            scopeHint: cleaned?.scopeHint ?? null,
            changes: [{ field: 'keywords', value: values }],
          });
          continue;
        }
      }
      // --- 任务标题/目标（明确新值）---
      if ((m = /^(?:把)?(标题|目标)(?:改成|改为|设为|设置为|换成)(.+)$/.exec(clause)) !== null
        || (m = /^(?:把)?(.+?)(?:的)?(标题|目标)(?:改成|改为|设为|设置为|换成)(.+)$/.exec(clause)) !== null) {
        const hasSlot = m.length === 4;
        const cleaned = hasSlot ? cleanSlot(m[1]) : null;
        const field = (hasSlot ? m[2] : m[1]) === '标题' ? 'task_title' : 'task_goal';
        const value = (hasSlot ? m[3] : m[2]).trim();
        if (value.length > 0) {
          emit({
            action: 'task_field', slot: cleaned?.slot ?? null,
            scopeHint: cleaned?.scopeHint ?? null,
            changes: [{ field, value }],
          });
          continue;
        }
      }
      if ((m = /^改(标题|目标)$/.exec(clause)) !== null) {
        emit({
          action: 'task_field', slot: null,
          changes: [{ field: m[1] === '标题' ? 'task_title' : 'task_goal', value: null }],
        });
        continue;
      }
      // --- project_bind ---
      if ((m = /^(?:把)?(?:当前会话|本会话|这个会话)?绑定到\s*(.+)$/.exec(clause)) !== null
        || (m = /^绑定\s*(.+)$/.exec(clause)) !== null) {
        // 「绑定到项目甲」完整槽是项目甲；「绑定到项目 UMCM」
        // 中项目是类别词、槽是 UMCM。无空格时不剥类别词，
        // 避免完整槽被截短后与另一项目误绑。
        const rest = m[1].trim();
        const slotRaw = /^项目\s+/.test(rest) ? rest.replace(/^项目\s+/, '') : rest;
        const cleaned = cleanSlot(slotRaw);
        if (cleaned !== null) {
          emit({ action: 'bind', slot: cleaned.slot, scopeHint: null, changes: [] });
          continue;
        }
      }
      // --- release（controlId 完整 token 在对象槽）---
      if ((m = new RegExp(`^(?:${RELEASE_VERBS.join('|')})(?:控制|遗忘控制)?\\s*(.+)$`, 'i').exec(clause)) !== null
        && !clause.startsWith('恢复自动召回')) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({ action: 'release', slot: cleaned.slot, scopeHint: cleaned.scopeHint, changes: [] });
          continue;
        }
      }
      // --- forget ---
      if ((m = new RegExp(`^(?:${FORGET_VERBS.join('|')})\\s*(.+)$`, 'i').exec(clause)) !== null
        || (m = new RegExp(`^把(.+?)(?:${FORGET_VERBS.join('|')})$`, 'i').exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({ action: 'forget', slot: cleaned.slot, scopeHint: cleaned.scopeHint, changes: [] });
          continue;
        }
      }
      // --- task 状态转换 ---
      const TASK_STATE_WORDS = [
        ['done', /标记完成|完成/], ['cancelled', /标记取消|取消/],
        ['paused', /标记暂停|暂停/], ['active', /标记恢复|恢复|重新开始/],
      ];
      let taskMatched = false;
      if ((m = /^把(.+?)标记(完成|取消|暂停|恢复)$/.exec(clause)) !== null
        || (m = /^(.+?)标记(完成|取消|暂停|恢复)$/.exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        const state = { '完成': 'done', '取消': 'cancelled', '暂停': 'paused', '恢复': 'active' }[m[2]];
        if (cleaned !== null) {
          emit({
            action: 'task_state', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'state', value: state }],
          });
          taskMatched = true;
        }
      }
      if (taskMatched) continue;
      // --- 正文更正（目标槽 + 新值槽/陈述）---
      // 把X改成Y / 把X更正为Y / 把X置顶已处理；把X的正文更正为：
      // <完整陈述> 时值在冒号后子句（statementValue 补值）。
      if ((m = /^把(.+?)(?:更正|修正|修改|更新)(?:为|成|到)$/.exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: null }], valueText: null,
          });
          continue;
        }
      }
      if ((m = /^把(.+?)(?:更正|修正|修改|更新|改)(?:为|成|到)(.+)$/.exec(clause)) !== null
        || (m = /^把(.+?)(?:更正|修正|修改|更新)$/.exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: m[2]?.trim() ?? null }],
            valueText: m[2]?.trim() ?? null,
          });
          continue;
        }
      }
      // 更正X为Y / 更正X这条 / 更正X，置顶（后子句继承）
      // 更正X这条置顶（同子句复合：更正+置顶同槽）
      if ((m = new RegExp(`^(?:${REVISE_VERBS.join('|')})\\s*(.+?)(取消置顶|置顶)$`, 'i').exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: null }], valueText: null,
          });
          emit({
            action: 'set_control', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'pinned', value: m[2] === '置顶' }],
          });
          continue;
        }
      }
      if ((m = new RegExp(`^(?:${REVISE_VERBS.join('|')})\\s*(.+?)(?:为|成|到)(.+)$`, 'i').exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null && cleaned.slot.length >= 2) {
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: m[2].trim() }],
            valueText: m[2].trim(),
          });
          continue;
        }
      }
      if ((m = new RegExp(`^(?:${REVISE_VERBS.join('|')})\\s*(.+)$`, 'i').exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          // 「更正我每天六点起床」类：槽即旧陈述指代，无新值；
          // 只授权定位，不授权任意新正文（valueText=null）。
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: null }], valueText: null,
          });
          continue;
        }
      }
      // 我的X更正为Y（无把结构）
      if ((m = /^(.+?)(?:更正|修正|修改|更新)(?:为|成|到)(.+)$/.exec(clause)) !== null) {
        const cleaned = cleanSlot(m[1]);
        if (cleaned !== null) {
          emit({
            action: 'content_revise', slot: cleaned.slot, scopeHint: cleaned.scopeHint,
            changes: [{ field: 'text', value: m[2].trim() }],
            valueText: m[2].trim(),
          });
          continue;
        }
      }
      // 改成Y / 改为Y（同指续句新值）
      if ((m = /^(?:改成|改为|换成)(.+)$/.exec(clause)) !== null) {
        emit({
          action: 'content_revise', slot: null,
          changes: [{ field: 'text', value: m[1].trim() }],
          valueText: m[1].trim(),
        });
        continue;
      }
      // 冒号后陈述子句：上一 grant 为 content_revise 且无新值时，
      // 本子句整体为新值陈述（更正X这条：我搬到杭州了）。
      // split 已去掉冒号分隔的独立子句以「：」标记丢失，故以
      // 句法位置判定：本句已有 content_revise grant 且本子句
      // 不是新命令时，补 valueText。
      const prev = grants.filter((g) => g.sentenceIndex === sentenceIndex).at(-1);
      if (prev !== undefined && prev.action === 'content_revise'
        && clause.length >= 2 && !negated && !clauseRemember
        && (prev.valueText === null || prev.valueText === undefined
          || prev.statementValue === true)) {
        prev.valueText = prev.statementValue === true
          ? `${prev.valueText}，${clause}` : clause;
        prev.statementValue = true;
        prev.changes = [{ field: 'text', value: prev.valueText }];
        continue;
      }
      // HF21-01 记住新事实：仅 remember 作用域内的非控制子句
      // 产出 remember_fact（不授权 pin/覆盖）；控制句剩余片段、
      // 目标名/值、控制后的普通续句一律不产出。
      emitFact(clause);
    }
  });
  return grants;
}

/** 初步意图门：只能 no_intent / needs_target_resolution。 */
export function preliminaryIntent({ config, turnHuman, operation = 'memory', degraded = false }) {
  if (degraded === true) return { status: 'no_intent', reason: 'degraded_session_identity' };
  const isBind = operation === 'project_bind';
  if (!isBind && config.writePolicy !== 'human_turn') {
    return { status: 'no_intent', reason: 'write_policy_deny' };
  }
  const phrases = isBind ? config.projectBindAuthorizationPhrases : config.writeAuthorizationPhrases;
  if (!Array.isArray(phrases) || phrases.length === 0) {
    return { status: 'no_intent', reason: isBind ? 'bind_policy_deny' : 'write_policy_deny' };
  }
  if (turnHuman === null || turnHuman === undefined || turnHuman.live !== true) {
    return { status: 'no_intent', reason: 'no_live_human_turn' };
  }
  if (turnHuman.ended === true) return { status: 'no_intent', reason: 'turn_ended' };
  const hit = phrases.some((p) => phraseAuthorizes(turnHuman.text, p))
    || phrases.some((p) => analyzePhraseOccurrences(turnHuman.text, p).some((o) => o.clean));
  if (!hit) return { status: 'no_intent', reason: 'no_authorization_phrase' };
  return { status: 'needs_target_resolution', reason: 'phrase_intent_only' };
}

/**
 * HF20 S1 正文授权（施工单 §2.1）：期望状态与校验参数单向依赖。
 * 删除 HF19 B3 spanReplacementAuthorized（由模型拟写值出现位置
 * 倒推被替换旧 span，无法证明该 span 是真人授权字段，S1a 实际
 * 误改工作地点落库）、desiredTextSatisfied 的逆向共现推断
 * （新值在另一字段出现冒充目标达成，S1b 假 noChange），以及
 * B2「旧正文只有一个同单位标量」自动分支（唯一同单位标量本身
 * 不能证明字段归属；现有结构/合同无独立可信类型化值槽，模型
 * claim objectKey/entityKey 或自称时间槽均不是权限依据，故关闭
 * 该分支，不新增实体词典/schema/字段系统）。
 *
 * 唯一入口 resolveExpectedText(grant, verifiedTarget)：输入只有
 * 真人事件解析出的 grant 与已核验目标快照，不得输入拟写正文或
 * 模型选出的值槽。来源仅三类且须唯一（同一最终陈述的无损规范
 * 形式除外；完整正文与旧→新等多个约束冲突时不任选一条放行）：
 *   1. 真人明确给出完整最终正文（冒号陈述或带主体完整陈述）；
 *   2. 真人明确授权旧值→新值，且旧值在已绑定目标正文中唯一、
 *      无歧义定位（重复/重叠出现、跨目标或不可定位均不放行），
 *      生成只替换该槽、其余文字全部保持的 expectedText；
 *   3. 可信类型化字段：无独立可信槽，不成立（见上 B2 关闭）。
 * 无法证明时返回 unproven，调用方以既有 value_not_authorized /
 * intent_not_satisfied 拒绝（committed=false），引导用户一次
 * 确认具体对象及完整最终正文/明确旧→新值；不以更多禁词、长度
 * 或模糊语义猜测。写入校验与 noChange 共用同一 expected：
 * 拟写正文、当前正文分别与 expected 作完整等价比较（仅首尾
 * 空白/空白折叠、引号定界、句尾标点、同主体前缀转换等无损
 * 规范；不删否定/时态/条件/限定/事实主体），不设第二套
 * 「看起来已经完成」匹配。显式旧→新旧值已不可定位时不得从
 * 新值存在推断已达成。
 */
function cleanValue(v) {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  const pairs = [['“', '”'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]];
  for (const [open, close] of pairs) {
    if (s.length >= 2 && s.startsWith(open) && s.endsWith(close)) {
      s = s.slice(open.length, s.length - close.length).trim();
      break;
    }
  }
  return s.length > 0 ? s : null;
}
function grantValueText(grant) {
  return cleanValue(grant?.valueText
    ?? grant?.changes?.find((c) => c.field === 'text')?.value);
}
/** 重叠出现也计数：旧值定位须唯一无歧义（aa 在 aaa 中为两次）。 */
function occurrences(haystack, needle) {
  if (needle.length === 0) return 0;
  let n = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) return n;
    n += 1;
    from = idx + 1;
  }
}
const stripSentenceEnd = (v) => v.replace(/[。！？.!?]+$/, '');
/**
 * 完整正文等价（保留 HF19 主体/完整等价规范）：仅空白折叠、
 * 句尾标点与同主体前缀转换（我↔用户、我的↔用户的）为无损
 * 规范；其余每字须一致，否定/限定/额外事实均不等价。
 */
function equivalentFullText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = stripSentenceEnd(normText(a));
  const y = stripSentenceEnd(normText(b));
  if (x.length === 0 || y.length === 0) return false;
  return x === y || subjectConverted(x) === y || subjectConverted(y) === x;
}
/**
 * 共享期望正文解析（单向）：grant + 已核验目标快照 ->
 * {status:'proven', text, basis} | {status:'unproven', reason}。
 * 不接受拟写正文/模型值槽输入，模型参数不能生成授权依据。
 */
export function resolveExpectedText(grant, verifiedTarget) {
  const value = grantValueText(grant);
  if (value === null) return { status: 'unproven', reason: 'no_desired_value' };
  const candidates = [];
  // HF26 S2 语义旧→新：已核验正文整句语义解析与真人谓词槽/
  // 旧值逐项相等时，只替换被授权的时钟（真人明说不同时段词
  // 时替换整个时段+时钟跨度），主体/常态限定/谓词/其余文字
  // 全部保留；同值改成期望即当前正文（真 noChange，不借表面
  // 形式差异制造 revision）。模型拟写不参与生成。
  if (grant?.semanticCorrection && typeof verifiedTarget?.text === 'string') {
    const sem = grant.semanticCorrection;
    const oldText = normText(verifiedTarget.text);
    const parsed = parseSemanticTimeStatement(oldText);
    if (parsed !== null && parsed.predicate === sem.predicate
      && parsed.minutes === sem.oldMinutes) {
      let text;
      if (sem.newMinutes === sem.oldMinutes) {
        text = oldText;
      } else if (sem.newPeriodExplicit && sem.newPeriod !== parsed.period) {
        text = oldText.slice(0, parsed.timeStart) + normText(value)
          + oldText.slice(parsed.timeEnd);
      } else {
        text = oldText.slice(0, parsed.clockStart) + sem.newClockSurface
          + oldText.slice(parsed.clockEnd);
      }
      candidates.push({ text, basis: 'semantic_old_to_new' });
    }
  }
  const isFullStatement = grant.statementValue === true
    || /^(?:用户|我的|用户的|我|他|她|它|他们|她们|室友|朋友|家人|同事)/.test(value);
  if (isFullStatement && !grant?.semanticCorrection) {
    candidates.push({ text: normText(value), basis: 'human_full_text' });
  }
  const oldValue = cleanValue(grant?.oldValue);
  const semanticNoChange = candidates.some((c) => c.basis === 'semantic_old_to_new')
    && grant?.semanticCorrection?.newMinutes === grant?.semanticCorrection?.oldMinutes;
  if (oldValue !== null && !semanticNoChange) {
    const oldText = typeof verifiedTarget?.text === 'string'
      ? normText(verifiedTarget.text) : '';
    if (oldText.length === 0) {
      if (candidates.length === 0) {
        return { status: 'unproven', reason: 'target_text_unavailable' };
      }
    } else {
      const oldNorm = normText(oldValue);
      const found = occurrences(oldText, oldNorm);
      if (found !== 1) {
        // 语义候选已成立时，旧表面形式差异（如早晨/早上）不
        // 否决已证明期望；无其他候选时保持原 unproven 理由。
        if (candidates.length === 0) {
          return {
            status: 'unproven',
            reason: found === 0
              ? 'explicit_old_value_not_found' : 'explicit_old_value_ambiguous',
          };
        }
      } else {
        candidates.push({
          text: oldText.replace(oldNorm, normText(value)),
          basis: 'explicit_old_to_new',
        });
      }
    }
  }
  if (candidates.length === 0) {
    return { status: 'unproven', reason: 'value_slot_unproven' };
  }
  const [first, ...rest] = candidates;
  if (rest.some((c) => !equivalentFullText(first.text, c.text))) {
    return { status: 'unproven', reason: 'conflicting_constraints' };
  }
  return {
    status: 'proven',
    text: first.text,
    basis: candidates.map((c) => c.basis).join('+'),
  };
}
/** 兼容既有拒绝载荷：仅 proven 时给出唯一 expectedText。 */
export function expectedTextsForGrant(grant, target) {
  const expected = resolveExpectedText(grant, target);
  return expected.status === 'proven' ? [expected.text] : [];
}
export function textValueAuthorized(grant, newText, target) {
  if (typeof newText !== 'string' || normText(newText).length === 0) return false;
  const expected = resolveExpectedText(grant, target);
  return expected.status === 'proven'
    && equivalentFullText(expected.text, newText);
}
/** desired 正文是否已确切达成（noChange 判定）：复用同一 expected。 */
function desiredTextSatisfied(grant, target) {
  if (typeof target?.text !== 'string') return false;
  const expected = resolveExpectedText(grant, target);
  return expected.status === 'proven'
    && equivalentFullText(expected.text, target.text);
}
function changeCoveredByGrant(grant, change, target) {
  if (change.field === 'text') {
    return grant.action === 'content_revise'
      && textValueAuthorized(grant, change.value, target);
  }
  const g = grant.changes?.find((c) => c.field === change.field);
  if (g === undefined) return false;
  if (change.field === 'keywords') {
    if (!Array.isArray(change.value) || !Array.isArray(g.value)) return false;
    const a = [...change.value].sort();
    const b = [...g.value].sort();
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return g.value === change.value;
}
/**
 * HF21-01 新建事实单向证明：拟新建正文只能由真人 remember_fact
 * 授权陈述证明，拟写值只用于比对、不能反推授权。支持完整陈述、
 * 同主体「我/用户」确定性转换、既有无损规范（空白折叠/句尾
 * 标点/引号定界），以及同一授权 group 内连续事实子句的完整
 * 子句或连续子句组合（整句记录或有依据地分别记录）。不允许
 * 字符串任意位置包含、subjectKey/kind/keywords/claim 派生字段
 * 证明授权，不删否定/条件/主体/时间限定。返回真正使用的
 * fact grants；无法证明返回 null。
 */
function factStatementEquals(authorized, requested) {
  const a = cleanValue(authorized);
  const b = cleanValue(requested);
  if (a === null || b === null) return false;
  return equivalentFullText(a, b) || strictTextEquals(a, b);
}
export function proveNewFactFromAuthorizedStatement(eligible, requestedText) {
  if (!Array.isArray(eligible) || typeof requestedText !== 'string'
    || normText(requestedText).length === 0) return null;
  // 按 factGroup 分组（旧 grant 无 group 时每条独立成组，不跨
  // 授权拼接）；组内保持真人子句顺序。
  const groups = new Map();
  eligible.forEach((g, i) => {
    const key = g.factGroup ?? `solo:${i}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  });
  for (const group of groups.values()) {
    // 同一授权 group 内明说「我叫X/我是X」时，X 是已证明的
    // 同主体姓名，拟写正文以 X 作主体与「我/用户」等价；姓名
    // 不在授权陈述内时不做主体替换推断。
    const selfNames = group.map((g) => /^(?:我叫|我是|我的名字是)([^，。；;、\s]{2,16})$/
      .exec(normText(g.slot))?.[1]).filter(Boolean);
    for (let from = 0; from < group.length; from += 1) {
      for (let to = from + 1; to <= group.length; to += 1) {
        const slice = group.slice(from, to);
        const statement = slice.map((g) => g.slot).join('，');
        if (factStatementEquals(statement, requestedText)) return slice;
        for (const name of selfNames) {
          const requested = stripSentenceEnd(normText(requestedText));
          if (requested.startsWith(name)
            && factStatementEquals(statement, `我${requested.slice(name.length)}`)) {
            return slice;
          }
          const named = statement.replace(/^(?:我的|用户的)/, `${name}的`)
            .replace(/^(?:我|用户)/, name);
          if (named !== statement && factStatementEquals(named, requestedText)) {
            return slice;
          }
        }
      }
    }
  }
  return null;
}
const KNOWN_CHANGE_FIELDS = new Set([
  'text', 'pinned', 'autoRecall', 'validFromMs', 'validToMs', 'keywords',
  'kind', 'claim', 'state', 'task_title', 'task_goal',
  'progress_confirmed', 'progress_remaining', 'progress_uncertain',
  'pending_next', 'pending_blocking',
]);
const PROGRESS_FIELDS = [
  'progress_confirmed', 'progress_remaining', 'progress_uncertain',
  'pending_next', 'pending_blocking',
];
function grantDesiredChanges(grant) {
  if (grant.action === 'content_revise') {
    return grantValueText(grant) !== null
      ? [{ field: 'text', value: grantValueText(grant) }] : [];
  }
  return (grant.changes ?? []).filter((c) => c.value !== null && c.value !== undefined);
}
function desiredSatisfied(grant, target) {
  const desired = grantDesiredChanges(grant);
  if (desired.length === 0) return false;
  return desired.every((c) => {
    switch (c.field) {
      case 'text': return desiredTextSatisfied(grant, target);
      case 'pinned': return target.pinned === c.value;
      case 'autoRecall': return target.autoRecall === c.value;
      case 'validFromMs': return target.validFromMs === c.value;
      case 'validToMs': return target.validToMs === c.value;
      case 'keywords': return Array.isArray(target.keywords)
        && [...target.keywords].sort().join('\0') === [...c.value].sort().join('\0');
      case 'state': return target.state === c.value;
      case 'task_title': return target.title === c.value;
      case 'task_goal': return target.goal === c.value;
      default: return false;
    }
  });
}

/**
 * grant 与实际请求终判（纯函数）。target 为已核验真实目标，
 * actualPatch 为以 Core 前态计算的实际变化，requestedPatch
 * 为模型申请的完整字段（actualPatch 为空也要核验希望值，
 * §3.3）；bindingProofs 以 proofKeyForGrant 为键，proof 须
 * 与实际 target 的 id/scope/scopeId/revision/authority/
 * subjectKey/epoch/instance 全一致。依赖集合唯一性的 grant
 * （proof.bindingMode）汇总为单一 bindingCondition 供调用方
 * 升级 targetAuthorization v2；多个不同条件全拒不部分写。
 */
export function matchGrantToRequest({
  grants, action, target, actualPatch = [], requestedPatch = null,
  bindingProofs = null, requireBindingProof = false,
}) {
  const changes = actualPatch.filter((c) => c.derived !== true);
  const requested = Array.isArray(requestedPatch)
    ? requestedPatch.filter((c) => c.derived !== true) : null;
  const unknown = [...changes, ...(requested ?? [])]
    .find((c) => !KNOWN_CHANGE_FIELDS.has(c.field));
  if (unknown !== undefined) {
    return { authorized: false, reason: 'field_not_authorized', field: unknown.field };
  }
  const positive = grants.filter((g) => !g.negated);
  const negated = grants.filter((g) => g.negated);
  const kindOf = (g) => slotMatchesTarget(g.slot, target, g);
  const scopeOk = (g) => g.scopeHint === null || g.scopeHint === undefined
    || target.scope === undefined || g.scopeHint === target.scope;
  const proofOf = (g) => bindingProofs?.[proofKeyForGrant(g)];
  const proofOk = (g) => {
    const kind = kindOf(g);
    if (kind === null || !scopeOk(g)) return false;
    if (!requireBindingProof) return true;
    const proof = proofOf(g);
    if (proof === undefined || proof.status !== 'unique') return false;
    if (proof.slot !== undefined && proof.slot !== g.slot) return false;
    if (proof.scopeHint !== undefined
      && (proof.scopeHint ?? null) !== (g.scopeHint ?? null)) return false;
    if (String(proof.targetId) !== String(target.id)) return false;
    if (kind === 'id') return proof.matchKind === 'id';
    // HF26 S2：semantic proof 须与语义 kind 同类；明说名词槽的
    // semantic grant 在旧 Core 无语义能力时可凭 exact proof
    // 回退（resolveSlotProofs 只在能力缺失时生成 exact proof，
    // 语义并集 ambiguous/not_found 不回退）。派生槽无此回退。
    const exactKinds = ['exact_subject', 'exact_text'];
    const kindOk = proof.matchKind === kind
      || (exactKinds.includes(kind) && exactKinds.includes(proof.matchKind))
      || (kind === 'semantic_time' && exactKinds.includes(proof.matchKind)
        && g.semanticCorrection?.explicitSlot === true);
    if (!kindOk) return false;
    const pairs = [
      [proof.scope, target.scope], [proof.scopeId, target.scopeId],
      [proof.revision, target.revision], [proof.authority, target.authority],
      [proof.subjectKey, target.subjectKey],
      [proof.restoreEpoch, target.epoch], [proof.instanceId, target.instanceId],
      // HF21-03 task/project proof 前态（任务 state/项目 status）。
      [proof.targetStatus, target.state ?? target.status],
    ];
    return pairs.every(([a, b]) => a === undefined || a === null
      || b === undefined || b === null || String(a) === String(b));
  };
  const boundGrants = positive.filter((g) => proofOk(g));
  const negatedBound = negated.filter((g) => kindOf(g) !== null && scopeOk(g));
  const deny = (reason, extra = {}) => ({ authorized: false, reason, ...extra });
  const proofDeny = (relevant) => {
    const local = relevant.filter((g) => kindOf(g) !== null && scopeOk(g));
    if (local.length === 0) return deny('target_not_bound');
    const proofs = local.map((g) => proofOf(g)).filter((p) => p !== undefined);
    if (proofs.some((p) => p.status === 'ambiguous')) return deny('target_ambiguous');
    const unavailable = proofs.find((p) => p.status === 'unavailable'
      || p.status === 'not_found');
    if (unavailable !== undefined || !requireBindingProof) {
      return deny('target_verification_unavailable',
        { reasonDetail: unavailable?.reason
          ?? (unavailable?.status === 'not_found' ? 'strict_not_found' : 'proof_missing') });
    }
    // strict unique 但与实际目标字段不一致：模型目标不是真人目标。
    return deny('target_not_bound');
  };
  const finish = (usedGrants, extra = {}) => {
    const conditions = new Map();
    for (const g of usedGrants) {
      const proof = proofOf(g);
      if (proof?.bindingMode) {
        // HF26 S2：语义 proof 携完整类型化 bindingCondition
        // （含 semantic 谓词/旧值/同 key），原样汇总供 Core
        // 事务同集复查；exact proof 保持原三字段 wire 形式。
        const condition = proof.bindingCondition !== undefined
          && proof.bindingCondition !== null
          ? proof.bindingCondition
          : {
            mode: proof.bindingMode,
            slot: proof.bindingSlot ?? g.slot,
            scopeHint: g.scopeHint ?? null,
          };
        conditions.set(JSON.stringify(condition), condition);
      }
    }
    if (conditions.size > 1) {
      return deny('target_verification_unavailable',
        { reasonDetail: 'binding_condition_conflict' });
    }
    return {
      authorized: true, reason: 'human_turn_grant_matched',
      grants: usedGrants,
      bindingCondition: conditions.size === 1 ? [...conditions.values()][0] : null,
      // HF21-03：真正用到的集合 proof（task/project 名称/精确 ID
      // 绑定），调用方据此构造内部 wire bindingCondition 并在
      // 发送前复核 targetId/revision/前态，不从模型参数拼造。
      bindingProof: usedGrants.map((g) => proofOf(g))
        .find((p) => p?.bindingMode) ?? null,
      ...extra,
    };
  };

  if (action === 'forget' || action === 'release' || action === 'bind') {
    if (changes.length > 0) return deny('field_not_authorized', { field: changes[0].field });
    if (requested !== null && requested.length > 0) {
      return deny('field_not_authorized', { field: requested[0].field });
    }
    if (negatedBound.some((g) => g.action === action)) return deny('action_not_authorized');
    const used = boundGrants.filter((g) => g.action === action);
    if (used.length > 0) return finish(used);
    const relevant = positive.filter((g) => g.action === action);
    if (relevant.length === 0) return deny('action_not_authorized');
    return proofDeny(relevant);
  }
  if (action === 'create') {
    // HF21-01：create 只认真正 remember_fact 且拟新建正文可由
    // 授权陈述单向证明；content_revise/set_control 不再作 fact
    // 准入（更正/置顶授权不能借 create 新增无关事实）。kind/
    // keywords/claim 是派生字段，不证明授权；额外 pinned/
    // autoRecall/有效期须同目标 grant——同指续句绑定同一
    // factGroup 的 set_control，或槽即已证明事实陈述本身；
    // 具名既有对象的控制 grant 不授权新对象（可先建后以该
    // grant 对新记录 revise）。finish 只返回真正使用的 grants。
    const eligible = positive.filter(
      (g) => g.action === 'remember_fact' && scopeOk(g));
    if (eligible.length === 0) return deny('action_not_authorized');
    const textChange = changes.find((c) => c.field === 'text')
      ?? requested?.find((c) => c.field === 'text');
    const authorizedStatement = eligible.map((g) => g.slot).join('，');
    if (textChange === undefined || typeof textChange.value !== 'string'
      || normText(textChange.value).length === 0) {
      return deny('value_not_authorized', {
        field: 'text', desiredValue: authorizedStatement,
      });
    }
    const factGrants = proveNewFactFromAuthorizedStatement(
      eligible, textChange.value);
    if (factGrants === null) {
      return deny('value_not_authorized', {
        field: 'text', desiredValue: authorizedStatement,
      });
    }
    const factGroups = new Set(factGrants.map((g) => g.factGroup));
    const used = [...factGrants];
    for (const change of [...changes, ...(requested ?? [])]) {
      if (['text', 'kind', 'keywords', 'claim'].includes(change.field)) continue;
      if (used.some((g) => changeCoveredByGrant(g, change, target)
        && g.action === 'set_control')) continue;
      const covering = positive.filter((g) => g.action === 'set_control'
        && scopeOk(g)
        && ((g.inheritFact === true && factGroups.has(g.factGroup))
          || strictTextEquals(g.slot, textChange.value))
        && changeCoveredByGrant(g, change, target));
      if (covering.length === 0) {
        return deny('field_not_authorized', { field: change.field });
      }
      used.push(...covering);
    }
    return finish([...new Set(used)]);
  }
  // revise / task_update
  const relevantActions = action === 'task_update'
    ? ['task_state', 'task_field']
    : ['content_revise', 'set_control'];
  const relevant = positive.filter((g) => relevantActions.includes(g.action));
  if (negatedBound.some((g) => relevantActions.includes(g.action)
    && [...changes, ...(requested ?? [])].some((c) => (g.changes ?? [])
      .some((gc) => gc.field === c.field)
      || (g.action === 'content_revise' && c.field === 'text')))) {
    return deny('action_not_authorized');
  }
  const coveringGrants = (change) => {
    if (change.field === 'text'
      && typeof target.text === 'string'
      && normText(change.value) === normText(target.text)) {
      // 申请正文即当前正文：仅当 desired 已确切达成才覆盖
      // （真 noChange）；未达成由 intent_not_satisfied 拒绝。
      return boundGrants.filter((g) => g.action === 'content_revise'
        && desiredTextSatisfied(g, target));
    }
    if (change.field === 'kind' || change.field === 'claim') {
      // 正文授权不附带任意 kind/claim 派生：kind 变化一律拒绝；
      // claim 仅受限派生——正文变化已授权、旧 claim 已声明且
      // entity/aspect/qualifier/stance/temporal 逐项不变、仅
      // objectKey 随新正文更新、relation 若有须绑定本目标精确
      // revision。任意 claim 新增/改主体/改立场拒绝（留原值或
      // 走自然 manage 证据合同）。与当前值相同可随申请出现。
      const same = change.field === 'kind'
        ? target.kind !== undefined && change.value === target.kind
        : JSON.stringify(change.value ?? null)
          === JSON.stringify(target.factClaim?.claim ?? target.claim ?? null);
      if (same && !changes.some((c) => c.field === change.field)) {
        return boundGrants.filter((g) => relevantActions.includes(g.action));
      }
      if (change.field !== 'claim') return [];
      const prev = target.factClaim?.state === 'declared'
        ? target.factClaim.claim : null;
      const next = change.value;
      const textChange = changes.find((c) => c.field === 'text');
      if (prev === null || next === null || typeof next !== 'object'
        || textChange === undefined) return [];
      const stable = ['entityKey', 'aspectKey', 'qualifierKey', 'stance', 'temporal']
        .every((k) => (next[k] ?? null) === (prev[k] ?? null));
      const relationOk = next.relation === undefined || next.relation === null
        || (['correction', 'change'].includes(next.relation)
          && String(next.relatedMemoryId) === String(target.id)
          && next.relatedRevision === target.revision);
      if (!stable || !relationOk) return [];
      return boundGrants.filter((g) => g.action === 'content_revise'
        && textValueAuthorized(g, textChange.value, target));
    }
    if (PROGRESS_FIELDS.includes(change.field)) {
      const values = Array.isArray(change.value) ? change.value : [change.value];
      return boundGrants.filter((g) => values.every(
        (v) => typeof v === 'string' && g.clause.includes(v)));
    }
    return boundGrants.filter((g) => relevantActions.includes(g.action)
      && changeCoveredByGrant(g, change, target));
  };
  const coverageDeny = (change) => {
    if (relevant.length === 0) return deny('action_not_authorized', { field: change.field });
    const local = relevant.filter((g) => kindOf(g) !== null && scopeOk(g));
    if (local.length === 0) return deny('target_not_bound', { field: change.field });
    if (local.some((g) => !proofOk(g))
      && !local.some((g) => proofOk(g))) {
      return { ...proofDeny(local), field: change.field };
    }
    if (change.field === 'text') {
      const grant = local.find((g) => g.action === 'content_revise');
      return deny('value_not_authorized', {
        field: 'text',
        desiredValue: grant !== undefined
          ? (expectedTextsForGrant(grant, target)[0] ?? grantValueText(grant)) : null,
        expectedTexts: grant !== undefined ? expectedTextsForGrant(grant, target) : [],
      });
    }
    return deny('field_not_authorized', { field: change.field });
  };

  if (changes.length === 0) {
    // §3.3：actualPatch 空也要核验希望值与申请字段。真人
    // desired 已确切达成且无额外未授权申请字段才真 noChange；
    // 未达成 intent_not_satisfied（模型纠正提交值，不让用户
    // 重述），不借任意 bound grant 冒充成功。
    const used = [];
    if (requested !== null) {
      for (const req of requested) {
        const covering = coveringGrants(req);
        if (covering.length === 0) {
          // 申请字段正是真人 desired 字段但值未达成（旧值保留/
          // 省略变化）：intent_not_satisfied，模型纠正提交值。
          const grant = relevant.find((g) => kindOf(g) !== null
            && grantDesiredChanges(g).some((c) => c.field === req.field));
          if (grant !== undefined) {
            return deny('intent_not_satisfied', {
              field: req.field,
              desiredValue: grant.action === 'content_revise'
                ? (expectedTextsForGrant(grant, target)[0] ?? grantValueText(grant))
                : grantDesiredChanges(grant)
                  .find((c) => c.field === req.field)?.value ?? null,
              ...(req.field === 'text'
                ? { expectedTexts: expectedTextsForGrant(grant, target) } : {}),
            });
          }
          return deny('field_not_authorized', { field: req.field });
        }
        used.push(...covering);
      }
    }
    const boundDesired = boundGrants.filter((g) => relevantActions.includes(g.action)
      && grantDesiredChanges(g).length > 0);
    if (boundDesired.length > 0
      && boundDesired.every((g) => desiredSatisfied(g, target))) {
      return finish(used.length > 0 ? used : boundDesired,
        { reason: 'human_turn_grant_matched_no_change', noChange: true });
    }
    const anyDesired = relevant.filter((g) => grantDesiredChanges(g).length > 0);
    if (anyDesired.length > 0) {
      const local = anyDesired.filter((g) => kindOf(g) !== null && scopeOk(g));
      if (local.length > 0 && local.some((g) => !proofOk(g))
        && !local.some((g) => proofOk(g))) return proofDeny(local);
      const grant = anyDesired[0];
      return deny('intent_not_satisfied', {
        field: grantDesiredChanges(grant)[0]?.field ?? null,
        desiredValue: grant.action === 'content_revise'
          ? (expectedTextsForGrant(grant, target)[0] ?? grantValueText(grant))
          : grantDesiredChanges(grant)[0]?.value ?? null,
      });
    }
    if (relevant.length === 0) return deny('action_not_authorized');
    return proofDeny(relevant);
  }

  // HF20 S1 §2.1.1/§2.2：同一已绑定目标的全部正文 desired
  // 约束须由同一 expected 满足；多条 grant 冲突、任一条无法
  // 证明、或正文 desired 未随本次申请达成时整次不写，不任选
  // 一条 covering grant 放行（置顶等其他字段同理不借道）。
  const proposedText = changes.find((c) => c.field === 'text')?.value
    ?? requested?.find((c) => c.field === 'text')?.value;
  for (const g of boundGrants) {
    if (g.action !== 'content_revise' || grantValueText(g) === null) continue;
    const expected = resolveExpectedText(g, target);
    const reference = proposedText ?? target.text;
    if (expected.status !== 'proven'
      || !equivalentFullText(expected.text, reference)) {
      const unchanged = proposedText === undefined
        || (typeof target.text === 'string'
          && normText(proposedText) === normText(target.text));
      return deny(unchanged ? 'intent_not_satisfied' : 'value_not_authorized', {
        field: 'text',
        desiredValue: expected.status === 'proven' ? expected.text : grantValueText(g),
        expectedTexts: expected.status === 'proven' ? [expected.text] : [],
      });
    }
  }
  const used = [];
  for (const change of changes) {
    const covering = coveringGrants(change);
    if (covering.length === 0) return coverageDeny(change);
    used.push(...covering);
  }
  if (requested !== null) {
    // 申请字段全集核对：额外未授权字段（即使与当前值相同）
    // 全拒不部分写；正文申请须为授权 expectedText。
    for (const req of requested) {
      if (changes.some((c) => c.field === req.field)) continue;
      const covering = coveringGrants(req);
      if (covering.length === 0) {
        return req.field === 'text'
          ? deny('intent_not_satisfied', { field: 'text' })
          : deny('field_not_authorized', { field: req.field });
      }
      used.push(...covering);
    }
  }
  return finish(used);
}

/**
 * HF14-02/HF15-02 高风险写共同身份门禁（纯函数）：先判全局持久
 * 身份（stateUnavailable / identityReady=false 一律拒绝），再判
 * 会话身份与同步状态；正常首次根不误杀首轮。
 */
export function decideIdentityGate({
  degraded = false, conversationId = null, known = true,
  needsReconcile = false, syncInvalid = false,
  stateUnavailable = false, identityReady = undefined,
} = {}) {
  if (stateUnavailable === true || identityReady === false) {
    return { allowed: false, reason: 'state_identity_unavailable' };
  }
  if (degraded === true || conversationId === null || conversationId === undefined || conversationId === '') {
    return { allowed: false, reason: 'degraded_session_identity' };
  }
  if (known === true && (needsReconcile === true || syncInvalid === true)) {
    return { allowed: false, reason: 'session_sync_invalid_resync_required' };
  }
  return { allowed: true, reason: 'trusted_session_identity' };
}

/**
 * HF14-01 新 Adapter 旧 Core 保守关闭判定：仅当 capabilities
 * 明确宣告 scopedGovernanceV1=true 且 reason='ready' 才视为新
 * Core 已统一治理 scope；缺字段/不一致一律不 ready。
 */
export function scopedGovernanceReady(caps) {
  return caps !== null && typeof caps === 'object'
    && caps.scopedGovernanceV1 === true
    && caps.scopedGovernanceReasonV1 === 'ready';
}

/**
 * 写操作授权判定（HF18 统一管线终判，签名兼容旧调用）。
 * target.fieldChanges 为旧格式实际变化清单；新调用方传
 * target.actualPatch（以 Core 前态计算）+ bindingProofs。
 * 普通 create（无额外 control）走 remember_fact grant；
 * 未声明 action 的旧调用只作初步意图（phrase），不作高风险
 * 通行证——高风险动作必须传 action+target 终判。
 */
export function decideWrite({
  config, turnHuman, operation = 'memory', degraded = false,
  action = null, target = null,
}) {
  const base = { action: action ?? null, targetId: target?.id ?? null };
  const prelim = preliminaryIntent({ config, turnHuman, operation, degraded });
  if (prelim.status === 'no_intent') {
    return { authorized: false, reason: prelim.reason, ...base, highRisk: action !== null && action !== 'create' };
  }
  const phrases = operation === 'project_bind'
    ? config.projectBindAuthorizationPhrases : config.writeAuthorizationPhrases;
  if (action === null || action === undefined) {
    return {
      authorized: true,
      reason: operation === 'project_bind' ? 'human_turn_bind_phrase' : 'human_turn_phrase',
      ...base, highRisk: false,
    };
  }
  const grants = parseHumanControlIntent(turnHuman.text, phrases);
  const actualPatch = Array.isArray(target?.actualPatch)
    ? target.actualPatch
    : (Array.isArray(target?.fieldChanges) ? target.fieldChanges : [])
      .map((c) => (typeof c === 'string'
        ? { field: c.split(':')[0], value: c.endsWith(':true') ? true : c.endsWith(':false') ? false : undefined }
        : c));
  // task_update 旧调用以 desiredState 表达状态变化。
  const patch = [...actualPatch];
  if (action === 'task_update' && typeof target?.desiredState === 'string'
    && !patch.some((c) => c.field === 'state')) {
    patch.push({ field: 'state', value: target.desiredState });
  }
  const highRisk = action !== 'create' || patch.some(
    (c) => !['text', 'kind', 'keywords', 'claim'].includes(c.field));
  const result = matchGrantToRequest({
    grants, action,
    target: target ?? {},
    actualPatch: patch,
    bindingProofs: target?.bindingProofs ?? null,
    requestedPatch: target?.requestedPatch ?? null,
    requireBindingProof: target?.requireBindingProof === true,
  });
  return { ...result, ...base, highRisk };
}

/**
 * 显式原件查询（explicitUserHistoryRequest）判定。
 * degraded 会话身份同样不得用于授权显式原件读取。
 *
 * @param {object} opts
 * @returns {{explicit:boolean, reason:string}}
 */
export function decideHistoryOriginal({ config, turnHuman, degraded = false }) {
  if (degraded === true) {
    return { explicit: false, reason: 'degraded_session_identity' };
  }
  if (config.historyOriginalPolicy !== 'human_turn') {
    return { explicit: false, reason: 'history_original_policy_deny' };
  }
  if (turnHuman === null || turnHuman.live !== true) {
    return { explicit: false, reason: 'no_live_human_turn' };
  }
  if (turnHuman.ended === true) {
    return { explicit: false, reason: 'turn_ended' };
  }
  const hit = config.writeAuthorizationPhrases.find((p) => phraseAuthorizes(turnHuman.text, p));
  if (hit === undefined) return { explicit: false, reason: 'no_authorization_phrase' };
  // H03：真人短语只表达「用途」；没有 Core 签发的授权凭证时不得提权。
  if (typeof config.explicitGrantId !== 'string' || config.explicitGrantId.length === 0) {
    return { explicit: false, reason: 'no_explicit_read_grant' };
  }
  return { explicit: true, reason: 'human_turn_phrase', grantId: config.explicitGrantId };
}

/**
 * 解析一次工具调用所属的会话与轮次。
 * 优先使用宿主执行上下文里的 agent.session（公开 Agent 句柄）；
 * 其次用 agent.id；都不可得时退化为「最近活跃会话」并标记 degraded。
 */
export function resolveCallContext(exec, collector) {
  const agent = exec?.agent ?? null;
  const sessionId = typeof agent?.session?.id === 'string'
    ? agent.session.id
    : typeof agent?.id === 'string'
      ? agent.id
      : null;
  if (sessionId !== null) {
    return {
      conversationId: sessionId,
      turnKey: collector.currentTurnKey(sessionId) ?? 'turn-unknown',
      degraded: false,
      via: typeof agent?.session?.id === 'string' ? 'agent.session' : 'agent.id',
    };
  }
  // 退化：取最近仍在运行的会话（仅用于不让工具直接失败；状态里如实标记 degraded）。
  let fallback = null;
  for (const rec of collector.sessions.values()) {
    if (!rec.disposed) fallback = rec;
  }
  if (fallback === null) {
    return { conversationId: null, turnKey: 'turn-unknown', degraded: true, via: 'none' };
  }
  return {
    conversationId: fallback.id,
    turnKey: collector.currentTurnKey(fallback.id) ?? 'turn-unknown',
    degraded: true,
    via: 'latest_session',
  };
}
