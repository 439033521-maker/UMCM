/**
 * HF27 T2：check-attempt-consistency 完整性/统计收口回归。
 *
 * 覆盖施工单 §4.3 T2-01..T2-10。夹具为等价合成 attempt（格式按
 * HF25 Go 原件：harness / scenario-setup.caseIds / *-rounds.json /
 * group-caseId.json / immediate+after 快照 / session-events.jsonl，
 * 引用为旧设备绝对路径）；原件本身另以只读副本手工重放验证，
 * 不在本测试内改动原件。只修测试工具，不涉产品协议/存储/Skill。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkAttemptDir, checkRoots, findAttemptDirs, identityKey, summarize,
} from '../scripts/check-attempt-consistency.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/check-attempt-consistency.mjs', import.meta.url));
const APP_SCRIPT = fileURLToPath(new URL('../../../scripts/check-attempt-consistency.mjs', import.meta.url));

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
function writeJson(path, obj) {
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}
function editJson(path, fn) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  fn(data);
  writeJson(path, data);
  return data;
}

/** 构造一个格式等价于 HF25 原件的 attempt 目录。 */
function makeAttempt(base, opts = {}) {
  const group = opts.group ?? 'A';
  const scenarioId = opts.scenarioId ?? 'LONG';
  const runId = opts.runId ?? 'run-1';
  const sessionId = opts.sessionId ?? `sess-${group}-${scenarioId}-1`;
  const plan = opts.plan ?? ['L1', 'L2', 'L3'];
  const recorded = opts.recorded ?? plan;
  const indexBase = opts.indexBase ?? 1;
  const dir = join(base, opts.name ?? `${group}-${scenarioId}-${sessionId}`);
  mkdirSync(dir, { recursive: true });
  const identity = { runId, group, scenarioId, sessionId };
  if (opts.attemptId) identity.attemptId = opts.attemptId;
  writeJson(join(dir, 'harness.json'), { kind: 'hf1-scenario-harness', ...identity });
  if (!opts.omitPlan) {
    writeJson(join(dir, 'scenario-setup.json'), {
      kind: 'hf1-scenario-setup', runId, group, scenario: scenarioId,
      slug: scenarioId, caseIds: plan, ok: true,
    });
  }
  const oldRef = (file) => `/root/workspace/old-go/evidence/tests/${scenarioId}/${group}/${file}`;
  const rounds = recorded.map((caseId, i) => {
    const seqStart = i * 10 + 1;
    const entry = {
      index: indexBase + plan.indexOf(caseId) >= indexBase && plan.includes(caseId)
        ? indexBase + plan.indexOf(caseId) : indexBase + i,
      caseId,
      deliveredAt: `2026-12-20T12:00:${String(i).padStart(2, '0')}.000Z`,
      endedAt: `2026-12-20T12:00:${String(i).padStart(2, '0')}.500Z`,
      userMessageId: `msg-${group}-${caseId}`,
      eventSeqStart: seqStart,
      userEventSeq: seqStart + 2,
      eventSeqEnd: seqStart + 9,
      eventFile: oldRef(`${group}-session-events.jsonl`),
    };
    for (const [key, suffix] of [['immediateSnapshot', 'immediate'], ['settledSnapshot', 'after']]) {
      const status = opts.snapshotStatus?.[caseId]?.[key] ?? 'observed';
      if (status === 'observed') {
        const file = `${group}-${caseId}-${suffix}.json`;
        const content = `${JSON.stringify({ caseId, suffix, group })}\n`;
        writeFileSync(join(dir, file), content);
        entry[key] = { status, file: oldRef(file), hash: sha256(content) };
      } else {
        entry[key] = { status, stability: null };
      }
    }
    writeJson(join(dir, `${group}-${caseId}.json`), entry);
    return entry;
  });
  writeJson(join(dir, `${group}-rounds.json`), {
    kind: 'hf1-group-rounds', ...identity, rounds,
  });
  const maxSeq = recorded.length * 10;
  const lines = [];
  for (let seq = 1; seq <= maxSeq; seq += 1) {
    lines.push(JSON.stringify({
      seenAt: '2026-12-20T12:00:00.000Z',
      event: { type: 'x', seq, data: seq === 1 ? { sessionId } : {} },
    }));
  }
  writeFileSync(join(dir, `${group}-session-events.jsonl`), `${lines.join('\n')}\n`);
  return { dir, group, scenarioId, runId, sessionId, plan, recorded };
}

