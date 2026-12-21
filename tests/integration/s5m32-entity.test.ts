// S5-M3.2 阶段B：通用实体身份 + migration 007 实体专项。
// 覆盖：新建/未见名/同名/项目简称/中英/声明/错误推测/纠正/时间/作用域/来源撤销/
// 冲突/回填/检索 API/归并辅助；数据库 + HTTP + API 三层验证。
// ContextPlan 生产接入由协调者整合后验证，本文件只验 entity API 本身。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DbAdapter } from '../../src/core/db';
import {
  createEntity, getEntity, listEntities, registerAlias, listAliases, listPendingAliases,
  confirmAlias, rejectAlias, revokeAlias, correctAlias, confirmEntity, rejectEntity,
  revokeEntity, renameEntity, resolveAliasName, resolveEntitiesForText, entityCandidateTerms,
  expansionTermsForText, entityHistory, entitySources, listEntityConflicts,
  diagnoseEntityConflicts, resolveEntityConflict, backfillEntityCandidates,
  entityBackfillStatus, revokeEntitySource, suggestEntityMerges, applyEntityMerge,
  assessEntityPair, normalizeAliasName,
} from '../../src/core/entity';
import { conversationScopeId } from '../../src/core/identity';
import { openCore, removeRoot, tempRoot, startTestServer, call, type Core } from '../helpers';

function withCore<T>(fn: (core: Core) => T): T {
  const root = tempRoot('umcm-m32-entity-');
  const core = openCore(root);
  try {
    return fn(core);
  } finally {
    core.close();
    removeRoot(root);
  }
}

let seq = 0;
function seedEvent(
  db: DbAdapter,
  opts: { origin?: string; eligible?: number; independent?: number; actor?: string } = {},
): number {
  seq += 1;
  db.run("INSERT OR IGNORE INTO sources(id,host,profile,created_ms) VALUES('src-e','h','p',0)");
  db.run("INSERT OR IGNORE INTO conversations(source_id,native_id) VALUES('src-e','conv-e')");
  const r = db.run(
    `INSERT INTO events(source_id,conversation_id,event_key,received_ms,kind,native_type,actor,phase,
       raw_encoding,raw_sha256,raw_len,text) VALUES('src-e','conv-e',?,1000,'user_message','t',?,'visible',
       'source_bytes',?,4,'seed')`,
    `ev-${seq}-${randomUUID()}`, opts.actor ?? 'human', 'a'.repeat(64),
  );
  const eventId = Number(r.lastInsertRowid);
  db.run(
    `INSERT INTO event_source_class(event_id,origin_kind,extract_eligible,independent_of_recall,certainty,classifier,classified_ms)
     VALUES(?,?,?,?, 'verified','test',1000)`,
    eventId, opts.origin ?? 'user_message', opts.eligible ?? 1, opts.independent ?? 1,
  );
  return eventId;
}

function seedMemory(
  db: DbAdapter, id: string,
  opts: {
    scope?: string; scopeId?: string; subjectKey?: string; keywords?: string[];
    evidence?: string; authority?: string; status?: string; text?: string;
  } = {},
): string {
  db.run(
    `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
       authority,source_required,created_ms,updated_ms)
     VALUES(?,?,?,'fact',?,?,?, ?,?,1,?,0,1000,1000)`,
    id, opts.scope ?? 'global', opts.scopeId ?? '*', opts.subjectKey ?? `subject_${id}`,
    opts.text ?? `记忆 ${id}`, JSON.stringify(opts.keywords ?? []),
    opts.status ?? 'active', opts.evidence ?? 'explicit', opts.authority ?? 'inferred',
  );
  db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,1000)',
    id, opts.text ?? `记忆 ${id}`, 'seed');
  return id;
}

function seedProject(db: DbAdapter, id: string, name: string, aliases: string[] = []): void {
  db.run('INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?,?,\'active\',1000)',
    id, name, JSON.stringify(aliases));
}

const user = { sourceKind: 'user_declared' as const };

/* ------------------------------ 新建与来源资格 ------------------------------ */

test('E01 用户声明新建实体直接启用且规范名可消歧', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '杭州', entityType: 'place', ...user });
  assert.equal(e.status, 'active');
  assert.equal(e.certainty, 'confirmed');
  const r = resolveAliasName(db, '杭州');
  assert.equal(r.chosenEntityId, e.entityId);
  assert.equal(r.ambiguous, false);
}));

test('E02 推测候选默认待确认且不进当前消歧', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '猜测实体', sourceKind: 'speculative_candidate' });
  assert.equal(e.status, 'pending');
  assert.equal(resolveAliasName(db, '猜测实体').candidates.length, 0);
  assert.equal(entityCandidateTerms(db).includes('猜测实体'), false);
}));

test('E03 内置辅助仅候选永不权威', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '内置词', sourceKind: 'builtin_aux' });
  assert.equal(e.status, 'pending');
  assert.equal(e.independentEvidence, false);
  assert.equal(resolveAliasName(db, '内置词', undefined, { includePending: true }).chosenEntityId, null);
}));

test('E04 confirmed_candidate 不得绕过确认直接登记', () => withCore(({ db }) => {
  assert.throws(() => createEntity(db, { canonicalName: 'x实体', sourceKind: 'confirmed_candidate' }), /确认/);
  const e = createEntity(db, { canonicalName: 'y实体', ...user });
  assert.throws(() => registerAlias(db, { entityId: e.entityId, aliasText: 'y别名', sourceKind: 'confirmed_candidate' }), /确认/);
}));

test('E05 可靠事实：explicit 记忆来源确定提取可启用', () => withCore(({ db }) => {
  seedMemory(db, 'm-exp', { evidence: 'explicit' });
  const e = createEntity(db, { canonicalName: '可靠实体', sourceKind: 'reliable_fact', sourceMemoryId: 'm-exp' });
  assert.equal(e.status, 'active');
}));

test('E06 可靠事实：supported 记忆只到待确认 probable', () => withCore(({ db }) => {
  seedMemory(db, 'm-sup', { evidence: 'supported' });
  const e = createEntity(db, { canonicalName: '支持实体', sourceKind: 'reliable_fact', sourceMemoryId: 'm-sup' });
  assert.equal(e.status, 'pending');
  assert.equal(e.certainty, 'probable');
}));

