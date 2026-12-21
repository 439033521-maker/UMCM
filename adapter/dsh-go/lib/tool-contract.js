/**
 * RB03 工具合同集中定义（Adapter 主责，与 Core 合同同源口径）。
 *
 * 单一来源说明：以下枚举/上限/必填矩阵逐项对照 Core 正式合同
 *   - app/src/contracts/collaborative.ts（六 action、必填矩阵、批次上限）
 *   - app/src/contracts/memory.ts（kind/scope/证据角色、text 上限、evidenceRefs 上限）
 *   - app/src/contracts/validate.ts（字符串/ID/整数/字符串数组语义，null=未提供）
 *   - app/src/contracts/errors.ts（错误码与 retryable 口径）
 *   - app/src/contracts/memory.ts parseFactClaim（普通事实 claim，memory_manage
 *     operations[].claim：aspectKey/objectKey/stance 必填，entityKey/qualifierKey/
 *     temporal/relation/relatedMemoryId/relatedRevision 可选）
 *   - app/src/core/observation.ts normalizeClaimDeclaration / ObservationSubmitInput
 *     （Observation 来源 claim，memory_observation sources[].claim：仅
 *     objectKey/stance 必填 + qualifierKey/aspectKey 可选；两套 claim 不是同一
 *     结构，entityKey/temporal/relation/related* 不得放入来源 claim）
 * Core 合同变更时必须同步本文件；Adapter 不另创与 Core 不一致的接口。
 * 宿主 schema 子集未经实机验证：schema 只用 type/properties/required/enum/const/
 * anyOf/items/长度与数值界等标准 JSON Schema 构造；即使宿主忽略 anyOf，
 * 基础字段约束仍在，且 Adapter 执行前按同一矩阵确定性预校验（不调用 Core、
 * 不改 DB），Core 仍是最终裁决者。旧合法请求（可选字段显式 null 等）原样透传，
 * 不规范化、不改写，避免改变幂等哈希。
 */

export const MANAGE_ACTIONS = Object.freeze([
  'create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire',
]);
export const MEMORY_KINDS = Object.freeze(['fact', 'preference', 'decision', 'constraint', 'experience']);
export const MEMORY_SCOPES = Object.freeze(['global', 'project', 'conversation']);
/** 证据角色：direct=直接陈述该事实的真人原话；support=支持性真人证据；correction=纠正性真人证据。 */
export const EVIDENCE_ROLES = Object.freeze(['direct', 'support', 'correction']);

export const MANAGE_LIMITS = Object.freeze({
  maxOperations: 20,
  batchIdMax: 256,
  opIdMax: 128,
  scopeIdMax: 512,
  targetIdMax: 256,
  subjectKeyMax: 256,
  textMax: 500,
  reasonMax: 256,
  keywordsMaxItems: 32,
  keywordMax: 64,
  evidenceRefsMax: 16,
  quoteMax: 2000,
});

/** 每 action 必填矩阵（与 Core parseCollaborativeBatch 一致；evidenceRefs 非 retire 必填且非空）。 */
export const MANAGE_REQUIRED = Object.freeze({
  create: Object.freeze(['kind', 'subjectKey', 'text', 'evidenceRefs']),
  correct: Object.freeze(['targetId', 'expectedRevision', 'text', 'evidenceRefs']),
  supersede: Object.freeze(['targetId', 'expectedRevision', 'text', 'evidenceRefs']),
  attach_evidence: Object.freeze(['targetId', 'expectedRevision', 'evidenceRefs']),
  consolidate: Object.freeze(['kind', 'subjectKey', 'text', 'evidenceRefs']),
  retire: Object.freeze(['targetId', 'expectedRevision']),
});

const strOrNull = (description, maxLength) => ({
  type: ['string', 'null'], description, minLength: 1, maxLength,
});

/** memory_manage 单项操作 schema（集中维护，六 action 共用字段表 + anyOf 必填分支）。 */
export function manageOperationSchema() {
  const evidenceRef = {
    type: 'object',
    additionalProperties: false,
    required: ['eventId', 'quote'],
    description: '真人证据引用。',
    properties: {
      eventId: { type: 'integer', minimum: 1, description: '证据事件 ID。' },
      quote: { type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.quoteMax, description: '必填逐字引文（原文片段，非摘要）。' },
      role: {
        type: ['string', 'null'],
        enum: [...EVIDENCE_ROLES, null],
        description: 'direct/support/correction；缺省 direct。',
      },
    },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['opId', 'action', 'scope', 'scopeId', 'reason'],
    description: '单项操作；必填见 anyOf 分支。correct=从来不对，supersede=曾经正确现已变化。',
    properties: {
      opId: { type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.opIdMax, description: '批内唯一稳定 ID（重提不变）。' },
      action: { type: 'string', enum: [...MANAGE_ACTIONS], description: '操作类型。' },
      targetId: strOrNull('目标记忆 ID。', MANAGE_LIMITS.targetIdMax),
      expectedRevision: {
        type: ['integer', 'null'], minimum: 1,
        description: '目标当前精确版本。',
      },
      kind: {
        type: ['string', 'null'], enum: [...MEMORY_KINDS, null],
        description: '分类。',
      },
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: '作用域。' },
      scopeId: {
        type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.scopeIdMax,
        description: 'global 必须是 *，其余为对应 ID。',
      },
      subjectKey: strOrNull('主题键（同一事实保持稳定）。', MANAGE_LIMITS.subjectKeyMax),
      text: strOrNull('记忆正文（≤500 字，一条一事实）。', MANAGE_LIMITS.textMax),
      keywords: {
        type: ['array', 'null'], maxItems: MANAGE_LIMITS.keywordsMaxItems,
        items: { type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.keywordMax },
        description: '可选关键词。',
      },
      evidenceRefs: {
        type: ['array', 'null'], maxItems: MANAGE_LIMITS.evidenceRefsMax, items: evidenceRef,
        description: '真人证据（除 retire 外必填非空，不得补造）。',
      },
      validFromMs: { type: ['integer', 'null'], description: '可选有效起始 ms；null=清除/未知。' },
      validToMs: { type: ['integer', 'null'], description: '可选有效截止 ms（晚于 validFromMs）。' },
      claim: factClaimSchema(),
      reason: { type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.reasonMax, description: '短理由。' },
    },
    anyOf: MANAGE_ACTIONS.map((action) => ({
      properties: {
        action: { const: action },
        ...(MANAGE_REQUIRED[action].includes('evidenceRefs')
          ? { evidenceRefs: { type: 'array', minItems: 1 } }
          : {}),
      },
      required: [...MANAGE_REQUIRED[action]],
    })),
  };
}

/** memory_manage 顶层参数 schema（执行与只读回执续页二选一，旧调用兼容）。 */
export function memoryManageParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['batchId'],
    properties: {
      batchId: {
        type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.batchIdMax,
        description: '稳定批次身份（幂等键，重提保持不变）。',
      },
      operations: {
        type: 'array', minItems: 1, maxItems: MANAGE_LIMITS.maxOperations,
        items: manageOperationSchema(),
        description: '1..20 项；整批同提交或同 deferred。',
      },
      receiptOffset: {
        type: 'integer', minimum: 0, maximum: 10000,
        description: '只读回执续页偏移（取 nextOffset；提供时不执行）。',
      },
      receiptLimit: {
        type: 'integer', minimum: 1, maximum: 20,
        description: '续页条数上限。',
      },
    },
  };
}

/** 普通事实 claim 字段（memory_manage operations[].claim，Core parseFactClaim）。 */
export const FACT_CLAIM_FIELDS = Object.freeze([
  'entityKey', 'aspectKey', 'objectKey', 'qualifierKey', 'stance',
  'temporal', 'relation', 'relatedMemoryId', 'relatedRevision',
]);

/**
 * HF8-01 普通事实 claim 共用 schema：memory_manage operations[i].claim 与
 * memory_update claim 同一字段/枚举/null-省略语义（Core parseFactClaim）。
 * qualifierKey null=显式无限定、省略=未知；claim 整体 null=未提供。
 * 禁止模型在 claim 内声明 userAuthorized/sourceId/restoreEpoch 等授权字段
 * （未知字段由 validateFactClaim 与 Core 双重拒绝）。勿与 Observation
 * sources[].claim 混用。
 */
export function factClaimSchema() {
  return {
    type: ['object', 'null'], additionalProperties: false,
    required: ['aspectKey', 'objectKey', 'stance'],
    description: '普通事实 claim；null/省略=未声明。例 {aspectKey:"work_style",objectKey:"collaborative",stance:"affirm"}。',
    properties: {
      entityKey: strOrNull('主体键。', 256),
      aspectKey: { type: 'string', minLength: 1, maxLength: 256, description: '槽位，如 work_style。' },
      objectKey: { type: 'string', minLength: 1, maxLength: 256, description: '槽位值，如 collaborative。' },
      qualifierKey: strOrNull('限定；null=无限定。', 256),
      stance: { type: 'string', enum: ['affirm', 'negate', 'uncertain'], description: '立场。' },
      temporal: { type: ['string', 'null'], enum: ['current', 'historical', 'temporary', 'planned', 'uncertain', null], description: '时间：historical=已结束，temporary=当前临时不覆盖长期，planned=计划。' },
      relation: { type: ['string', 'null'], enum: ['same_fact', 'coexist', 'change', 'correction', null], description: '关系意向。' },
      relatedMemoryId: strOrNull('既有事实 ID。', 256),
      relatedRevision: { type: ['integer', 'null'], minimum: 1, description: '所见 revision。' },
    },
  };
}