function codes(attempt) {
  return attempt.errors.map((e) => e.code);
}
function syncRound(attempt, caseId, fn) {
  editJson(join(attempt.dir, `${attempt.group}-rounds.json`), (d) => {
    fn(d.rounds.find((r) => r.caseId === caseId));
  });
  editJson(join(attempt.dir, `${attempt.group}-${caseId}.json`), fn);
}
function withBase(fn) {
  const base = mkdtempSync(join(tmpdir(), 'hf27-t2-'));
  try {
    return fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('T2-01 合法完整 A/B 各自一次计数，app 两副本一致', () => withBase((base) => {
  assert.equal(readFileSync(SCRIPT, 'utf8'), readFileSync(APP_SCRIPT, 'utf8'),
    'app/scripts 与 adapter/dsh-go/scripts 副本必须一致');
  const a = makeAttempt(base, { group: 'A' });
  const b = makeAttempt(base, { group: 'B' });
  const attempts = checkRoots([a.dir, b.dir]);
  assert.deepEqual(attempts.map((x) => x.consistency), ['OK', 'OK']);
  assert.deepEqual(attempts.map((x) => x.completeness.status), ['COMPLETE', 'COMPLETE']);
  const result = summarize(attempts);
  assert.equal(result.ok, true);
  assert.equal(result.totalRounds, 6);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.businessResult, 'NOT_DERIVED');
  const cli = spawnSync(process.execPath, [SCRIPT, '--summarize', a.dir, b.dir], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /汇总 OK：2 个 attempt，共 6 轮/);
}));

test('T2-02 同目录两次/相对绝对别名/父子重叠/软链接明确重复不双计', () => withBase((base) => {
  const a = makeAttempt(base, { group: 'B' });
  const link = join(base, 'link-to-b');
  symlinkSync(a.dir, link, 'dir');
  const variants = [
    [a.dir, a.dir],
    [a.dir, relative(process.cwd(), a.dir)],
    [base, a.dir],
    [a.dir, base],
    [a.dir, link],
  ];
  for (const roots of variants) {
    const result = summarize(checkRoots(roots));
    assert.equal(result.ok, false, JSON.stringify(roots));
    assert.equal(result.totalRounds, undefined);
    assert.ok(result.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')),
      `${JSON.stringify(roots)} -> ${result.problems.join(' | ')}`);
  }
  const cli = spawnSync(process.execPath, [SCRIPT, '--summarize', a.dir, a.dir], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.doesNotMatch(`${cli.stdout}${cli.stderr}`, /汇总 OK/);
  assert.match(cli.stderr, /DUPLICATE_ATTEMPT/);
}));

test('T2-03 拷贝到不同目录同身份（含无 attemptId/内容有差异）拒绝', () => withBase((base) => {
  const a = makeAttempt(base, { group: 'B' }); // 无 attemptId，靠 sessionId
  const copy = join(base, 'copy-elsewhere');
  cpSync(a.dir, copy, { recursive: true });
  let result = summarize(checkRoots([a.dir, copy]));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')));

  // 副本内容改动也不合并、不挑选
  const copy2 = join(base, 'copy-modified');
  cpSync(a.dir, copy2, { recursive: true });
  editJson(join(copy2, 'B-rounds.json'), (d) => { d.rounds[0].deliveredAt = '2026-12-20T13:00:00.000Z'; });
  editJson(join(copy2, 'B-L1.json'), (d) => { d.deliveredAt = '2026-12-20T13:00:00.000Z'; });
  result = summarize(checkRoots([a.dir, copy2]));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')));

  // 一份有 attemptId、一份没有，同一 session 仍是同一 attempt
  const withId = makeAttempt(base, { group: 'A', attemptId: 'att-1', name: 'a-with-id' });
  const withoutId = join(base, 'a-without-id');
  cpSync(withId.dir, withoutId, { recursive: true });
  editJson(join(withoutId, 'harness.json'), (d) => { delete d.attemptId; });
  editJson(join(withoutId, 'A-rounds.json'), (d) => { delete d.attemptId; });
  result = summarize(checkRoots([withId.dir, withoutId]));
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')));

  // 结构化 tuple key 无分隔符拼接歧义
  assert.notEqual(
    identityKey({ runId: 'a|b', group: 'c', scenarioId: 's', sessionId: 'x' }),
    identityKey({ runId: 'a', group: 'b|c', scenarioId: 's', sessionId: 'x' }),
  );
}));

test('T2-04 同组不同 session 不自动合并；不同组/不同 run 合法统计', () => withBase((base) => {
  const a1 = makeAttempt(base, { group: 'A', sessionId: 'sess-a-1', name: 'a1' });
  const a2 = makeAttempt(base, { group: 'A', sessionId: 'sess-a-2', name: 'a2' });
  const refused = summarize(checkRoots([a1.dir, a2.dir]));
  assert.equal(refused.ok, false);
  assert.ok(refused.problems.some((p) => p.includes('ATTEMPT_SELECTION_REQUIRED')));
  assert.equal(refused.totalRounds, undefined);

  const b = makeAttempt(base, { group: 'B' });
  const aOtherRun = makeAttempt(base, {
    group: 'A', runId: 'run-2', sessionId: 'sess-a-run2', name: 'a-run2',
  });
  const ok = summarize(checkRoots([a1.dir, b.dir, aOtherRun.dir]));
  assert.equal(ok.ok, true, ok.problems?.join(' | '));
  assert.equal(ok.totalRounds, 9);
}));

test('T2-05 删除/破坏 round 文件与 settled 快照，严格汇总拒绝', () => withBase((base) => {
  const plan = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8'];
  const b = makeAttempt(base, { group: 'B', plan });
  rmSync(join(b.dir, 'B-L7.json'));
  rmSync(join(b.dir, 'B-L7-after.json'));
  const attempt = checkAttemptDir(b.dir);
  assert.ok(codes(attempt).includes('ROUND_FILE_MISSING'), codes(attempt).join(','));
  assert.ok(codes(attempt).includes('SNAPSHOT_FILE_MISSING'));
  assert.ok(attempt.errors.some((e) => e.caseId === 'L7' && e.file === 'B-L7.json'));
  assert.equal(attempt.completeness.status, 'INCOMPLETE');
  const result = summarize(checkRoots([b.dir]));
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].recordedRounds, 8);
  const cli = spawnSync(process.execPath, [SCRIPT, '--summarize', b.dir], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.doesNotMatch(`${cli.stdout}${cli.stderr}`, /汇总 OK/);

  const c = makeAttempt(base, { group: 'B', sessionId: 'sess-b-corrupt', name: 'b-corrupt' });
  writeFileSync(join(c.dir, 'B-L2.json'), '{broken json');
  const corrupt = checkAttemptDir(c.dir);
  assert.ok(codes(corrupt).includes('ROUND_FILE_INVALID_JSON'));
  assert.equal(summarize(checkRoots([c.dir])).ok, false);
}));

test('T2-06 单删 immediate/settled、坏 hash、跨组/逸出/多义引用可定位', () => withBase((base) => {
  const mk = (name) => makeAttempt(base, { group: 'B', sessionId: `sess-${name}`, name });

  const delImm = mk('del-imm');
  rmSync(join(delImm.dir, 'B-L1-immediate.json'));
  assert.ok(codes(checkAttemptDir(delImm.dir)).includes('SNAPSHOT_FILE_MISSING'));

  const delSet = mk('del-set');
  rmSync(join(delSet.dir, 'B-L2-after.json'));
  const delSetAttempt = checkAttemptDir(delSet.dir);
  assert.ok(delSetAttempt.errors.some(
    (e) => e.code === 'SNAPSHOT_FILE_MISSING' && e.caseId === 'L2'));

  const badHash = mk('bad-hash');
  syncRound(badHash, 'L1', (r) => { r.immediateSnapshot.hash = '0'.repeat(64); });
  assert.ok(codes(checkAttemptDir(badHash.dir)).includes('SNAPSHOT_HASH_MISMATCH'));

  const noHash = mk('no-hash');
  syncRound(noHash, 'L1', (r) => { delete r.settledSnapshot.hash; });
  assert.ok(codes(checkAttemptDir(noHash.dir)).includes('SNAPSHOT_REFERENCE_INCOMPLETE'));

  const crossGroup = mk('cross-group');
  syncRound(crossGroup, 'L1', (r) => {
    r.immediateSnapshot.file = '/root/workspace/old-go/evidence/tests/LONG/A/A-L1-immediate.json';
  });
  const cross = checkAttemptDir(crossGroup.dir);
  assert.ok(codes(cross).includes('ROUND_REFERENCE_MIX'), codes(cross).join(','));
  assert.equal(summarize(checkRoots([crossGroup.dir])).ok, false);

  const escape = mk('escape');
  writeFileSync(join(base, 'B-L1-immediate.json'), '{"outside":true}\n');
  syncRound(escape, 'L1', (r) => { r.immediateSnapshot.file = '../B-L1-immediate.json'; });
  assert.ok(codes(checkAttemptDir(escape.dir)).includes('SNAPSHOT_ESCAPE'));

  const ambiguous = mk('ambiguous');
  rmSync(join(ambiguous.dir, 'B-L1-immediate.json'));
  for (const sub of ['sub-a', 'sub-b']) {
    mkdirSync(join(ambiguous.dir, sub));
    writeFileSync(join(ambiguous.dir, sub, 'B-L1-immediate.json'), '{"x":1}\n');
  }
  syncRound(ambiguous, 'L1', (r) => {
    r.immediateSnapshot.file = '/root/workspace/old-go/elsewhere/B-L1-immediate.json';
  });
  assert.ok(codes(checkAttemptDir(ambiguous.dir)).includes('SNAPSHOT_AMBIGUOUS'));

  const badSnapJson = mk('bad-snap-json');
  const badContent = 'not json\n';
  writeFileSync(join(badSnapJson.dir, 'B-L1-after.json'), badContent);
  syncRound(badSnapJson, 'L1', (r) => { r.settledSnapshot.hash = sha256(badContent); });
  assert.ok(codes(checkAttemptDir(badSnapJson.dir)).includes('SNAPSHOT_FILE_INVALID_JSON'));

  const omitField = mk('omit-field');
  editJson(join(omitField.dir, 'B-L1.json'), (d) => { delete d.immediateSnapshot; });
  assert.ok(codes(checkAttemptDir(omitField.dir)).includes('ROUND_FILE_FIELD_MISSING'));
}));

test('T2-07 无/多清单、非法 index、跳号/重复、多出轮次、空清单', () => withBase((base) => {
  const mk = (name, opts = {}) => makeAttempt(base, {
    group: 'A', sessionId: `sess-${name}`, name, ...opts,
  });

  const noManifest = mk('no-manifest');
  rmSync(join(noManifest.dir, 'A-rounds.json'));
  const nm = checkAttemptDir(noManifest.dir);
  assert.equal(nm.completeness.status, 'NOT_RUN');
  assert.equal(summarize(checkRoots([noManifest.dir])).ok, false);

  const multi = mk('multi');
  cpSync(join(multi.dir, 'A-rounds.json'), join(multi.dir, 'B-rounds.json'));
  assert.ok(codes(checkAttemptDir(multi.dir)).includes('MULTIPLE_ROUNDS_MANIFESTS'));

  const badIndex = mk('bad-index');
  editJson(join(badIndex.dir, 'A-rounds.json'), (d) => { d.rounds[1].index = 1.5; });
  assert.ok(codes(checkAttemptDir(badIndex.dir)).includes('ROUND_INDEX_INVALID'));

  const gap = mk('gap');
  editJson(join(gap.dir, 'A-rounds.json'), (d) => { d.rounds[2].index = 5; });
  editJson(join(gap.dir, 'A-L3.json'), (d) => { d.index = 5; });
  assert.ok(codes(checkAttemptDir(gap.dir)).includes('ROUND_GAP'));

  const dup = mk('dup');
  editJson(join(dup.dir, 'A-rounds.json'), (d) => { d.rounds[2].caseId = 'L2'; d.rounds[2].index = 2; });
  const dupCodes = codes(checkAttemptDir(dup.dir));
  assert.ok(dupCodes.includes('ROUND_DUPLICATE'), dupCodes.join(','));

  const extra = mk('extra');
  writeJson(join(extra.dir, 'A-L9.json'), { index: 9, caseId: 'L9' });
  assert.ok(codes(checkAttemptDir(extra.dir)).includes('ROUND_NOT_IN_ROUNDS'));

  const empty = mk('empty', { recorded: [] });
  const emptyAttempt = checkAttemptDir(empty.dir);
  assert.equal(emptyAttempt.completeness.status, 'NOT_RUN');
  assert.equal(emptyAttempt.recordedRounds, 0);
  assert.equal(summarize(checkRoots([empty.dir])).ok, false);

  const emptyExtra = mk('empty-extra', { recorded: [] });
  writeJson(join(emptyExtra.dir, 'A-L1.json'), { index: 1, caseId: 'L1' });
  assert.ok(codes(checkAttemptDir(emptyExtra.dir)).includes('ROUND_NOT_IN_ROUNDS'));

  const emptyIdentity = mk('empty-identity');
  editJson(join(emptyIdentity.dir, 'harness.json'), (d) => { d.sessionId = ''; });
  assert.ok(codes(checkAttemptDir(emptyIdentity.dir)).includes('IDENTITY_FIELD_INVALID'));
}));

test('T2-08 eventFile 缺失/损坏/跨 session/跨组/逸出，合法旧绝对引用可读', () => withBase((base) => {
  const mk = (name) => makeAttempt(base, { group: 'B', sessionId: `sess-${name}`, name });

  // 合法旧绝对引用：默认夹具即旧设备绝对路径，完整通过（T2-01 已覆盖 A/B）
  const legal = mk('legal-old-abs');
  assert.equal(checkAttemptDir(legal.dir).completeness.status, 'COMPLETE');

  const missing = mk('event-missing');
  rmSync(join(missing.dir, 'B-session-events.jsonl'));
  assert.ok(codes(checkAttemptDir(missing.dir)).includes('EVENT_FILE_MISSING'));
  assert.equal(summarize(checkRoots([missing.dir])).ok, false);

  const corrupt = mk('event-corrupt');
  writeFileSync(join(corrupt.dir, 'B-session-events.jsonl'),
    `${readFileSync(join(corrupt.dir, 'B-session-events.jsonl'), 'utf8')}{bad line\n`);
  assert.ok(codes(checkAttemptDir(corrupt.dir)).includes('EVENT_FILE_INVALID_LINE'));

  const crossSession = mk('event-cross-session');
  writeFileSync(join(crossSession.dir, 'B-session-events.jsonl'),
    `${readFileSync(join(crossSession.dir, 'B-session-events.jsonl'), 'utf8')}`
    + `${JSON.stringify({ event: { seq: 99, data: { sessionId: 'sess-other' } } })}\n`);
  assert.ok(codes(checkAttemptDir(crossSession.dir)).includes('ATTEMPT_MIX'));

  const crossGroup = mk('event-cross-group');
  syncRound(crossGroup, 'L1', (r) => {
    r.eventFile = '/root/workspace/old-go/evidence/tests/LONG/A/A-session-events.jsonl';
  });
  assert.ok(codes(checkAttemptDir(crossGroup.dir)).includes('ROUND_REFERENCE_MIX'));

  const escape = mk('event-escape');
  syncRound(escape, 'L1', (r) => { r.eventFile = '../B-session-events.jsonl'; });
  assert.ok(codes(checkAttemptDir(escape.dir)).includes('EVENT_ESCAPE'));

  const emptyLog = mk('event-empty');
  writeFileSync(join(emptyLog.dir, 'B-session-events.jsonl'), '\n\n');
  const emptyAttempt = checkAttemptDir(emptyLog.dir);
  assert.equal(emptyAttempt.consistency, 'OK');
  assert.equal(emptyAttempt.completeness.status, 'PARTIAL');
  assert.ok(emptyAttempt.completeness.issues.some((i) => i.code === 'EVENT_LOG_EMPTY'));
  assert.equal(summarize(checkRoots([emptyLog.dir])).ok, false);
}));

test('T2-09 A 混用拒绝；B L8 missing/error 保留一致的部分失败轨迹', () => withBase((base) => {
  // A LONG 混 attempt（等价夹具：harness/rounds session 不同 + 额外轮次）
  const mixed = makeAttempt(base, { group: 'A', name: 'a-mixed' });
  editJson(join(mixed.dir, 'harness.json'), (d) => { d.sessionId = 'sess-a-other-attempt'; });
  writeJson(join(mixed.dir, 'A-L12.json'), { index: 12, caseId: 'L12' });
  const mixedAttempt = checkAttemptDir(mixed.dir);
  assert.equal(mixedAttempt.consistency, 'FAIL');
  assert.ok(codes(mixedAttempt).includes('ATTEMPT_MIX'));
  assert.ok(codes(mixedAttempt).includes('ROUND_NOT_IN_ROUNDS'));
  assert.equal(summarize(checkRoots([mixed.dir])).ok, false);

  // B 首次失败：计划 15 轮、记录 8 轮、L8 missing/error
  const plan = Array.from({ length: 15 }, (_, i) => `L${i + 1}`);
  const b = makeAttempt(base, {
    group: 'B',
    plan,
    recorded: plan.slice(0, 8),
    snapshotStatus: { L8: { immediateSnapshot: 'missing', settledSnapshot: 'error' } },
    name: 'b-first-failure',
  });
  const attempt = checkAttemptDir(b.dir);
  assert.equal(attempt.consistency, 'OK', JSON.stringify(attempt.errors));
  assert.equal(attempt.completeness.status, 'PARTIAL');
  assert.equal(attempt.recordedRounds, 8);
  assert.equal(attempt.plannedRounds, 15);
  assert.deepEqual(attempt.missingCaseIds, plan.slice(8));
  assert.equal(attempt.firstFailure.caseId, 'L8');
  assert.equal(attempt.businessResult, 'NOT_DERIVED');
  const result = summarize(checkRoots([b.dir]));
  assert.equal(result.ok, false);
  assert.equal(result.totalRounds, undefined);
  assert.equal(result.attempts[0].recordedRounds, 8);
  assert.equal(result.attempts[0].firstFailure.caseId, 'L8');
  // 普通模式可诊断真实失败轨迹（exit 0），严格汇总拒绝（exit 1）
  const normal = spawnSync(process.execPath, [SCRIPT, b.dir], { encoding: 'utf8' });
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /completeness=PARTIAL/);
  assert.match(normal.stdout, /firstFailure=L8/);
  const strict = spawnSync(process.execPath, [SCRIPT, '--summarize', b.dir], { encoding: 'utf8' });
  assert.equal(strict.status, 1);
  assert.doesNotMatch(`${strict.stdout}${strict.stderr}`, /汇总 OK/);
  assert.ok(existsSync(join(b.dir, 'B-L8.json')));
}));

