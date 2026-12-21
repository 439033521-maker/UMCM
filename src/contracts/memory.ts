import { invalid } from './errors';
import {
  assertObject,
  optCursor,
  optInt,
  optNullableInt,
  optString,
  optStringArray,
  rejectUnknown,
  reqEnum,
  reqId,
  reqString,
  strictBool,
} from './validate';

/** §4.1 记忆分类、作用域与证据级别。 */
export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'constraint', 'experience'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SCOPES = ['global', 'project', 'conversation'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_EVIDENCES = ['explicit', 'supported', 'tentative'] as const;
export type MemoryEvidence = (typeof MEMORY_EVIDENCES)[number];

export const MEMORY_SOURCE_ROLES = ['direct', 'support', 'correction'] as const;
export type MemorySourceRole = (typeof MEMORY_SOURCE_ROLES)[number];

export const MEMORY_ACTIONS = ['create', 'revise', 'expire'] as const;
export type MemoryCandidateAction = (typeof MEMORY_ACTIONS)[number];

export const MEMORY_TEXT_MAX = 500;
export const SUBJECT_KEY_MAX = 128;

export type MemorySourceRef = { eventId: number; quote: string; role: MemorySourceRole };

/**
 * HF14-01 内部 callerContext（Adapter 以宿主 exec.agent/session 构造，
 * 不入模型 tool schema）：sourceId 若携带须与服务端 sourceBindings
 * 一致、epoch 若携带须与当前 restoreEpoch 一致，Core 核验后才可信；
 * 自报本身不是授权。缺失=旧 Adapter，非 global 治理 fail closed，
 * global 合法旧接口与普通显式读保持。不入幂等哈希（同一业务请求
 * 带/不带 callerContext 重放同一回执，授权在读回时重新核验）。
 */
export type CallerContextInput = {
  sourceId?: string;
  conversationId: string;
  epoch?: string;
};

export function parseCallerContextInput(raw: unknown): CallerContextInput | undefined {
  if (raw === undefined || raw === null) return undefined;
  const c = assertObject(raw, 'callerContext');
  rejectUnknown(c, ['sourceId', 'conversationId', 'epoch'], 'callerContext');
  const out: CallerContextInput = { conversationId: reqId(c, 'conversationId', 512) };
  if (c.sourceId !== undefined && c.sourceId !== null) out.sourceId = reqId(c, 'sourceId', 512);
  if (c.epoch !== undefined && c.epoch !== null) out.epoch = reqId(c, 'epoch', 512);
  return out;
}

/**
 * RB2-01 普通事实最小可选语义声明（前台协作/普通候选/后台提取/明确控制共用）。
 * 命名沿 M4.2 归纳声明合同（objectKey/qualifierKey/aspectKey/stance），
 * 状态机与归纳独立。声明是语义线索，不是用户授权或事实真值：Core 校验
 * 结构、实体兼容、目标与当前版本、来源资格、区间及状态后才作决定；
 * 错误/欠缺/歧义声明不强制合并、覆盖或提升权威。老客户端不带 claim
 * 时走既有路径渐进兼容。时间区间复用 validFromMs/validToMs。
 */
export const FACT_CLAIM_STANCES = ['affirm', 'negate', 'uncertain'] as const;
export type FactClaimStance = (typeof FACT_CLAIM_STANCES)[number];
export const FACT_CLAIM_TEMPORALS = ['current', 'historical', 'temporary', 'planned', 'uncertain'] as const;
export type FactClaimTemporal = (typeof FACT_CLAIM_TEMPORALS)[number];
export const FACT_CLAIM_RELATIONS = ['same_fact', 'coexist', 'change', 'correction'] as const;
export type FactClaimRelation = (typeof FACT_CLAIM_RELATIONS)[number];

export type FactClaim = {
  /** 语义主体线索（规范化同 subjectKey）；缺省=未知，由实体注册表消歧补充。 */
  entityKey?: string;
  /** 事实槽位/属性身份（沿 M4.2 aspectKey）。 */
  aspectKey: string;
  /** 槽位值身份（沿 M4.2 objectKey）。 */
  objectKey: string;
  /** 限定条件；null=显式无限定，缺省=未知，两者严格区分。 */
  qualifierKey?: string | null;
  stance: FactClaimStance;
  /** 时间状态；缺省=未知（不由词面推断为 current）。 */
  temporal?: FactClaimTemporal;
  /** 与既有事实的关系意向；缺省=未知。意向本身不构成修订许可。 */
  relation?: FactClaimRelation;
  /** Agent 经正式检索定位的既有事实 ID（Core 校验存在/作用域/版本）。 */
  relatedMemoryId?: string;
  /** 定位时所见 revision；与当前不一致时要求重读，不按旧版本裁决。 */
  relatedRevision?: number;
};

const FACT_CLAIM_FIELDS = [
  'entityKey', 'aspectKey', 'objectKey', 'qualifierKey', 'stance',
  'temporal', 'relation', 'relatedMemoryId', 'relatedRevision',
] as const;

/** 与 core/identity.normalizeSubjectKey 同口径的键规范化（合同层不依赖 core）。 */
function normalizeClaimKey(raw: string, field: string): string {
  const key = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_.\-\u3400-\u9fff\u3041-\u30ff]/g, ''); // 与 normalizeSubjectKey 同字符集
  if (key.length === 0) throw invalid(`claim.${field} 规范化后为空`);
  if (key.length > SUBJECT_KEY_MAX) throw invalid(`claim.${field} 超过 ${SUBJECT_KEY_MAX} 字符上限`);
  return key;
}