/**
 * 普通事实 claim 形状预校验（镜像 Core parseFactClaim；业务裁决归 Core）。
 * claim 省略/null 合法（未声明）；返回 null=合法，否则 {field,message}。
 * memory_manage 与 memory_update 共用，不另维护第二份字段表。
 */
export function validateFactClaim(claim, at = 'claim') {
  const bad = (field, message) => ({ field, message });
  if (claim === undefined || claim === null) return null;
  if (!isPlainObject(claim)) return bad(at, `${at} 必须是对象或 null。`);
  for (const k of Object.keys(claim)) {
    if (!FACT_CLAIM_FIELDS.includes(k)) {
      const hint = ['userAuthorized', 'sourceId', 'restoreEpoch', 'evidenceRefs', 'operationId'].includes(k)
        ? ` ${k} 不是模型可声明字段（授权/来源/代次由 Adapter 可信上下文与 Core 裁决），请删除。`
        : ['sources', 'aspects', 'required', 'historical', 'role', 'memoryId', 'revision'].includes(k)
          ? ` ${k} 属于 memory_observation 来源结构，不属于普通事实 claim，请删除。`
          : ` 普通事实 claim 只接受 ${FACT_CLAIM_FIELDS.join('/')}。`;
      return bad(`${at}.${k}`, `${at} 含未知字段 ${k}。${hint}`);
    }
  }
  for (const k of ['aspectKey', 'objectKey']) {
    if (!normalizedKeyOk(claim[k], 256)) {
      return bad(`${at}.${k}`, `${at}.${k} 必填非空字符串（规范化后非空；普通事实 claim 例 {aspectKey:"work_style",objectKey:"collaborative",stance:"affirm"}）。`);
    }
  }
  if (!['affirm', 'negate', 'uncertain'].includes(claim.stance)) {
    return bad(`${at}.stance`, `${at}.stance 必填 affirm|negate|uncertain。`);
  }
  for (const k of ['entityKey', 'relatedMemoryId']) {
    if (claim[k] !== undefined && claim[k] !== null && !checkReqString(claim[k], 256)) {
      return bad(`${at}.${k}`, `${at}.${k} 必须是非空字符串或 null。`);
    }
  }
  if (claim.qualifierKey !== undefined && claim.qualifierKey !== null && !checkReqString(claim.qualifierKey, 256)) {
    return bad(`${at}.qualifierKey`, `${at}.qualifierKey 必须是非空字符串或 null（null=显式无限定，省略=未知）。`);
  }
  if (claim.temporal !== undefined && claim.temporal !== null
    && !['current', 'historical', 'temporary', 'planned', 'uncertain'].includes(claim.temporal)) {
    return bad(`${at}.temporal`, `${at}.temporal 非法枚举。`);
  }
  if (claim.relation !== undefined && claim.relation !== null
    && !['same_fact', 'coexist', 'change', 'correction'].includes(claim.relation)) {
    return bad(`${at}.relation`, `${at}.relation 非法枚举。`);
  }
  if (claim.relatedRevision !== undefined && claim.relatedRevision !== null
    && (!Number.isSafeInteger(claim.relatedRevision) || claim.relatedRevision < 1)) {
    return bad(`${at}.relatedRevision`, `${at}.relatedRevision 必须是正整数。`);
  }
  if (claim.relatedRevision != null && claim.relatedMemoryId == null) {
    return bad(`${at}.relatedRevision`, `${at}.relatedRevision 必须与 relatedMemoryId 同时提供。`);
  }
  return null;
}
/** Observation 来源 claim 字段（memory_observation sources[].claim，Core normalizeClaimDeclaration）。 */
export const OBSERVATION_SOURCE_CLAIM_FIELDS = Object.freeze([
  'objectKey', 'qualifierKey', 'aspectKey', 'stance',
]);
/** 只属于普通事实 claim、不得放入 Observation 来源 claim 的字段。 */
export const FACT_CLAIM_ONLY_FIELDS = Object.freeze([
  'entityKey', 'temporal', 'relation', 'relatedMemoryId', 'relatedRevision',
]);
export const OBSERVATION_SOURCE_ROLES = Object.freeze(['support', 'contradict', 'context']);
export const OBSERVATION_SOURCE_FIELDS = Object.freeze([
  'memoryId', 'revision', 'role', 'required', 'aspects', 'historical', 'claim',
]);
/**
 * HF11-03 memory_observation action 单一合同（与 Core parser 同口径）：
 * 每 action required/optional/forbidden（拒绝）/ignoredLegacy（读 action
 * 已知多余字段保持既有提取忽略语义，不生效、不新增拒绝，兼容旧调用）。
 * submit 只接受下表字段（identityId 为旧兼容只读一致性核对，HF7-01）；
 * mode 只属 maintenance；foreground 只接受其子集。跨 action 字段不吞、
 * 不自动改 action、不放松校验；拒绝统一给 field/action/allowedActions/
 * nextStep（见 validateObservationShape）。
 */
export const OBSERVATION_ACTIONS = Object.freeze(['candidates', 'detail', 'submit', 'maintenance']);
export const OBSERVATION_ALL_FIELDS = Object.freeze([
  'action', 'scope', 'scopeId', 'focusMemoryId', 'topicKey', 'facetKey', 'entityId',
  'granularity', 'kind', 'text', 'keywords', 'sources', 'evidenceRefs', 'identityId',
  'mode', 'limit', 'offset', 'viewId', 'expectedGeneration', 'reverify',
  'validFromMs', 'validToMs', 'requiredAspects', 'confirmedSynonymFacetKey',
  'historyMode', 'associations',
]);
const obsFields = (required, optional, forbidden) => Object.freeze({
  required: Object.freeze(required),
  optional: Object.freeze(optional),
  forbidden: Object.freeze(forbidden),
  ignoredLegacy: Object.freeze(OBSERVATION_ALL_FIELDS.filter(
    (f) => f !== 'action' && !required.includes(f) && !optional.includes(f) && !forbidden.includes(f))),
});
export const OBSERVATION_ACTION_FIELDS = Object.freeze({
  candidates: obsFields(
    ['scope', 'scopeId'],
    ['focusMemoryId', 'topicKey', 'facetKey', 'entityId', 'associations', 'limit', 'offset', 'viewId'],
    ['mode']),
  detail: obsFields(['identityId'], ['limit', 'offset', 'viewId'], ['mode']),
  submit: obsFields(
    ['scope', 'scopeId', 'topicKey', 'facetKey', 'text', 'sources', 'evidenceRefs'],
    ['entityId', 'granularity', 'kind', 'keywords', 'requiredAspects',
      'confirmedSynonymFacetKey', 'historyMode', 'validFromMs', 'validToMs',
      'expectedGeneration', 'reverify', 'identityId'],
    ['focusMemoryId', 'associations', 'limit', 'offset', 'viewId', 'mode']),
  maintenance: obsFields(
    [],
    ['mode', 'scope', 'scopeId', 'limit', 'offset', 'viewId'],
    []),
});
/** maintenance mode 子合同：foreground 严格子集（其余已知字段拒绝）；rescan 需 scope/scopeId。 */
export const OBSERVATION_MAINTENANCE_MODE_FIELDS = Object.freeze({
  foreground: Object.freeze({
    required: Object.freeze([]),
    optional: Object.freeze(['scope', 'scopeId', 'limit', 'offset', 'viewId']),
  }),
  rescan: Object.freeze({
    required: Object.freeze(['scope', 'scopeId']),
    optional: Object.freeze([]),
  }),
});
/** 字段允许的 action 列表（拒绝回执 allowedActions；未知字段为空）。 */
export function observationAllowedActions(field) {
  return OBSERVATION_ACTIONS.filter((a) => {
    const t = OBSERVATION_ACTION_FIELDS[a];
    return t.required.includes(field) || t.optional.includes(field);
  });
}
/** 兼容旧导出：submit 不适用字段 → 归属说明（由上表派生口径一致）。 */
export const OBSERVATION_SUBMIT_INAPPLICABLE_FIELDS = Object.freeze({
  focusMemoryId: 'candidates', associations: 'candidates',
  limit: 'candidates/detail/maintenance 分页', offset: 'candidates/detail/maintenance 分页',
  viewId: 'candidates/detail/maintenance 分页', mode: 'maintenance',
});

/**
 * memory_observation agent-visible schema（RB3-03 与 Core 合同同步）。
 * sources/evidenceRefs/associations 均为严格对象（additionalProperties:false），
 * 不再以 additionalProperties:true 透传任意结构：来源 claim 只有
 * objectKey/stance 必填 + qualifierKey/aspectKey 可选，普通事实 claim 的
 * entityKey/temporal/relation/related* 在此位置非法。evidenceRefs.quote
 * 执行时必填非空逐字引文（缺失/空 Core 以 empty_quote 拒绝）。
 */