test('E07 可靠事实：无来源证据降级待确认', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '无源实体', sourceKind: 'reliable_fact' });
  assert.equal(e.status, 'pending');
  assert.equal(e.certainty, 'candidate');
}));

test('E08 可靠事实：真人可见合格事件来源可启用', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  const e = createEntity(db, { canonicalName: '事件实体', sourceKind: 'reliable_fact', sourceEventId: eventId });
  assert.equal(e.status, 'active');
}));

test('E09 血缘治理：自身召回来源强制降级待确认', () => withCore(({ db }) => {
  const eventId = seedEvent(db, { origin: 'umcm_recall_block', eligible: 0, independent: 0 });
  const e = createEntity(db, { canonicalName: '回流实体', sourceKind: 'reliable_fact', sourceEventId: eventId });
  assert.equal(e.status, 'pending');
  const e2 = createEntity(db, { canonicalName: '回流声明', ...user, sourceEventId: eventId });
  assert.equal(e2.status, 'pending', '污染来源连用户声明也先待确认');
}));

test('E10 模型别名非独立事实：modelDerived 强制待确认', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '模型实体', ...user });
  const a = registerAlias(db, {
    entityId: e.entityId, aliasText: '模型别名', sourceKind: 'speculative_candidate',
    detail: { modelDerived: true, derivedFrom: ['model:guess'] },
  });
  assert.equal(a.status, 'pending');
  assert.equal(a.independentEvidence, false);
}));

test('E11 来源事件不存在拒绝登记', () => withCore(({ db }) => {
  assert.throws(
    () => createEntity(db, { canonicalName: '假源', sourceKind: 'reliable_fact', sourceEventId: 999999 }),
    /来源事件不存在/);
}));

test('E12 来源记忆不存在拒绝登记', () => withCore(({ db }) => {
  assert.throws(
    () => createEntity(db, { canonicalName: '假源二', sourceKind: 'reliable_fact', sourceMemoryId: 'nope' }),
    /来源记忆不存在/);
}));

test('E13 同作用域同 entityKey active 冲突', () => withCore(({ db }) => {
  createEntity(db, { canonicalName: '张三', entityType: 'person', ...user });
  assert.throws(() => createEntity(db, { canonicalName: '张三', entityType: 'person', ...user }), /entityKey/);
}));

test('E14 同名不同实体显式允许并存（同名冲突表达）', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '张三', entityType: 'person', ...user });
  const b = createEntity(db, { canonicalName: '张三', entityType: 'person', ...user, allowDuplicateKey: true });
  assert.notEqual(a.entityId, b.entityId);
  const r = resolveAliasName(db, '张三');
  assert.equal(r.ambiguous, true);
  assert.equal(r.candidates.length, 2);
  assert.equal(r.chosenEntityId, null);
}));

test('E15 作用域约束：global 必须 *、非 global 不得 *', () => withCore(({ db }) => {
  assert.throws(() => createEntity(db, { canonicalName: '甲', scope: 'global', scopeId: 'x', ...user }), /global/);
  assert.throws(() => createEntity(db, { canonicalName: '乙', scope: 'project', scopeId: '*', ...user }), /\*/);
}));

test('E16 名称校验：空名与凭据类内容拒绝', () => withCore(({ db }) => {
  assert.throws(() => createEntity(db, { canonicalName: '  ', ...user }), /长度/);
  assert.throws(() => createEntity(db, { canonicalName: 'sk-1234567890abcdefghij', ...user }), /凭据/);
}));

test('E17 entityKey 缺省由规范名派生', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: 'DSH Go', ...user });
  assert.equal(e.entityKey, 'dsh_go');
  assert.equal(e.canonicalNorm, 'dsh go');
}));

test('E18 规范化：NFKC/大小写/空白折叠', () => {
  assert.equal(normalizeAliasName('  ＤＳＨ   Go '), 'dsh go');
  assert.equal(normalizeAliasName('“杭州”'), '杭州');
});

/* ------------------------------ 别名生命周期 ------------------------------ */

test('E19 登记明确别名后可消歧（项目简称）', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '长期记忆系统', scope: 'project', scopeId: 'umcm', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: 'UMCM', ...user });
  const r = resolveAliasName(db, 'umcm', { scope: 'project', scopeId: 'umcm' });
  assert.equal(r.chosenEntityId, e.entityId);
}));

test('E20 推测别名待确认不进消歧与扩展词', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '正名', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '猜名', sourceKind: 'speculative_candidate' });
  assert.equal(resolveAliasName(db, '猜名').candidates.length, 0);
  assert.equal(entityCandidateTerms(db).includes('猜名'), false);
}));

test('E21 重复登记同一目标同一规范名幂等', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '幂等实体', ...user });
  const a1 = registerAlias(db, { entityId: e.entityId, aliasText: '别名甲', ...user });
  const a2 = registerAlias(db, { entityId: e.entityId, aliasText: '别名甲', ...user });
  assert.equal(a1.aliasId, a2.aliasId);
  assert.equal(listAliases(db, { entityId: e.entityId }).length, 2);
}));

test('E22 同 alias_norm 同作用域指向不同实体允许（Go 三义）', () => withCore(({ db }) => {
  const lang = createEntity(db, { canonicalName: 'Go语言', entityType: 'technology', ...user });
  const host = createEntity(db, { canonicalName: 'DSH Go', entityType: 'product', ...user });
  const game = createEntity(db, { canonicalName: '围棋', entityType: 'concept', ...user });
  registerAlias(db, { entityId: lang.entityId, aliasText: 'Go', ...user });
  registerAlias(db, { entityId: host.entityId, aliasText: 'Go', ...user });
  registerAlias(db, { entityId: game.entityId, aliasText: 'Go', ...user });
  const r = resolveAliasName(db, 'Go');
  assert.equal(r.candidates.length, 3);
  assert.equal(r.ambiguous, true);
  assert.equal(r.uncertain, true);
  assert.equal(r.chosenEntityId, null);
}));