/** 严格解析可选 claim：未知字段/非法枚举/空键一律拒绝，不静默降级。 */
export function parseFactClaim(raw: unknown, where = 'claim'): FactClaim | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = assertObject(raw, where);
  rejectUnknown(o, FACT_CLAIM_FIELDS, where);
  const claim: FactClaim = {
    aspectKey: normalizeClaimKey(reqString(o, 'aspectKey', 256), 'aspectKey'),
    objectKey: normalizeClaimKey(reqString(o, 'objectKey', 256), 'objectKey'),
    stance: reqEnum(o, 'stance', FACT_CLAIM_STANCES),
  };
  if (o.entityKey !== undefined && o.entityKey !== null) {
    claim.entityKey = normalizeClaimKey(reqString(o, 'entityKey', 256), 'entityKey');
  }
  if (o.qualifierKey !== undefined) {
    claim.qualifierKey = o.qualifierKey === null
      ? null
      : normalizeClaimKey(reqString(o, 'qualifierKey', 256), 'qualifierKey');
  }
  if (o.temporal !== undefined && o.temporal !== null) {
    claim.temporal = reqEnum(o, 'temporal', FACT_CLAIM_TEMPORALS);
  }
  if (o.relation !== undefined && o.relation !== null) {
    claim.relation = reqEnum(o, 'relation', FACT_CLAIM_RELATIONS);
  }
  if (o.relatedMemoryId !== undefined && o.relatedMemoryId !== null) {
    claim.relatedMemoryId = reqId(o, 'relatedMemoryId', 256);
  }
  if (o.relatedRevision !== undefined && o.relatedRevision !== null) {
    const r = optInt(o, 'relatedRevision');
    if (r === undefined || r < 1) throw invalid('claim.relatedRevision 必须是正整数');
    claim.relatedRevision = r;
  }
  if (claim.relatedRevision !== undefined && claim.relatedMemoryId === undefined) {
    throw invalid('claim.relatedRevision 必须与 relatedMemoryId 同时提供');
  }
  return claim;
}

/** §4.1 MemoryCandidate：D3 提交、D2 验证。 */
export type MemoryCandidate = {
  action: MemoryCandidateAction;
  kind: MemoryKind;
  scope: MemoryScope;
  scopeId: string;
  subjectKey: string;
  text: string;
  keywords: string[];
  evidence: MemoryEvidence;
  sources: MemorySourceRef[];
  targetId?: string;
  expectedRevision?: number;
  validToMs?: number;
  /**
   * S5-M2 T06/T09：事实生效时间（事实时间维度）。
   * 缺省表示未知——不得由证据发生时间或系统记录时间推断填充。
   */
  validFromMs?: number;
  reason: string;
  /** RB2-01 可选语义声明；缺省走既有路径。 */
  claim?: FactClaim;
};

export type MemoryEvidenceRef = { eventId: number; quote?: string; role: MemorySourceRole };

