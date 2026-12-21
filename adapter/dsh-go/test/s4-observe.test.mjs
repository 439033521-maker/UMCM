import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig, computeCapabilities, ConfigError } from '../lib/config.js';
import { CompactionObserver } from '../lib/compact-observe.js';
import { UsageObserver, mapUsageEvent } from '../lib/usage-observe.js';

/** S4 C01/C02 适配器侧最小针对性测试。 */

function cfg(over = {}) {
  return resolveConfig({ sourceId: 'src-s4', ...over }, {});
}

test('C01 压缩观察默认不声明任何压缩事件，能力保持 unverified', () => {
  const config = cfg();
  assert.deepEqual(config.compactEventTypes, []);
  const caps = computeCapabilities(config, { api: { ctxOn: true } }, { snapshotEvents: true }).capabilities;
  assert.equal(caps.compactionEvents, 'unverified');

  const obs = new CompactionObserver({ config, now: () => 42 });
  obs.observe('c1', { type: 'session/end-seed', seq: 1 });
  obs.observe('c1', { type: 'assistant/message', seq: 2 });
  const snap = obs.snapshot();
  assert.equal(snap.compactionEventsSeen, 0);
  assert.equal(snap.eventsSeen, 2);
  assert.equal(snap.capability, 'unverified');
  assert.deepEqual(snap.claims, {
    historyRewritten: false,
    supersedeMapped: false,
    projectionClaimed: false,
    activeCompaction: false,
  });
});

test('C01 命中已配置事件也只记录观察：不改写历史、不声称移除、不生成 supersede', () => {
  const config = cfg({ compactEventTypes: ['host/compact'] });
  const recorded = [];
  const obs = new CompactionObserver({
    config,
    now: () => 7,
    evidence: { record: (kind, payload) => recorded.push({ kind, payload }) },
  });
  const event = { type: 'host/compact', seq: 9, text: '不应被保存的正文' };
  const copy = JSON.stringify(event);
  obs.observe('conv-1', event);
  // 事件对象未被修改
  assert.equal(JSON.stringify(event), copy);
  const snap = obs.snapshot();
  assert.equal(snap.compactionEventsSeen, 1);
  const rec = snap.observations[0];
  assert.equal(rec.nativeType, 'host/compact');
  assert.equal(rec.semantics, 'unverified');
  assert.equal(rec.action, 'observed_only');
  assert.equal(rec.projectionClaim, null);
  assert.equal(rec.supersedes, null);
  // 观察记录不含正文
  assert.equal(JSON.stringify(snap).includes('不应被保存的正文'), false);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, 'compaction_observed');
});

test('C02 用量映射：缺可核实字段时不摄入；物理尝试标识缺失时只登记 @aggregate', () => {
  const base = cfg({
    usageEventTypes: ['host/usage'],
    usagePaths: { requestKey: 'rid', attemptKey: 'aid', revision: 'rev', uncachedIn: 'u.in', outTokens: 'u.out' },
  });
  assert.equal(base.usageFieldSemantics, 'unverified');

  // 类型未配置
  assert.deepEqual(mapUsageEvent({ type: 'other' }, base), { skip: 'type_not_configured' });
  // 无 requestKey
  assert.deepEqual(mapUsageEvent({ type: 'host/usage', rev: 1 }, base), { skip: 'no_request_key' });
  // 无 revision 证据：不摄入，避免 start/final 相加
  assert.deepEqual(mapUsageEvent({ type: 'host/usage', rid: 'r1', aid: 'a1' }, base), { skip: 'no_revision_evidence' });

  // 物理尝试存在
  const physical = mapUsageEvent({ type: 'host/usage', rid: 'r1', aid: 'a-7', rev: 2, u: { in: 100, out: 20 } }, base);
  assert.equal(physical.body.granularity, 'attempt');
  assert.equal(physical.body.attemptKey, 'a-7');
  assert.equal(physical.body.revision, 2);
  assert.equal(physical.body.normalized.uncachedIn, 100);
  assert.equal(physical.body.normalized.cachedIn, null);
  assert.equal(physical.body.status, 'partial');

  // 无物理尝试标识：绝不假造 attempt=1
  const agg = mapUsageEvent({ type: 'host/usage', rid: 'r1', rev: 2, u: { in: 100, out: 20 } }, base);
  assert.equal(agg.body.granularity, 'aggregate');
  assert.equal(agg.body.attemptKey, '@aggregate');

  // 未知 token 保持 null，不写 0
  const unknown = mapUsageEvent({ type: 'host/usage', rid: 'r1', aid: 'a-8', rev: 1 }, base);
  assert.equal(unknown.body.normalized.uncachedIn, null);
  assert.equal(unknown.body.normalized.outTokens, null);
  assert.equal(unknown.body.status, 'unknown');
});

