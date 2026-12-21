import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { planContext } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';

function seed(core: Core, sourceId: string, conversationId: string, keys: string[]): void {
  core.store.registerSource({ sourceId, host: `host-${sourceId}`, profile: 'test', version: '1', capabilities: {} });
  ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(sourceId, conversationId, keys.map((k) => envelope(sourceId, conversationId, { eventKey: k, text: `内容 ${k}` })))),
  );
}

function reqFor(sourceId: string, conversationId: string, userText: string) {
  return parseContextRequest({ sourceId, conversationId, turnKey: 't1', requestKey: 'r1', mode: 'tool', userText, visibleMemoryIds: [] });
}

test('A16-01 项目未知时，近期证据不得跨 source 泄漏', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'c1', ['a1']);
    seed(core, 's-b', 'c9', ['b1']);
    const plan = planContext(core.db, core.store, reqFor('s-a', 'c1', '继续'));
    const texts = plan.blocks.filter((b) => b.kind === 'recent_evidence').map((b) => b.text).join('\n');
    assert.equal(/内容 b1/.test(texts), false, '未绑定项目时不得把其他 source 的会话内容注入本计划');
    assert.match(texts, /内容 a1/, '当前会话自身的近期未整理证据仍可作为候选');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-02 项目已知时只允许同项目会话，其他项目不得进入', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'c1', ['a1']);
    seed(core, 's-a', 'c2', ['a2']);
    seed(core, 's-b', 'c3', ['b1']);
    core.db.run("INSERT INTO projects(id,name,status,updated_ms) VALUES('p1','一','active',?),('p2','二','active',?)", Date.now(), Date.now());
    core.db.run("UPDATE conversations SET project_id='p1' WHERE source_id='s-a' AND native_id='c2'");
    core.db.run("UPDATE conversations SET project_id='p2' WHERE source_id='s-b' AND native_id='c3'");
    core.db.run("UPDATE conversations SET project_id='p1' WHERE source_id='s-a' AND native_id='c1'");
    const plan = planContext(core.db, core.store, reqFor('s-a', 'c1', '继续'));
    const texts = plan.blocks.filter((b) => b.kind === 'recent_evidence').map((b) => b.text).join('\n');
    assert.match(texts, /内容 a2/, '同项目的其他会话仍可用于续接');
    assert.equal(/内容 b1/.test(texts), false, '其他项目的会话不得进入');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-03 无关 source 的待提取积压不得触发本会话注入近期证据', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'c1', ['a1']);
    seed(core, 's-b', 'c9', ['b1']);
    // 本会话自身已无待提取事件；只有无关 source 存在积压
    core.db.run("UPDATE events SET extract_status='done' WHERE source_id='s-a'");
    core.db.run("UPDATE events SET extract_status='pending' WHERE source_id='s-b'");
    const plan = planContext(core.db, core.store, reqFor('s-a', 'c1', '今天天气不错'));
    assert.equal(plan.continuation ?? false, false, '非续接语句不得被判为续接');
    assert.equal(plan.blocks.filter((b) => b.kind === 'recent_evidence').length, 0);
    assert.notEqual(plan.coverage, 'partial', '无关 source 的积压不得把本会话标记为 partial');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-04 近期证据只包含尚未整理的事件', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'c1', ['a1']);
    seed(core, 's-a', 'c2', ['a2']);
    core.db.run("INSERT INTO projects(id,name,status,updated_ms) VALUES('p1','一','active',?)", Date.now());
    core.db.run("UPDATE conversations SET project_id='p1'");
    // c2 的事件已整理完成：块上标注「未整理成长期记忆」，不得再出现
    core.db.run("UPDATE events SET extract_status='done' WHERE source_id='s-a' AND conversation_id='c2'");
    const plan = planContext(core.db, core.store, reqFor('s-a', 'c1', '继续'));
    const doneTexts = plan.blocks.filter((b) => b.kind === 'recent_evidence').map((b) => b.text).join('\n');
    assert.equal(/内容 a2/.test(doneTexts), false, '已整理完成的事件不得再出现在近期证据块中');
    assert.match(doneTexts, /内容 a1/, '当前会话自身尚未整理的事件仍可作为候选');

    core.db.run("UPDATE events SET extract_status='pending' WHERE source_id='s-a' AND conversation_id='c2'");
    const plan2 = planContext(core.db, core.store, reqFor('s-a', 'c1', '继续'));
    const texts = plan2.blocks.filter((b) => b.kind === 'recent_evidence').map((b) => b.text).join('\n');
    assert.match(texts, /内容 a2/);
  } finally {
    core.close();
    removeRoot(root);
  }
});
