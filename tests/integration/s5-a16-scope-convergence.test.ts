import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { planContext } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';
import { reindexMemory } from '../../src/core/memory';

/**
 * A16：近期证据作用域收敛。
 * 同一宿主身份不等于项目关联；continuation=true 也不代表可以继续任意会话。
 * 仅作用域与权限（Core 职责），不做任何语义判断。
 */

function seed(core: Core, sourceId: string, conversationId: string, text: string, key = 'e1'): void {
  core.store.registerSource({ sourceId, host: `host-${sourceId}`, profile: 'test', version: '1', capabilities: {} });
  ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(sourceId, conversationId, [envelope(sourceId, conversationId, { eventKey: key, text })])),
  );
}

function bindProject(core: Core, projectId: string, pairs: [string, string][]): void {
  core.db.run(
    'INSERT INTO projects(id,name,status,updated_ms) VALUES(?,?,?,?)',
    projectId,
    projectId,
    'active',
    Date.now(),
  );
  for (const [sourceId, conversationId] of pairs) {
    core.db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', projectId, sourceId, conversationId);
  }
}

function reqFor(sourceId: string, conversationId: string, userText: string) {
  return parseContextRequest({ sourceId, conversationId, turnKey: 't1', requestKey: 'r1', mode: 'tool', userText, visibleMemoryIds: [] });
}

function evidenceTexts(core: Core, sourceId: string, conversationId: string, userText: string): string {
  const plan = planContext(core.db, core.store, reqFor(sourceId, conversationId, userText));
  return plan.blocks.filter((b) => b.kind === 'recent_evidence').map((b) => b.text).join('\n');
}

test('A16-C01 同宿主不同项目：会话 A 输入「继续」不得取得会话 B（另一项目）的近期原文', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A的闲聊内容');
    seed(core, 's-a', 'cB', '会话B的无关项目内容');
    bindProject(core, 'p2', [['s-a', 'cB']]);
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.equal(/会话B的无关项目内容/.test(texts), false, '其他项目的近期原文不得进入当前计划');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C02 同宿主两个无关联普通会话：不得无条件混入', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    seed(core, 's-a', 'cB', '会话B的无关内容');
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.equal(/会话B的无关内容/.test(texts), false, '同一 source 不构成关联，不得混入其他普通会话');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C03 当前会话自身：符合条件的近期未整理证据可用', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.match(texts, /会话A自己的近期内容/, '当前会话自身的近期未整理证据必须可用');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C04 同一项目不同会话：符合关联与权限条件时可用', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    seed(core, 's-a', 'cB', '同项目会话B的内容');
    bindProject(core, 'p1', [['s-a', 'cA'], ['s-a', 'cB']]);
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.match(texts, /同项目会话B的内容/, '同项目的其他会话在关联成立时必须可用');
    assert.match(texts, /会话A自己的近期内容/, '当前会话自身仍可用');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C05 不同宿主同一明确关联项目：保持原有合法共享能力', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '宿主A的内容');
    seed(core, 's-b', 'cB', '宿主B同项目的内容');
    bindProject(core, 'p1', [['s-a', 'cA'], ['s-b', 'cB']]);
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.match(texts, /宿主B同项目的内容/, '明确项目关联的跨宿主续接必须保持');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C06 已整理完成的近期证据：遵守 evidencePending 门控', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    core.db.run("UPDATE events SET extract_status='done'");
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.equal(texts, '', '全部已整理时不得注入近期证据');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C07 全局有效长期记忆不因近期证据收紧而失去共享能力', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    seed(core, 's-b', 'cB', '宿主B的内容');
    const now = Date.now();
    core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
       VALUES('m-global','global','*','fact','city','用户住在杭州','[]','active','explicit',1,?,?)`,
      now,
      now,
    );
    core.db.run("INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES('m-global',1,'用户住在杭州','seed',?)", now);
    reindexMemory(core.db, 'm-global');
    // 记忆召回按相关性检索：用包含关键词的续接语句验证全局记忆仍可跨会话/跨宿主共享
    const plan = planContext(core.db, core.store, reqFor('s-a', 'cA', '继续说说杭州'));
    const mem = plan.blocks.filter((b) => b.kind === 'memory').map((b) => b.text).join('\n');
    assert.match(mem, /用户住在杭州/, '全局长期记忆必须仍可跨会话共享');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A16-C08 被遗忘控制抑制的事件不得出现在近期证据中', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, 's-a', 'cA', '会话A自己的近期内容');
    core.db.run("UPDATE events SET extract_error='forget_control:ctl-1'");
    const texts = evidenceTexts(core, 's-a', 'cA', '继续');
    assert.equal(texts, '', '被抑制的事件不得进入近期证据');
  } finally {
    core.close();
    removeRoot(root);
  }
});