test('E23 同 alias_norm 不同作用域指不同实体', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '甲项目核心', scope: 'project', scopeId: 'pa', ...user });
  const b = createEntity(db, { canonicalName: '乙项目核心', scope: 'project', scopeId: 'pb', ...user });
  registerAlias(db, { entityId: a.entityId, aliasText: '核心', ...user });
  registerAlias(db, { entityId: b.entityId, aliasText: '核心', ...user });
  assert.equal(resolveAliasName(db, '核心', { scope: 'project', scopeId: 'pa' }).chosenEntityId, a.entityId);
  assert.equal(resolveAliasName(db, '核心', { scope: 'project', scopeId: 'pb' }).chosenEntityId, b.entityId);
}));

test('E24 别名作用域可窄于实体作用域', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '全局实体', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '项目内简称', scope: 'project', scopeId: 'p1', ...user });
  assert.equal(resolveAliasName(db, '项目内简称').candidates.length, 0, 'global 查询看不到项目别名');
  assert.equal(
    resolveAliasName(db, '项目内简称', { scope: 'project', scopeId: 'p1' }).chosenEntityId, e.entityId);
}));

test('E25 已撤销实体不得登记别名', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '将撤销', ...user });
  revokeEntity(db, e.entityId);
  assert.throws(() => registerAlias(db, { entityId: e.entityId, aliasText: '新别名', ...user }), /revoked/);
}));

test('E26 确认待确认别名升级为 confirmed_candidate', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '待确认宿主', ...user });
  const a = registerAlias(db, { entityId: e.entityId, aliasText: '候选名', sourceKind: 'speculative_candidate' });
  const confirmed = confirmAlias(db, a.aliasId, { actor: 'owner' });
  assert.equal(confirmed.status, 'active');
  assert.equal(confirmed.sourceKind, 'confirmed_candidate');
  assert.equal(confirmed.detail.confirmedFromSourceKind, 'speculative_candidate');
  assert.equal(resolveAliasName(db, '候选名').chosenEntityId, e.entityId);
}));

test('E27 确认非待确认别名冲突', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '已启用', ...user });
  const a = listAliases(db, { entityId: e.entityId })[0] as { aliasId: string };
  assert.throws(() => confirmAlias(db, a.aliasId), /不可确认/);
}));

test('E28 拒绝待确认别名后不再出现', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '拒绝宿主', ...user });
  const a = registerAlias(db, { entityId: e.entityId, aliasText: '错误推测', sourceKind: 'speculative_candidate' });
  assert.equal(rejectAlias(db, a.aliasId).status, 'rejected');
  assert.equal(resolveAliasName(db, '错误推测', undefined, { includePending: true }).candidates.length, 0);
  assert.equal(listPendingAliases(db).aliases.length, 0);
}));

test('E29 拒绝 active 别名冲突（应撤销）', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '活跃名', ...user });
  const a = listAliases(db, { entityId: e.entityId })[0] as { aliasId: string };
  assert.throws(() => rejectAlias(db, a.aliasId), /撤销/);
}));

test('E30 撤销别名：当前检索失效、历史仍可查、可重新登记', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '撤销宿主', ...user });
  const a = registerAlias(db, { entityId: e.entityId, aliasText: '旧称', ...user });
  revokeAlias(db, a.aliasId, { reason: '不再使用' });
  assert.equal(resolveAliasName(db, '旧称').candidates.length, 0);
  const history = entityHistory(db, e.entityId);
  assert.ok(history.aliases.some((x) => x.aliasId === a.aliasId && x.status === 'revoked'));
  const again = registerAlias(db, { entityId: e.entityId, aliasText: '旧称', ...user });
  assert.notEqual(again.aliasId, a.aliasId);
  assert.equal(resolveAliasName(db, '旧称').chosenEntityId, e.entityId);
}));

test('E31 撤销已拒绝别名冲突', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '终结宿主', ...user });
  const a = registerAlias(db, { entityId: e.entityId, aliasText: '终结名', sourceKind: 'speculative_candidate' });
  rejectAlias(db, a.aliasId);
  assert.throws(() => revokeAlias(db, a.aliasId), /不可撤销/);
}));

test('E32 纠正别名：旧行撤销、新行 supersedes 链', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '纠正宿主', ...user });
  const wrong = registerAlias(db, { entityId: e.entityId, aliasText: '杭洲', ...user });
  const fixed = correctAlias(db, wrong.aliasId, { aliasText: '杭州' });
  assert.equal(fixed.supersedesAliasId, wrong.aliasId);
  assert.equal(listAliases(db, { entityId: e.entityId }).find((x) => x.aliasId === wrong.aliasId)?.status, 'revoked');
  assert.equal(resolveAliasName(db, '杭洲').candidates.length, 0);
  assert.equal(resolveAliasName(db, '杭州').chosenEntityId, e.entityId);
}));

test('E33 纠正别名目标实体（错误归属修正）', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '甲实体', ...user });
  const b = createEntity(db, { canonicalName: '乙实体', ...user });
  const alias = registerAlias(db, { entityId: a.entityId, aliasText: '共享称呼', ...user });
  const fixed = correctAlias(db, alias.aliasId, { entityId: b.entityId });
  assert.equal(fixed.entityId, b.entityId);
  assert.equal(resolveAliasName(db, '共享称呼').chosenEntityId, b.entityId);
}));

test('E34 待确认列表含别名与实体且有界', () => withCore(({ db }) => {
  createEntity(db, { canonicalName: '待确认实体甲', sourceKind: 'speculative_candidate' });
  const host = createEntity(db, { canonicalName: '宿主实体', ...user });
  registerAlias(db, { entityId: host.entityId, aliasText: '待确认别名甲', sourceKind: 'speculative_candidate' });
  const pending = listPendingAliases(db, { limit: 10 });
  assert.ok(pending.entities.length >= 1);
  assert.ok(pending.aliases.length >= 1);
  assert.throws(() => listPendingAliases(db, { limit: 0 }), /limit/);
}));

test('E35 listAliases 按状态/规范名过滤', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '过滤宿主', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '过滤名', ...user });
  assert.equal(listAliases(db, { aliasNorm: '过滤名', status: 'active' }).length, 1);
  assert.equal(listAliases(db, { aliasNorm: '过滤名', status: 'pending' }).length, 0);
}));

/* ------------------------------ 实体生命周期 ------------------------------ */