export function memoryObservationParameters() {
  const sourceClaim = {
    type: 'object',
    additionalProperties: false,
    required: ['objectKey', 'stance'],
    description: '仅 submit sources[].claim；普通 claim 字段不得放入。',
    properties: {
      objectKey: { type: 'string', minLength: 1, maxLength: 128, description: '来源主张的对象/值身份。' },
      qualifierKey: {
        type: ['string', 'null'], minLength: 1, maxLength: 128,
        description: '限定；null=显式无限定，省略=未知。',
      },
      aspectKey: { type: 'string', minLength: 1, maxLength: 128, description: '可选方面身份；未知时省略。' },
      stance: { type: 'string', enum: ['affirm', 'negate', 'uncertain'], description: '来源立场。' },
    },
  };
  const source = {
    type: 'object',
    additionalProperties: false,
    required: ['memoryId', 'revision', 'role'],
    description: 'submit 来源。',
    properties: {
      memoryId: { type: 'string', minLength: 1, maxLength: 512, description: '来源记忆 ID（回执原样）。' },
      revision: { type: 'integer', minimum: 1, description: '来源精确版本。' },
      role: { type: 'string', enum: [...OBSERVATION_SOURCE_ROLES], description: 'support 支持/contradict 反例/context 背景。' },
      required: { type: 'boolean', description: '可选必要来源（缺省 true）。' },
      aspects: {
        type: 'array', maxItems: 32,
        items: { type: 'string', minLength: 1, maxLength: 128 },
        description: '可选覆盖方面（对应 requiredAspects）。',
      },
      historical: { type: 'boolean', description: '可选历史来源（配合 historyMode=trajectory 且区间已结束）。' },
      claim: sourceClaim,
    },
  };
  const evidenceRef = {
    type: 'object',
    additionalProperties: false,
    required: ['eventId', 'quote', 'role'],
    description: 'submit 真人证据；每个 support 来源至少一条其版本证据。',
    properties: {
      eventId: { type: 'integer', minimum: 1, description: '证据事件 ID（回执原样）。' },
      quote: { type: 'string', minLength: 1, maxLength: MANAGE_LIMITS.quoteMax, description: '必填逐字引文。' },
      role: {
        type: 'string', enum: [...EVIDENCE_ROLES],
        description: '必填 direct|support|correction；与 sources[].role 勿混。',
      },
    },
  };
  const association = {
    type: 'object',
    additionalProperties: false,
    required: ['memoryId'],
    description: 'candidates 关联。',
    properties: {
      memoryId: { type: 'string', minLength: 1, maxLength: 512, description: '关联记忆 ID。' },
      facetKey: { type: 'string', minLength: 1, maxLength: 128, description: '可选已确认 facetKey。' },
      entityId: { type: 'string', minLength: 1, maxLength: 512, description: '可选已确认 entityId。' },
    },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['candidates', 'submit', 'detail', 'maintenance'], description: 'candidates 发现/detail 身份/submit 提交/maintenance 待核验。' },
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: 'candidates/submit 必填；与 scopeId 成对。' },
      scopeId: { type: 'string', minLength: 1, maxLength: 512, description: '同 scope；global 用 *。' },
      focusMemoryId: { type: 'string', minLength: 1, maxLength: 512, description: 'candidates 专有：焦点 ID。' },
      topicKey: { type: 'string', minLength: 1, maxLength: 128, description: 'submit 必填主题键；candidates 可选过滤。' },
      facetKey: { type: 'string', minLength: 1, maxLength: 128, description: 'submit 必填方面键；candidates 可选过滤。' },
      entityId: { type: 'string', minLength: 1, maxLength: 512, description: 'candidates/submit 可选实体 ID。' },
      granularity: { type: 'string', enum: ['overview', 'aspect', 'detail'], description: 'submit 可选粒度。' },
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'submit 可选分类。' },
      text: { type: 'string', minLength: 1, maxLength: 8000, description: 'submit 必填正文（有界，不夸大样本）。' },
      keywords: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 }, description: 'submit 可选关键词。' },
      sources: {
        type: 'array', maxItems: 100, items: source,
        description: 'submit 必填（至少两条 support）。',
      },
      evidenceRefs: {
        type: 'array', maxItems: 100, items: evidenceRef,
        description: 'submit 必填证据。',
      },
      identityId: {
        type: 'string', minLength: 1, maxLength: 512,
        description: 'detail 必填身份；submit 可选只读一致性核对，不取代 scope/topicKey/facetKey/granularity。',
      },
      mode: {
        type: 'string', enum: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
        description: 'maintenance 专有模式；foreground=待核验事项。',
      },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'candidates/detail/maintenance 分页条数。' },
      offset: { type: 'integer', minimum: 0, maximum: 10000, description: '分页偏移；续页携 viewId。' },
      viewId: { type: 'string', minLength: 1, maxLength: 512, description: '续页 viewId（回执原样，首读省略）。' },
      expectedGeneration: { type: 'integer', minimum: 0, maximum: 1000000, description: 'submit 可选乐观并发代次。' },
      reverify: { type: 'boolean', description: 'submit 可选：重新核验身份。' },
      validFromMs: { type: ['integer', 'null'], description: 'submit 可选有效起始 ms；null=清除。' },
      validToMs: { type: ['integer', 'null'], description: 'submit 可选有效截止 ms；null=清除。' },
      requiredAspects: {
        type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 128 },
        description: 'submit 可选必要方面，support aspects 逐项覆盖。',
      },
      confirmedSynonymFacetKey: { type: 'string', minLength: 1, maxLength: 128, description: 'submit 可选已确认同义 facetKey。' },
      historyMode: { type: 'string', enum: ['current', 'trajectory'], description: 'submit 可选；trajectory 逐源声明 historical。' },
      associations: { type: 'array', maxItems: 100, items: association, description: 'candidates 专有。' },
    },
    // HF11-03 轻量 action 条件：共用顶层 properties，分支仅放 required
    // （与 memory_manage anyOf 同先例）；forbidden 不用 not 分支（宿主转换
    // 未验证），由字段标注 + validateObservationShape 统一拒绝。
    anyOf: ['candidates', 'detail', 'submit'].map((action) => ({
      properties: { action: { const: action } },
      required: ['action', ...OBSERVATION_ACTION_FIELDS[action].required],
    })).concat([{ properties: { action: { const: 'maintenance' } }, required: ['action'] }]),
  };
}

function normalizedKeyOk(v, max) {
  if (typeof v !== 'string' || v.length < 1 || v.length > max) return false;
  // 与 Core normalizeSubjectKey 同口径：规范化后为空（如纯标点）Core 必拒。
  const key = v.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '_')
    .replace(/[^a-z0-9_.\-\u3400-\u9fff\u3041-\u30ff]/g, '');
  return key.length >= 1 && key.length <= 128;
}

/**
 * Observation 形状预校验（RB3-03）：只校验 sources/evidenceRefs/associations
 * 的字段集合、嵌套位置与合法值，镜像 Core normalizeClaimDeclaration /
 * ObservationSubmitInput；业务裁决（独立支持数、版本、资格、证据真实性）
 * 仍归 Core。返回 null=合法（原样透传）；否则 { field, message, context }，
 * message 给具体字段位置与修正提示。混入普通事实 claim 字段时明确指出
 * 应删除并改用哪套结构，不接受未知字段、不静默丢弃。
 * HF6 P0：evidenceRefs[i].eventId/quote/role 全部显式必填，role 缺失/
 * null/非法本地结构化拒绝（精确 evidenceRefs[i].role，不推定 direct、
 * 不调 Core）；quote 缺失/null/空同样本地拒绝并指 empty_quote 修正路径。
 * action=submit 时另校验必填矩阵 scope/scopeId/topicKey/facetKey/text/
 * sources/evidenceRefs 与 granularity/kind/historyMode 枚举，与 Core
 * assertObservationSubmitInput 同合同（业务裁决仍归 Core）。
 * HF7-01：submit 携 identityId（非空字符串）合法，只作 Core 只读一致性
 * 核对；其他 action 专属字段 submit 携入在此明确拒绝并指明归属。
 */
