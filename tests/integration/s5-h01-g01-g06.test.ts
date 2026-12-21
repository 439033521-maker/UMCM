import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { memorySearch } from '../../src/core/retrieve';
import { createBackup, restoreBackup } from '../../src/runtime/backup';
import { memorySuppressionReason } from '../../src/core/controls';
import { conversationScopeId } from '../../src/core/identity';

/**
 * H01 独立反例 G01 / G02 / G03 / G06（真实 Core、真实 SQLite、真实备份文件、正式恢复入口）。
 * 每个用例先证明缺陷存在（基线失败），修复后同一用例必须通过。
 */

const SRC = 'h01-src';

const EVENT_TEXT = new Map<number, string>();

let occurredSeq = 0;
function seedEvent(core: Core, key: string, text: string, conversationId = 'c1'): number {
  occurredSeq += 1;
  const occurredAtMs = Date.now() + occurredSeq * 1000;
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(SRC, conversationId, [
        envelope(SRC, conversationId, { eventKey: key, text, actor: 'human' as const, occurredAtMs }),
      ]),
    ),
  );
  const id = r.committed[0]?.eventId;
  if (typeof id !== 'number') throw new Error('摄入必须返回 eventId');
  EVENT_TEXT.set(id, text);
  return id;
}

function ensureSource(core: Core): void {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
}

let opSeq = 0;
function nextOp(prefix: string): string {
  opSeq += 1;
  return `${prefix}-${opSeq}-${Date.now()}`;
}

function createMemory(
  core: Core,
  opts: { scope?: 'global' | 'project' | 'conversation'; scopeId?: string; subjectKey: string; text: string; eventId: number },
): string {
  const created = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: nextOp('create'),
      sourceId: SRC,
      action: 'create',
      scope: opts.scope ?? 'global',
      scopeId: opts.scopeId ?? '*',
      subjectKey: opts.subjectKey,
      kind: 'fact',
      text: opts.text,
      evidenceRefs: [{ eventId: opts.eventId, quote: EVENT_TEXT.get(opts.eventId) ?? '', role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true },
  );
  const id = created.memoryId;
  if (typeof id !== 'string') throw new Error(`创建记忆失败：${JSON.stringify(created)}`);
  return id;
}

function forgetMemory(core: Core, memoryId: string, scope: 'global' | 'project' | 'conversation' = 'global', scopeId = '*'): string {
  const r = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: nextOp('forget'),
      sourceId: SRC,
      action: 'forget',
      scope,
      scopeId,
      targetId: memoryId,
      expectedRevision: 1,
      userAuthorized: true,
    }),
    { owner: true },
  );
  const controlId = (r as { controlId?: string }).controlId;
  if (typeof controlId !== 'string') throw new Error(`forget 未返回 controlId：${JSON.stringify(r)}`);
  return controlId;
}

function releaseControl(core: Core, controlId: string, scope: 'global' | 'project' | 'conversation' = 'global', scopeId = '*'): void {
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: nextOp('release'),
      sourceId: SRC,
      action: 'release',
      scope,
      scopeId,
      controlId,
      userAuthorized: true,
    }),
    { owner: true },
  );
}

function recall(core: Core, query: string): string[] {
  return memorySearch(core.db, parseMemorySearchRequest({ query }), { management: false, store: core.store }).items.map((i) => i.text);
}

function backupDirOf(tag: string): string {
  return join(mkdtempSync(join(tmpdir(), `umcm-${tag}-`)), 'backup');
}

/** 恢复备份到独立目录（不切换），返回恢复后的 Core。 */
function restoreInto(core: Core, backupDir: string, tag: string): { restored: Core; report: ReturnType<typeof restoreBackup> } {
  const intoDir = `${core.root}.${tag}-${Date.now()}`;
  const report = restoreBackup({
    backupDir,
    intoDir,
    liveDataRoot: core.root,
    switchDataRoot: false,
    acceptUnverifiedControls: true,
    nowMs: Date.now(),
  });
  return { restored: openCore(intoDir), report };
}

function statusOf(core: Core, memoryId: string): string | undefined {
  return core.db.get<{ status: string }>('SELECT status FROM memories WHERE id=?', memoryId)?.status;
}

/* ------------------------------------------------------------------ */