test('E36 确认实体启用规范名别名，其余待确认逐条确认', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '候选实体', sourceKind: 'speculative_candidate' });
  const extra = registerAlias(db, { entityId: e.entityId, aliasText: '额外候选名', sourceKind: 'speculative_candidate' });
  const confirmed = confirmEntity(db, e.entityId, { actor: 'owner' });
  assert.equal(confirmed.status, 'active');
  assert.equal(confirmed.sourceKind, 'confirmed_candidate');
  assert.equal(resolveAliasName(db, '候选实体').chosenEntityId, e.entityId);
  assert.equal(listAliases(db, { entityId: e.entityId }).find((x) => x.aliasId === extra.aliasId)?.status, 'pending');
}));

test('E37 拒绝实体连带拒绝其待确认别名', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '将被拒绝', sourceKind: 'speculative_candidate' });
  rejectEntity(db, e.entityId);
  assert.equal(getEntity(db, e.entityId)?.status, 'rejected');
  assert.ok(listAliases(db, { entityId: e.entityId }).every((a) => a.status === 'rejected'));
}));

test('E38 撤销实体不删记忆不改原始事件', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  seedMemory(db, 'm-keep', { text: '保留正文' });
  const e = createEntity(db, { canonicalName: '撤销对象', ...user, sourceEventId: eventId });
  revokeEntity(db, e.entityId, { reason: '用户撤销' });
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM memories WHERE id=?', 'm-keep')?.n, 1);
  assert.equal(db.get<{ text: string }>('SELECT text FROM memories WHERE id=?', 'm-keep')?.text, '保留正文');
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE id=?', eventId)?.n, 1);
  assert.equal(resolveAliasName(db, '撤销对象').candidates.length, 0);
}));

test('E39 名称变化：旧名历史可查、当前不命中、新名命中', () => withCore(({ db }) => {
  const t0 = 1_700_000_000_000;
  const e = createEntity(db, { canonicalName: '旧公司名', ...user }, { nowMs: t0 });
  renameEntity(db, e.entityId, { canonicalName: '新公司名' }, { nowMs: t0 + 100_000 });
  assert.equal(resolveAliasName(db, '新公司名', undefined, { atMs: t0 + 200_000 }).chosenEntityId, e.entityId);
  assert.equal(resolveAliasName(db, '旧公司名', undefined, { atMs: t0 + 200_000 }).candidates.length, 0);
  assert.equal(resolveAliasName(db, '旧公司名', undefined, { atMs: t0 + 50_000 }).chosenEntityId, e.entityId);
}));

test('E40 改名后实体 id 稳定不变', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '改名前', ...user });
  const renamed = renameEntity(db, e.entityId, { canonicalName: '改名后' });
  assert.equal(renamed.entityId, e.entityId);
  assert.equal(renamed.canonicalName, '改名后');
}));

test('E41 历史查询含完整生命周期事件序列', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '历史实体', sourceKind: 'speculative_candidate' });
  confirmEntity(db, e.entityId);
  registerAlias(db, { entityId: e.entityId, aliasText: '历史别名', ...user });
  const history = entityHistory(db, e.entityId);
  const kinds = history.events.map((x) => x.eventKind);
  assert.ok(kinds.includes('created'));
  assert.ok(kinds.includes('confirmed'));
  assert.ok(kinds.includes('alias_added'));
}));

test('E42 查来源含事件分类与独立性', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  const e = createEntity(db, { canonicalName: '来源实体', sourceKind: 'reliable_fact', sourceEventId: eventId });
  const sources = entitySources(db, e.entityId) as { entity: { eventOriginKind: string; independentEvidence: boolean } };
  assert.equal(sources.entity.eventOriginKind, 'user_message');
  assert.equal(sources.entity.independentEvidence, true);
}));

/* ------------------------------ 文本消歧与检索 API ------------------------------ */

function seedGo(db: DbAdapter): { lang: string; host: string; game: string } {
  const lang = createEntity(db, { canonicalName: 'Go语言', entityType: 'technology', ...user });
  const host = createEntity(db, { canonicalName: 'DSH Go', entityType: 'product', scope: 'project', scopeId: 'dsh-go', ...user });
  const game = createEntity(db, { canonicalName: '围棋', entityType: 'concept', ...user });
  registerAlias(db, { entityId: lang.entityId, aliasText: 'Go', ...user });
  registerAlias(db, { entityId: game.entityId, aliasText: 'Go', ...user });
  registerAlias(db, { entityId: host.entityId, aliasText: 'Go', ...user });
  return { lang: lang.entityId, host: host.entityId, game: game.entityId };
}

test('E43 文本 Go 三义：global 视角多候选歧义', () => withCore(({ db }) => {
  seedGo(db);
  const r = resolveEntitiesForText(db, 'Go 最近更新了');
  const mention = r.mentions.find((m) => m.aliasNorm === 'go');
  assert.ok(mention !== undefined);
  assert.equal(mention.candidates.length, 2, 'global 视角只见 global 实体（语言/围棋）');
  assert.equal(mention.ambiguous, true);
  assert.equal(mention.chosenEntityId, null);
}));

test('E44 作用域消歧：项目作用域内 Go 指向宿主', () => withCore(({ db }) => {
  const { host } = seedGo(db);
  const r = resolveEntitiesForText(db, 'Go 插件的记忆', { scope: 'project', scopeId: 'dsh-go' });
  const mention = r.mentions.find((m) => m.aliasNorm === 'go');
  assert.ok(mention !== undefined);
  assert.ok(mention.candidates.some((c) => c.entityId === host));
  assert.equal(mention.candidates[0]?.entityId, host, '作用域内候选排序最高');
}));

test('E45 ASCII 词边界：golang 中的 go 不误命中', () => withCore(({ db }) => {
  seedGo(db);
  const r = resolveEntitiesForText(db, 'golang goroutine 教程');
  assert.equal(r.mentions.filter((m) => m.aliasNorm === 'go').length, 0);
}));

test('E46 最长优先：DSH Go 抑制内部 Go 短匹配', () => withCore(({ db }) => {
  const { host } = seedGo(db);
  const r = resolveEntitiesForText(db, 'DSH Go 宿主', { scope: 'project', scopeId: 'dsh-go' });
  assert.equal(r.mentions.length, 1);
  assert.equal(r.mentions[0]?.chosenEntityId, host);
}));

