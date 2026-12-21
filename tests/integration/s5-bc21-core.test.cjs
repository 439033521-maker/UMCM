'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require(path.join(__dirname, '..', '..', 'dist', 'tests', 'helpers.js'));
const { ingestBatch } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'ingest.js'));
const { parseBatch } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'contracts', 'events.js'));
const memory = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'memory.js'));
const { parseMemoryUpdateRequest } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'contracts', 'memory.js'));
const retrieve = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'retrieve.js'));
const search = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'search.js'));
const task = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'task.js'));
const { parseProjectWriteRequest, parseTaskWriteRequest } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'contracts', 'task.js'));
const { revokeDerivedForEvent } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'revoke.js'));
const { eraseEvent } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'erase.js'));
const { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'extract.js'));
const { ScriptedModelClient } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'runtime', 'model.js'));
const { registerTextSelectors, isSuppressed } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'controls.js'));
const backup = require(path.join(__dirname, '..', '..', 'dist', 'src', 'runtime', 'backup.js'));
const { UmcmError } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'contracts', 'errors.js'));

const CFG = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 1 };
const hasCanonicalIdentity = fs.existsSync(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'identity.js'));
const scopeKey = (sourceId, conversationId) => hasCanonicalIdentity ? JSON.stringify([sourceId, conversationId]) : `${sourceId}:${conversationId}`;

function seed(core, sourceId, conversationId, items) {
  core.store.registerSource({ sourceId, host: 'bc21-host', profile: 'bc21', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(H.batch(sourceId, conversationId, items.map((e) => H.envelope(sourceId, conversationId, e)))));
  return r.committed.map((c) => c.eventId);
}
function update(core, raw) {
  core.store.registerSource({ sourceId: raw.sourceId, host: 'bc21-host', profile: 'bc21', version: '1', capabilities: {} });
  return memory.applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest(raw), { owner: true });
}
function cand(over) { return { action: 'create', kind: 'fact', scope: 'global', scopeId: '*', keywords: [], evidence: 'explicit', reason: 'bc21', ...over }; }
function withCore(fn) { const root = H.tempRoot('umcm-bc21-'); const core = H.openCore(root); try { return fn(core); } finally { core.close(); H.removeRoot(root); } }
async function withCoreAsync(fn) { const root = H.tempRoot('umcm-bc21-'); const core = H.openCore(root); try { return await fn(core); } finally { core.close(); H.removeRoot(root); } }
function memoryOut(memories, tasks = []) { return JSON.stringify({ version: 1, memories, tasks }); }
function taskOut(tasks, memories = []) { return JSON.stringify({ version: 1, memories, tasks }); }

test('B01 复合身份无碰撞且召回/提取作用域一致', async () => withCoreAsync(async (core) => {
  const [e1] = seed(core, 'a:b', 'c', [{ eventKey: 'e1', text: '甲会话事实' }]);
  const [e2] = seed(core, 'a', 'b:c', [{ eventKey: 'e2', text: '乙会话事实' }]);
  const m1 = update(core, { operationId: 'b01-1', sourceId: 'a:b', action: 'create', scope: 'conversation', scopeId: scopeKey('a:b', 'c'), subjectKey: 'b01.one', kind: 'fact', text: '甲专属记忆', evidenceRefs: [{ eventId: e1, quote: '甲会话事实', role: 'direct' }], userAuthorized: true });
  const m2 = update(core, { operationId: 'b01-2', sourceId: 'a', action: 'create', scope: 'conversation', scopeId: scopeKey('a', 'b:c'), subjectKey: 'b01.two', kind: 'fact', text: '乙专属记忆', evidenceRefs: [{ eventId: e2, quote: '乙会话事实', role: 'direct' }], userAuthorized: true });
  assert.notEqual(m1.memoryId, m2.memoryId);
  const r1 = retrieve.memorySearch(core.db, { query: '专属记忆', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false, conversation: { sourceId: 'a:b', conversationId: 'c' } }, { management: false });
  const r2 = retrieve.memorySearch(core.db, { query: '专属记忆', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false, conversation: { sourceId: 'a', conversationId: 'b:c' } }, { management: false });
  assert.deepEqual(r1.items.map((x) => x.memoryId), [m1.memoryId]);
  assert.deepEqual(r2.items.map((x) => x.memoryId), [m2.memoryId]);
  const model = new ScriptedModelClient([memoryOut([]), memoryOut([])]);
  const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
  await sched.runNext({ force: true });
  await sched.runNext({ force: true });
  assert.equal(model.calls.length, 2);
  for (const call of model.calls) {
    const texts = call.existingMemories.map((m) => m.text).sort();
    assert.equal(texts.length, 1, JSON.stringify(texts));
  }
  assert.deepEqual(model.calls.map((c) => c.existingMemories[0].text).sort(), ['乙专属记忆', '甲专属记忆']);
}));