/** 记忆权威枚举（与 memories.authority CHECK 同口径）；未知权威不得当 ordinary。 */
export const MEMORY_AUTHORITIES = ['user_confirmed', 'inferred'] as const;
export type MemoryAuthority = (typeof MEMORY_AUTHORITIES)[number];

/**
 * HF16-01 显式目标变更的内部授权上下文：由可信 Adapter 在核验真实
 * 目标（detail 身份/authority/revision/scope/epoch）且当轮真人授权
 * 绑定动作与目标后构造，不入模型 tool schema、args 透传一律在
 * Adapter 拒绝。它是已认证 Adapter 的控制声明，不是密码学证明；
 * Core 在写事务内对 DB 中可核验的身份/对象/权限/代次做最终裁决。
 * 不入幂等哈希（与 callerContext 同口径）：同 operationId 同业务
 * 内容的准确重放返回已有回执，授权在重放前重新核验结构一致性。
 */
/**
 * HF19 §4 binding assertion（仅 targetAuthorization v2 可选携带）：
 * 依赖候选集合唯一性的高风险写，把严格候选条件作为原子前置断言。
 * slot 由可信 Adapter 从真人原话对象槽提取（完整 subjectKey 或
 * 完整旧正文/谓语槽），不是模型候选清单/SQL/hash；Core 在治理写
 * 事务内以与严格 identity-resolve 同一谓词重新解析，结果必须仍
 * 唯一且等于期望 target/scope，否则零写拒绝。scopeHint 只收窄
 * 可见 scope（null=全部可见 scope 内唯一），不扩大授权。
 */
export const BINDING_CONDITION_MODES = [
  'exact_text_unique', 'exact_subject_unique', 'semantic_time_unique',
] as const;
export type BindingConditionMode = (typeof BINDING_CONDITION_MODES)[number];
/**
 * HF26 S2 有限语义绑定条件（capability
 * bindingAssertionSemanticTimeV1 + identityResolveV1.semanticTime）：
 * 真人自然更正解析出的本人谓词槽 + 旧时间（当日分钟数），及
 * Adapter 从已核验目标 detail 取得的 subjectKey（同 key 并集）。
 * Core 严格读与治理写事务以同一候选谓词复查：可见 active 中
 * 整句语义解析为同一谓词/旧值的记录 ∪ 同 subjectKey 记录，
 * 按 ID 去重恰唯一且为期望目标才放行。旧 Core 不识此 mode
 * 一律拒绝（不降级）；新 Adapter 先协商 capability，缺失时
 * 保守 unavailable/明确确认，不发送本条件。
 */
export type SemanticTimeBinding = {
  subject: 'self';
  /** 常态谓词槽（2..8 汉字，如起床/睡觉；与 Adapter 同口径）。 */
  predicate: string;
  /** 真人明示旧值规范化当日分钟数 0..1439。 */
  oldMinutes: number;
  /** 已核验目标 subjectKey（同 key 候选并集，非模型自报）。 */
  subjectKey: string;
};
export type BindingCondition = {
  mode: BindingConditionMode;
  /** 真人完整对象槽（<=512）；严格比较仅首尾 ASCII 空白修剪。 */
  slot: string;
  scopeHint: MemoryScope | null;
  /** 仅 semantic_time_unique 携带；exact mode 携带一律拒绝。 */
  semantic?: SemanticTimeBinding;
};

export type TargetAuthorization = {
  version: 1 | 2;
  action: 'revise' | 'forget' | 'release';
  /** revise/forget 必填且互斥于 controlId。 */
  targetId?: string;
  /** release 必填且互斥于 targetId。 */
  controlId?: string;
  /** revise/forget：Adapter 核验时所见 revision。 */
  expectedRevision?: number;
  /** release：Adapter 若经可信读核验到控制建立代次则携带，Core 与记录比对。 */
  controlGeneration?: number;
  scope: MemoryScope;
  scopeId: string;
  /** revise/forget 必填：核验时所见权威；竞态提升后不得以旧快照覆盖。 */
  observedAuthority?: MemoryAuthority;
  subjectKey?: string;
  /**
   * HF19 §4 / HF20 S2：仅 v2、仅 revise/forget；v1 携带一律
   * 拒绝（不降级）。mode 为获准匹配证据类别（wire 形式不变）；
   * HF20 Core 事务复核对两 mode 均按 strict any 并集
   * （exact subject ∪ exact full text）执行，不按 mode 收窄
   * 候选集合——有意安全收紧，旧 v2 声明仍可解析。
   */
  bindingCondition?: BindingCondition;
  /** 核验时所见 Core 恢复代次。 */
  restoreEpoch: string;
  authorizationKind: 'explicit_human_turn';
  /** 当轮真人事件身份（授权与事实证据分开记录，不作事实证据）。 */
  humanEventRef?: {
    sourceId: string;
    conversationId: string;
    eventKey?: string;
    turnKey?: string;
  };
};