export function validateObservationShape(args) {
  // HF11-03 统一拒绝：field + 实际 action + 字段允许动作 + 合法修正
  // nextStep；不吞非法字段、不自动改 action、不放松校验。
  const action = isPlainObject(args) && typeof args.action === 'string' ? args.action : null;
  const bad = (field, message, nextStep) => {
    const root = String(field).split(/[.[]/)[0];
    return {
      field,
      message,
      context: { field, action, allowedActions: observationAllowedActions(root) },
      nextStep: nextStep
        ?? `按 ${field} 位置修正后重提；不要原样重试、改 action 或换工具绕过。`,
    };
  };
  const crossAction = (field, belongs) => bad(
    field,
    `${action} 不接受字段 ${field}（属于 ${belongs}），请删除后重提。`,
    `删除 ${field}，保留 ${action} 合法字段${action === 'submit' ? '（含 sources/evidenceRefs 证据）' : ''}后重提；不要改 action 或换工具绕过。`,
  );
  if (!isPlainObject(args)) return null; // 顶层形状由调用方既有校验处理
  // candidates/detail：mode 专属 maintenance，先于必填给出归属拒绝；
  // 必填矩阵与 Core 同合同（缺失原由 Core 拒绝，现前置统一格式）。
  if (action === 'candidates' || action === 'detail') {
    if (args.mode !== undefined) return crossAction('mode', 'maintenance');
  }
  if (action === 'candidates') {
    if (!MEMORY_SCOPES.includes(args.scope)) {
      return bad('scope', `scope 必填 ${MEMORY_SCOPES.join('|')}（candidates 与 scopeId 成对）。`);
    }
    if (!checkReqString(args.scopeId, 512)) return bad('scopeId', 'scopeId 必填非空字符串（global 用 *）。');
  }
  if (action === 'detail' && !checkReqString(args.identityId, 512)) {
    return bad('identityId', 'identityId 必填非空字符串（candidates/foreground 回执原样）。');
  }
  if (action === 'maintenance') {
    if (args.mode !== undefined && !OBSERVATION_MAINTENANCE_MODES.includes(args.mode)) {
      return bad('mode', `mode 必须是 ${OBSERVATION_MAINTENANCE_MODES.join('|')}。`);
    }
    if (args.mode === 'rescan') {
      if (!MEMORY_SCOPES.includes(args.scope)) {
        return bad('scope', `rescan 需要 scope（${MEMORY_SCOPES.join('|')}）与 scopeId 成对。`);
      }
      if (!checkReqString(args.scopeId, 512)) return bad('scopeId', 'rescan 需要 scopeId（global 用 *）。');
    }
  }
  if (args.action === 'submit') {
    // submit 必填矩阵（与 Core 同合同；granularity/kind/historyMode 可选
    // 保持既有缺省，scope/scopeId 成对与 global<=>* 由 tools.js 既有校验）。
    if (!MEMORY_SCOPES.includes(args.scope)) {
      return bad('scope', `scope 必填 ${MEMORY_SCOPES.join('|')}。`);
    }
    if (!checkReqString(args.scopeId, 512)) return bad('scopeId', 'scopeId 必填非空字符串（global 用 *）。');
    if (!normalizedKeyOk(args.topicKey, 256)) return bad('topicKey', 'topicKey 必填 1..256 字符且规范化后非空的主题键。');
    if (!normalizedKeyOk(args.facetKey, 128)) return bad('facetKey', 'facetKey 必填 1..128 字符且规范化后非空的认知方面键。');
    if (!checkReqString(args.text, 8000) || args.text.trim().length === 0) {
      return bad('text', 'text 必填非空归纳正文（≤8000 字）。');
    }
    if (args.granularity !== undefined && !['overview', 'aspect', 'detail'].includes(args.granularity)) {
      return bad('granularity', 'granularity 必须是 overview|aspect|detail（省略缺省 aspect）。');
    }
    if (args.kind !== undefined && !MEMORY_KINDS.includes(args.kind)) {
      return bad('kind', `kind 必须是 ${MEMORY_KINDS.join('|')}。`);
    }
    if (args.historyMode !== undefined && !['current', 'trajectory'].includes(args.historyMode)) {
      return bad('historyMode', 'historyMode 必须是 current|trajectory。');
    }
    if (!Array.isArray(args.sources)) {
      return bad('sources', 'sources 必填来源事实数组（每项 {memoryId,revision,role}）。');
    }
    if (!Array.isArray(args.evidenceRefs)) {
      return bad('evidenceRefs', 'evidenceRefs 必填真人证据引用数组（每项 {eventId,quote,role}，三字段全必填）。');
    }
    // HF7-01：identityId 兼容形状（一致性由 Core 核对，本地只查形状）；
    // 其他 action 专属字段明确拒绝，不透传给 Core 变成未知字段误报。
    if (args.identityId !== undefined && !checkReqString(args.identityId, 512)) {
      return bad('identityId',
        'identityId 必须是 1..512 字符字符串（detail/foreground 回执原样；submit 只作一致性核对，不取代 scope/topicKey/facetKey/granularity）。');
    }
    // 不适用字段拒绝放在嵌套形状校验之后（函数尾）：嵌套非法时先给
    // 精确位置（如 associations[0].claim），形态合法仍在此后被拒。
  }
  if (args.claim !== undefined) {
    return bad('claim',
      'claim 不在 memory_observation 顶层：归纳来源声明放在 sources[i].claim，且只有 objectKey/stance 必填 + qualifierKey/aspectKey 可选；'
      + 'entityKey/temporal/relation/relatedMemoryId/relatedRevision 是 memory_manage 普通事实 claim 字段，不要带入归纳提交。');
  }
  if (args.sources !== undefined) {
    if (!Array.isArray(args.sources)) return bad('sources', 'sources 必须是来源事实数组。');
    for (let i = 0; i < args.sources.length; i += 1) {
      const s = args.sources[i];
      const at = `sources[${i}]`;
      if (!isPlainObject(s)) return bad(at, `${at} 必须是对象 {memoryId,revision,role,...}。`);
      for (const k of Object.keys(s)) {
        if (!OBSERVATION_SOURCE_FIELDS.includes(k)) {
          const hint = FACT_CLAIM_ONLY_FIELDS.includes(k) || OBSERVATION_SOURCE_CLAIM_FIELDS.includes(k)
            ? ` ${k} 不是来源层字段：来源声明写在 ${at}.claim（仅 objectKey/qualifierKey/aspectKey/stance），普通事实 claim 字段 entityKey/temporal/relation/related* 不得带入归纳。`
            : ` 来源只接受 ${OBSERVATION_SOURCE_FIELDS.join('/')}。`;
          return bad(`${at}.${k}`, `${at} 含未知字段 ${k}。${hint}`);
        }
      }
      if (!checkReqString(s.memoryId, 512)) return bad(`${at}.memoryId`, `${at}.memoryId 必填非空字符串（candidates/detail/检索回执原样）。`);
      if (!Number.isSafeInteger(s.revision) || s.revision < 1) {
        return bad(`${at}.revision`, `${at}.revision 必填正整数（来源精确版本，刚查到的 revision）。`);
      }
      if (!OBSERVATION_SOURCE_ROLES.includes(s.role)) {
        return bad(`${at}.role`, `${at}.role 必须是 ${OBSERVATION_SOURCE_ROLES.join('|')}。`);
      }
      for (const k of ['required', 'historical']) {
        if (s[k] !== undefined && s[k] !== null && typeof s[k] !== 'boolean') {
          return bad(`${at}.${k}`, `${at}.${k} 必须是布尔值。`);
        }
      }
      if (s.aspects !== undefined && s.aspects !== null) {
        if (!Array.isArray(s.aspects) || s.aspects.length > 32
          || s.aspects.some((a) => !normalizedKeyOk(a, 128))) {
          return bad(`${at}.aspects`, `${at}.aspects 必须是 ≤32 项、每项 1..128 字符且规范化后非空的方面键数组。`);
        }
      }
      if (s.claim !== undefined) {
        const c = s.claim;
        const cat = `${at}.claim`;
        if (!isPlainObject(c)) {
          return bad(cat, `${cat} 必须是对象 {objectKey,stance,qualifierKey?,aspectKey?}；不声明时整体省略 claim，不要填 null。`);
        }
        for (const k of Object.keys(c)) {
          if (!OBSERVATION_SOURCE_CLAIM_FIELDS.includes(k)) {
            const hint = FACT_CLAIM_ONLY_FIELDS.includes(k)
              ? ` ${k} 是 memory_manage 普通事实 claim 字段，不属于 Observation 来源 claim，请删除；主题/方面由 topicKey/facetKey 与 ${cat}.aspectKey 表达，主体由来源 memoryId/entityId 表达。`
              : ` 来源 claim 只接受 ${OBSERVATION_SOURCE_CLAIM_FIELDS.join('/')}。`;
            return bad(`${cat}.${k}`, `${cat} 含未知字段 ${k}。${hint}`);
          }
        }
        if (!normalizedKeyOk(c.objectKey, 128)) {
          return bad(`${cat}.objectKey`, `${cat}.objectKey 必填 1..128 字符且规范化后非空（来源主张的对象/值身份）。`);
        }
        if (!['affirm', 'negate', 'uncertain'].includes(c.stance)) {
          return bad(`${cat}.stance`, `${cat}.stance 必填 affirm|negate|uncertain。`);
        }
        if (c.qualifierKey !== undefined && c.qualifierKey !== null && !normalizedKeyOk(c.qualifierKey, 128)) {
          return bad(`${cat}.qualifierKey`, `${cat}.qualifierKey 必须是 1..128 字符、null（显式无限定）或省略（未知）。`);
        }
        if (c.aspectKey !== undefined && !normalizedKeyOk(c.aspectKey, 128)) {
          return bad(`${cat}.aspectKey`, `${cat}.aspectKey 必须是 1..128 字符；未知时省略，不要填 null。`);
        }
      }
    }
  }
  if (args.evidenceRefs !== undefined) {
    if (!Array.isArray(args.evidenceRefs)) return bad('evidenceRefs', 'evidenceRefs 必须是真人证据引用数组。');
    for (let i = 0; i < args.evidenceRefs.length; i += 1) {
      const r = args.evidenceRefs[i];
      const at = `evidenceRefs[${i}]`;
      if (!isPlainObject(r)) return bad(at, `${at} 必须是对象 {eventId,quote,role}。`);
      for (const k of Object.keys(r)) {
        if (!['eventId', 'quote', 'role'].includes(k)) {
          return bad(`${at}.${k}`, `${at} 含未知字段 ${k}；证据引用只接受 eventId/quote/role。`);
        }
      }
      if (!Number.isSafeInteger(r.eventId) || r.eventId < 1) {
        return bad(`${at}.eventId`, `${at}.eventId 必填正整数（memory_evidence/detail 来源回执原样，不得补造）。`);
      }
      if (typeof r.quote !== 'string' || r.quote.trim().length === 0 || r.quote.length > MANAGE_LIMITS.quoteMax) {
        return bad(`${at}.quote`,
          `${at}.quote 必填非空逐字引文（≤${MANAGE_LIMITS.quoteMax}，empty_quote）：取 memory_evidence 返回 text 中的原文片段原样填入，不要填空字符串或摘要。`);
      }
      if (!EVIDENCE_ROLES.includes(r.role)) {
        return bad(`${at}.role`,
          `${at}.role 必填 ${EVIDENCE_ROLES.join('|')}（证据角色显式必填：direct=真人原话直接陈述/support=支持性证据/correction=纠正性证据；缺失不推定 direct，请按该证据真实角色补齐这一字段后重提，不要原样重试。与 sources[i].role 的 support|contradict|context 是两套枚举，不要混用）。`);
      }
    }
  }
  if (args.associations !== undefined) {
    if (!Array.isArray(args.associations)) return bad('associations', 'associations 必须是关联数组。');
    for (let i = 0; i < args.associations.length; i += 1) {
      const a = args.associations[i];
      const at = `associations[${i}]`;
      if (!isPlainObject(a)) return bad(at, `${at} 必须是对象 {memoryId,facetKey?,entityId?}。`);
      for (const k of Object.keys(a)) {
        if (!['memoryId', 'facetKey', 'entityId'].includes(k)) {
          return bad(`${at}.${k}`, `${at} 含未知字段 ${k}；关联只接受 memoryId/facetKey/entityId。`);
        }
      }
      if (!checkReqString(a.memoryId, 512)) return bad(`${at}.memoryId`, `${at}.memoryId 必填非空字符串。`);
      if (a.facetKey !== undefined && a.facetKey !== null && !checkReqString(a.facetKey, 128)) {
        return bad(`${at}.facetKey`, `${at}.facetKey 必须是非空字符串（≤128）。`);
      }
      if (a.entityId !== undefined && a.entityId !== null && !checkReqString(a.entityId, 512)) {
        return bad(`${at}.entityId`, `${at}.entityId 必须是非空字符串。`);
      }
    }
  }
  if (args.action === 'submit') {
    for (const k of Object.keys(args)) {
      const belongs = OBSERVATION_SUBMIT_INAPPLICABLE_FIELDS[k];
      if (belongs !== undefined) return crossAction(k, belongs);
    }
  }
  if (args.action === 'maintenance' && args.mode === 'foreground') {
    const allowed = new Set(['action', 'mode',
      ...OBSERVATION_MAINTENANCE_MODE_FIELDS.foreground.optional]);
    for (const k of Object.keys(args)) {
      if (!allowed.has(k)) {
        const belongs = observationAllowedActions(k);
        return bad(k,
          `foreground 不接受字段 ${k}${belongs.length > 0 ? `（属于 ${belongs.join('/')}）` : ''}，请删除后重提。`,
          `删除 ${k}，foreground 只保留 scope/scopeId/limit/offset/viewId 后重提；不要改 mode 或换工具绕过。`);
      }
    }
  }
  // 未知顶层字段明确拒绝不透传（claim 已在上方给专用修正路径）。
  for (const k of Object.keys(args)) {
    if (!OBSERVATION_ALL_FIELDS.includes(k)) {
      return bad(k, `${action ?? 'memory_observation'} 不接受未知字段 ${k}，请删除后重提。`,
        `删除未知字段 ${k} 后按 ${action ?? '原 action'} 合法字段重提；不要换工具绕过。`);
    }
  }
  return null;
}

const OP_FIELDS = new Set([
  'opId', 'action', 'targetId', 'expectedRevision', 'kind', 'scope', 'scopeId',
  'subjectKey', 'text', 'keywords', 'evidenceRefs', 'validFromMs', 'validToMs', 'reason', 'claim',
]);
const ID_CONTROL_RE = /[\u0000-\u001f]/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function checkReqString(v, max) {
  return typeof v === 'string' && v.length >= 1 && v.length <= max;
}
function checkReqId(v, max) {
  return checkReqString(v, max) && !ID_CONTROL_RE.test(v);
}

/**
 * 执行前预校验：逐项镜像 Core parseCollaborativeBatch 的入参语义。
 * 返回 null=合法（原样透传 Core）；否则 { field, message, context }。
 * 只校验形状/必填/合法值，不做业务裁决（权限、冲突、证据真实性仍归 Core）。
 */
export function validateManageOperations(batchId, operations) {
  // HF11-03 统一拒绝格式：field + context.action + 合法修正 nextStep。
  const bad = (field, message, context = {}) => ({
    field, message, context,
    nextStep: `按 ${field} 位置修正参数后以同一 batchId/opId 重提；不要原样重试或改走 create 绕过。`,
  });
  if (!checkReqId(batchId, MANAGE_LIMITS.batchIdMax)) {
    return bad('batchId', `batchId 必须是非空字符串（≤${MANAGE_LIMITS.batchIdMax}，不含控制字符）。`);
  }
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MANAGE_LIMITS.maxOperations) {
    return bad('operations', `operations 必须是 1..${MANAGE_LIMITS.maxOperations} 项数组（续页时传 receiptOffset）。`);
  }
  const seen = new Set();
  for (let idx = 0; idx < operations.length; idx += 1) {
    const o = operations[idx];
    const at = `operations[${idx}]`;
    if (!isPlainObject(o)) return bad(at, `${at} 必须是对象。`, { index: idx });
    for (const k of Object.keys(o)) {
      if (!OP_FIELDS.has(k)) return bad(`${at}.${k}`, `${at} 含未知字段 ${k}。`, { index: idx, opId: o.opId ?? null });
    }
    const ctx = { index: idx, opId: typeof o.opId === 'string' ? o.opId : null, action: o.action ?? null };
    if (!checkReqId(o.opId, MANAGE_LIMITS.opIdMax)) return bad(`${at}.opId`, `${at}.opId 必须是非空字符串（≤${MANAGE_LIMITS.opIdMax}）。`, ctx);
    if (seen.has(o.opId)) return bad(`${at}.opId`, `opId 重复：${o.opId}。`, ctx);
    seen.add(o.opId);
    if (!MANAGE_ACTIONS.includes(o.action)) {
      return bad(`${at}.action`, `${at}.action 必须是 ${MANAGE_ACTIONS.join('|')}。`, ctx);
    }
    if (!MEMORY_SCOPES.includes(o.scope)) {
      return bad(`${at}.scope`, `${at}.scope 必须是 ${MEMORY_SCOPES.join('|')}。`, ctx);
    }
    if (!checkReqId(o.scopeId, MANAGE_LIMITS.scopeIdMax)) return bad(`${at}.scopeId`, `${at}.scopeId 必须是非空字符串。`, ctx);
    if (o.scope === 'global' && o.scopeId !== '*') return bad(`${at}.scopeId`, 'global 作用域的 scopeId 必须是 *。', ctx);
    if (o.scope !== 'global' && o.scopeId === '*') return bad(`${at}.scopeId`, '非 global 作用域的 scopeId 不能是 *。', ctx);
    if (!checkReqString(o.reason, MANAGE_LIMITS.reasonMax)) return bad(`${at}.reason`, `${at}.reason 必须是非空字符串（≤${MANAGE_LIMITS.reasonMax}）。`, ctx);
    // 可选字段：null/undefined=未提供（Core 语义），提供则必须合法。
    if (o.targetId !== undefined && o.targetId !== null && !checkReqId(o.targetId, MANAGE_LIMITS.targetIdMax)) {
      return bad(`${at}.targetId`, `${at}.targetId 必须是非空字符串。`, ctx);
    }
    if (o.expectedRevision !== undefined && o.expectedRevision !== null
      && (!Number.isSafeInteger(o.expectedRevision) || o.expectedRevision < 1)) {
      return bad(`${at}.expectedRevision`, `${at}.expectedRevision 必须是正整数（目标当前精确版本）。`, ctx);
    }
    if (o.kind !== undefined && o.kind !== null && !MEMORY_KINDS.includes(o.kind)) {
      return bad(`${at}.kind`, `${at}.kind 必须是 ${MEMORY_KINDS.join('|')}。`, ctx);
    }
    if (o.subjectKey !== undefined && o.subjectKey !== null && !checkReqString(o.subjectKey, MANAGE_LIMITS.subjectKeyMax)) {
      return bad(`${at}.subjectKey`, `${at}.subjectKey 必须是非空字符串（≤${MANAGE_LIMITS.subjectKeyMax}）。`, ctx);
    }
    if (o.text !== undefined && o.text !== null
      && (!checkReqString(o.text, MANAGE_LIMITS.textMax) || o.text.trim().length === 0)) {
      return bad(`${at}.text`, `${at}.text 必须是非空正文（≤${MANAGE_LIMITS.textMax} 字）。`, ctx);
    }
    if (o.keywords !== undefined && o.keywords !== null) {
      if (!Array.isArray(o.keywords) || o.keywords.length > MANAGE_LIMITS.keywordsMaxItems
        || o.keywords.some((x) => !checkReqString(x, MANAGE_LIMITS.keywordMax))) {
        return bad(`${at}.keywords`, `${at}.keywords 必须是 ≤${MANAGE_LIMITS.keywordsMaxItems} 项、每项 ≤${MANAGE_LIMITS.keywordMax} 字的字符串数组。`, ctx);
      }
    }
    for (const k of ['validFromMs', 'validToMs']) {
      if (o[k] !== undefined && o[k] !== null && !Number.isSafeInteger(o[k])) {
        return bad(`${at}.${k}`, `${at}.${k} 必须是安全整数或 null。`, ctx);
      }
    }
    if (o.validFromMs != null && o.validToMs != null && o.validFromMs >= o.validToMs) {
      return bad(`${at}.validFromMs`, 'validFromMs 必须早于 validToMs。', ctx);
    }
    // evidenceRefs
    let refs = [];
    if (o.evidenceRefs !== undefined && o.evidenceRefs !== null) {
      if (!Array.isArray(o.evidenceRefs) || o.evidenceRefs.length > MANAGE_LIMITS.evidenceRefsMax) {
        return bad(`${at}.evidenceRefs`, `${at}.evidenceRefs 必须是 ≤${MANAGE_LIMITS.evidenceRefsMax} 项数组。`, ctx);
      }
      refs = o.evidenceRefs;
      for (let j = 0; j < refs.length; j += 1) {
        const r = refs[j];
        const rat = `${at}.evidenceRefs[${j}]`;
        if (!isPlainObject(r)) return bad(rat, `${rat} 必须是对象。`, ctx);
        for (const k of Object.keys(r)) {
          if (!['eventId', 'quote', 'role'].includes(k)) return bad(`${rat}.${k}`, `${rat} 含未知字段 ${k}。`, ctx);
        }
        if (!Number.isSafeInteger(r.eventId) || r.eventId < 1) {
          return bad(`${rat}.eventId`, `${rat}.eventId 必须是正整数（来自 memory_evidence，不得补造）。`, ctx);
        }
        if (r.quote !== undefined && r.quote !== null
          && (typeof r.quote !== 'string' || r.quote.trim().length === 0 || r.quote.length > MANAGE_LIMITS.quoteMax)) {
          return bad(`${rat}.quote`,
            `${rat}.quote 必须是非空逐字引文（≤${MANAGE_LIMITS.quoteMax}）：取 memory_evidence 返回 text 中的原文片段原样填入，不要填空字符串或摘要；空 quote 会被 Core 以 empty_quote 拒绝。`, ctx);
        }
        if (r.role !== undefined && r.role !== null && !EVIDENCE_ROLES.includes(r.role)) {
          return bad(`${rat}.role`, `${rat}.role 必须是 ${EVIDENCE_ROLES.join('|')}（缺省 direct）。`, ctx);
        }
      }
    }
    // RB2-01/HF8-01 claim 预校验：与 memory_update 共用 validateFactClaim
    // （镜像 Core parseFactClaim 形状；业务裁决仍归 Core）。
    const claimInvalid = validateFactClaim(o.claim, `${at}.claim`);
    if (claimInvalid !== null) return bad(claimInvalid.field, claimInvalid.message, ctx);
    // 必填矩阵（null 视为未提供，与 Core 一致）
    for (const field of MANAGE_REQUIRED[o.action]) {
      if (field === 'evidenceRefs') {
        if (refs.length === 0) {
          return bad(`${at}.evidenceRefs`, `${o.action} 必填 evidenceRefs（协作写入必须有可核验证据，先用 memory_evidence 取证）。`, ctx);
        }
      } else if (o[field] === undefined || o[field] === null) {
        return bad(`${at}.${field}`, `${o.action} 必填 ${field}。`, ctx);
      }
    }
  }
  return null;
}