test('T2-10 完整 15 轮、短场景、0 起点 index、无计划 UNKNOWN', () => withBase((base) => {
  const plan15 = Array.from({ length: 15 }, (_, i) => `L${i + 1}`);
  const long = makeAttempt(base, { group: 'A', plan: plan15, name: 'long15' });
  assert.equal(checkAttemptDir(long.dir).completeness.status, 'COMPLETE');
  assert.equal(summarize(checkRoots([long.dir])).totalRounds, 15);

  const short = makeAttempt(base, {
    group: 'B', scenarioId: 'F03', plan: ['T01-01', 'T01-02'], name: 'short',
  });
  assert.equal(checkAttemptDir(short.dir).completeness.status, 'COMPLETE');
  assert.equal(summarize(checkRoots([short.dir])).totalRounds, 2);

  const zeroBased = makeAttempt(base, { group: 'A', indexBase: 0, name: 'zero-based', sessionId: 'sess-zero' });
  assert.equal(checkAttemptDir(zeroBased.dir).completeness.status, 'COMPLETE');

  const noPlan = makeAttempt(base, {
    group: 'A', omitPlan: true, name: 'no-plan', sessionId: 'sess-no-plan',
  });
  const noPlanAttempt = checkAttemptDir(noPlan.dir);
  assert.equal(noPlanAttempt.consistency, 'OK');
  assert.equal(noPlanAttempt.completeness.status, 'UNKNOWN');
  assert.equal(noPlanAttempt.plannedRounds, null);
  const refused = summarize(checkRoots([noPlan.dir]));
  assert.equal(refused.ok, false);
  assert.ok(refused.problems.some((p) => p.includes('EVIDENCE_UNKNOWN')));
}));