const TARGET_AUTHORIZATION_FIELDS = [
  'version', 'action', 'targetId', 'controlId', 'expectedRevision',
  'controlGeneration', 'scope', 'scopeId', 'observedAuthority',
  'subjectKey', 'bindingCondition', 'restoreEpoch', 'authorizationKind', 'humanEventRef',
] as const;

const BINDING_CONDITION_FIELDS = ['mode', 'slot', 'scopeHint', 'semantic'] as const;

/** 谓词槽与 Adapter semPredicateOk 同口径（有限语法，非词典猜测）。 */
const SEMANTIC_PREDICATE_BAD_RE = /(?:的|时间|时候|习惯|每天|通常|一般|总是|向来|一向|平时|今天|明天|昨天|临时|偶尔|不是|没有|不要|如果|假如|要是|的话|室友|朋友|家人|同事|他|她|它|后|前|点|分|时|早|晚|午|夜)/;
/** 严格解析语义绑定对象（identity-resolve 与 bindingCondition 共用）。 */
export function parseSemanticTimeBinding(raw: unknown): SemanticTimeBinding {
  const o = assertObject(raw, 'semantic');
  rejectUnknown(o, ['subject', 'predicate', 'oldMinutes', 'subjectKey'], 'semantic');
  const subject = reqEnum(o, 'subject', ['self'] as const);
  const predicate = reqString(o, 'predicate', 32);
  if (!/^[\u4e00-\u9fff]{2,8}$/.test(predicate)
    || SEMANTIC_PREDICATE_BAD_RE.test(predicate)) {
    throw invalid('semantic.predicate 不是有限谓词槽');
  }
  const oldMinutes = optInt(o, 'oldMinutes');
  if (oldMinutes === undefined || oldMinutes < 0 || oldMinutes > 1439) {
    throw invalid('semantic.oldMinutes 必须是 0..1439 整数');
  }
  const subjectKey = reqString(o, 'subjectKey', 256);
  if (subjectKey.trim().length === 0) throw invalid('semantic.subjectKey 修剪后为空');
  return { subject, predicate, oldMinutes, subjectKey };
}

/** 严格解析 bindingCondition：未知字段/枚举/类型/超长一律拒绝。 */
function parseBindingCondition(raw: unknown): BindingCondition {
  const b = assertObject(raw, 'targetAuthorization.bindingCondition');
  rejectUnknown(b, BINDING_CONDITION_FIELDS, 'targetAuthorization.bindingCondition');
  const mode = reqEnum(b, 'mode', BINDING_CONDITION_MODES);
  const slot = reqString(b, 'slot', 512);
  if (slot.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '').length === 0) {
    throw invalid('targetAuthorization.bindingCondition.slot 修剪后为空');
  }
  let scopeHint: MemoryScope | null = null;
  if (b.scopeHint !== undefined && b.scopeHint !== null) {
    scopeHint = reqEnum(b, 'scopeHint', MEMORY_SCOPES);
  }
  if (mode === 'semantic_time_unique') {
    if (b.semantic === undefined || b.semantic === null) {
      throw invalid('targetAuthorization.bindingCondition semantic_time_unique 必填 semantic');
    }
    const semantic = parseSemanticTimeBinding(b.semantic);
    // slot 只能是谓词槽的规范派生/明说形式，不接受任意槽冒充。
    if (slot !== `我${semantic.predicate}时间`
      && slot !== `我的${semantic.predicate}时间`) {
      throw invalid('targetAuthorization.bindingCondition.slot 与 semantic.predicate 不一致');
    }
    return { mode, slot, scopeHint, semantic };
  }
  if (b.semantic !== undefined && b.semantic !== null) {
    throw invalid('targetAuthorization.bindingCondition.semantic 仅 semantic_time_unique 可携带');
  }
  return { mode, slot, scopeHint };
}