/**
 * 统一结构化错误回执。envelope 顶层 ok/status/message 保持旧形状；
 * data.error = { type, code, reason, context, nextStep, retryable, terminal }，
 * 同时保留旧 data.code / data.retryable / data.detail / data.reason（按需）兼容旧调用者。
 * type 区分：invalid_input 参数 / version_conflict 需重读版本 / evidence_pending 待摄入 /
 * unavailable 不可用 / permission_denied 权限 / terminal 永久终止（不可表达/不可重放）/
 * cancelled 已取消。retryable=true 仅表示同条件有限重试可能成功；terminal=true 表示
 * 本轮记忆子任务应正常结束，不要换工具/改字段循环探查。
 */
export function structuredError({ status, type, code, message, context = {}, nextStep, retryable = false, terminal = false, legacy = {} }) {
  return {
    ok: false,
    status,
    message,
    data: {
      code,
      retryable,
      error: { type, code, reason: message, context, nextStep, retryable, terminal },
      ...legacy,
    },
  };
}

const NEXT_STEPS = Object.freeze({
  invalid_input: '按工具 schema 修正参数后重新提交；不要原样重试，也不要改走其他工具绕过。',
  version_conflict: '重新读取目标当前版本与正文（memory_search/memory_detail/task_get），基于最新 revision 再判断；不要用旧版本强写或反复试探。',
  evidence_pending: '证据尚未摄入：保留同一 batchId/opId，稍后原样重提；不要补造 eventId，也不要新建批次重复提交。',
  unavailable: 'Core/能力暂时不可用：正常降级回复，不把不可用说成没有记忆；稍后有限重试，不要连续轮询。',
  permission_denied: '权限/授权不满足：本轮记忆子任务正常结束，如实说明；不要换工具、改字段或探查文件寻找替代路径，用户控制走既有正式路径。',
  terminal: '该操作不可表达或不可重放：本轮记忆子任务正常结束，如实说明；不要循环排列工具或反复提交同一内容。',
  cancelled: '调用已取消：不要自动重试，按用户当前意图决定是否重新发起。',
});