test('E47 无空格写法 dshgo 命中 DSH Go', () => withCore(({ db }) => {
  const { host } = seedGo(db);
  const r = resolveEntitiesForText(db, 'dshgo 适配器', { scope: 'project', scopeId: 'dsh-go' });
  assert.equal(r.mentions[0]?.chosenEntityId, host);
}));

test('E48 CJK 别名子串命中', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '杭州', entityType: 'place', ...user });
  const r = resolveEntitiesForText(db, '我现在住在杭州市区');
  assert.equal(r.mentions[0]?.chosenEntityId, e.entityId);
}));

test('E49 中英混合文本多提及', () => withCore(({ db }) => {
  const city = createEntity(db, { canonicalName: '上海', entityType: 'place', ...user });
  const tech = createEntity(db, { canonicalName: 'TypeScript', entityType: 'technology', ...user });
  const r = resolveEntitiesForText(db, '在上海写 TypeScript 代码');
  const chosen = r.mentions.map((m) => m.chosenEntityId);
  assert.ok(chosen.includes(city.entityId));
  assert.ok(chosen.includes(tech.entityId));
}));

test('E50 未见名不产生提及（不臆测新实体）', () => withCore(({ db }) => {
  createEntity(db, { canonicalName: '已知实体', ...user });
  const r = resolveEntitiesForText(db, '完全陌生的名字在这里');
  assert.equal(r.mentions.length, 0);
}));

test('E51 待确认提及默认排除、includePending 以候选出现', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '宿主正名', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '待确认称呼', sourceKind: 'speculative_candidate' });
  assert.equal(resolveEntitiesForText(db, '待确认称呼出现').mentions.length, 0);
  const withPending = resolveEntitiesForText(db, '待确认称呼出现', undefined, { includePending: true });
  assert.equal(withPending.mentions.length, 1);
  assert.equal(withPending.mentions[0]?.uncertain, true);
  assert.equal(withPending.mentions[0]?.chosenEntityId, null);
}));

test('E52 有效区间：过期别名当前不命中、历史命中', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '时效实体', ...user });
  registerAlias(db, {
    entityId: e.entityId, aliasText: '旧时称呼', ...user,
    validFromMs: 1000, validToMs: 2000,
  });
  assert.equal(resolveAliasName(db, '旧时称呼', undefined, { atMs: 3000 }).candidates.length, 0);
  assert.equal(resolveAliasName(db, '旧时称呼', undefined, { atMs: 1500 }).chosenEntityId, e.entityId);
}));

test('E53 有效区间：未来生效别名当前不命中', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '未来实体', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '未来称呼', ...user, validFromMs: Date.now() + 10_000_000 });
  assert.equal(resolveAliasName(db, '未来称呼').candidates.length, 0);
}));

test('E54 无作用域只看 global（防跨作用域泄漏）', () => withCore(({ db }) => {
  createEntity(db, { canonicalName: '项目秘密实体', scope: 'project', scopeId: 'secret-p', ...user });
  assert.equal(resolveAliasName(db, '项目秘密实体').candidates.length, 0);
  assert.equal(entityCandidateTerms(db).includes('项目秘密实体'), false);
}));

test('E55 allScopes 仅诊断跨作用域可见', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '诊断实体', scope: 'project', scopeId: 'p9', ...user });
  assert.equal(resolveAliasName(db, '诊断实体', undefined, { allScopes: true }).chosenEntityId, e.entityId);
}));

test('E56 会话作用域隔离', () => withCore(({ db }) => {
  const convA = conversationScopeId('src-e', 'conv-a');
  const convB = conversationScopeId('src-e', 'conv-b');
  const e = createEntity(db, { canonicalName: '会话实体', scope: 'conversation', scopeId: convA, ...user });
  assert.equal(resolveAliasName(db, '会话实体', { scope: 'conversation', scopeId: convA }).chosenEntityId, e.entityId);
  assert.equal(resolveAliasName(db, '会话实体', { scope: 'conversation', scopeId: convB }).candidates.length, 0);
}));

test('E57 candidateTerms 只含 active 且有界去重', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '扩展实体', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '扩展别名', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '扩展猜名', sourceKind: 'speculative_candidate' });
  const terms = entityCandidateTerms(db, undefined, { limit: 10 });
  assert.ok(terms.includes('扩展实体'));
  assert.ok(terms.includes('扩展别名'));
  assert.equal(terms.includes('扩展猜名'), false);
}));

test('E58 expansionTermsForText 给出命中实体的其他称呼', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '长期记忆系统', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: 'UMCM', ...user });
  const r = expansionTermsForText(db, 'UMCM 的召回');
  assert.ok(r.terms.includes('长期记忆系统'));
  assert.equal(r.ambiguous, false);
}));

test('E59 实体相同不代表事实相同', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '甲', ...user });
  const b = createEntity(db, { canonicalName: '乙', ...user });
  assert.equal(assessEntityPair(db, a.entityId, a.entityId).relation, 'same');
  assert.equal(assessEntityPair(db, a.entityId, b.entityId).relation, 'different');
  assert.equal(assessEntityPair(db, a.entityId, 'ent_missing').relation, 'unknown');
  assert.equal(assessEntityPair(db, a.entityId, a.entityId).factEquality, 'not_determined_by_entity');
}));

test('E60 唯一 confirmed 候选 chosen 非空且不 uncertain', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '唯一实体', ...user });
  const r = resolveAliasName(db, '唯一实体');
  assert.equal(r.chosenEntityId, e.entityId);
  assert.equal(r.uncertain, false);
}));

test('E61 待确认 probable 候选 uncertain 且不 chosen', () => withCore(({ db }) => {
  seedMemory(db, 'm-prob', { evidence: 'supported' });
  createEntity(db, { canonicalName: 'probable实体', sourceKind: 'reliable_fact', sourceMemoryId: 'm-prob' });
  const r = resolveAliasName(db, 'probable实体', undefined, { includePending: true });
  assert.equal(r.candidates.length, 1);
  assert.equal(r.uncertain, true);
  assert.equal(r.chosenEntityId, null);
}));

/* ------------------------------ 冲突与归并 ------------------------------ */

test('E62 同名多实体自动表达冲突', () => withCore(({ db }) => {
  seedGo(db);
  const conflicts = listEntityConflicts(db, { status: 'open' });
  assert.ok(conflicts.some((c) => c.aliasNorm === 'go' && c.kind === 'same_alias_multiple_entities'));
}));