test('B02 未生效记录同时排除自动召回与普通搜索，管理审计保留', () => withCore((core) => {
  const now = Date.now();
  const [e] = seed(core, 'b02', 'c', [{ eventKey: 'e', text: '未来生效依据' }]);
  const created = update(core, { operationId: 'b02', sourceId: 'b02', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'b02.future', kind: 'fact', text: '未来生效事实', validFromMs: now + 86_400_000, evidenceRefs: [{ eventId: e, quote: '未来生效依据', role: 'direct' }], userAuthorized: true });
  const req = { query: '未来生效事实', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false };
  assert.equal(retrieve.memorySearch(core.db, req, { management: false, nowMs: now }).items.length, 0);
  assert.equal(retrieve.selectMemories(core.db, { userText: '未来生效事实', conversationKey: scopeKey('b02', 'c'), visibleMemoryIds: [], nowMs: now }).length, 0);
  const audit = retrieve.memorySearch(core.db, { ...req, status: 'active' }, { management: true, nowMs: now });
  assert.deepEqual(audit.items.map((x) => x.memoryId), [created.memoryId]);
}));

test('B03 未绑定项目会话不得自动写入项目记忆，合法同项目路径可用', async () => withCoreAsync(async (core) => {
  core.store.registerSource({ sourceId: 'owner', host: 'bc21-host', profile: 'bc21', version: '1', capabilities: {} });
  const project = task.applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'b03-project', sourceId: 'owner', action: 'create', name: 'B03项目' }), { owner: true }).receipt.projectId;
  const [e1] = seed(core, 'b03', 'c', [{ eventKey: 'e1', text: '未绑定会话事实' }]);
  const model = new ScriptedModelClient([
    memoryOut([{ action: 'create', kind: 'fact', scope: 'project', scopeId: project, subjectKey: 'b03.unbound', text: '越权项目记忆', keywords: [], evidence: 'explicit', reason: 'bc21', sources: [{ eventId: e1, quote: '未绑定会话事实', role: 'direct' }] }]),
    memoryOut([{ action: 'create', kind: 'fact', scope: 'project', scopeId: project, subjectKey: 'b03.bound', text: '合法项目记忆', keywords: [], evidence: 'explicit', reason: 'bc21', sources: [{ eventId: 2, quote: '绑定会话事实', role: 'direct' }] }]),
  ]);
  const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
  const first = await sched.runNext({ force: true });
  assert.equal(first.memories[0].result, 'rejected', JSON.stringify(first.memories));
  assert.equal(core.db.get("SELECT COUNT(*) n FROM memories WHERE scope='project'").n, 0);
  task.applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'b03-bind', sourceId: 'b03', action: 'bind', projectId: project, conversation: { sourceId: 'b03', conversationId: 'c' }, userAuthorized: true }), { owner: true });
  const [e2] = seed(core, 'b03', 'c', [{ eventKey: 'e2', text: '绑定会话事实' }]);
  model.calls.length = 0;
  const second = await sched.runNext({ force: true });
  assert.equal(second.memories[0].result, 'created', JSON.stringify(second.memories));
  assert.equal(core.db.get("SELECT COUNT(*) n FROM memories WHERE scope='project' AND subject_key='b03.bound'").n, 1);
  assert.ok(e2 > 0);
}));