/** 严格解析内部 targetAuthorization：未知字段/枚举/缺字段/动作组合非法一律拒绝。 */
export function parseTargetAuthorization(raw: unknown): TargetAuthorization | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = assertObject(raw, 'targetAuthorization');
  rejectUnknown(o, TARGET_AUTHORIZATION_FIELDS, 'targetAuthorization');
  if (o.version !== 1 && o.version !== 2) {
    throw invalid('targetAuthorization.version 必须是 1 或 2');
  }
  const version = o.version as 1 | 2;
  if (version === 1 && o.bindingCondition !== undefined && o.bindingCondition !== null) {
    throw invalid('targetAuthorization.bindingCondition 仅 v2 可携带（v1 不降级执行）');
  }
  const action = reqEnum(o, 'action', ['revise', 'forget', 'release'] as const);
  const scope = reqEnum(o, 'scope', MEMORY_SCOPES);
  const scopeId = reqId(o, 'scopeId', 512);
  if (scope === 'global' && scopeId !== '*') throw invalid('targetAuthorization global 作用域的 scopeId 必须是 *');
  if (scope !== 'global' && scopeId === '*') throw invalid('targetAuthorization 非 global 作用域的 scopeId 不能是 *');
  const restoreEpoch = reqId(o, 'restoreEpoch', 128);
  const authorizationKind = reqEnum(o, 'authorizationKind', ['explicit_human_turn'] as const);
  const out: TargetAuthorization = {
    version, action, scope, scopeId, restoreEpoch, authorizationKind,
  };
  const posInt = (field: string): number | undefined => {
    if (o[field] === undefined || o[field] === null) return undefined;
    const v = optInt(o, field);
    if (v === undefined || v < 1) throw invalid(`targetAuthorization.${field} 必须是正整数`);
    return v;
  };
  if (action === 'release') {
    if (o.targetId !== undefined && o.targetId !== null) throw invalid('targetAuthorization release 不得携带 targetId');
    if (o.expectedRevision !== undefined && o.expectedRevision !== null) throw invalid('targetAuthorization release 不得携带 expectedRevision');
    if (o.observedAuthority !== undefined && o.observedAuthority !== null) throw invalid('targetAuthorization release 不得携带 observedAuthority');
    if (o.subjectKey !== undefined && o.subjectKey !== null) throw invalid('targetAuthorization release 不得携带 subjectKey');
    if (o.bindingCondition !== undefined && o.bindingCondition !== null) throw invalid('targetAuthorization release 不得携带 bindingCondition');
    out.controlId = reqId(o, 'controlId', 256);
    const generation = posInt('controlGeneration');
    if (generation !== undefined) out.controlGeneration = generation;
  } else {
    if (o.controlId !== undefined && o.controlId !== null) throw invalid(`targetAuthorization ${action} 不得携带 controlId`);
    if (o.controlGeneration !== undefined && o.controlGeneration !== null) throw invalid(`targetAuthorization ${action} 不得携带 controlGeneration`);
    out.targetId = reqId(o, 'targetId', 256);
    const revision = posInt('expectedRevision');
    if (revision === undefined) throw invalid(`targetAuthorization ${action} 必填 expectedRevision`);
    out.expectedRevision = revision;
    out.observedAuthority = reqEnum(o, 'observedAuthority', MEMORY_AUTHORITIES);
    if (o.subjectKey !== undefined && o.subjectKey !== null) {
      out.subjectKey = reqString(o, 'subjectKey', 256);
    }
    if (o.bindingCondition !== undefined && o.bindingCondition !== null) {
      out.bindingCondition = parseBindingCondition(o.bindingCondition);
      // HF26 S2：语义同 key 并集的 subjectKey 必须与授权快照
      // subjectKey 一致，不许以另一 key 缩小候选并集。
      if (out.bindingCondition.semantic !== undefined
        && out.subjectKey !== undefined
        && out.bindingCondition.semantic.subjectKey !== out.subjectKey) {
        throw invalid('targetAuthorization.bindingCondition.semantic.subjectKey 与 subjectKey 不一致');
      }
    }
  }
  if (o.humanEventRef !== undefined && o.humanEventRef !== null) {
    const h = assertObject(o.humanEventRef, 'targetAuthorization.humanEventRef');
    rejectUnknown(h, ['sourceId', 'conversationId', 'eventKey', 'turnKey'], 'targetAuthorization.humanEventRef');
    const ref: NonNullable<TargetAuthorization['humanEventRef']> = {
      sourceId: reqId(h, 'sourceId', 512),
      conversationId: reqId(h, 'conversationId', 512),
    };
    if (h.eventKey !== undefined && h.eventKey !== null) ref.eventKey = reqId(h, 'eventKey', 512);
    if (h.turnKey !== undefined && h.turnKey !== null) ref.turnKey = reqId(h, 'turnKey', 512);
    out.humanEventRef = ref;
  }
  return out;
}

