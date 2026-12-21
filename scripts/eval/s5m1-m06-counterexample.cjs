// S5-M1 M06 反例复现脚本：参数 = 目标 app 的 dist 根目录（含 dist/tests/helpers.js）
const path = require('path');
const appRoot = process.argv[2];
const helpers = require(path.join(appRoot, 'dist/tests/helpers.js'));
const { ingestBatch } = require(path.join(appRoot, 'dist/src/core/ingest.js'));
const { parseBatch } = require(path.join(appRoot, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate } = require(path.join(appRoot, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(path.join(appRoot, 'dist/src/contracts/memory.js'));
const { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } = require(path.join(appRoot, 'dist/src/core/extract.js'));

const SRC = 's5m1', CONV = 'c1';
const root = helpers.tempRoot('umcm-m06-');
const core = helpers.openCore(root);
core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, CONV, [
  helpers.envelope(SRC, CONV, { eventKey: 'k1', text: '请确认数据库迁移的回滚窗口是多少', actor: 'human' }),
])));
const ids = r.committed.map((c) => c.eventId);
const add = (subjectKey, text) => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
  operationId: 'op-' + subjectKey, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
  subjectKey, kind: 'fact', text, userAuthorized: true,
}), { owner: true });
add('rollback-window', '数据库迁移的回滚窗口是 30 分钟');
for (let i = 0; i < 210; i += 1) add('filler-' + i, '无关记忆 ' + i + '：与迁移回滚无关的日常记录');
const scheduler = new ExtractionScheduler(core.db, core.store, null, DEFAULT_EXTRACT_CONFIG);
const built = scheduler.buildRequest(SRC, CONV, ids);
const keys = built.input.existingMemories.map((m) => m.subjectKey);
const included = keys.includes('rollback-window');
console.log(JSON.stringify({
  appRoot, memoriesTotal: core.db.get('SELECT COUNT(*) n FROM memories').n,
  baselineMemoriesSent: built.input.existingMemories.length,
  oldestRelevantIncluded: included,
}, null, 2));
core.close(); helpers.removeRoot(root);
process.exit(included ? 0 : 3);