/** Core/传输错误码 → 结构化类型与下一步（HTTP 状态与业务状态分离，code 以业务码为准）。 */
export function classifyCoreError(err) {
  const code = typeof err?.code === 'string' ? err.code : 'unknown';
  const retryable = err?.retryable === true;
  let type;
  if (code === 'INVALID_INPUT' || code === 'INVALID_HASH' || code === 'PAYLOAD_TOO_LARGE') type = 'invalid_input';
  else if (['OPERATION_CONFLICT', 'TASK_CONFLICT', 'CHECKPOINT_CONFLICT', 'USAGE_CONFLICT', 'PLAN_STALE', 'PLAN_EXPIRED', 'EPOCH_MISMATCH'].includes(code)) type = 'version_conflict';
  else if (code === 'UNAUTHORIZED' || code === 'NOT_CONFIGURED') type = 'permission_denied';
  else if (code === 'CAPABILITY_UNSUPPORTED' || code === 'API_VERSION_UNSUPPORTED') type = 'terminal';
  else if (code === 'CANCELLED') type = 'cancelled';
  else if (['CORE_UNAVAILABLE', 'STORE_UNAVAILABLE', 'CORE_NOT_READY', 'TIMEOUT', 'QUEUE_BUSY', 'BUDGET_EXHAUSTED', 'STORAGE_FULL', 'LOCK_HELD', 'BAD_RESPONSE', 'INTERNAL', 'ARCHIVE_CORRUPT'].includes(code) || code.startsWith('HTTP_')) type = 'unavailable';
  else if (code === 'NOT_FOUND' || code === 'ATTACHMENT_MISSING' || code === 'ATTACHMENT_QUOTA') type = 'terminal';
  else type = retryable ? 'unavailable' : 'terminal';
  // RB3-03 回执指导缺口：Core 业务原因已指明具体字段/对象时，给可执行的
  // 修正路径而非泛化 invalid_input/terminal 文案；type/code/terminal 不变。
  const detail = typeof err?.message === 'string' ? err.message : '';
  let nextStep = NEXT_STEPS[type];
  if (/(submit|candidates|detail|maintenance) 不接受字段 (\w+)/.test(detail)) {
    nextStep = '跨 action 字段混入：删除回执指出的字段，保留实际 action 的合法字段（含已取证据）后重提；不要改 action 或换工具绕过。';
  } else if (/evidenceRefs\[\d+\]\.role/.test(detail)) {
    nextStep = 'evidenceRefs[i].role 缺失或非法：按回执指出的下标补齐该证据的真实角色 direct（真人原话直接陈述）|support（支持性证据）|correction（纠正性证据）后重提；不要推定 direct、不要原样重试，也不要与 sources[i].role（support|contradict|context）混用。';
  } else if (/sources\[\d+\]\.role/.test(detail)) {
    nextStep = 'sources[i].role 缺失或非法：按回执指出的下标填来源角色 support|contradict|context 后重提；与 evidenceRefs[i].role（direct|support|correction）是两套枚举，不要混用。';
  } else if (/empty_quote:\d+/.test(detail)) {
    nextStep = 'evidenceRefs.quote 为空（empty_quote）：先用 memory_evidence(targetMemoryId,targetRevision) 按目标身份/精确版本重读绑定证据，取得 linkedToTarget 项原文 text，把其中逐字片段原样填入对应 evidenceRefs[i].quote 后重提；不要填 memory_detail 摘要、不要补造或拼接 eventRef，取不到原文就如实说明暂未提交。';
  } else if (/quote_mismatch:\d+/.test(detail)) {
    nextStep = 'evidenceRefs.quote 与事件原文不一致（quote_mismatch）：按目标身份/版本用 memory_evidence(targetMemoryId,targetRevision) 重读绑定证据，复制 linkedToTarget 项 text 的逐字片段（不改写、不拼接、不用 memory_detail 摘要）填入对应 evidenceRefs[i].quote 后重提；目标 stale/unavailable 或仍不一致则停止该写入并如实说明，不要拼造 eventRef。';
  } else if (/claim 未知字段|claim 含未知字段|\.claim 含未知字段/.test(detail)) {
    nextStep = 'claim 字段混用：memory_observation sources[i].claim 只有 objectKey/stance 必填 + qualifierKey/aspectKey 可选，删除 entityKey/temporal/relation/relatedMemoryId/relatedRevision；memory_manage operations[i].claim 则是 aspectKey/objectKey/stance 必填 + 上述可选字段。按工具 schema 修正后重提，不要原样重试。';
  } else if (/evidence_required_for_substantive_revision/.test(detail)) {
    nextStep = '实质内容修订缺少合法新证据、未提交（旧证据不能支持新主张）：确认当轮真人消息已摄入后，以 memory_update revise 携 claim（可选）重试，Adapter 会自动携当轮逐字证据；不要改走 create 建并列记录，也不要把旧事件当新证据。';
  } else if (/cursor 与当前查询条件不匹配|cursor 无法解析|cursor 结构非法|cursor 缺少 native_seq/.test(detail)) {
    nextStep = '分页游标与当前查询/分支不匹配：主游标只放 cursor，未索引尾部 nextCursor 只放 tailCursor（首查须 scanUnindexedTail=true），子串 nextCursor 只放 substringCursor，且 query/过滤/分支开关须与首查完全一致；不要混用分支游标，无法确认来源时从首查重新开始。';
  } else if (code === 'NOT_FOUND') {
    nextStep = '目标不存在（NOT_FOUND）：核对 ID 是否来自刚返回的正式回执且原样未改（history_read 的 sourceId/conversationId/eventKey/eventId 四字段须同属同一条 history_search 结果；memory_detail 用检索回执 memoryId；observation detail 用 candidates/foreground 回执 identityId；submit 来源用 candidates 的 memoryId+revision）。不要拼造、混用不同条目的字段或换 ID 轮询；核对后仍不存在就如实说明未查到并结束该子任务。';
  }
  return {
    type,
    code,
    retryable,
    terminal: type === 'terminal' || type === 'permission_denied' || type === 'cancelled',
    nextStep,
  };
}