test('E63 冲突诊断汇总计数', () => withCore(({ db }) => {
  seedGo(db);
  createEntity(db, { canonicalName: '诊断待确认', sourceKind: 'speculative_candidate' });
  const diag = diagnoseEntityConflicts(db) as {
    ambiguousAliasNorms: { aliasNorm: string }[]; pendingEntities: number; openConflicts: unknown[];
  };
  assert.ok(diag.ambiguousAliasNorms.some((x) => x.aliasNorm === 'go'));
  assert.ok(diag.pendingEntities >= 1);
  assert.ok(diag.openConflicts.length >= 1);
}));

test('E64 处理冲突留痕', () => withCore(({ db }) => {
  seedGo(db);
  const conflict = listEntityConflicts(db, { status: 'open' })[0] as { conflictId: string };
  const resolved = resolveEntityConflict(db, conflict.conflictId,
    { resolution: 'keep_both_disambiguate_by_scope' }, { actor: 'owner' });
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolvedBy, 'owner');
}));

test('E65 重复处理已解决冲突报错', () => withCore(({ db }) => {
  seedGo(db);
  const conflict = listEntityConflicts(db, { status: 'open' })[0] as { conflictId: string };
  resolveEntityConflict(db, conflict.conflictId, { resolution: 'done' });
  assert.throws(() => resolveEntityConflict(db, conflict.conflictId, { resolution: 'again' }), /不可处理/);
}));

test('E66 归并建议只建议不自动合并', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '重复实体甲', ...user });
  const b = createEntity(db, { canonicalName: '重复实体乙', ...user });
  registerAlias(db, { entityId: a.entityId, aliasText: '共同称呼', ...user });
  registerAlias(db, { entityId: b.entityId, aliasText: '共同称呼', ...user });
  const suggestions = suggestEntityMerges(db);
  assert.ok(suggestions.some((s) => s.sharedAliasNorms.includes('共同称呼')));
  assert.equal(getEntity(db, a.entityId)?.status, 'active');
  assert.equal(getEntity(db, b.entityId)?.status, 'active');
}));

test('E67 归并必须显式 confirm', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '保留甲', ...user });
  const b = createEntity(db, { canonicalName: '退役乙', ...user });
  assert.throws(() => applyEntityMerge(db, { keepId: a.entityId, retireId: b.entityId, confirm: false }), /confirm/);
}));

test('E68 显式归并移动别名且身份判定为 same', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '保留实体', ...user });
  const b = createEntity(db, { canonicalName: '退役实体', ...user });
  registerAlias(db, { entityId: b.entityId, aliasText: '退役别名', ...user });
  const result = applyEntityMerge(db, { keepId: a.entityId, retireId: b.entityId, confirm: true });
  assert.ok(result.movedAliasIds.length >= 1);
  assert.equal(getEntity(db, b.entityId)?.status, 'revoked');
  assert.equal(getEntity(db, b.entityId)?.mergedIntoId, a.entityId);
  assert.equal(resolveAliasName(db, '退役别名').chosenEntityId, a.entityId);
  assert.equal(assessEntityPair(db, a.entityId, b.entityId).relation, 'same');
  assert.equal(result.factEquality, 'not_determined_by_entity');
}));

test('E69 归并时重复别名撤销不产生唯一冲突', () => withCore(({ db }) => {
  const a = createEntity(db, { canonicalName: '主实体', ...user });
  const b = createEntity(db, { canonicalName: '副实体', ...user });
  registerAlias(db, { entityId: a.entityId, aliasText: '同名别名', ...user });
  registerAlias(db, { entityId: b.entityId, aliasText: '同名别名', ...user });
  applyEntityMerge(db, { keepId: a.entityId, retireId: b.entityId, confirm: true });
  assert.equal(resolveAliasName(db, '同名别名').chosenEntityId, a.entityId);
}));

/* ------------------------------ 来源撤销 ------------------------------ */

test('E70 按事件撤销来源：别名与实体失效', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  const e = createEntity(db, { canonicalName: '事件来源实体', sourceKind: 'reliable_fact', sourceEventId: eventId });
  const result = revokeEntitySource(db, { eventId });
  assert.ok(result.revokedAliasIds.length >= 1);
  assert.ok(result.revokedEntityIds.includes(e.entityId));
  assert.equal(resolveAliasName(db, '事件来源实体').candidates.length, 0);
  assert.ok(listEntityConflicts(db, { status: 'open' }).some((c) => c.kind === 'source_revoked'));
}));

test('E71 按记忆撤销来源', () => withCore(({ db }) => {
  seedMemory(db, 'm-src', { evidence: 'explicit' });
  const e = createEntity(db, { canonicalName: '记忆来源实体', sourceKind: 'reliable_fact', sourceMemoryId: 'm-src' });
  const result = revokeEntitySource(db, { memoryId: 'm-src' });
  assert.ok(result.revokedEntityIds.includes(e.entityId));
}));

test('E72 按 sourceRef 撤销来源', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '引用来源实体', ...user, sourceRef: 'decl:batch-1' });
  registerAlias(db, { entityId: e.entityId, aliasText: '引用别名', ...user, sourceRef: 'decl:batch-1' });
  const result = revokeEntitySource(db, { sourceRef: 'decl:batch-1' });
  assert.ok(result.revokedAliasIds.length >= 1);
}));

test('E73 实体有其他 active 别名时来源撤销不连带撤销实体', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  const e = createEntity(db, { canonicalName: '多源实体', ...user });
  registerAlias(db, { entityId: e.entityId, aliasText: '事件别名', sourceKind: 'reliable_fact', sourceEventId: eventId });
  revokeEntitySource(db, { eventId });
  assert.equal(getEntity(db, e.entityId)?.status, 'active');
  assert.equal(resolveAliasName(db, '多源实体').chosenEntityId, e.entityId);
  assert.equal(resolveAliasName(db, '事件别名').candidates.length, 0);
}));

