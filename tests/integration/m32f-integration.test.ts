// S5-M3.2 阶段F整合专项：
// F01 commitCandidates 生产写入归并接线实体辅助（assessFactPairWithEntities）；
// F02 实体索引化消歧规模正确性（别名数超过旧 20000 上限仍命中/扩展/诊断）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates } from '../../src/core/memory';
import {
  createEntity, registerAlias, resolveEntitiesForText, expansionTermsForText,
  entityCandidateTerms, diagnoseEntityConflicts, suggestEntityMerges,
} from '../../src/core/entity';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { openCore, removeRoot, tempRoot, batch, envelope, type Core } from '../helpers';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32f-src';
const CONV = 'conv-m32f';
const user = { sourceKind: 'user_declared' as const };

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m32f-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function seed(c: Core, texts: string[]): number[] {
  const r = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, texts.map((text, i) =>
    envelope(SRC, CONV, { eventKey: `ev-${i}-${text}`, text, actor: 'human', occurredAtMs: NOW }),
  ))));
  return r.committed.map((x) => x.eventId as number);
}

function cand(subjectKey: string, text: string, eventId: number, quote: string): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey,
    text, keywords: [], evidence: 'explicit', reason: 'm32f-test',
    sources: [{ eventId, quote, role: 'direct' }],
  } as MemoryCandidate;
}

function commit(c: Core, candidates: MemoryCandidate[], allowed: number[]) {
  return commitCandidates(c.db, c.store, candidates, { allowedEventIds: new Set(allowed), nowMs: NOW });
}

test('F01 同名歧义实体：正文完全相同也不自动追加证据，转待确认', () => withCore((c) => {
  const a = createEntity(c.db, { canonicalName: '小满育苗员', entityType: 'person', ...user });
  const b = createEntity(c.db, { canonicalName: '小满推车员', entityType: 'person', ...user });
  registerAlias(c.db, { entityId: a.entityId, aliasText: '小满', ...user });
  registerAlias(c.db, { entityId: b.entityId, aliasText: '小满', ...user });
  const [e1, e2] = seed(c, ['小满负责育苗', '小满负责育苗']);
  const first = commit(c, [cand('xiaoman-duty', '小满负责育苗', e1 as number, '小满负责育苗')], [e1 as number]);
  assert.equal(first[0]?.result, 'created');
  const second = commit(c, [cand('xiaoman-duty', '小满负责育苗', e2 as number, '小满负责育苗')], [e2 as number]);
  assert.notEqual(second[0]?.result, 'appended', '歧义实体不得自动归并追加');
  assert.equal(second[0]?.result, 'review');
  assert.ok(second[0]?.blockers?.includes('entity-ambiguous'), `blockers=${second[0]?.blockers}`);
}));

test('F01 不同实体同框架事实：不自动归并，entity-different 阻断', () => withCore((c) => {
  createEntity(c.db, { canonicalName: '沈砚信号员', entityType: 'person', ...user });
  createEntity(c.db, { canonicalName: '沈砚调度员', entityType: 'person', ...user });
  const [e1, e2] = seed(c, ['夜班负责人是沈砚信号员', '夜班负责人是沈砚调度员']);
  const first = commit(c, [cand('night-duty', '夜班负责人是沈砚信号员', e1 as number, '夜班负责人是沈砚信号员')], [e1 as number]);
  assert.equal(first[0]?.result, 'created');
  const second = commit(c, [cand('night-duty', '夜班负责人是沈砚调度员', e2 as number, '夜班负责人是沈砚调度员')], [e2 as number]);
  assert.notEqual(second[0]?.result, 'appended');
  assert.ok(second[0]?.blockers?.includes('entity-different'), `blockers=${second[0]?.blockers} result=${second[0]?.result}`);
}));

