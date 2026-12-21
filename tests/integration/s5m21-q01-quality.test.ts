// S5-M2.1 Q01：质量评测集（80 条当前查询 / 12 条 as-of / 40 个生命周期与证据场景）
// + 新增高质量反例 + 实际查询输出与 ContextPlan 的一致性检查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, getMemory } from '../../src/core/memory';
import type { MemoryCandidate } from '../../src/contracts/memory';
import type { ContextRequest } from '../../src/contracts/context';
import { selectMemories } from '../../src/core/retrieve';
import { conversationScopeId } from '../../src/core/identity';
import { queryMemoriesAsOf } from '../../src/core/asof';
import { planContext, isRedundantInjection } from '../../src/core/context';
import { persistPlan, contentFingerprint, recordPlanStatus } from '../../src/core/recall-ledger';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { conflictIdentityKey } from '../../src/core/lineage';

const APP_ROOT = resolve(__dirname, '..', '..', '..');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const T_OCT = Date.UTC(2026, 9, 1);
const T_NOV = Date.UTC(2026, 10, 1);
const T_DEC = Date.UTC(2026, 11, 1);
const SRC = 'q01-src';

type SeedItem = { key: string; text: string; actor?: 'human' | 'assistant'; occurredAtMs?: number };

function seed(core: Core, conversationId: string, items: SeedItem[], sourceId = SRC): number[] {
  core.store.registerSource({ sourceId, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        sourceId,
        conversationId,
        items.map((e) =>
          envelope(sourceId, conversationId, {
            eventKey: e.key,
            text: e.text,
            actor: e.actor ?? 'human',
            ...(e.occurredAtMs === undefined ? {} : { occurredAtMs: e.occurredAtMs }),
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create',
    kind: 'fact',
    scope: 'global',
    scopeId: '*',
    subjectKey: 'q01',
    keywords: [],
    evidence: 'explicit',
    reason: 'q01',
    ...over,
  };
}

function withCore(fn: (core: Core) => void): void {
  const root = tempRoot('umcm-q01-');
  const core = openCore(root);
  try {
    fn(core);
  } finally {
    core.close();
    removeRoot(root);
  }
}

function rank(core: Core, userText: string, conversationId = 'q01-conv'): string[] {
  return selectMemories(core.db, {
    store: core.store,
    userText,
    conversationKey: conversationScopeId(SRC, conversationId),
    visibleMemoryIds: [],
    nowMs: NOW,
    maxCandidates: 20,
  }).map((c) => c.row.id);
}

/* ------------------------------ A：既有评测集 ------------------------------ */

test('Q01-A 既有评测集：80 条当前查询 / 12 条 as-of / 40 个生命周期与证据场景全部通过', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'umcm-q01-eval-'));
  const outFile = join(outDir, 'eval.json');
  try {
    execFileSync(
      process.execPath,
      [
        join(APP_ROOT, 'scripts', 'eval', 's5m2-eval.mjs'),
        '--app',
        APP_ROOT,
        '--set',
        join(APP_ROOT, 'scripts', 'eval', 's5m2-evalset.json'),
        '--name',
        's5m21-q01',
        '--out',
        outFile,
      ],
      { cwd: APP_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const result = JSON.parse(readFileSync(outFile, 'utf8')) as {
      summary: {
        counts: { queries: number; asOfQueries: number; scenarios: number };
        current: { queries: number; validRecallRate: number; expiredOrFutureInjectionRate: number | null; noAnswerInjectionRate: number | null };
        asOf: { queries: number; accuracy: number | null; capability: string };
        scenarios: { total: number; pass: number; fail: number; error: number; capabilityMissing: number };
        capabilities: { asOf: boolean; evidenceIdentity: boolean; conflictKey: boolean };
      };
      currentRows: { id: string; validRecall: number | null; invalidInjected: number; noAnswer: boolean; injected: number }[];
      asOfRows: { id: string; status: string }[];
      scenarioRows: { id: string; kind: string; status: string }[];
    };
    const s = result.summary;
    assert.equal(s.counts.queries, 80);
    assert.equal(s.counts.asOfQueries, 12);
    assert.equal(s.counts.scenarios, 40);
    assert.equal(result.currentRows.length, 80, '必须保留 80 条当前查询');
    assert.equal(result.asOfRows.length, 12, '必须保留 12 条 as-of 查询');
    assert.equal(result.scenarioRows.length, 40, '必须保留 40 个生命周期/证据场景');
    assert.equal(s.current.validRecallRate, 1, '当前有效事实召回率必须为 1');
    assert.equal(s.current.expiredOrFutureInjectionRate, 0, '过期或未来事实不得注入');
    assert.equal(s.current.noAnswerInjectionRate, 0, '无答案查询不得注入');
    assert.equal(s.asOf.capability, 'present');
    assert.equal(s.asOf.accuracy, 1, 'as-of 准确率必须为 1');
    assert.equal(s.scenarios.pass, 40);
    assert.equal(s.scenarios.fail, 0);
    assert.equal(s.scenarios.error, 0);
    assert.equal(s.scenarios.capabilityMissing, 0);
    assert.equal(s.capabilities.asOf, true);
    assert.equal(s.capabilities.evidenceIdentity, true);
    assert.equal(s.capabilities.conflictKey, true);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

/* ------------------------------ B：高质量反例 ------------------------------ */

test('Q01-C01 反例：已过期事实不得注入', () => {
  withCore((core) => {
    const [e] = seed(core, 'c01', [{ key: 'k1', text: '我担任后端架构师' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'role', text: '我担任后端架构师', validFromMs: T_OCT, validToMs: T_NOV, sources: [{ eventId: e!, quote: '我担任后端架构师', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    assert.deepEqual(rank(core, '我担任后端架构师'), [], '过期事实不得出现在当前召回中');
    const rows = queryMemoriesAsOf(core.db, { asOfMs: T_OCT + DAY, recordedAsOfMs: NOW, limit: 50 });
    assert.ok(rows.some((r) => r.memoryId === id), '历史时点仍应可查');
  });
});

test('Q01-C02 反例：尚未生效的未来事实不得注入', () => {
  withCore((core) => {
    const [e] = seed(core, 'c02', [{ key: 'k1', text: '我计划三月去京都旅行' }]);
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'trip', text: '我计划三月去京都旅行', validFromMs: Date.UTC(2027, 2, 1), sources: [{ eventId: e!, quote: '我计划三月去京都旅行', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    assert.deepEqual(rank(core, '我计划三月去京都旅行'), []);
  });
});

test('Q01-C03 反例：事实时间未知的版本不得被当作已确立事实', () => {
  withCore((core) => {
    const [e] = seed(core, 'c03', [{ key: 'k1', text: '我每天早上喝美式咖啡' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'coffee', text: '我每天早上喝美式咖啡', sources: [{ eventId: e!, quote: '我每天早上喝美式咖啡', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const any = queryMemoriesAsOf(core.db, { asOfMs: NOW, recordedAsOfMs: NOW, limit: 50 });
    const row = any.find((r) => r.memoryId === id);
    assert.ok(row, '缺省口径应返回并标注不确定性');
    assert.equal(row.validityKnown, false);
    assert.notEqual(row.factMatch, 'definite', '时间未知不得判定为确定成立');
    const definite = queryMemoriesAsOf(core.db, { asOfMs: NOW, recordedAsOfMs: NOW, limit: 50, minMatch: 'definite' });
    assert.equal(definite.some((r) => r.memoryId === id), false, 'minMatch=definite 时必须排除');
  });
});

test('Q01-C04 反例：as-of 事实区间为半开区间，validTo 当刻不成立', () => {
  withCore((core) => {
    const [e] = seed(core, 'c04', [{ key: 'k1', text: '我住在上海' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', validFromMs: T_OCT, validToMs: T_NOV, sources: [{ eventId: e!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const atEnd = queryMemoriesAsOf(core.db, { asOfMs: T_NOV, recordedAsOfMs: NOW, limit: 50 });
    assert.equal(atEnd.some((r) => r.memoryId === id), false, 'validTo 当刻不得成立');
    const justBefore = queryMemoriesAsOf(core.db, { asOfMs: T_NOV - 1, recordedAsOfMs: NOW, limit: 50 });
    assert.equal(justBefore.some((r) => r.memoryId === id), true);
  });
});

test('Q01-C05 反例：记录时间维度不得被事实时间填充（当时尚未记录的事实不可见）', () => {
  withCore((core) => {
    const [e] = seed(core, 'c05', [{ key: 'k1', text: '我在星云科技工作' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'company', text: '我在星云科技工作', validFromMs: T_OCT, sources: [{ eventId: e!, quote: '我在星云科技工作', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: T_DEC });
    const id = out[0]!.memoryId!;
    const early = queryMemoriesAsOf(core.db, { asOfMs: T_NOV, recordedAsOfMs: T_NOV, limit: 50 });
    assert.equal(early.some((r) => r.memoryId === id), false, '系统当时尚未记录，不得出现在当时掌握的信息中');
    const later = queryMemoriesAsOf(core.db, { asOfMs: T_NOV, recordedAsOfMs: NOW, limit: 50 });
    assert.equal(later.some((r) => r.memoryId === id), true);
  });
});

test('Q01-C06 反例：无答案查询不得注入任何记忆', () => {
  withCore((core) => {
    const [e] = seed(core, 'c06', [{ key: 'k1', text: '我住在上海' }]);
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', sources: [{ eventId: e!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    assert.deepEqual(rank(core, '量子计算的退相干时间是多少'), []);
  });
});

test('Q01-C07 反例：证据被撤销后记忆必须降级且不再注入', () => {
  withCore((core) => {
    const [human] = seed(core, 'c07', [{ key: 'k1', text: '我住在杭州' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在杭州', sources: [{ eventId: human!, quote: '我住在杭州', role: 'direct' }] }),
    ], { allowedEventIds: new Set([human!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    assert.equal(getMemory(core.db, id)?.status, 'active');
    revokeDerivedForEvent(core.db, core.store, human!, NOW + 1);
    assert.equal(getMemory(core.db, id)?.status, 'review');
    assert.deepEqual(rank(core, '我住在杭州'), []);
  });
});

test('Q01-C08 反例：同主体冲突不得自动合并，冲突身份稳定', () => {
  withCore((core) => {
    const [e1, e2] = seed(core, 'c08', [
      { key: 'k1', text: '我住在上海' },
      { key: 'k2', text: '我住在北京' },
    ]);
    const first = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    assert.equal(first[0]!.result, 'created');
    const c = cand({ subjectKey: 'city', text: '我住在北京', sources: [{ eventId: e2!, quote: '我住在北京', role: 'direct' }] });
    const r1 = commitCandidates(core.db, core.store, [c], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const r2 = commitCandidates(core.db, core.store, [c], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW + DAY });
    assert.equal(r1[0]!.result, 'review', '冲突不得自动写入');
    assert.equal(r1[0]!.conflictKey, r2[0]!.conflictKey, '冲突身份必须稳定');
    const keyOf = (revision: number): string =>
      conflictIdentityKey('global', '*', 'city', { memoryId: first[0]!.memoryId!, revision }, { memoryId: 'other', revision: 1 }).key;
    assert.equal(keyOf(1), keyOf(1), '冲突身份键必须稳定');
    assert.notEqual(keyOf(1), keyOf(2), '不同版本必须产生不同冲突身份键');
  });
});

test('Q01-C09 反例：同原始证据的跨来源重复导入只计一次独立证据', () => {
  withCore((core) => {
    const text = '露营基地五月报表已提交';
    const occurredAtMs = T_NOV;
    const [a] = seed(core, 'c09a', [{ key: 'k1', text, occurredAtMs }], `${SRC}-a`);
    const [b] = seed(core, 'c09b', [{ key: 'k1', text, occurredAtMs }], `${SRC}-b`);
    const out = commitCandidates(core.db, core.store, [
      cand({
        subjectKey: 'camp',
        text,
        sources: [
          { eventId: a!, quote: text, role: 'direct' },
          { eventId: b!, quote: text, role: 'direct' },
        ],
      }),
    ], { allowedEventIds: new Set([a!, b!]), nowMs: NOW });
    const summary = evidenceSummary(core.db, out[0]!.memoryId!, 1);
    assert.equal(summary.total, 2);
    assert.equal(summary.independent, 1, '重复导入只计一次');
    assert.equal(summary.duplicateEventIds.length, 1);
  });
});

test('Q01-C10 反例：自身召回内容回流不得进入待提取队列，也不得生成新记忆', () => {
  withCore((core) => {
    const [e] = seed(core, 'c10', [{ key: 'k1', text: '生态农场六月报表已提交' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'farm', text: '生态农场六月报表已提交', sources: [{ eventId: e!, quote: '生态农场六月报表已提交', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const block = `[记忆|fact|global] 生态农场六月报表已提交`;
    persistPlan(core.db, { inputHash: 'test-input-hash',
      planId: 'p-q01-c10',
      sourceId: SRC,
      conversationId: 'c10',
      turnKey: 't-c10',
      requestKey: 'rk-c10',
      mode: 'tool',
      blockSha256: createHash('sha256').update(block).digest('hex'),
      memoryRevision: core.store.memoryRevision(),
      budget: 1200,
      estimatedTokens: 64,
      tokenEstimate: 'estimated',
      items: [
        {
          memoryId: id,
          revision: 1,
          contentSha256: contentFingerprint('生态农场六月报表已提交'),
          blockSha256: createHash('sha256').update(block).digest('hex'),
          charLen: block.length,
          estimatedTokens: 32,
          itemStatus: 'selected',
        },
      ],
      nowMs: NOW,
    });
    const [back] = seed(core, 'c10', [{ key: 'k-back', text: block }]);
    // 摄入原始标记仍为 pending/auto_eligible=1（分类在摄入后进行），权威闸门是 event_source_class；
    // 提取队列的领取条件必须把该事件排除在外。
    const queued = core.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events
        WHERE id=? AND extract_status='pending' AND auto_eligible=1 AND is_current=1
          AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''
          AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)`,
      back!,
    )!.n;
    assert.equal(queued, 0, '回流事件不得被提取队列领取');
    const cls = core.db.get<{ extract_eligible: number }>('SELECT extract_eligible FROM event_source_class WHERE event_id=?', back!);
    assert.equal(cls?.extract_eligible, 0, '权威分类必须拒绝');
    const memoryCount = core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n;
    assert.equal(memoryCount, 1, '回流不得生成新记忆');
  });
});

test('Q01-C11 反例：预算不足时不得注入超出预算的内容', () => {
  withCore((core) => {
    const [e] = seed(core, 'c11', [{ key: 'k1', text: '我住在上海' }]);
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', sources: [{ eventId: e!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const tight = {
      sourceId: SRC,
      conversationId: 'c11',
      turnKey: 't-c11',
      requestKey: 'rk-c11',
      mode: 'tool' as const,
      userText: '我住在上海，帮我确认一下',
      maxExtraTokens: 1,
    } as ContextRequest & { maxExtraTokensSpecified?: boolean };
    tight.maxExtraTokensSpecified = true;
    const plan = planContext(core.db, core.store, tight, NOW);
    assert.equal(plan.budget, 1);
    assert.equal(plan.blocks.length, 0, '预算不足时不得注入');
    assert.equal(plan.estimatedTokens, 0);
  });
});

test('Q01-C12 一致性：ContextPlan 的记忆块必须与实际查询输出逐条对应', () => {
  withCore((core) => {
    const [e1, e2] = seed(core, 'c12', [
      { key: 'k1', text: '我住在上海' },
      { key: 'k2', text: '我在星云科技工作' },
    ]);
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'company', text: '我在星云科技工作', sources: [{ eventId: e2!, quote: '我在星云科技工作', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const userText = '我住在上海，我在星云科技工作';
    const plan = planContext(
      core.db,
      core.store,
      { sourceId: SRC, conversationId: 'c12', turnKey: 't-c12', requestKey: 'rk-c12', mode: 'tool', userText, maxExtraTokens: 1200 },
      NOW,
    );
    const ranked = rank(core, userText, 'c12');
    const memoryBlocks = plan.blocks.filter((b) => b.kind === 'memory');
    assert.ok(memoryBlocks.length > 0, '必须产生记忆块');
    const planIds = memoryBlocks.map((b) => b.refs[0]!.replace('memory:', '').split('@')[0]!);
    // 计划中的记忆必须是实际查询输出的子集，且顺序一致（预算可能截断尾部）
    assert.deepEqual(planIds, ranked.slice(0, planIds.length));
    for (const b of memoryBlocks) {
      const id = b.refs[0]!.replace('memory:', '').split('@')[0]!;
      const row = getMemory(core.db, id)!;
      assert.ok(b.text.includes(row.text), '注入块必须包含记忆正文');
    }
    assert.ok(plan.estimatedTokens <= plan.budget, '估算 token 不得超出预算');
  });
});

test('Q01-C13 一致性：同一输入的 ContextPlan 块指纹稳定，不同输入不得共用', () => {
  withCore((core) => {
    const [e1, e2] = seed(core, 'c13', [
      { key: 'k1', text: '我住在上海' },
      { key: 'k2', text: '我在星云科技工作' },
    ]);
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'company', text: '我在星云科技工作', sources: [{ eventId: e2!, quote: '我在星云科技工作', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const req = { sourceId: SRC, conversationId: 'c13', turnKey: 't-c13', requestKey: 'rk-c13', mode: 'tool' as const, maxExtraTokens: 1200 };
    const a = planContext(core.db, core.store, { ...req, userText: '我住在上海，帮我确认一下' }, NOW);
    const b = planContext(core.db, core.store, { ...req, userText: '我住在上海，帮我确认一下' }, NOW);
    const c = planContext(core.db, core.store, { ...req, userText: '我在星云科技工作，帮我确认一下' }, NOW);
    assert.ok(a.blocks.length > 0 && c.blocks.length > 0, '两个输入都必须产生注入块');
    assert.equal(a.blockSha256, b.blockSha256, '同一输入必须得到相同块指纹');
    assert.notEqual(a.blockSha256, c.blockSha256, '不同输入不得得到相同块指纹');
    assert.notEqual(a.blocks[0]!.text, c.blocks[0]!.text);
  });
});

test('Q01-C14 反例：曾召回不得阻止必要召回（版本变化必须重新注入）', () => {
  withCore((core) => {
    const [e] = seed(core, 'c14', [{ key: 'k1', text: '我住在成都' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ subjectKey: 'city', text: '我住在成都', sources: [{ eventId: e!, quote: '我住在成都', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const block = `[记忆|fact|global] 我住在成都`;
    persistPlan(core.db, { inputHash: 'test-input-hash',
      planId: 'p-q01-c14',
      sourceId: SRC,
      conversationId: 'c14',
      turnKey: 't-c14',
      requestKey: 'rk-c14',
      mode: 'tool',
      blockSha256: createHash('sha256').update(block).digest('hex'),
      memoryRevision: core.store.memoryRevision(),
      budget: 1200,
      estimatedTokens: 64,
      tokenEstimate: 'estimated',
      items: [
        {
          memoryId: id,
          revision: 1,
          contentSha256: contentFingerprint('我住在成都'),
          blockSha256: createHash('sha256').update(block).digest('hex'),
          charLen: block.length,
          estimatedTokens: 32,
          itemStatus: 'selected',
        },
      ],
      nowMs: NOW,
    });
    recordPlanStatus(core.db, 'p-q01-c14', 'applied', NOW); // R18：仅 applied 认定已注入
    assert.equal(isRedundantInjection(core.db, SRC, 'c14', id, 1, NOW - DAY), true, '未变化时不得重复注入');
    assert.equal(isRedundantInjection(core.db, SRC, 'c14', id, 2, NOW - DAY), false, '版本不同必须重新注入');
    core.db.run('UPDATE memories SET revision=2, updated_ms=? WHERE id=?', NOW + DAY, id);
    assert.equal(isRedundantInjection(core.db, SRC, 'c14', id, 1, NOW - DAY), false, '产生新版本后必须重新注入');
  });
});