test('E74 来源撤销不删记忆不改事件', () => withCore(({ db }) => {
  const eventId = seedEvent(db);
  seedMemory(db, 'm-stay', { text: '原样保留' });
  createEntity(db, { canonicalName: '撤销来源对象', sourceKind: 'reliable_fact', sourceEventId: eventId });
  revokeEntitySource(db, { eventId });
  assert.equal(db.get<{ text: string }>('SELECT text FROM memories WHERE id=?', 'm-stay')?.text, '原样保留');
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE id=?', eventId)?.n, 1);
}));

test('E75 来源撤销选择器必须恰好一个', () => withCore(({ db }) => {
  assert.throws(() => revokeEntitySource(db, {}), /只能给一个/);
  assert.throws(() => revokeEntitySource(db, { eventId: 1, memoryId: 'm' }), /只能给一个/);
}));

/* ------------------------------ 回填 ------------------------------ */

test('E76 回填从 subjectKey/keywords 生成待确认候选', () => withCore(({ db }) => {
  seedMemory(db, 'm-b1', { subjectKey: 'user.city', keywords: ['杭州', '西湖'] });
  const result = backfillEntityCandidates(db, { batchSize: 10 });
  assert.equal(result.done, true);
  assert.ok(result.createdEntities >= 2);
  const pending = listPendingAliases(db, { limit: 100 });
  assert.ok(pending.aliases.some((a) => a.aliasNorm === '杭州'));
  assert.ok(pending.aliases.every((a) => a.status === 'pending'));
}));

test('E77 回填重试幂等：done 重跑无操作、新运行不重复', () => withCore(({ db }) => {
  seedMemory(db, 'm-b2', { subjectKey: 'project.umcm', keywords: ['记忆系统'] });
  const first = backfillEntityCandidates(db, { batchSize: 10 });
  const again = backfillEntityCandidates(db, { runId: first.runId });
  assert.equal(again.createdEntities, first.createdEntities);
  const second = backfillEntityCandidates(db, { batchSize: 10 });
  assert.equal(second.createdEntities, 0);
}));

test('E78 回填分批中断后以 runId 续跑', () => withCore(({ db }) => {
  for (let i = 0; i < 5; i += 1) seedMemory(db, `m-batch-${i}`, { subjectKey: `topic_${i}`, keywords: [`主题${i}`] });
  const first = backfillEntityCandidates(db, { batchSize: 2, maxMemories: 2 });
  assert.equal(first.done, false);
  assert.equal(first.scanned, 2);
  const resumed = backfillEntityCandidates(db, { runId: first.runId, batchSize: 2, maxMemories: 100 });
  assert.equal(resumed.done, true);
  assert.equal(resumed.scanned, 5);
  const status = entityBackfillStatus(db, first.runId) as { run: { status: string } };
  assert.equal(status.run.status, 'done');
}));

test('E79 已有 active 别名覆盖时回填跳过', () => withCore(({ db }) => {
  createEntity(db, { canonicalName: '杭州', entityType: 'place', ...user });
  seedMemory(db, 'm-b3', { subjectKey: 'user.city', keywords: ['杭州'] });
  backfillEntityCandidates(db, { batchSize: 10 });
  const pending = listPendingAliases(db, { limit: 100 });
  assert.equal(pending.aliases.some((a) => a.aliasNorm === '杭州'), false);
}));

test('E80 被拒绝的回填候选不重建', () => withCore(({ db }) => {
  seedMemory(db, 'm-b4', { subjectKey: 'topic_reject', keywords: ['拒绝主题'] });
  backfillEntityCandidates(db, { batchSize: 10 });
  const pendingEntity = listEntities(db, { status: 'pending', limit: 100 })
    .find((e) => e.canonicalNorm === '拒绝主题');
  assert.ok(pendingEntity !== undefined);
  rejectEntity(db, pendingEntity.entityId);
  const second = backfillEntityCandidates(db, { batchSize: 10 });
  assert.equal(second.createdEntities, 0);
  assert.equal(getEntity(db, pendingEntity.entityId)?.status, 'rejected');
}));

test('E81 回填 projects 结构化名称与别名', () => withCore(({ db }) => {
  seedProject(db, 'proj-x', '星尘项目', ['星尘', 'Stardust']);
  backfillEntityCandidates(db, { batchSize: 10 });
  const pending = listPendingAliases(db, { limit: 100 });
  assert.ok(pending.aliases.some((a) => a.aliasNorm === '星尘' && a.scopeId === 'proj-x'));
  assert.ok(pending.aliases.some((a) => a.aliasNorm === 'stardust'));
}));

test('E82 回填有界：maxMemories 限制单次扫描', () => withCore(({ db }) => {
  for (let i = 0; i < 4; i += 1) seedMemory(db, `m-bound-${i}`, { subjectKey: `bound_${i}` });
  const result = backfillEntityCandidates(db, { batchSize: 100, maxMemories: 1 });
  assert.equal(result.scanned, 1);
  assert.equal(result.done, false);
  assert.throws(() => backfillEntityCandidates(db, { batchSize: 10000 }), /limit/);
}));

test('E83 回填不改正文不改记忆状态不增独立证据', () => withCore(({ db }) => {
  seedMemory(db, 'm-b5', { subjectKey: 'user.hobby', keywords: ['围棋'], text: '原文不动' });
  backfillEntityCandidates(db, { batchSize: 10 });
  const row = db.get<{ text: string; status: string }>('SELECT text,status FROM memories WHERE id=?', 'm-b5');
  assert.equal(row?.text, '原文不动');
  assert.equal(row?.status, 'active');
  const pending = listPendingAliases(db, { limit: 100 });
  assert.ok(pending.aliases.every((a) => a.independentEvidence === false));
}));

test('E84 回填候选不进 candidateTerms', () => withCore(({ db }) => {
  seedMemory(db, 'm-b6', { subjectKey: 'topic_terms', keywords: ['回填词条'] });
  backfillEntityCandidates(db, { batchSize: 10 });
  assert.equal(entityCandidateTerms(db).includes('回填词条'), false);
}));

test('E85 确认回填候选后启用', () => withCore(({ db }) => {
  seedMemory(db, 'm-b7', { subjectKey: 'topic_confirm', keywords: ['确认词条'] });
  backfillEntityCandidates(db, { batchSize: 10 });
  const pendingEntity = listEntities(db, { status: 'pending', limit: 100 })
    .find((e) => e.canonicalNorm === '确认词条');
  assert.ok(pendingEntity !== undefined);
  confirmEntity(db, pendingEntity.entityId, { actor: 'owner' });
  assert.equal(resolveAliasName(db, '确认词条').chosenEntityId, pendingEntity.entityId);
}));