test('G01：forget → release → 合法新建 → 备份 → 恢复，新记忆不得被置为 superseded', () => {
  const root = tempRoot('umcm-g01-');
  const core = openCore(root);
  const backupDir = backupDirOf('g01-bk');
  let restored: Core | null = null;
  try {
    ensureSource(core);
    const evOld = seedEvent(core, 'k-old', '旧记忆来源事件');
    const oldId = createMemory(core, { subjectKey: 'g01-subject', text: '旧记忆内容 G01', eventId: evOld });
    const controlId = forgetMemory(core, oldId);
    releaseControl(core, controlId);

    const evNew = seedEvent(core, 'k-new', 'release 之后的新证据事件');
    const newId = createMemory(core, { subjectKey: 'g01-subject', text: 'release 之后合法新建的记忆 G01', eventId: evNew });

    // 恢复前：新记忆必须可被普通检索召回
    assert.ok(recall(core, 'release 之后合法新建的记忆 G01').some((t) => t.includes('G01')), 'release 后新建记忆必须可召回');
    assert.equal(memorySuppressionReason(core.db, core.store, {
      scope: 'global', scope_id: '*', subject_key: 'g01-subject', text: 'release 之后合法新建的记忆 G01',
      control_generation: core.db.get<{ g: number }>('SELECT control_generation g FROM memories WHERE id=?', newId)?.g ?? 0,
    }), null, 'release 后新建记忆不得被已释放控制抑制');

    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
    const r = restoreInto(core, backupDir, 'g01-restore');
    restored = r.restored;
    assert.equal(statusOf(restored, newId), 'active', '恢复后 release 之后的新记忆必须仍为 active');
    assert.ok(
      recall(restored, 'release 之后合法新建的记忆 G01').some((t) => t.includes('G01')),
      '恢复后 release 之后的新记忆必须仍可被普通检索召回',
    );
    const suppressed = restored.db.all<{ id: string }>(
      "SELECT id FROM memories WHERE status='superseded'",
    );
    assert.equal(suppressed.length, 0, '恢复不得把合法新记忆隔离为 superseded');
  } finally {
    restored?.close();
    core.close();
    removeRoot(root);
  }
});

test('G02：备份合并必须完整保留 created_generation / released_generation 与全局控制代次', () => {
  const root = tempRoot('umcm-g02-');
  const core = openCore(root);
  const backupDir = backupDirOf('g02-bk');
  let restored: Core | null = null;
  try {
    ensureSource(core);
    // 先建立一条无关控制，把全局控制代次推进到 1
    const evGamma = seedEvent(core, 'k-gamma', '无关主题来源');
    const gammaId = createMemory(core, { subjectKey: 'g02-gamma', text: '无关主题记忆', eventId: evGamma });
    forgetMemory(core, gammaId);

    // 代次为 1 时建立目标记忆，并在此刻备份（备份中该记忆 control_generation=1）
    const evBeta = seedEvent(core, 'k-beta', '目标主题来源');
    const betaId = createMemory(core, { subjectKey: 'g02-beta', text: '目标主题记忆 G02', eventId: evBeta });
    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });

    // 备份之后：遗忘并释放目标记忆
    const controlId = forgetMemory(core, betaId);
    releaseControl(core, controlId);

    const liveControl = core.db.get<{ created_generation: number; released_generation: number | null; state: string }>(
      'SELECT created_generation, released_generation, state FROM memory_controls WHERE id=?',
      controlId,
    );
    assert.ok(liveControl !== undefined, '控制记录必须存在');
    assert.equal(liveControl.state, 'released');

    const r = restoreInto(core, backupDir, 'g02-restore');
    restored = r.restored;
    const merged = restored.db.get<{ created_generation: number; released_generation: number | null; state: string }>(
      'SELECT created_generation, released_generation, state FROM memory_controls WHERE id=?',
      controlId,
    );
    assert.ok(merged !== undefined, '当前控制必须被合并进恢复副本');
    assert.equal(merged.created_generation, liveControl.created_generation, 'created_generation 必须完整保留');
    assert.equal(merged.released_generation, liveControl.released_generation, 'released_generation 必须完整保留');
    // 全局代次分配状态不得倒退
    const liveGen = Number(core.store.meta('control_generation') ?? '0');
    const restoredGen = Number(restored.store.meta('control_generation') ?? '0');
    assert.ok(restoredGen >= liveGen, `恢复副本的控制代次不得倒退（live=${liveGen} restored=${restoredGen}）`);
    // 已遗忘的历史记忆不得复活
    assert.notEqual(statusOf(restored, betaId), 'active', '已遗忘并释放的历史记忆不得因恢复旧备份而复活为 active');
    assert.equal(recall(restored, '目标主题记忆 G02').length, 0, '已遗忘内容不得重新进入普通召回');
  } finally {
    restored?.close();
    core.close();
    removeRoot(root);
  }
});