/** §10.1 memory/update 显式写入请求。 */
export type MemoryUpdateRequest = {
  operationId: string;
  sourceId: string;
  action: 'create' | 'revise' | 'forget' | 'release';
  scope: MemoryScope;
  scopeId: string;
  targetId?: string;
  expectedRevision?: number;
  subjectKey?: string;
  kind?: MemoryKind;
  text?: string;
  reason?: string;
  keywords?: string[];
  pinned?: boolean;
  autoRecall?: boolean;
  validFromMs?: number | null;
  validToMs?: number | null;
  evidenceRefs?: MemoryEvidenceRef[];
  /** RB2-01 可选语义声明（create/revise 记录；不改变用户授权语义）。 */
  claim?: FactClaim;
  /** A04：客户端解析 evidenceRefs 时所处的 Core 恢复代次；带事件证据的写入必须提供。 */
  restoreEpoch?: string;
  userAuthorized: boolean;
  controlId?: string;
  /** HF14-01 内部治理 caller（见 CallerContextInput）；不入幂等哈希。 */
  callerContext?: CallerContextInput;
  /** HF16-01 内部目标授权上下文（见 TargetAuthorization）；不入幂等哈希。 */
  targetAuthorization?: TargetAuthorization;
};

const UPDATE_FIELDS = [
  'operationId', 'sourceId', 'action', 'scope', 'scopeId', 'targetId', 'expectedRevision',
  'subjectKey', 'kind', 'text', 'reason', 'keywords', 'pinned', 'autoRecall',
  'validFromMs', 'validToMs', 'evidenceRefs', 'claim', 'restoreEpoch', 'userAuthorized', 'controlId',
  'callerContext', 'targetAuthorization',
] as const;

const EVIDENCE_REF_FIELDS = ['eventId', 'quote', 'role'] as const;

export function parseEvidenceRefs(v: unknown, where: string): MemoryEvidenceRef[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw invalid(`${where} 必须是数组`);
  if (v.length > 16) throw invalid(`${where} 超过 16 项上限`);
  return v.map((item) => {
    const o = assertObject(item, where);
    rejectUnknown(o, EVIDENCE_REF_FIELDS, where);
    const eventId = optInt(o, 'eventId');
    if (eventId === undefined || eventId < 1) throw invalid(`${where}.eventId 必须是非负整数`);
    const quote = optString(o, 'quote', 2000);
    const role = o.role === undefined || o.role === null ? 'direct' : reqEnum(o, 'role', MEMORY_SOURCE_ROLES);
    return quote === undefined ? { eventId, role } : { eventId, quote, role };
  });
}

