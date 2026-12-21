// S5-M3.1 V02：向量索引连续缓冲（Float32Array + 身份映射）正确性测试。
// 固定向量只验工程契约，不证明真实语义质量（NOT_RUN_MODEL）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FixedVectorProvider,
  InMemoryVectorIndex,
  cosine,
  type EmbeddingProviderIdentity,
} from '../../src/core/semantic';

const identity: EmbeddingProviderIdentity = {
  providerId: 'fixed-test', modelId: 'fixed-test', modelVersion: '1',
  dimension: 32, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
};

/** 确定性伪随机向量（种子固定，可复现）。 */
function randomVector(seed: number, dim: number): number[] {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff - 0.5;
  };
  return Array.from({ length: dim }, () => next());
}

test('V02 搜索结果与双精度暴力余弦一致（Float32 舍入容差内）', () => {
  const index = new InMemoryVectorIndex(identity);
  const vectors = new Map<string, number[]>();
  for (let i = 0; i < 500; i += 1) {
    const v = randomVector(i + 1, identity.dimension);
    vectors.set(`m-${i}`, v);
    index.upsert(`m-${i}`, 1, v);
  }
  const query = randomVector(9999, identity.dimension);
  const brute = [...vectors.entries()]
    .map(([memoryId, v]) => ({ memoryId, score: cosine(query, v) }))
    .filter((x) => x.score >= 0.2)
    .sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId))
    .slice(0, 10);
  const actual = index.search(query, 10);
  assert.deepEqual(actual.map((x) => x.memoryId), brute.map((x) => x.memoryId));
  actual.forEach((x, i) => {
    assert.ok(Math.abs(x.score - (brute[i]?.score ?? 0)) < 1e-6, `score 舍入 ${x.score} vs ${brute[i]?.score}`);
    assert.equal(x.revision, 1);
  });
});

test('V02 更新/删除/重插：槽位复用、插入序、版本更新', () => {
  const index = new InMemoryVectorIndex(identity);
  const v = (n: number): number[] => randomVector(n, identity.dimension);
  index.upsert('a', 1, v(1));
  index.upsert('b', 1, v(2));
  index.upsert('c', 1, v(3));
  index.upsert('b', 2, v(22)); // 更新不改变插入序
  assert.deepEqual(index.entries().map((e) => e.memoryId), ['a', 'b', 'c']);
  assert.equal(index.entries()[1]?.revision, 2);
  index.remove('b');
  assert.equal(index.size, 2);
  assert.equal(index.has('b'), false);
  index.remove('b'); // 幂等
  index.upsert('d', 1, v(4)); // 复用空闲槽位，但插入序排末尾
  assert.deepEqual(index.entries().map((e) => e.memoryId), ['a', 'c', 'd']);
  assert.equal(index.capacity, 16, '小规模容量为初始几何档位');
  const query = v(4);
  assert.equal(index.search(query, 1)[0]?.memoryId, 'd');
});

test('V02 边界：维度不一致、零向量、limit/minScore、同分 id 序', () => {
  const index = new InMemoryVectorIndex(identity);
  assert.throws(() => index.upsert('x', 1, [1, 2, 3]), /semantic_dimension_mismatch/);
  const unit = new Array<number>(identity.dimension).fill(0);
  unit[0] = 1;
  index.upsert('m-b', 1, unit);
  index.upsert('m-a', 1, unit);
  index.upsert('m-zero', 1, new Array<number>(identity.dimension).fill(0));
  assert.deepEqual(index.search([1, 2, 3], 5), [], '查询维度不一致降级为空');
  assert.deepEqual(index.search(unit, 0), []);
  assert.deepEqual(index.search(unit, 5, 0.2).map((x) => x.memoryId), ['m-a', 'm-b'], '同分按 memoryId 升序');
  assert.deepEqual(
    index.search(unit, 5, 0).map((x) => x.memoryId),
    ['m-a', 'm-b', 'm-zero'],
    'minScore=0 时零向量以 0 分入选（与旧 cosine 语义一致）',
  );
  assert.deepEqual(index.search(unit, 5, 1.1), []);
});

test('V02 reserve/compact/stats：理论体积与缓冲字节一致', () => {
  const index = new InMemoryVectorIndex({ ...identity, dimension: 64 });
  index.reserve(10000);
  assert.equal(index.capacity, 10000);
  for (let i = 0; i < 10000; i += 1) index.upsert(`m-${i}`, 1, randomVector(i + 7, 64));
  const stats = index.stats();
  assert.equal(stats.size, 10000);
  assert.equal(stats.theoreticalBytes, 10000 * (64 * 4 + 24));
  assert.equal(stats.bufferBytes, 10000 * (64 * 4 + 24), 'reserve 后缓冲恰为理论体积');
  for (let i = 0; i < 5000; i += 1) index.remove(`m-${i}`);
  index.compact();
  assert.equal(index.capacity, 5000);
  assert.equal(index.stats().bufferBytes, 5000 * (64 * 4 + 24));
  assert.equal(index.size, 5000);
  assert.ok(index.search(randomVector(5007, 64), 1).length === 1);
});

test('V02 rebuild/upsertMany/Float32Array 输入与 Provider 契约', async () => {
  // 固定向量哈希在低维碰撞严重，契约用例用与 M3 规模实验相同的 384 维。
  const identity384 = { ...identity, dimension: 384 };
  const index = new InMemoryVectorIndex(identity384);
  const provider = new FixedVectorProvider(identity384);
  const [v1, v2] = await provider.embed(['用户主力手机为 iQOO 15', '用户现居上海'], { timeoutMs: 1000, kind: 'memory' });
  index.upsertMany([
    { memoryId: 'm1', revision: 1, vector: v1! },
    { memoryId: 'm2', revision: 1, vector: new Float32Array(v2!) },
    { memoryId: 'm1', revision: 2, vector: v1! }, // 重复 id 后写胜出
  ]);
  assert.equal(index.size, 2);
  assert.equal(index.entries().find((e) => e.memoryId === 'm1')?.revision, 2);
  const [query] = await provider.embed(['我现在用的是什么手机'], { timeoutMs: 1000, kind: 'query' });
  assert.equal(index.search(new Float32Array(query!), 1)[0]?.memoryId, 'm1');
  const rebuilt = new InMemoryVectorIndex(identity384);
  assert.equal(rebuilt.rebuild(index.entries()), 2);
  assert.deepEqual(
    rebuilt.search(query!, 2).map((x) => x.memoryId),
    index.search(query!, 2).map((x) => x.memoryId),
  );
  assert.equal(index.compatibleWith({ ...identity384, modelVersion: '2' }), false);
  assert.equal(index.state().entries, 2);
  index.clear();
  assert.equal(index.size, 0);
  assert.equal(index.capacity, 0);
  assert.deepEqual(index.search(query!, 5), []);
});
