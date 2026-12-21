import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource } from '../helpers';

/**
 * S3a 局部改动：POST /v1/projects 按 action 做权限校验。
 *   - create / update / archive：仍仅所有者（owner token）。
 *   - bind：适配器 token 在「userAuthorized=true + 只绑定自身来源会话 + 不带 name/aliases」时放行；
 *     其余情况一律 401，交回所有者 CLI。
 * 不向适配器提供 owner token，也不开放跨宿主会话绑定。
 */

const SRC = 's3a-src';
const OTHER = 's3a-other';
const CONV = 'conv-bind';

async function setup() {
  const root = tempRoot('umcm-s3a-bind-');
  const s = await startTestServer(root);
  await registerTestSource(s.base, s.secrets.adapterToken, SRC);
  await registerTestSource(s.base, s.secrets.adapterToken, OTHER);
  const ingest = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
    envelope(SRC, CONV, { eventKey: 'k1', text: '我们要做 UMCM 记忆系统' }),
  ]));
  assert.equal(ingest.status, 200);
  const created = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/projects', {
    operationId: 'owner-create',
    sourceId: SRC,
    action: 'create',
    name: 'UMCM',
  });
  assert.equal(created.status, 200);
  return { root, s, projectId: created.json.data.projectId as string };
}

test('S3a-P1 适配器可在用户授权后把自身当前会话绑定到已有项目', async () => {
  const { root, s, projectId } = await setup();
  try {
    // HF21-03：旧合同仅 userAuthorized=true 即放行名称派生绑定，
    // 唯一性前提不在写事务内复核（竞态零保护）；新合同须携内部
    // bindingCondition（此处 exact_id：真人精确提供项目 ID），
    // 缺 proof 的旧 Adapter 请求 fail closed（upgrade_required）。
    const noProof = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'adapter-bind-no-proof',
      sourceId: SRC,
      action: 'bind',
      projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
    });
    assert.equal(noProof.status, 501, JSON.stringify(noProof.json));
    assert.match(noProof.json.error.message, /upgrade_required/);
    const bindingCondition = {
      version: 1, mode: 'exact_id', slot: projectId, targetId: projectId,
      scopeHint: null, callerSourceId: SRC, expectedStatus: 'active',
      conversation: { sourceId: SRC, conversationId: CONV },
    };
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'adapter-bind-1',
      sourceId: SRC,
      action: 'bind',
      projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
      bindingCondition,
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.data.action, 'bind');
    const row = s.core.db.get<{ project_id: string | null }>(
      'SELECT project_id FROM conversations WHERE source_id=? AND native_id=?',
      SRC,
      CONV,
    );
    assert.equal(row?.project_id, projectId);

    // 幂等重放：同一 operationId 不产生副作用
    const again = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'adapter-bind-1',
      sourceId: SRC,
      action: 'bind',
      projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
      bindingCondition,
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.data.replayed, true);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('S3a-P2 未声明真实用户授权的绑定被拒绝', async () => {
  const { root, s, projectId } = await setup();
  try {
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'adapter-bind-noauth',
      sourceId: SRC,
      action: 'bind',
      projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
    });
    assert.equal(r.status, 401);
    const row = s.core.db.get<{ project_id: string | null }>(
      'SELECT project_id FROM conversations WHERE source_id=? AND native_id=?',
      SRC,
      CONV,
    );
    assert.equal(row?.project_id, null);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('S3a-P3 适配器不能绑定其他来源的会话', async () => {
  const { root, s, projectId } = await setup();
  try {
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'adapter-bind-cross',
      sourceId: SRC,
      action: 'bind',
      projectId,
      conversation: { sourceId: OTHER, conversationId: CONV },
      userAuthorized: true,
    });
    assert.equal(r.status, 401);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('S3a-P4 适配器不能创建/更新/归档项目，也不能借绑定夹带改名或别名', async () => {
  const { root, s, projectId } = await setup();
  try {
    const t = s.secrets.adapterToken;
    const create = await call(s.base, t, 'POST', '/v1/projects', {
      operationId: 'a-create', sourceId: SRC, action: 'create', name: '越权项目',
    });
    assert.equal(create.status, 401);

    const update = await call(s.base, t, 'POST', '/v1/projects', {
      operationId: 'a-update', sourceId: SRC, action: 'update', projectId, name: '改名',
    });
    assert.equal(update.status, 401);

    const archive = await call(s.base, t, 'POST', '/v1/projects', {
      operationId: 'a-archive', sourceId: SRC, action: 'archive', projectId,
    });
    assert.equal(archive.status, 401);

    const sneaky = await call(s.base, t, 'POST', '/v1/projects', {
      operationId: 'a-sneaky', sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
      name: '夹带改名',
    });
    assert.equal(sneaky.status, 401);

    const projects = s.core.db.all<{ name: string; status: string }>('SELECT name,status FROM projects');
    assert.equal(projects.length, 1);
    assert.equal(projects[0].name, 'UMCM');
    assert.equal(projects[0].status, 'active');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('S3a-P5 绑定目标必须存在且为 active；所有者权限不受影响', async () => {
  const { root, s, projectId } = await setup();
  try {
    const missing = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'a-bind-missing', sourceId: SRC, action: 'bind', projectId: 'no-such-project',
      conversation: { sourceId: SRC, conversationId: CONV }, userAuthorized: true,
    });
    assert.equal(missing.status, 404);

    const archived = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/projects', {
      operationId: 'o-archive', sourceId: SRC, action: 'archive', projectId,
    });
    assert.equal(archived.status, 200);

    const toArchived = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'a-bind-archived', sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: CONV }, userAuthorized: true,
    });
    assert.equal(toArchived.status, 409);

    // 所有者仍可直接绑定（无需 userAuthorized）
    const ownerBind = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/projects', {
      operationId: 'o-bind', sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: CONV },
    });
    assert.equal(ownerBind.status, 409, '归档项目对所有者同样不可绑定');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