export function parseMemoryUpdateRequest(raw: unknown): MemoryUpdateRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, UPDATE_FIELDS, 'memory/update');
  const action = reqEnum(obj, 'action', ['create', 'revise', 'forget', 'release'] as const);
  const req: MemoryUpdateRequest = {
    operationId: reqId(obj, 'operationId', 256),
    sourceId: reqId(obj, 'sourceId', 512),
    action,
    scope: reqEnum(obj, 'scope', MEMORY_SCOPES),
    scopeId: reqId(obj, 'scopeId', 512),
    userAuthorized: strictBool(obj.userAuthorized, 'userAuthorized'),
  };
  if (req.scope === 'global' && req.scopeId !== '*') throw invalid('global 作用域的 scopeId 必须是 *');
  if (req.scope !== 'global' && req.scopeId === '*') throw invalid('非 global 作用域的 scopeId 不能是 *');
  if (obj.targetId !== undefined && obj.targetId !== null) req.targetId = reqId(obj, 'targetId', 256);
  if (obj.expectedRevision !== undefined && obj.expectedRevision !== null) {
    const r = optInt(obj, 'expectedRevision');
    if (r === undefined || r < 1) throw invalid('expectedRevision 必须是正整数');
    req.expectedRevision = r;
  }
  if (obj.subjectKey !== undefined && obj.subjectKey !== null) req.subjectKey = reqString(obj, 'subjectKey', 256);
  if (obj.kind !== undefined && obj.kind !== null) req.kind = reqEnum(obj, 'kind', MEMORY_KINDS);
  if (obj.text !== undefined && obj.text !== null) req.text = reqString(obj, 'text', 2000);
  if (obj.reason !== undefined && obj.reason !== null) req.reason = reqString(obj, 'reason', 256);
  const keywords = optStringArray(obj, 'keywords', 32, 64);
  if (keywords !== undefined) req.keywords = keywords;
  if (obj.pinned !== undefined && obj.pinned !== null) req.pinned = strictBool(obj.pinned, 'pinned');
  if (obj.autoRecall !== undefined && obj.autoRecall !== null) req.autoRecall = strictBool(obj.autoRecall, 'autoRecall');
  const validFromMs = optNullableInt(obj, 'validFromMs');
  if (validFromMs !== undefined) req.validFromMs = validFromMs;
  const validToMs = optNullableInt(obj, 'validToMs');
  if (validToMs !== undefined) req.validToMs = validToMs;
  const evidenceRefs = parseEvidenceRefs(obj.evidenceRefs, 'evidenceRefs');
  if (evidenceRefs !== undefined) req.evidenceRefs = evidenceRefs;
  const claim = parseFactClaim(obj.claim);
  if (claim !== undefined) req.claim = claim;
  if (obj.restoreEpoch !== undefined && obj.restoreEpoch !== null) {
    if (typeof obj.restoreEpoch !== 'string' || obj.restoreEpoch.length === 0 || obj.restoreEpoch.length > 128) {
      throw invalid('restoreEpoch 必须是非空字符串（≤128）');
    }
    req.restoreEpoch = obj.restoreEpoch;
  }
  if (obj.controlId !== undefined && obj.controlId !== null) req.controlId = reqId(obj, 'controlId', 256);
  const callerContext = parseCallerContextInput(obj.callerContext);
  if (callerContext !== undefined) req.callerContext = callerContext;
  const targetAuthorization = parseTargetAuthorization(obj.targetAuthorization);
  if (targetAuthorization !== undefined) req.targetAuthorization = targetAuthorization;

  // §10.1 各动作必填组合
  if (action === 'create') {
    if (req.kind === undefined) throw invalid('create 必填 kind');
    if (req.subjectKey === undefined) throw invalid('create 必填 subjectKey');
    if (req.text === undefined) throw invalid('create 必填 text');
  } else if (action === 'revise') {
    if (req.targetId === undefined) throw invalid('revise 必填 targetId');
    if (req.expectedRevision === undefined) throw invalid('revise 必填 expectedRevision');
    const editable =
      req.kind !== undefined || req.text !== undefined || req.keywords !== undefined || req.pinned !== undefined ||
      req.autoRecall !== undefined || req.validFromMs !== undefined || req.validToMs !== undefined ||
      // HF8-01 claim 是普通事实语义声明字段，claim-only 修订是合法实质修订
      // （证据/继承规则由 Core 按实质变化判定，见 applyMemoryUpdate）。
      req.claim !== undefined;
    if (!editable) throw invalid('revise 至少需要一个可编辑字段');
  } else if (action === 'forget') {
    if (req.targetId === undefined) throw invalid('forget 必填 targetId');
    if (req.expectedRevision === undefined) throw invalid('forget 必填 expectedRevision');
  } else if (req.controlId === undefined) {
    throw invalid('release 必填 controlId');
  }
  // HF16-01：内部授权上下文必须与请求动作/目标一致，create 不携带。
  if (req.targetAuthorization !== undefined) {
    const ta = req.targetAuthorization;
    if (ta.action !== action) throw invalid('targetAuthorization.action 与请求 action 不一致');
    if (ta.scope !== req.scope) throw invalid('targetAuthorization.scope 与请求 scope 不一致');
    if ((action === 'revise' || action === 'forget')
      && (ta.targetId !== req.targetId || ta.expectedRevision !== req.expectedRevision)) {
      throw invalid('targetAuthorization 目标/版本与请求不一致');
    }
    if (action === 'release' && ta.controlId !== req.controlId) {
      throw invalid('targetAuthorization.controlId 与请求不一致');
    }
  }
  return req;
}