test('F01 同实体完全相同仍自动追加；同实体数值冲突仍被 mergeBlockers 阻断', () => withCore((c) => {
  createEntity(c.db, { canonicalName: '阿棠灯光师', entityType: 'person', ...user });
  const [e1, e2, e3] = seed(c, ['阿棠灯光师负责三台追光灯', '阿棠灯光师负责三台追光灯', '阿棠灯光师负责五台追光灯']);
  const first = commit(c, [cand('atang-lights', '阿棠灯光师负责三台追光灯', e1 as number, '阿棠灯光师负责三台追光灯')], [e1 as number]);
  assert.equal(first[0]?.result, 'created');
  const same = commit(c, [cand('atang-lights', '阿棠灯光师负责三台追光灯', e2 as number, '阿棠灯光师负责三台追光灯')], [e2 as number]);
  assert.equal(same[0]?.result, 'appended', '同实体+完全相同+无阻断才追加');
  const conflict = commit(c, [cand('atang-lights', '阿棠灯光师负责五台追光灯', e3 as number, '阿棠灯光师负责五台追光灯')], [e3 as number]);
  assert.notEqual(conflict[0]?.result, 'appended', '同实体不证明事实相同，数值差异仍阻断');
}));

test('F02 别名超过旧20000上限：文本消歧/扩展/诊断/归并建议不漏检', () => withCore((c) => {
  const N = 30000;
  const now = NOW;
  c.db.transaction(() => {
    for (let i = 0; i < N; i += 1) {
      const name = `填充实体${String(i).padStart(6, '0')}号`;
      c.db.run(
        `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,entity_type,scope,scope_id,
           status,source_kind,certainty,created_via,created_ms,updated_ms)
         VALUES(?,?,?,?,'other','global','*','active','user_declared','confirmed','user',?,?)`,
        `ent_fill_${i}`, `fill-${i}`, name, name, now, now,
      );
      c.db.run(
        `INSERT INTO entity_aliases(id,entity_id,alias_text,alias_norm,scope,scope_id,
           status,certainty,source_kind,created_ms,updated_ms)
         VALUES(?,?,?,?, 'global','*','active','confirmed','user_declared',?,?)`,
        `alias_fill_${i}`, `ent_fill_${i}`, name, name, now, now,
      );
    }
  });
  // 目标实体登记在填充之后（旧全载按长度降序+20000上限时不在载入集内）。
  const target = createEntity(c.db, { canonicalName: '目标实体甲', entityType: 'person', ...user });
  registerAlias(c.db, { entityId: target.entityId, aliasText: '目标别名甲', ...user });
  const other = createEntity(c.db, { canonicalName: '目标实体乙', entityType: 'person', ...user });
  registerAlias(c.db, { entityId: other.entityId, aliasText: '目标别名甲', ...user });

  const r = resolveEntitiesForText(c.db, '请确认目标别名甲的安排');
  assert.equal(r.mentions.length, 1, '10万级规模下文本消歧不得 mentions=0');
  assert.equal(r.mentions[0]?.ambiguous, true, '同名两实体歧义保留');
  assert.equal(r.mentions[0]?.candidates.length, 2);

  const exp = expansionTermsForText(c.db, '目标实体甲的安排');
  assert.ok(exp.terms.includes('目标别名甲'), `扩展词不得为空: ${exp.terms}`);

  const terms = entityCandidateTerms(c.db, undefined, { limit: 10 });
  assert.equal(terms.length, 10);

  const diag = diagnoseEntityConflicts(c.db) as {
    ambiguousAliasNorms: { aliasNorm: string }[]; ambiguousAliasNormCount: number;
  };
  assert.ok(diag.ambiguousAliasNormCount >= 1);
  assert.ok(diag.ambiguousAliasNorms.some((x) => x.aliasNorm === '目标别名甲'), '诊断不得漏检同名冲突');

  const suggestions = suggestEntityMerges(c.db);
  assert.ok(suggestions.some((s) => s.sharedAliasNorms.includes('目标别名甲')));
}));