test('B04 联合必要证据缺失后失效，独立充分证据保留', () => withCore((core) => {
  const [assistant, human, independent] = seed(core, 'b04', 'c', [
    { eventKey: 'assistant', text: '采用方案甲', actor: 'assistant' },
    { eventKey: 'human', text: '就这么办', actor: 'human' },
    { eventKey: 'independent', text: '我再次确认采用方案甲', actor: 'human' },
  ]);
  const joint = update(core, { operationId: 'b04-joint', sourceId: 'b04', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'b04.joint', kind: 'decision', text: '采用方案甲', evidenceRefs: [{ eventId: assistant, quote: '采用方案甲', role: 'support' }, { eventId: human, quote: '就这么办', role: 'direct' }], userAuthorized: true });
  revokeDerivedForEvent(core.db, core.store, assistant);
  assert.equal(memory.getMemory(core.db, joint.memoryId).status, 'review');
  assert.equal(retrieve.memorySearch(core.db, { query: '采用方案甲', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false }).items.some((x) => x.memoryId === joint.memoryId), false);
  const independentMemory = update(core, { operationId: 'b04-independent', sourceId: 'b04', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'b04.independent', kind: 'decision', text: '独立确认方案甲', evidenceRefs: [{ eventId: independent, quote: '我再次确认采用方案甲', role: 'direct' }], userAuthorized: true });
  assert.equal(memory.getMemory(core.db, independentMemory.memoryId).status, 'active');
}));

test('B05 物理删除来源后现行任务与旧回执均不泄露正文', () => withCore((core) => {
  const [e] = seed(core, 'b05', 'c', [{ eventKey: 'e', text: '特殊测试目标来源' }]);
  const raw = { operationId: 'b05-task', sourceId: 'b05', action: 'create', patch: { title: 'B05任务', goal: '特殊测试目标' }, evidenceRefs: [{ eventId: e, quote: '特殊测试目标来源', fieldKey: 'goal' }], userAuthorized: true };
  const req = parseTaskWriteRequest(raw);
  const created = task.applyTaskWrite(core.db, core.store, req, { owner: true });
  const taskId = created.receipt.task.taskId;
  eraseEvent(core.db, core.store, e);
  assert.equal(task.getTask(core.db, taskId).goal, '[待确认]');
  const replay = task.applyTaskWrite(core.db, core.store, req, { owner: true });
  assert.equal(replay.replayed, true);
  assert.equal(JSON.stringify(replay.receipt).includes('特殊测试目标'), false, JSON.stringify(replay.receipt));
  assert.equal(replay.receipt.task.goal, '[待确认]');
}));

test('B06 证据依赖每次变化推进 revision，最后完成证据失效后不再保持 done', () => withCore((core) => {
  const [e1, e2] = seed(core, 'b06', 'c', [{ eventKey: 'e1', text: '任务已完成证据一' }, { eventKey: 'e2', text: '任务已完成证据二' }]);
  const created = task.applyTaskWrite(core.db, core.store, parseTaskWriteRequest({ operationId: 'b06', sourceId: 'b06', action: 'create', patch: { title: 'B06任务', goal: '完成', state: 'done' }, evidenceRefs: [{ eventId: e1, quote: '任务已完成证据一', fieldKey: 'state' }, { eventId: e2, quote: '任务已完成证据二', fieldKey: 'state' }], userAuthorized: true }), { owner: true });
  const taskId = created.receipt.task.taskId;
  assert.equal(task.getTask(core.db, taskId).revision, 1);
  revokeDerivedForEvent(core.db, core.store, e1);
  assert.equal(task.getTask(core.db, taskId).revision, 2);
  assert.equal(task.getTask(core.db, taskId).state, 'done');
  revokeDerivedForEvent(core.db, core.store, e2);
  const current = task.getTask(core.db, taskId);
  assert.equal(current.revision, 3);
  assert.notEqual(current.state, 'done');
  assert.equal(current.state, 'paused');
}));