export const MEMORY_SEARCH_FIELDS = [
  'query', 'topicHints', 'projectId', 'conversation', 'status', 'limit', 'cursor', 'includeNonAutoRecall', 'explicitUserHistoryRequest',
  'explicitGrantId',
  // HF10-02 内部字段：仅 Adapter 以宿主会话构造、能力协商后发送；
  // 不入模型 tool schema，Core 以 sourceBindings 核验后才作治理授权。
  'callerContext',
] as const;

export type MemorySearchRequest = {
  query: string;
  /**
   * RB3-01 可选抽象主题/属性线索（如「工作方式偏好」）：前台 Agent 在
   * 稳定偏好/事实变化场景提供槽位语义，Core 据此发现同槽旧事实，
   * 不只按新值词检索。线索不是真值/授权证明；缺省时旧行为不变。
   * 上限 8 项、每项 ≤128 字符，仍受 limit/作用域/抑制治理约束。
   */
  topicHints?: string[];
  projectId?: string;
  conversation?: { sourceId: string; conversationId: string };
  status?: string;
  limit: number;
  cursor?: string;
  includeNonAutoRecall: boolean;
  explicitUserHistoryRequest: boolean;
  /** G14：主动查阅（非自动召回 / 有效期外）所需的 Core 授权凭证 ID；仅是引用，是否有效由 Core 核验。 */
  explicitGrantId?: string;
  /**
   * HF10-02 内部调用者上下文（非检索筛选、非授权声明）：conversationId
   * 来自 Adapter 宿主会话，sourceId 若携带须与服务端 sourceBindings
   * 一致才可信；与 projectId/conversation 搜索范围完全隔离，不改
   * 普通结果、cursor 与查询指纹。缺失/degraded 时省略，非 global
   * 治理提示 fail closed。
   */
  callerContext?: CallerContextInput;
};

export function parseMemorySearchRequest(raw: unknown): MemorySearchRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, MEMORY_SEARCH_FIELDS, 'memory/search');
  const query = reqString(obj, 'query', 512);
  if (query.trim().length === 0) throw invalid('query 必须是非空字符串');
  const req: MemorySearchRequest = {
    query,
    limit: 20,
    includeNonAutoRecall: strictBool(obj.includeNonAutoRecall, 'includeNonAutoRecall'),
    explicitUserHistoryRequest: strictBool(obj.explicitUserHistoryRequest, 'explicitUserHistoryRequest'),
  };
  const topicHints = optStringArray(obj, 'topicHints', 8, 128);
  if (topicHints !== undefined) req.topicHints = topicHints;
  if (obj.projectId !== undefined && obj.projectId !== null) req.projectId = reqId(obj, 'projectId', 256);
  if (obj.conversation !== undefined && obj.conversation !== null) {
    const c = assertObject(obj.conversation, 'conversation');
    rejectUnknown(c, ['sourceId', 'conversationId'], 'conversation');
    req.conversation = { sourceId: reqId(c, 'sourceId', 512), conversationId: reqId(c, 'conversationId', 512) };
  }
  if (obj.status !== undefined && obj.status !== null) {
    req.status = reqEnum(obj, 'status', ['active', 'superseded', 'expired', 'review'] as const);
  }
  if (obj.limit !== undefined && obj.limit !== null) {
    const limit = optInt(obj, 'limit');
    if (limit === undefined || limit < 1 || limit > 100) throw invalid('limit 必须在 1..100 之间');
    req.limit = limit;
  }
  const cursor = optCursor(obj.cursor, 'cursor');
  if (cursor !== undefined) req.cursor = cursor;
  if (obj.explicitGrantId !== undefined && obj.explicitGrantId !== null) {
    if (typeof obj.explicitGrantId !== 'string' || obj.explicitGrantId.length === 0 || obj.explicitGrantId.length > 256) {
      throw invalid('explicitGrantId 非法');
    }
    req.explicitGrantId = obj.explicitGrantId;
  }
  const searchCaller = parseCallerContextInput(obj.callerContext);
  if (searchCaller !== undefined) req.callerContext = searchCaller;
  return req;
}