test('C02 用量观察默认关闭；失败不阻塞宿主；不伪造尝试', async () => {
  const config = cfg();
  const calls = [];
  const client = { call: async (...args) => { calls.push(args); return { result: 'stored' }; } };
  const obs = new UsageObserver({ config, sourceId: 'src-s4', client });
  obs.observe({ type: 'host/usage', rid: 'r1', aid: 'a1', rev: 1 });
  await obs.flush();
  assert.equal(calls.length, 0);
  const snap = obs.snapshot();
  assert.equal(snap.enabled, false);
  assert.equal(snap.capability, 'unsupported');
  assert.equal(snap.fabricatedAttemptKeys, 0);
  assert.equal(snap.skipReasons.not_configured, 1);

  const enabledCfg = cfg({
    usageEventTypes: ['host/usage'],
    usagePaths: { requestKey: 'rid', attemptKey: 'aid', revision: 'rev', outTokens: 'out' },
  });
  const failing = {
    call: async () => {
      throw Object.assign(new Error('down'), { code: 'CORE_UNREACHABLE' });
    },
  };
  const obs2 = new UsageObserver({ config: enabledCfg, sourceId: 'src-s4', client: failing });
  obs2.observe({ type: 'host/usage', rid: 'r1', aid: 'a1', rev: 1, out: 5 });
  await obs2.flush();
  assert.equal(obs2.snapshot().stats.failed, 1);

  const obs3 = new UsageObserver({ config: enabledCfg, sourceId: 'src-s4', client });
  obs3.observe({ type: 'host/usage', rid: 'r1', aid: 'a1', rev: 1, out: 5 });
  await obs3.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], '/v1/usage');
  assert.equal(calls[0][2].body.sourceId, 'src-s4');
  assert.equal(calls[0][2].body.attemptKey, 'a1');
  const caps = computeCapabilities(enabledCfg, { api: { ctxOn: true } }, { snapshotEvents: true }).capabilities;
  assert.equal(caps.usage, 'unverified');
});

test('C02 配置校验：非法路径、非法分类与未知键被拒绝；默认语义未核实', () => {
  assert.throws(() => cfg({ usagePaths: { unknownKey: 'x' } }), ConfigError);
  assert.throws(() => cfg({ usagePaths: 'x' }), ConfigError);
  assert.throws(() => cfg({ usagePaths: { requestKey: '' } }), ConfigError);
  assert.throws(() => cfg({ usageCategory: 'extraction' }), ConfigError);
  assert.throws(() => cfg({ usageFieldSemantics: 'maybe' }), ConfigError);
  assert.throws(() => cfg({ unknownKey: 1 }), ConfigError);
  // 默认一律 unverified；verified 只能由所有者在核实 provider 语义后显式配置
  assert.equal(cfg().usageFieldSemantics, 'unverified');
  assert.equal(cfg({ usageFieldSemantics: 'verified' }).usageFieldSemantics, 'verified');
  // 数值路径被规范化为字符串（避免配置类型漂移）
  assert.equal(cfg({ usagePaths: { requestKey: 5 } }).usagePaths.requestKey, '5');
});