/* ------------------------------ 数据库约束层 ------------------------------ */

test('E86 DB 约束：同目标重复 active 别名唯一索引拒绝', () => withCore(({ db }) => {
  const e = createEntity(db, { canonicalName: '约束实体', ...user });
  assert.throws(() => db.run(
    `INSERT INTO entity_aliases(id,entity_id,alias_text,alias_norm,scope,scope_id,status,certainty,source_kind,created_ms,updated_ms)
     VALUES('alias_dup',?,'约束实体','约束实体','global','*','active','confirmed','user_declared',1,1)`,
    e.entityId,
  ), /UNIQUE/);
}));

test('E87 DB 约束：非法 source_kind / scope 被 CHECK 拒绝', () => withCore(({ db }) => {
  assert.throws(() => db.run(
    `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,scope,scope_id,status,source_kind,created_ms,updated_ms)
     VALUES('ent_bad','k','名','名','global','*','active','invented',1,1)`,
  ), /CHECK/);
  assert.throws(() => db.run(
    `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,scope,scope_id,status,source_kind,created_ms,updated_ms)
     VALUES('ent_bad2','k','名','名','global','not-star','active','user_declared',1,1)`,
  ), /CHECK/);
}));

test('E88 DB 约束：有效区间与撤销一致性 CHECK', () => withCore(({ db }) => {
  assert.throws(() => db.run(
    `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,scope,scope_id,status,source_kind,
       valid_from_ms,valid_to_ms,created_ms,updated_ms)
     VALUES('ent_bad3','k','名','名','global','*','active','user_declared',2000,1000,1,1)`,
  ), /CHECK/);
  assert.throws(() => db.run(
    `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,scope,scope_id,status,source_kind,created_ms,updated_ms)
     VALUES('ent_bad4','k','名','名','global','*','revoked','user_declared',1,1)`,
  ), /CHECK/);
}));

/* ------------------------------ HTTP 层 ------------------------------ */

test('E89 HTTP owner 创建实体并消歧', async () => {
  const root = tempRoot('umcm-m32-http-');
  const srv = await startTestServer(root);
  try {
    const created = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities', {
      canonicalName: 'HTTP实体', sourceKind: 'user_declared',
    });
    assert.equal(created.status, 200);
    const resolved = await call(srv.base, srv.secrets.ownerToken, 'GET',
      '/v1/admin/m32/entities/resolve?name=HTTP%E5%AE%9E%E4%BD%93');
    assert.equal(resolved.status, 200);
    assert.equal(resolved.json.data.chosenEntityId, created.json.data.entityId);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E90 HTTP adapter token 与无 token 均 401', async () => {
  const root = tempRoot('umcm-m32-http-auth-');
  const srv = await startTestServer(root);
  try {
    const adapter = await call(srv.base, srv.secrets.adapterToken, 'GET', '/v1/admin/m32/entities');
    assert.equal(adapter.status, 401);
    const anon = await call(srv.base, null, 'GET', '/v1/admin/m32/entities');
    assert.equal(anon.status, 401);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E91 HTTP 未知字段拒绝 400', async () => {
  const root = tempRoot('umcm-m32-http-field-');
  const srv = await startTestServer(root);
  try {
    const r = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities', {
      canonicalName: '字段实体', evil: true,
    });
    assert.equal(r.status, 400);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E92 HTTP 待确认列表与确认闭环', async () => {
  const root = tempRoot('umcm-m32-http-pending-');
  const srv = await startTestServer(root);
  try {
    const created = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities', {
      canonicalName: 'HTTP候选', sourceKind: 'speculative_candidate',
    });
    assert.equal(created.json.data.status, 'pending');
    const pending = await call(srv.base, srv.secrets.ownerToken, 'GET', '/v1/admin/m32/entities/pending');
    assert.ok(pending.json.data.entities.length >= 1);
    const confirmed = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities/confirm', {
      entityId: created.json.data.entityId,
    });
    assert.equal(confirmed.json.data.status, 'active');
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E93 HTTP 冲突诊断与回填入口', async () => {
  const root = tempRoot('umcm-m32-http-diag-');
  const srv = await startTestServer(root);
  try {
    seedMemory(srv.core.db, 'm-http', { subjectKey: 'topic_http', keywords: ['HTTP回填词'] });
    const backfill = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities/backfill', {
      batchSize: 10,
    });
    assert.equal(backfill.status, 200);
    assert.equal(backfill.json.data.done, true);
    const diag = await call(srv.base, srv.secrets.ownerToken, 'GET', '/v1/admin/m32/entities/diagnose');
    assert.equal(diag.status, 200);
    assert.ok(diag.json.data.pendingEntities >= 1);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E94 HTTP 历史/来源/不存在实体 404', async () => {
  const root = tempRoot('umcm-m32-http-hist-');
  const srv = await startTestServer(root);
  try {
    const created = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/m32/entities', {
      canonicalName: 'HTTP历史', sourceKind: 'user_declared',
    });
    const id = created.json.data.entityId as string;
    const history = await call(srv.base, srv.secrets.ownerToken, 'GET',
      `/v1/admin/m32/entities/history?entityId=${id}`);
    assert.equal(history.status, 200);
    assert.ok(history.json.data.events.length >= 1);
    const sources = await call(srv.base, srv.secrets.ownerToken, 'GET',
      `/v1/admin/m32/entities/sources?entityId=${id}`);
    assert.equal(sources.status, 200);
    const missing = await call(srv.base, srv.secrets.ownerToken, 'GET',
      '/v1/admin/m32/entities/ent_missing');
    assert.equal(missing.status, 404);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});

test('E95 HTTP 文本消歧多候选不确定', async () => {
  const root = tempRoot('umcm-m32-http-go-');
  const srv = await startTestServer(root);
  try {
    seedGo(srv.core.db);
    const r = await call(srv.base, srv.secrets.ownerToken, 'GET',
      '/v1/admin/m32/entities/resolve?text=Go%20%E6%9B%B4%E6%96%B0');
    assert.equal(r.status, 200);
    assert.equal(r.json.data.ambiguous, true);
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});
