import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempRoot, removeRoot, envelope, batch, call, startTestServer, registerTestSource } from '../helpers';

const SRC = 's4-c01';
const CONV = 'conv-c01';

type Hit = { eventRef: { sourceId: string; conversationId: string; eventKey: string; eventId: number } };

async function rawHashes(base: string, token: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const key of ['k1', 'k2', 'k3']) {
    const search = await call(base, token, 'POST', '/v1/history/search', { query: key === 'k1' ? 'UMCM 记忆系统' : key === 'k2' ? '压缩前的原始内容' : '工具调用与结果' });
    assert.equal(search.status, 200);
    const item = (search.json.data.items as Hit[]).find((i) => i.eventRef.eventKey === key);
    assert.ok(item !== undefined, `搜索应命中 ${key}`);
    const read = await call(base, token, 'POST', '/v1/history/read', { eventRef: item.eventRef, mode: 'raw' });
    assert.equal(read.status, 200);
    const data = read.json.data as { rawSha256?: string; event?: { rawSha256?: string } };
    const sha = data.rawSha256 ?? data.event?.rawSha256;
    assert.ok(typeof sha === 'string' && sha.length === 64, '回读应给出原件 hash');
    out.set(key, sha as string);
  }
  return out;
}

/**
 * S4 C01（Core 侧回归）：宿主原生压缩只能观察。
 * Core 不实现压缩、不因任何观察动作改写历史或生成 supersede 关系，
 * 因此压缩前原件始终可查、hash 不变，任务与记忆也不受影响。
 */
test('C01 原件始终可查且 hash 不变；观察不产生任何 supersede 关系', async () => {
  const root = tempRoot('umcm-s4-c01-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    const ingest = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'k1', text: '我们要做 UMCM 记忆系统' }),
      envelope(SRC, CONV, { eventKey: 'k2', text: '压缩前的原始内容必须可查', actor: 'assistant' }),
      envelope(SRC, CONV, { eventKey: 'k3', text: '工具调用与结果必须保持配对' }),
    ]));
    assert.equal(ingest.status, 200);

    const before = await rawHashes(s.base, s.secrets.adapterToken);

    // 完整跑一轮召回与计划校验（观察到的任何压缩事件都不会改变 Core 内的原件）
    const recall = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '继续',
    });
    assert.equal(recall.status, 200);
    const validate = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/context/validate', {
      sourceId: SRC,
      conversationId: CONV,
      mode: 'tool',
      requestKey: 'r1',
      planId: recall.json.data.planId,
      memoryRevision: recall.json.data.memoryRevision,
    });
    assert.equal(validate.status, 200);

    const after = await rawHashes(s.base, s.secrets.adapterToken);
    assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort());

    // 没有任何事件被标记为被取代：观察不会映射 supersede
    const all = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/history/search', { query: '内容', limit: 20 });
    assert.equal(all.status, 200);
    for (const item of all.json.data.items as Hit[]) {
      assert.equal((item as unknown as { isCurrent: boolean }).isCurrent, true);
    }
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('C01 普通事件追加不让原始事件失效，也不生成修订关系', async () => {
  const root = tempRoot('umcm-s4-c01b-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'k1', text: '第一条原始消息' }),
    ]));
    const before = (await call(s.base, s.secrets.adapterToken, 'GET', '/v1/status')).json.data as { memoryRevision: number };
    await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'k2', text: '第二条普通消息' }),
    ]));
    const after = (await call(s.base, s.secrets.adapterToken, 'GET', '/v1/status')).json.data as { memoryRevision: number };
    // 普通追加不是来源编辑/撤销，不得让既有记忆或计划失效
    assert.equal(after.memoryRevision, before.memoryRevision);

    const search = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/history/search', { query: '第一条原始消息' });
    assert.equal(search.status, 200);
    const item = (search.json.data.items as Hit[])[0]!;
    const read = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/history/read', { eventRef: item.eventRef, mode: 'raw' });
    assert.equal(read.status, 200);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