export { NEXT_STEPS as ERROR_NEXT_STEPS };

function boundedString(v, max = 128) {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null;
}
function boundedStringArray(v, maxItems = 20, maxLen = 64) {
  if (!Array.isArray(v)) return null;
  return v.filter((x) => typeof x === 'string').slice(0, maxItems).map((x) => x.slice(0, maxLen));
}
function boolOrNull(v) {
  return typeof v === 'boolean' ? v : null;
}
function intOrNull(v) {
  return Number.isSafeInteger(v) ? v : null;
}

/** memory_observation maintenance 正式模式（与 Core http maintenance 分支同口径）。 */
export const OBSERVATION_MAINTENANCE_MODES = Object.freeze([
  'status', 'run', 'rescan', 'diagnostics', 'foreground',
]);

/**
 * umcm_status 精简摘要（显式 detail='summary' 视图，RB2-03）：固定字段、
 * 固定上限，合法结果恒可完整渲染，不靠扩大预算、不截断成无效 JSON；
 * 不含凭据、不含记忆正文、不含逐会话明细。无参调用恢复 Rework1 前旧完整
 * 形状（见 tools.js），本摘要只经显式 detail='summary' 获得，模型确需判断
 * 可用路径时读它，不为确认开关反复轮询。
 * 实际开关以 Core capabilities / Core status 的新鲜协商为准；协商失败记
 * 'unknown'（不伪造、不以静态配置冒充生效状态），本地开关与 Core 实际分别
 * 给出，有效可用性取两者与连接的合取。Core status 真实形状为 buildStatus
 * 顶层 workerState/extractQueue/schemaVersion（HF03 另加 extraction 解释
 * 字段），同时兼容 extract.workerState/extract.queue 的旧/模拟形状。
 */
export function buildStatusSummary(input) {
  const {
    config, connection, health, coreCapabilities, coreStatus,
    sourceId, registered, collectorStatus, guidanceMode,
  } = input;
  const conn = isPlainObject(connection) ? connection : {};
  const healthObj = isPlainObject(health) ? health : null;
  const caps = isPlainObject(coreCapabilities) ? coreCapabilities : null;
  const coreSt = isPlainObject(coreStatus) ? coreStatus : null;
  const ready = boolOrNull(healthObj?.ready) ?? boolOrNull(conn.ready);
  const connected = conn.state === 'connected' || healthObj !== null;
  const localCollaborative = config?.collaborativeEnabled === true;
  const localObservation = config?.observationEnabled === true;
  const coreCollaborative = caps === null ? null : boolOrNull(caps.enabled);
  const obsCaps = isPlainObject(caps?.observation) ? caps.observation : null;
  const coreObservation = obsCaps === null ? null : boolOrNull(obsCaps.enabled);
  const effective = (local, core) => (local && core === true && connected ? true : (local && core === null ? 'unknown' : false));
  const sessions = Array.isArray(collectorStatus?.sessions) ? collectorStatus.sessions : [];
  const sum = (key) => sessions.reduce((n, s) => n + (Number.isSafeInteger(s?.[key]) ? s[key] : 0), 0);
  const pendingIngestion = sum('queued');
  // 真实 Core /v1/status（buildStatus）：顶层 workerState / extractQueue /
  // schemaVersion；extract.* / storage.* 为兼容形状，两者都读、真实形状优先。
  const extractObj = isPlainObject(coreSt?.extract) ? coreSt.extract : null;
  const workerState = boundedString(coreSt?.workerState, 32) ?? boundedString(extractObj?.workerState, 32);
  const rawQueue = isPlainObject(coreSt?.extractQueue) ? coreSt.extractQueue
    : (isPlainObject(extractObj?.queue) ? extractObj.queue : null);
  const extractQueue = rawQueue === null ? null
    : Object.fromEntries(Object.entries(rawQueue).slice(0, 8)
      .filter(([, v]) => Number.isSafeInteger(v)).map(([k, v]) => [String(k).slice(0, 32), v]));
  const schemaVersion = boundedString(coreSt?.schemaVersion, 64)
    ?? boundedString(isPlainObject(coreSt?.storage) ? coreSt.storage.schemaVersion : null, 64);
  const maintenanceModes = boundedStringArray(obsCaps?.maintenanceModes, 8, 32);
  return {
    view: 'summary',
    connection: {
      state: boundedString(conn.state, 32) ?? 'unknown',
      configured: boolOrNull(conn.configured),
      ready,
      apiVersion: intOrNull(healthObj?.apiVersion) ?? intOrNull(conn.apiVersion),
      lastErrorCode: boundedString(conn.lastErrorCode, 64),
      consecutiveFailures: intOrNull(conn.consecutiveFailures),
    },
    health: healthObj === null ? null : {
      ready: boolOrNull(healthObj.ready),
      apiVersion: intOrNull(healthObj.apiVersion),
    },
    sourceId: boundedString(sourceId, 512),
    registered: boolOrNull(registered),
    protocol: {
      apiVersion: intOrNull(healthObj?.apiVersion) ?? intOrNull(conn.apiVersion),
      collaborativeProtocolVersion: intOrNull(caps?.protocolVersion),
      observationProtocolVersion: intOrNull(obsCaps?.protocolVersion),
      schemaVersion,
    },
    capabilities: {
      collaborative: {
        localEnabled: localCollaborative,
        coreEnabled: coreCollaborative ?? 'unknown',
        effective: effective(localCollaborative, coreCollaborative),
        scopes: boundedStringArray(caps?.scopes, 3, 32),
        operations: boundedStringArray(caps?.operations, 6, 32),
        maxOperations: intOrNull(caps?.maxOperations),
      },
      observation: {
        localEnabled: localObservation,
        coreEnabled: coreObservation ?? 'unknown',
        effective: effective(localObservation, coreObservation),
        recallEnabled: obsCaps === null ? 'unknown' : (boolOrNull(obsCaps.recallEnabled) ?? 'unknown'),
        operations: boundedStringArray(obsCaps?.operations, 4, 32),
        // 前台维护模式支持以 Core 能力协商声明为准；未声明记 unknown，
        // 不以本地开关或版本字符串冒充（调用时再按实际回执准确判定）。
        maintenanceModes,
        foregroundMaintenance: maintenanceModes === null ? 'unknown'
          : maintenanceModes.includes('foreground'),
      },
      extraction: {
        // 旧可选提取实际状态来自 Core status workerState（兼容 extract.workerState）；
        // 取不到如实 unknown，不推断。HF03 纯前台口径：主运行是当前前台 Agent
        // 语义判断 + Core 确定性维护，旧提取器默认关闭、非主路径；
        // paused_no_model 是预期状态（expected_foreground_only），不是故障、
        // 不阻塞前台写入/归纳/维护，不得据此要求启用后台模型或判维护失败。
        // extractQueue.pending 如实计数，不清空/吞掉/伪造静稳；与原始事件摄入、
        // 前台写入/归纳、确定性维护队列分别看。旧字段 workerState/extractQueue 原样保留。
        workerState: workerState ?? 'unknown',
        extractQueue,
        mode: 'legacy_optional',
        interpretation: workerState === 'paused_no_model' ? 'expected_foreground_only'
          : workerState === 'paused_budget' ? 'legacy_optional_paused_budget'
          : (workerState === 'idle' || workerState === 'running') ? 'legacy_optional_active'
          : 'unknown',
        blocksForegroundMaintenance: false,
        unresolvedConflicts: intOrNull(coreSt?.unresolvedConflicts),
      },
    },
    permissions: {
      // 有效权限可用性（不含授权短语本身）：明确控制仍需当轮真人授权，模型不能自声明。
      writePolicy: boundedString(config?.writePolicy, 32) ?? 'deny',
      explicitControlWrite: config?.writePolicy === 'human_turn' ? 'human_turn_phrase_required' : 'denied',
      collaborativeWrite: effective(localCollaborative, coreCollaborative),
      observationWrite: effective(localObservation, coreObservation),
      historyOriginalPolicy: boundedString(config?.historyOriginalPolicy, 32) ?? 'deny',
      explicitGrantConfigured: typeof config?.explicitGrantId === 'string' && config.explicitGrantId.length > 0,
    },
    ingestion: {
      sourceRegistered: boolOrNull(registered),
      sessions: sessions.length,
      queuedEvents: pendingIngestion,
      pendingEvents: sum('pending'),
      retryWaitEvents: sum('retryWait'),
      deferredEvents: sum('deferred'),
      state: pendingIngestion > 0 ? 'pending' : 'drained',
    },
    collector: {
      registered: boolOrNull(collectorStatus?.registered),
      sessions: sessions.length,
      queuedEvents: pendingIngestion,
      detailHint: "逐会话采集明细用 umcm_status detail='diagnostics' 按需读取",
    },
    memorySkill: {
      enabled: config?.memorySkillEnabled === true,
      guidanceMode,
      nativeSkillLoadState: 'unknown_unverified',
    },
    versions: isPlainObject(input.versions)
      ? Object.fromEntries(Object.entries(input.versions).slice(0, 8)
        .map(([k, v]) => [String(k).slice(0, 32), boundedString(v, 64)]))
      : {},
    diagnosticsHint: "完整内部诊断（逐会话采集、能力登记、观察计数）用 umcm_status detail='diagnostics' 按需读取；本摘要已足够判断可用路径，不要为确认开关反复调用 status。",
  };
}