test('G03：恢复不得仅凭代次抑制与控制目标无关的记忆', () => {
  const root = tempRoot('umcm-g03-');
  const core = openCore(root);
  const backupDir = backupDirOf('g03-bk');
  let restored: Core | null = null;
  try {
    ensureSource(core);
    const evOther = seedEvent(core, 'k-other', '无关全局记忆来源');
    const otherId = createMemory(core, { subjectKey: 'g03-unrelated', text: '无关全局记忆 G03', eventId: evOther });
    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });

    const evTarget = seedEvent(core, 'k-target', '被遗忘目标来源');
    const targetId = createMemory(core, { subjectKey: 'g03-target', text: '被遗忘的目标记忆 G03', eventId: evTarget });
    forgetMemory(core, targetId);

    const r = restoreInto(core, backupDir, 'g03-restore');
    restored = r.restored;
    assert.equal(statusOf(restored, otherId), 'active', '与控制目标无关的记忆不得被隔离');
    assert.ok(
      recall(restored, '无关全局记忆 G03').some((t) => t.includes('G03')),
      '与控制目标无关的记忆必须仍可被普通检索召回',
    );
  } finally {
    restored?.close();
    core.close();
    removeRoot(root);
  }
});

test('G06：备份合并必须保留 control_scope_expansions（歧义作用域保护）', () => {
  const liveRoot = tempRoot('umcm-g06-live-');
  const backupDir = backupDirOf('g06-bk');
  let restored: Core | null = null;
  let live: Core | null = null;
  try {
    // 1) 同一实例：先建立会话记忆并备份（备份中没有任何控制）
    const core = openCore(liveRoot);
    ensureSource(core);
    const ev = seedEvent(core, 'k-conv', '会话作用域来源', 'c1');
    const memId = createMemory(core, {
      scope: 'conversation',
      scopeId: conversationScopeId(SRC, 'c1'),
      subjectKey: 'g06-subject',
      text: '会话记忆 G06',
      eventId: ev,
    });
    createBackup({ dataRoot: liveRoot, outDir: backupDir, nowMs: Date.now() });

    // 2) 遗忘该记忆，并把控制退回「迁移前的旧键」状态
    const controlId = forgetMemory(core, memId, 'conversation', conversationScopeId(SRC, 'c1'));
    core.db.run("UPDATE memory_controls SET scope_id='c1' WHERE id=?", controlId);
    core.db.run("UPDATE meta SET value='002' WHERE key='schema_version'");
    core.db.run('DELETE FROM control_scope_expansions');
    core.close();

    // 3) 真实迁移路径重建歧义作用域保护
    live = openCore(liveRoot);
    const expansions = live.db.all<{ scope_id: string }>(
      'SELECT scope_id FROM control_scope_expansions WHERE control_id=?',
      controlId,
    );
    assert.ok(expansions.length > 0, '迁移必须为不可解析的旧作用域建立保守保护');

    // 4) 恢复旧备份并合并当前控制
    const r = restoreInto(live, backupDir, 'g06-restore');
    restored = r.restored;
    const mergedExpansions = restored.db.all<{ scope_id: string }>(
      'SELECT scope_id FROM control_scope_expansions WHERE control_id=?',
      controlId,
    );
    assert.ok(mergedExpansions.length > 0, '恢复必须合并歧义作用域保护记录');
    const g06Status = restored.db.get<{ status: string }>("SELECT status FROM memories WHERE subject_key='g06-subject'")?.status;
    assert.notEqual(g06Status, 'active', `歧义作用域保护必须继续生效：同主体会话记忆不得复活（实际 ${g06Status}）`);
    assert.equal(recall(restored, '会话记忆 G06').length, 0, '受保护内容不得进入普通召回');
  } finally {
    restored?.close();
    live?.close();
    removeRoot(liveRoot);
  }
});