test('B09 唯一 native_seq 恢复顺序、分页与不可证明回退', () => withCore((core) => {
  const [s2, s0, s1] = seed(core, 'b09', 'c', [
    { eventKey: 's2', text: '顺序检索三', nativeSeq: 2, occurredAtMs: 1000 },
    { eventKey: 's0', text: '顺序检索一', nativeSeq: 0, occurredAtMs: 1000 },
    { eventKey: 's1', text: '顺序检索二', nativeSeq: 1, occurredAtMs: 1000 },
  ]);
  const context = search.readHistory(core.db, core.store, search.parseReadInput({ eventRef: { sourceId: 'b09', conversationId: 'c', eventKey: 's1', eventId: s1 }, mode: 'context', contextWindow: 1 }));
  assert.equal(context.context.orderKnown, true);
  assert.deepEqual(context.context.before.map((x) => x.eventRef.eventId), [s0]);
  assert.deepEqual(context.context.after.map((x) => x.eventRef.eventId), [s2]);
  const page = (cursor) => search.searchHistory(core.db, core.store, search.parseSearchInput({ query: '顺序检索', filters: { sourceId: 'b09', conversationId: 'c' }, limit: 1, cursor }));
  const p1 = page(undefined); const p2 = page(p1.nextCursor); const p3 = page(p2.nextCursor);
  assert.equal(p1.orderKnown, true);
  assert.deepEqual([p1.items[0].eventRef.eventId, p2.items[0].eventRef.eventId, p3.items[0].eventRef.eventId], [s0, s1, s2]);
  const [unknown] = seed(core, 'b09', 'c', [{ eventKey: 'unknown', text: '无序号事件', occurredAtMs: 1000 }]);
  const fallback = search.readHistory(core.db, core.store, search.parseReadInput({ eventRef: { sourceId: 'b09', conversationId: 'c', eventKey: 'unknown', eventId: unknown }, mode: 'context', contextWindow: 1 }));
  assert.equal(fallback.context.orderKnown, false);
}));