test('T2-附加 相邻情形：软链接循环/外链、非数字 caseId、直接 summarize 重复', () => withBase((base) => {
  const a = makeAttempt(base, { group: 'A', name: 'cycle' });
  symlinkSync(base, join(a.dir, 'loop'), 'dir');
  assert.deepEqual(findAttemptDirs(base).length, 1);
  assert.equal(checkAttemptDir(a.dir).completeness.status, 'COMPLETE');

  // 快照软链接指向 attempt 外：即使 hash 对也不得借外部文件补齐
  const outside = join(base, 'outside-snap.json');
  const content = readFileSync(join(a.dir, 'A-L1-immediate.json'), 'utf8');
  writeFileSync(outside, content);
  rmSync(join(a.dir, 'A-L1-immediate.json'));
  symlinkSync(outside, join(a.dir, 'A-L1-immediate.json'));
  assert.ok(codes(checkAttemptDir(a.dir)).includes('SNAPSHOT_ESCAPE'));

  // 非数字后缀 caseId（如真实计划 T09-foreground）按期望文件名反查
  const t09 = makeAttempt(base, {
    group: 'A', scenarioId: 'F01-T09', plan: ['T09-foreground'], name: 't09',
    sessionId: 'sess-t09',
  });
  assert.equal(checkAttemptDir(t09.dir).completeness.status, 'COMPLETE',
    JSON.stringify(checkAttemptDir(t09.dir).errors));

  // 绕过 checkRoots 直接 summarize 两个同 attempt 结果也拒绝
  const b = makeAttempt(base, { group: 'B', name: 'direct-dup' });
  const direct = summarize([checkAttemptDir(b.dir), checkAttemptDir(b.dir)]);
  assert.equal(direct.ok, false);
  assert.ok(direct.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')));
}));