/**
 * HF8-02 memory_manage 业务结果下一步指导：基于 Core 正式
 * code/nextStep/retryable 的单一映射（Core 为业务裁决权威，Adapter 只
 * 转换模型可用的最短下一步）。不再按 outcome/committed 粗略覆盖：
 * review 不统一 terminal，committed=false 不统一译成摄入等待。
 * - reread：先读现行目标（relatedMemoryId/relatedRevision）再决定；
 * - correct_or_supersede_target：精确版本合法接续，不建并列；
 * - use_existing：使用既有记录，不重复建；
 * - user_decision：当前无合法授权/证据则等待用户；已有当轮合法更正
 *   授权时走 memory_update revise（可带 claim），不继续协作探查；
 * - retry_after_ingest：同 batchId/opId 合理时机原样重试；
 * - terminal/none：正常结束，不循环。
 * 仅旧 Core 缺 nextStep 时保守兼容 reason/outcome；未知 nextStep 不猜
 * 成功，保守终止。未处理候选不标已维护、不鼓励每轮循环查询。
 * item.nextStep 为模型可读文本，item.coreNextStep/code 原样保留机器状态。
 */
const CORE_NEXT_STEP_GUIDANCE = Object.freeze({
  reread: {
    type: 'version_conflict', retryable: false, terminal: false,
    text: '先重新读取现行目标（回执 relatedMemoryId/relatedRevision 或 memory_search/memory_detail）核对正文、版本与限定，再决定是否以精确版本接续；不要用旧版本强写、不要换 subjectKey 探查。',
  },
  correct_or_supersede_target: {
    type: 'version_conflict', retryable: false, terminal: false,
    text: '对回执 relatedMemoryId 以 relatedRevision 精确接续：从来错误用 correct、曾经正确现已变化用 supersede（携真实证据与 claim），不要改走 create 建并列矛盾记录；目标受保护且当轮已有合法用户更正授权时改走 memory_update revise。',
  },
  use_existing: {
    type: 'terminal', retryable: false, terminal: true,
    text: '事实已存在：使用回执指向的既有记录，不重复创建、不换 subjectKey 再提交；本轮记忆子任务正常结束。',
  },
  user_decision: {
    type: 'permission_denied', retryable: false, terminal: true,
    text: '需用户裁决：当前若无合法当轮授权/证据，等待用户决定并如实说明待确认，不新建并列 active、不换工具循环探查；若当轮已有合法用户更正授权，走 memory_update revise（可带 claim）同身份修订，不要继续尝试 memory_manage correct/supersede。',
  },
  retry_after_ingest: {
    type: 'evidence_pending', retryable: true, terminal: false,
    text: '证据尚未摄入、整批未提交：保留同一 batchId/opId，稍后原样重提；不要补造 eventId，也不要新建批次重复提交。',
  },
  terminal: {
    type: 'terminal', retryable: false, terminal: true,
    text: '本轮终止该维护：不要换工具、改字段或换 subjectKey 循环探查，也不要改走 create 建并列矛盾记录；如实说明未完成。',
  },
  none: {
    type: 'terminal', retryable: false, terminal: true,
    text: '无须继续：本轮记忆子任务正常结束，不要为确认状态反复查询或重复提交。',
  },
});

/** code 专属文本变体（同一映射内，不另维护分类表；nextStep 语义不变）。 */
function guidanceTextFor(code, coreNextStep, fallback) {
  if (code === 'user_confirmed_protected' || code === 'target_controlled') {
    return '目标受用户确认/控制保护：协作路径不得覆盖、不要改走 create 建并列矛盾记录；当轮已有合法用户更正授权时走 memory_update revise（可带 claim）同身份修订，否则等待用户裁决并正常结束本轮探查。';
  }
  if (typeof code === 'string' && code.startsWith('consolidate_needs_')) {
    return '归纳证据不足：取得真实独立真人证据后再以新批次提交，或本轮终止；不要用复述/召回内容凑独立支持。';
  }
  if (code === 'pending_confirmation' || code === 'fact_relation_pending_confirmation') {
    return fallback;
  }
  return fallback;
}

export function manageResultGuidance(result) {
  if (!isPlainObject(result) || !Array.isArray(result.results)) return null;
  const items = [];
  const seen = new Set();
  const push = (item) => {
    const key = [item.outcome, item.reason ?? '', item.code ?? '', item.coreNextStep ?? ''].join('\u0000');
    if (seen.has(key) || items.length >= 10) return;
    seen.add(key);
    items.push(item);
  };
  for (const r of result.results) {
    if (!isPlainObject(r)) continue;
    const outcome = typeof r.outcome === 'string' ? r.outcome : null;
    const reason = typeof r.reason === 'string' ? r.reason.slice(0, 128) : null;
    const code = typeof r.code === 'string' ? r.code.slice(0, 128) : null;
    const coreNextStep = typeof r.nextStep === 'string' ? r.nextStep : null;
    // 已完成（applied/noop 且 Core 指示 none/use_existing 或旧 Core 无
    // nextStep）无需指导；成功不被翻译成待处理。
    if ((outcome === 'applied' || outcome === 'noop')
      && (coreNextStep === null || coreNextStep === 'none' || coreNextStep === 'use_existing')) {
      continue;
    }
    if (coreNextStep !== null) {
      const mapped = CORE_NEXT_STEP_GUIDANCE[coreNextStep];
      if (mapped === undefined) {
        // 未知机器状态不猜成功/可重试：保守终止并如实保留原状态。
        push({
          outcome, reason, code, coreNextStep, type: 'terminal',
          nextStep: 'Core 返回未知的下一步状态：不要猜测成功或自动重试，本轮记忆子任务正常结束并如实说明。',
          retryable: false, terminal: true,
        });
        continue;
      }
      push({
        outcome, reason, code, coreNextStep, type: mapped.type,
        nextStep: guidanceTextFor(code, coreNextStep, mapped.text),
        // retryable 只随 retry_after_ingest 成立；终止/拒绝不自动升级为重试。
        retryable: coreNextStep === 'retry_after_ingest' && r.retryable !== false,
        terminal: mapped.terminal,
      });
      continue;
    }
    // 旧 Core 缺 nextStep：保守兼容 reason/outcome。committed=false 只与
    // 逐项状态一起解释——仅 deferred 结果/摄入原因才是摄入等待，
    // review/rejected 不因整批未提交被误译为 deferred。
    if (outcome === 'deferred' || reason === 'evidence_not_ingested'
      || reason === 'batch_deferred_not_committed') {
      push({
        outcome: 'deferred', reason, code, coreNextStep: null, type: 'evidence_pending',
        nextStep: NEXT_STEPS.evidence_pending, retryable: true, terminal: false,
      });
    } else if (outcome === 'review') {
      push({
        outcome, reason, code, coreNextStep: null, type: 'permission_denied',
        nextStep: CORE_NEXT_STEP_GUIDANCE.user_decision.text,
        retryable: false, terminal: true,
      });
    } else if (outcome === 'rejected') {
      if (reason === 'user_confirmed_protected' || reason === 'target_controlled') {
        push({
          outcome, reason, code, coreNextStep: null, type: 'permission_denied',
          nextStep: guidanceTextFor(reason, null, NEXT_STEPS.permission_denied),
          retryable: false, terminal: true,
        });
      } else if (reason !== null && reason.startsWith('consolidate_needs_')) {
        push({
          outcome, reason, code, coreNextStep: null, type: 'terminal',
          nextStep: guidanceTextFor(reason, null, NEXT_STEPS.terminal),
          retryable: false, terminal: true,
        });
      } else {
        push({
          outcome, reason, code, coreNextStep: null, type: 'terminal',
          nextStep: NEXT_STEPS.terminal, retryable: false, terminal: true,
        });
      }
    }
  }
  return items.length === 0 ? null : { items };
}
