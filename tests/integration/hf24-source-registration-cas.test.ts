import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startTestServer, tempRoot, removeRoot, call } from '../helpers';

type Server = Awaited<ReturnType<typeof startTestServer>>;

async function withServer(fn: (s: Server) => Promise<void>): Promise<void> {
  const root = tempRoot('umcm-hf24-reg-');
  const s = await startTestServer(root);
  try {
    await fn(s);
  } finally {
    await s.stop();
    removeRoot(root);
  }
}

function marker(s: Server, sourceId: string): unknown {
  const row = s.core.store.source(sourceId);
  return row === undefined ? undefined : JSON.parse(row.capabilities_json).marker;
}

async function state(s: Server, sourceId: string): Promise<any> {
  const r = await call(s.base, s.secrets.adapterToken, 'GET',
    `/v1/sources/registration-state?sourceId=${encodeURIComponent(sourceId)}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data;
}

function condBody(sourceId: string, mark: string, st: any, attemptId: string = randomUUID(),
  overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId, host: 'host-a', profile: 'profile-a', version: `v-${mark}`,
    capabilities: { marker: mark },
    registration: {
      v: 1,
      expectedCoreInstanceId: st.coreInstanceId,
      expectedRestoreEpoch: st.restoreEpoch,
      expectedDbId: st.dbId,
      expectedToken: st.registrationToken,
      attemptId,
      ...overrides,
    },
  };
}

async function register(s: Server, body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  return call(s.base, s.secrets.adapterToken, 'POST', '/v1/sources/register', body);
}

test('HF24 R01/R06 health/capabilities 声明 + state 只读不分配 + 迟到旧 token 冲突零覆盖', async () => {
  await withServer(async (s) => {
    const health = await call(s.base, null, 'GET', '/health');
    assert.equal(health.json.sourceRegistrationCasV1, true);
    const caps = await call(s.base, s.secrets.adapterToken, 'GET', '/v1/memory/capabilities');
    assert.equal(caps.json.data.sourceRegistrationCasV1, true);

    // 未鉴权 / owner 凭据不扩大：与原登记一致仅 adapter。
    assert.equal((await call(s.base, null, 'GET',
      '/v1/sources/registration-state?sourceId=src-a')).status, 401);
    assert.equal((await call(s.base, s.secrets.ownerToken, 'GET',
      '/v1/sources/registration-state?sourceId=src-a')).status, 401);
    // 缺失/未知参数严格拒绝。
    assert.equal((await call(s.base, s.secrets.adapterToken, 'GET',
      '/v1/sources/registration-state')).status, 400);
    assert.equal((await call(s.base, s.secrets.adapterToken, 'GET',
      '/v1/sources/registration-state?sourceId=src-a&bogus=1')).status, 400);
    assert.equal((await call(s.base, s.secrets.adapterToken, 'GET',
      '/v1/sources/registration-state?sourceId=')).status, 400);

    // 读取不分配记录：重复读仍 null/false，且不创建 sources 行。
    const st0 = await state(s, 'src-a');
    assert.equal(st0.sourceId, 'src-a');
    assert.equal(st0.registrationToken, null);
    assert.equal(st0.conditionalMode, false);
    assert.equal(st0.sourceRegistrationCasV1, true);
    assert.ok(st0.coreInstanceId && st0.restoreEpoch && st0.dbId);
    assert.deepEqual(await state(s, 'src-a'), st0);
    assert.equal(s.core.store.source('src-a'), undefined);

    // A、B 都拿到 null；B 先提交，A 迟到（旧 expectedToken=null）必须冲突。
    const attemptA = randomUUID();
    const lateA = condBody('src-a', 'A', st0, attemptA);
    const b = await register(s, condBody('src-a', 'B', st0));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    assert.equal(b.json.data.created, true);
    assert.ok(typeof b.json.data.registrationToken === 'string'
      && b.json.data.registrationToken.length > 0);
    assert.equal(b.json.data.coreInstanceId, st0.coreInstanceId);
    assert.equal(b.json.data.restoreEpoch, st0.restoreEpoch);
    assert.equal(b.json.data.dbId, st0.dbId);
    assert.ok(b.json.data.attemptId);
    const stB = await state(s, 'src-a');
    assert.equal(stB.registrationToken, b.json.data.registrationToken);
    assert.equal(stB.conditionalMode, true);

    const a = await register(s, lateA);
    assert.equal(a.status, 409, JSON.stringify(a.json));
    assert.match(a.json.error.message, /source_registration_conflict/);
    assert.equal(marker(s, 'src-a'), 'B', '迟到 A 不得覆盖 B');
    assert.equal((await state(s, 'src-a')).registrationToken, stB.registrationToken);
  });
});

test('HF24 R03 精确重放先于冲突、同 attempt 改 payload 冲突、被取代旧 attempt 不回放', async () => {
  await withServer(async (s) => {
    const st0 = await state(s, 'src-r');
    const attemptB = randomUUID();
    const bodyB = condBody('src-r', 'B', st0, attemptB);
    bodyB.capabilities = { marker: 'B', nested: { a: 1, b: 2 } };
    const b = await register(s, bodyB);
    assert.equal(b.status, 200, JSON.stringify(b.json));

    // 精确重放：expectedToken 已过期，但同 attempt+同指纹回放原回执，不二次更新。
    const replay = await register(s, JSON.parse(JSON.stringify(bodyB)));
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.deepEqual(replay.json.data, b.json.data);
    assert.equal(marker(s, 'src-r'), 'B');
    assert.equal((await state(s, 'src-r')).registrationToken, b.json.data.registrationToken);

    // capabilities 键序不同仍是同一指纹。
    const reordered = JSON.parse(JSON.stringify(bodyB));
    reordered.capabilities = { nested: { b: 2, a: 1 }, marker: 'B' };
    assert.equal((await register(s, reordered)).status, 200);

    // 同 attempt 改 payload 冲突，零更新。
    const changed = condBody('src-r', 'B2', st0, attemptB);
    const c1 = await register(s, changed);
    assert.equal(c1.status, 409);
    assert.match(c1.json.error.message, /source_registration_attempt_conflict/);
    assert.equal(marker(s, 'src-r'), 'B');

    // C 以当前 token 接管后，旧 B 精确请求不得回放为当前确认。
    const stB = await state(s, 'src-r');
    const c = await register(s, condBody('src-r', 'C', stB));
    assert.equal(c.status, 200, JSON.stringify(c.json));
    assert.notEqual(c.json.data.registrationToken, b.json.data.registrationToken);
    const oldReplay = await register(s, JSON.parse(JSON.stringify(bodyB)));
    assert.equal(oldReplay.status, 409);
    assert.equal(marker(s, 'src-r'), 'C');
  });
});

test('HF24 R05/R07 身份不匹配与严格校验零更新、host/profile 不可偷换且失败不推进 token', async () => {
  await withServer(async (s) => {
    const st0 = await state(s, 'src-i');
    const ok = await register(s, condBody('src-i', 'A', st0));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const stA = await state(s, 'src-i');

    for (const [name, overrides] of [
      ['instance', { expectedCoreInstanceId: randomUUID() }],
      ['epoch', { expectedRestoreEpoch: randomUUID() }],
      ['db', { expectedDbId: randomUUID() }],
    ] as const) {
      const r = await register(s, condBody('src-i', `X-${name}`, stA, randomUUID(), overrides));
      assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error.message, /source_registration_identity_mismatch/, name);
      assert.equal(marker(s, 'src-i'), 'A', name);
    }

    // 严格校验：未知字段 / v!=1 / 缺 expectedToken / 空 attemptId / registration=null。
    const badBodies: Record<string, unknown>[] = [];
    const b1 = condBody('src-i', 'X', stA); (b1.registration as any).bogus = 1; badBodies.push(b1);
    badBodies.push(condBody('src-i', 'X', stA, randomUUID(), { v: 2 }));
    const b3 = condBody('src-i', 'X', stA); delete (b3.registration as any).expectedToken; badBodies.push(b3);
    badBodies.push(condBody('src-i', 'X', stA, ''));
    badBodies.push({ ...condBody('src-i', 'X', stA), registration: null });
    badBodies.push(condBody('src-i', 'X', stA, randomUUID(), { expectedToken: '' }));
    badBodies.push(condBody('src-i', 'X', stA, randomUUID(), { expectedCoreInstanceId: '' }));
    badBodies.push(condBody('src-i', 'X', stA, randomUUID(), { expectedDbId: null }));
    badBodies.push(condBody('src-i', 'X', stA, randomUUID(), { expectedToken: 42 }));
    for (const bad of badBodies) {
      const r = await register(s, bad);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(marker(s, 'src-i'), 'A');
    }
    assert.equal((await state(s, 'src-i')).registrationToken, stA.registrationToken);

    // host/profile 偷换：当前 token 正确也 409，token 不推进，随后合法请求仍可用同一 expectedToken。
    const steal = condBody('src-i', 'X', stA);
    steal.host = 'other-host';
    const sr = await register(s, steal);
    assert.equal(sr.status, 409);
    assert.equal(marker(s, 'src-i'), 'A');
    assert.equal((await state(s, 'src-i')).registrationToken, stA.registrationToken);
    const good = await register(s, condBody('src-i', 'B', stA));
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(marker(s, 'src-i'), 'B');
  });
});

test('HF24 R06 legacy 未进条件模式旧行为且推进 token；进条件模式后拒绝 legacy、其他来源不受影响', async () => {
  await withServer(async (s) => {
    const legacy = (sourceId: string, mark: string) => register(s, {
      sourceId, host: 'host-a', profile: 'profile-a', version: `v-${mark}`,
      capabilities: { marker: mark },
    });
    const l1 = await legacy('src-l', 'L1');
    assert.equal(l1.status, 200, JSON.stringify(l1.json));
    assert.equal(l1.json.data.created, true);
    assert.equal('registrationToken' in l1.json.data, false, 'legacy 回执保持原字段');
    const st1 = await state(s, 'src-l');
    assert.ok(st1.registrationToken);
    assert.equal(st1.conditionalMode, false);

    const l2 = await legacy('src-l', 'L2');
    assert.equal(l2.status, 200);
    const st2 = await state(s, 'src-l');
    assert.notEqual(st2.registrationToken, st1.registrationToken, 'legacy 成功必须推进 token');
    assert.equal(st2.conditionalMode, false);

    // 拿旧 token 的条件写能发现中间 legacy 提交。
    const stale = await register(s, condBody('src-l', 'X', st1));
    assert.equal(stale.status, 409);
    assert.equal(marker(s, 'src-l'), 'L2');

    const cond = await register(s, condBody('src-l', 'B', st2));
    assert.equal(cond.status, 200, JSON.stringify(cond.json));
    assert.equal((await state(s, 'src-l')).conditionalMode, true);

    const lateLegacy = await legacy('src-l', 'LATE');
    assert.equal(lateLegacy.status, 409);
    assert.match(lateLegacy.json.error.message, /source_registration_legacy_rejected/);
    assert.equal(marker(s, 'src-l'), 'B');

    const other = await legacy('src-other', 'O1');
    assert.equal(other.status, 200, JSON.stringify(other.json));
    assert.equal(marker(s, 'src-other'), 'O1');
  });
});

test('HF24 R07 Store 事务失败不推进 token、同 attempt 可重试成功', async () => {
  await withServer(async (s) => {
    const st0 = await state(s, 'src-f');
    const first = await register(s, condBody('src-f', 'A', st0));
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const stA = await state(s, 'src-f');

    s.core.db.exec(`CREATE TRIGGER hf24_fail_register BEFORE UPDATE ON sources
      BEGIN SELECT RAISE(ABORT, 'hf24 injected failure'); END`);
    const attempt = randomUUID();
    const body = condBody('src-f', 'B', stA, attempt);
    try {
      const failed = await register(s, body);
      assert.equal(failed.status, 500, JSON.stringify(failed.json));
    } finally {
      s.core.db.exec('DROP TRIGGER hf24_fail_register');
    }
    assert.equal(marker(s, 'src-f'), 'A');
    assert.equal((await state(s, 'src-f')).registrationToken, stA.registrationToken,
      '事务失败不得推进 token');
    const retry = await register(s, body);
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(marker(s, 'src-f'), 'B');
  });
});

test('HF24 R05 epoch 变化旧条件失效、条件模式重置、新代次重新登记', async () => {
  await withServer(async (s) => {
    const st0 = await state(s, 'src-e');
    const ok = await register(s, condBody('src-e', 'A', st0));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const stA = await state(s, 'src-e');
    const lateOld = condBody('src-e', 'OLD', stA);

    s.core.store.bumpRestoreEpoch();
    const stNew = await state(s, 'src-e');
    assert.notEqual(stNew.restoreEpoch, stA.restoreEpoch);
    assert.equal(stNew.registrationToken, null);
    assert.equal(stNew.conditionalMode, false);

    const late = await register(s, lateOld);
    assert.equal(late.status, 409);
    assert.match(late.json.error.message, /source_registration_identity_mismatch/);
    assert.equal(marker(s, 'src-e'), 'A');

    const again = await register(s, condBody('src-e', 'B', stNew));
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(marker(s, 'src-e'), 'B');
  });
});

test('HF24 R05 Core 重启换实例：旧条件迟到零更新，新实例重新登记', async () => {
  const root = tempRoot('umcm-hf24-reg-restart-');
  let s = await startTestServer(root);
  try {
    const st0 = await state(s, 'src-s');
    const ok = await register(s, condBody('src-s', 'A', st0));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const stA = await state(s, 'src-s');
    const lateOld = condBody('src-s', 'OLD', stA);
    await s.stop();

    s = await startTestServer(root);
    const stNew = await state(s, 'src-s');
    assert.notEqual(stNew.coreInstanceId, stA.coreInstanceId);
    assert.equal(stNew.registrationToken, null);
    assert.equal(stNew.conditionalMode, false);
    assert.equal(marker(s, 'src-s'), 'A', '重启不改已登记行');

    const late = await register(s, lateOld);
    assert.equal(late.status, 409);
    assert.match(late.json.error.message, /source_registration_identity_mismatch/);
    assert.equal(marker(s, 'src-s'), 'A');

    const again = await register(s, condBody('src-s', 'B', stNew));
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(marker(s, 'src-s'), 'B');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('HF24 并发同 expectedToken 仅一胜；expectedDbId 可省略', async () => {
  await withServer(async (s) => {
    const st0 = await state(s, 'src-c');
    const noDb = condBody('src-c', 'A', st0);
    delete (noDb.registration as any).expectedDbId;
    const first = await register(s, noDb);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.data.dbId, st0.dbId);

    const stA = await state(s, 'src-c');
    const [r1, r2] = await Promise.all([
      register(s, condBody('src-c', 'B', stA)),
      register(s, condBody('src-c', 'C', stA)),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const winner = r1.status === 200 ? 'B' : 'C';
    assert.equal(marker(s, 'src-c'), winner);
    assert.equal((await state(s, 'src-c')).registrationToken,
      (r1.status === 200 ? r1 : r2).json.data.registrationToken);
  });
});