test('C01 自动与显式写入均不得使用受控旧证据，释放后的独立新证据可用', () => withCore((core) => {
  const text = '受控旧原文';
  const [old] = seed(core, 'c01', 'old', [{ eventKey: 'old', text, occurredAtMs: 1000 }]);
  const created = update(core, { operationId: 'c01-create', sourceId: 'c01', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c01.original', kind: 'fact', text, evidenceRefs: [{ eventId: old, quote: text, role: 'direct' }], userAuthorized: true });
  const forgotten = update(core, { operationId: 'c01-forget', sourceId: 'c01', action: 'forget', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, userAuthorized: true });
  const [copy] = seed(core, 'c01', 'copy', [{ eventKey: 'copy', text, occurredAtMs: 2000 }]);
  assert.equal(isSuppressed(core.db, core.store, core.store.eventById(copy)), true);
  const auto = memory.commitCandidates(core.db, core.store, [cand({ subjectKey: 'c01.auto', text: '自动复活', sources: [{ eventId: copy, quote: text, role: 'direct' }] })], { allowedEventIds: new Set([copy]) });
  assert.equal(auto[0].result, 'rejected');
  assert.throws(() => update(core, { operationId: 'c01-explicit', sourceId: 'c01', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c01.explicit', kind: 'fact', text: '显式复活', evidenceRefs: [{ eventId: copy, quote: text, role: 'direct' }], userAuthorized: true }), (e) => e instanceof UmcmError);
  assert.equal(retrieve.memorySearch(core.db, { query: '复活', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false }).items.length, 0);
  update(core, { operationId: 'c01-release', sourceId: 'c01', action: 'release', scope: 'global', scopeId: '*', controlId: forgotten.controlId, userAuthorized: true });
  const [fresh] = seed(core, 'c01', 'fresh', [{ eventKey: 'fresh', text, occurredAtMs: Date.now() + 10_000 }]);
  const legal = update(core, { operationId: 'c01-fresh', sourceId: 'c01', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c01.fresh', kind: 'fact', text: '独立新授权事实', evidenceRefs: [{ eventId: fresh, quote: text, role: 'direct' }], userAuthorized: true });
  assert.equal(memory.getMemory(core.db, legal.memoryId).status, 'active');
}));

test('C02 跨会话同原文的所有必要证据与派生同步失效，无关记录保留', () => withCore((core) => {
  const text = '跨会话相同事实';
  const [a] = seed(core, 'c02', 'a', [{ eventKey: 'a', text }]);
  const [b] = seed(core, 'c02', 'b', [{ eventKey: 'b', text }]);
  const [u] = seed(core, 'c02', 'u', [{ eventKey: 'u', text: '无关事实' }]);
  const first = update(core, { operationId: 'c02-a', sourceId: 'c02', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c02.a', kind: 'fact', text, evidenceRefs: [{ eventId: a, quote: text, role: 'direct' }], userAuthorized: true });
  const second = update(core, { operationId: 'c02-b', sourceId: 'c02', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c02.b', kind: 'fact', text, evidenceRefs: [{ eventId: b, quote: text, role: 'direct' }], userAuthorized: true });
  const unrelated = update(core, { operationId: 'c02-u', sourceId: 'c02', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c02.u', kind: 'fact', text: '无关事实', evidenceRefs: [{ eventId: u, quote: '无关事实', role: 'direct' }], userAuthorized: true });
  update(core, { operationId: 'c02-forget', sourceId: 'c02', action: 'forget', scope: 'global', scopeId: '*', targetId: first.memoryId, expectedRevision: 1, userAuthorized: true });
  assert.equal(isSuppressed(core.db, core.store, core.store.eventById(b)), true);
  assert.equal(memory.getMemory(core.db, second.memoryId).status, 'review');
  const normal = retrieve.memorySearch(core.db, { query: '事实', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false });
  assert.deepEqual(normal.items.map((x) => x.memoryId), [unrelated.memoryId]);
}));

test('C03 整条记忆遗忘覆盖全部历史 revision 来源', () => withCore((core) => {
  const [a, b] = seed(core, 'c03', 'c', [{ eventKey: 'a', text: '历史原文A' }, { eventKey: 'b', text: '历史原文B' }]);
  const created = update(core, { operationId: 'c03-create', sourceId: 'c03', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c03', kind: 'fact', text: '版本一', evidenceRefs: [{ eventId: a, quote: '历史原文A', role: 'direct' }], userAuthorized: true });
  update(core, { operationId: 'c03-revise', sourceId: 'c03', action: 'revise', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, text: '版本二', evidenceRefs: [{ eventId: b, quote: '历史原文B', role: 'direct' }], userAuthorized: true });
  update(core, { operationId: 'c03-forget', sourceId: 'c03', action: 'forget', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 2, userAuthorized: true });
  assert.equal(isSuppressed(core.db, core.store, core.store.eventById(a)), true);
  assert.equal(isSuppressed(core.db, core.store, core.store.eventById(b)), true);
  assert.equal(memory.getMemory(core.db, created.memoryId), undefined);
}));

test('C04 不存在项目不得成为显式记忆归属', () => withCore((core) => {
  assert.throws(() => update(core, { operationId: 'c04', sourceId: 'c04', action: 'create', scope: 'project', scopeId: 'nonexistent-project', subjectKey: 'c04', kind: 'fact', text: '非法项目事实', userAuthorized: true }), (e) => e instanceof UmcmError);
  assert.equal(core.db.get("SELECT COUNT(*) n FROM memories WHERE scope='project'").n, 0);
}));

test('C05 未绑定会话不得自动创建其他项目任务，合法同项目路径通过', async () => withCoreAsync(async (core) => {
  core.store.registerSource({ sourceId: 'owner', host: 'bc21-host', profile: 'bc21', version: '1', capabilities: {} });
  const project = task.applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'c05-project', sourceId: 'owner', action: 'create', name: 'C05项目' }), { owner: true }).receipt.projectId;
  const [e1] = seed(core, 'c05', 'c', [{ eventKey: 'e1', text: '未绑定任务依据' }]);
  const mk = (eventId, quote, subject) => ({ action: 'create', projectId: project, patch: { title: subject, goal: subject }, sources: [{ eventId, quote, fieldKey: 'title' }, { eventId, quote, fieldKey: 'goal' }] });
  const model = new ScriptedModelClient([taskOut([mk(e1, '未绑定任务依据', '越权任务')]), taskOut([mk(2, '绑定任务依据', '合法任务')])]);
  const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
  const first = await sched.runNext({ force: true });
  assert.equal(first.tasks[0].result, 'rejected', JSON.stringify(first.tasks));
  assert.equal(core.db.get('SELECT COUNT(*) n FROM tasks').n, 0);
  task.applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'c05-bind', sourceId: 'c05', action: 'bind', projectId: project, conversation: { sourceId: 'c05', conversationId: 'c' }, userAuthorized: true }), { owner: true });
  const [e2] = seed(core, 'c05', 'c', [{ eventKey: 'e2', text: '绑定任务依据' }]);
  model.calls.length = 0;
  const second = await sched.runNext({ force: true });
  assert.equal(second.tasks[0].result, 'created', JSON.stringify(second.tasks));
  assert.equal(core.db.get('SELECT COUNT(*) n FROM tasks').n, 1);
  assert.ok(e2 > 0);
}));

test('C06 修订后来源依赖与实际一致，唯一必要证据删除后失效', () => withCore((core) => {
  const [e] = seed(core, 'c06', 'c', [{ eventKey: 'e', text: '聊天证据' }]);
  const created = update(core, { operationId: 'c06-create', sourceId: 'c06', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c06', kind: 'fact', text: '独立手工事实', userAuthorized: true });
  assert.equal(memory.getMemory(core.db, created.memoryId).source_required, 0);
  update(core, { operationId: 'c06-revise', sourceId: 'c06', action: 'revise', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, text: '依赖聊天的事实', evidenceRefs: [{ eventId: e, quote: '聊天证据', role: 'direct' }], userAuthorized: true });
  assert.equal(memory.getMemory(core.db, created.memoryId).source_required, 1);
  revokeDerivedForEvent(core.db, core.store, e);
  assert.equal(memory.getMemory(core.db, created.memoryId).status, 'review');
}));

test('C07 autoRecall=false 不进入自动索引，显式查阅仍可用', () => withCore((core) => {
  const created = update(core, { operationId: 'c07', sourceId: 'c07', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c07', kind: 'fact', text: '非自动召回事实', autoRecall: false, userAuthorized: true });
  assert.equal(core.db.get('SELECT COUNT(*) n FROM memory_fts WHERE memory_id=?', created.memoryId).n, 0);
  assert.equal(retrieve.memorySearch(core.db, { query: '非自动召回事实', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false }).items.length, 0);
  assert.equal(retrieve.memorySearch(core.db, { query: '非自动召回事实', limit: 20, includeNonAutoRecall: true, explicitUserHistoryRequest: true }, { management: false }).items.length, 1);
}));

test('C08 released 控制合并后受控来源派生失效', () => withCore((core) => {
  const restoredRoot = H.tempRoot('umcm-c08-restored-'); const liveRoot = H.tempRoot('umcm-c08-live-');
  const restored = H.openCore(restoredRoot); const live = H.openCore(liveRoot);
  try {
    const text = '测试事实';
    const [e] = seed(restored, 'c08', 'c', [{ eventKey: 'e', text, occurredAtMs: 1000 }]);
    const created = update(restored, { operationId: 'c08-memory', sourceId: 'c08', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c08', kind: 'fact', text, evidenceRefs: [{ eventId: e, quote: text, role: 'direct' }], userAuthorized: true });
    live.db.run("INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state) VALUES('c08-control','global','*','c08','[]',0,0,?, 'released')", Date.now());
    registerTextSelectors(live.db, live.store, 'c08-control', [text]);
    const report = backup.mergeControls(restored.db, restored.store, live.db);
    assert.equal(report.status, 'merged');
    assert.equal(isSuppressed(restored.db, restored.store, restored.store.eventById(e)), true);
    assert.equal(memory.getMemory(restored.db, created.memoryId).status, 'review');
    assert.equal(retrieve.memorySearch(restored.db, { query: '测试事实', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false }).items.length, 0);
  } finally { restored.close(); live.close(); H.removeRoot(restoredRoot); H.removeRoot(liveRoot); }
}));

test('C09 普通 context 不返回旧版本与工具正文，审计模式按权限可用', () => withCore((core) => {
  const ids = seed(core, 'c09', 'c', [
    { eventKey: 'old', text: '旧版用户消息', occurredAtMs: 1000 },
    { eventKey: 'new', text: '新版用户消息', occurredAtMs: 2000, supersedesEventKey: 'old' },
    { eventKey: 'tool', text: '工具正文', actor: 'tool', kind: 'tool_result', occurredAtMs: 3000 },
    { eventKey: 'anchor', text: '当前锚点', occurredAtMs: 4000 },
  ]);
  const [old, , tool, anchor] = ids;
  const normal = search.readHistory(core.db, core.store, search.parseReadInput({ eventRef: { sourceId: 'c09', conversationId: 'c', eventKey: 'anchor', eventId: anchor }, mode: 'context', contextWindow: 3 }));
  const keys = [...normal.context.before, ...normal.context.after].map((x) => x.eventRef.eventKey);
  assert.equal(keys.includes('old'), false, JSON.stringify(keys));
  assert.equal(keys.includes('tool'), false, JSON.stringify(keys));
  const audit = search.readHistory(core.db, core.store, search.parseReadInput({ eventRef: { sourceId: 'c09', conversationId: 'c', eventKey: 'tool', eventId: tool }, mode: 'text', audit: true }));
  assert.equal(audit.text, '工具正文');
  assert.ok(old > 0);
}));

async function withServer(fn) { const root = H.tempRoot('umcm-bc21-http-'); const s = await H.startTestServer(root); try { return await fn(s); } finally { await s.stop(); H.removeRoot(root); } }

test('C10 客户端显式布尔不得提升为管理状态访问', async () => withServer(async (s) => {
  await H.registerTestSource(s.base, s.secrets.adapterToken, 'c10');
  const event = await H.call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', H.batch('c10', 'c', [H.envelope('c10', 'c', { eventKey: 'e', text: '待审测试事实' })]));
  const eventId = event.json.data.committed[0].eventId;
  const created = await H.call(s.base, s.secrets.ownerToken, 'POST', '/v1/memory/update', { operationId: 'c10-create', sourceId: 'c10', action: 'create', scope: 'global', scopeId: '*', subjectKey: 'c10', kind: 'fact', text: '待审测试事实', evidenceRefs: [{ eventId, quote: '待审测试事实', role: 'direct' }], userAuthorized: true });
  s.core.db.run("UPDATE memories SET status='review' WHERE id=?", created.json.data.memoryId);
  s.core.db.run('DELETE FROM memory_fts WHERE memory_id=?', created.json.data.memoryId);
  const explicit = await H.call(s.base, s.secrets.adapterToken, 'POST', '/v1/memory/search', { query: '待审测试事实', status: 'review', includeNonAutoRecall: false, explicitUserHistoryRequest: true });
  assert.equal(explicit.status, 400, JSON.stringify(explicit.json));
  const owner = await H.call(s.base, s.secrets.ownerToken, 'POST', '/v1/memory/search', { query: '待审测试事实', status: 'review', includeNonAutoRecall: false, explicitUserHistoryRequest: true });
  assert.equal(owner.status, 200);
  assert.equal(owner.json.data.items.length, 1);
}));

test('C11 已验证附件身份不可静默覆盖', async () => withServer(async (s) => {
  const nativeId = 'immutable.bin';
  await H.registerTestSource(s.base, s.secrets.adapterToken, 'c11');
  const ing = await H.call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', H.batch('c11', 'c', [H.envelope('c11', 'c', { eventKey: 'e', text: '附件事件', attachments: [{ nativeId }] })]));
  const eventId = ing.json.data.committed[0].eventId;
  const put = async (body) => fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, { method: 'PUT', headers: { authorization: `Bearer ${s.secrets.adapterToken}`, 'content-type': 'application/octet-stream', 'x-sha256': H.sha256Hex(body) }, body });
  const original = Buffer.from('original'); const replacement = Buffer.from('replacement');
  assert.equal((await put(original)).status, 200);
  assert.equal((await put(original)).status, 200);
  const conflict = await put(replacement);
  assert.equal(conflict.status, 409, await conflict.text());
  const get = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, { headers: { authorization: `Bearer ${s.secrets.adapterToken}` } });
  assert.equal(await get.text(), 'original');
}));

test('C12 受控事件附件遵守普通可见性', async () => withServer(async (s) => {
  const nativeId = 'controlled.bin';
  await H.registerTestSource(s.base, s.secrets.adapterToken, 'c12');
  const ing = await H.call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', H.batch('c12', 'c', [H.envelope('c12', 'c', { eventKey: 'e', text: '受控附件事件', attachments: [{ nativeId }] })]));
  const eventId = ing.json.data.committed[0].eventId;
  const bytes = Buffer.from('replacement');
  const put = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, { method: 'PUT', headers: { authorization: `Bearer ${s.secrets.adapterToken}`, 'content-type': 'application/octet-stream', 'x-sha256': H.sha256Hex(bytes) }, body: bytes });
  assert.equal(put.status, 200);
  s.core.db.run("INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state) VALUES('c12-control','global','*','c12','[]',?,0,?, 'blocked')", eventId, Date.now());
  registerTextSelectors(s.core.db, s.core.store, 'c12-control', ['受控附件事件']);
  const adapterGet = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, { headers: { authorization: `Bearer ${s.secrets.adapterToken}` } });
  assert.equal(adapterGet.status, 404);
  const ownerGet = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, { headers: { authorization: `Bearer ${s.secrets.ownerToken}` } });
  assert.equal(ownerGet.status, 200);
  assert.equal(await ownerGet.text(), 'replacement');
}));
