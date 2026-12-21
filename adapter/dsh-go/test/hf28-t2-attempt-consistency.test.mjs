/**
 * HF28 T2：check-attempt-consistency 统一 inventory/resolver 与
 * 事件覆盖收口回归。覆盖施工单 §4.4 T2-01..T2-10。
 *
 * 夹具为等价合成 attempt（格式按 HF25 Go 原件：harness /
 * scenario-setup.caseIds / *-rounds.json / group-caseId.json /
 * immediate+after 快照 / session-events.jsonl envelope
 * {seenAt,event:{seq,data}}，引用为旧设备绝对路径）；HF25
 * A LONG / B 首次 ENOENT 原件另以只读副本手工重放验证，
 * 不在本测试内改动原件。脚本全程只读。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkAttemptDir, checkRoots, summarize,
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
  const dir = join(base, opts.name ?? `${group}-${scenarioId}-${sessionId}`);
  mkdirSync(dir, { recursive: true });
  const identity = { runId, group, scenarioId, sessionId };
  if (opts.attemptId) identity.attemptId = opts.attemptId;
  writeJson(join(dir, 'harness.json'), { kind: 'hf1-scenario-harness', ...identity });
  writeJson(join(dir, 'scenario-setup.json'), {
    kind: 'hf1-scenario-setup', runId, group, scenario: scenarioId,
    slug: scenarioId, caseIds: plan, ok: true,
  });
  const oldRef = (file) => `/root/workspace/old-go/evidence/tests/${scenarioId}/${group}/${file}`;
  const rounds = recorded.map((caseId, i) => {
    const seqStart = i * 10 + 1;
    const entry = {
      index: 1 + plan.indexOf(caseId),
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
        const content = `${JSON.stringify({ caseId, suffix, group, sessionId })}\n`;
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
  const lines = [];
  for (let seq = 1; seq <= recorded.length * 10; seq += 1) {
    lines.push(JSON.stringify({
      seenAt: '2026-12-20T12:00:00.000Z',
      event: { type: 'x', seq, time: seq, data: seq === 1 ? { sessionId } : {} },
    }));
  }
  writeFileSync(join(dir, `${group}-session-events.jsonl`), `${lines.join('\n')}\n`);
  return { dir, group, scenarioId, runId, sessionId, plan, recorded };
}

function codes(attempt) {
  return attempt.errors.map((e) => e.code);
}
function issueCodes(attempt) {
  return attempt.completeness.issues.map((i) => i.code);
}
function syncRound(attempt, caseId, fn) {
  editJson(join(attempt.dir, `${attempt.group}-rounds.json`), (d) => {
    fn(d.rounds.find((r) => r.caseId === caseId));
  });
  editJson(join(attempt.dir, `${attempt.group}-${caseId}.json`), fn);
}
function withBase(fn) {
  const base = mkdtempSync(join(tmpdir(), 'hf28-t2-'));
  try {
    return fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
function cli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}
function treeHashes(dir) {
  const out = {};
  const walk = (cur, rel) => {
    for (const name of readdirSync(cur).sort()) {
      const p = join(cur, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) walk(p, r);
      else out[r] = sha256(readFileSync(p));
    }
  };
  walk(dir, '');
  return out;
}

test('HF28 T2-01 合法完整一轮/多轮/15轮/旧绝对与相对引用正常汇总', () => withBase((base) => {
  assert.equal(readFileSync(SCRIPT, 'utf8'), readFileSync(APP_SCRIPT, 'utf8'),
    'app/scripts 与 adapter/dsh-go/scripts 副本必须逐字节一致');
  const one = makeAttempt(base, { plan: ['L1'], name: 'one' });
  assert.equal(checkAttemptDir(one.dir).completeness.status, 'COMPLETE');
  assert.equal(summarize(checkRoots([one.dir])).totalRounds, 1);

  const plan15 = Array.from({ length: 15 }, (_, i) => `L${i + 1}`);
  const long = makeAttempt(base, { plan: plan15, name: 'long15', sessionId: 'sess-long15' });
  const result = summarize(checkRoots([long.dir]));
  assert.equal(result.ok, true, result.problems?.join(' | '));
  assert.equal(result.totalRounds, 15);
  assert.equal(result.businessResult, 'NOT_DERIVED');
  assert.equal(result.attempts[0].consistency, 'OK');
  assert.equal(result.attempts[0].completeness, 'COMPLETE');

  // 相对 basename 引用同样只经 inventory 解析
  const rel = makeAttempt(base, { group: 'B', name: 'relative-refs' });
  for (const caseId of rel.plan) {
    syncRound(rel, caseId, (r) => {
      r.eventFile = 'B-session-events.jsonl';
      r.immediateSnapshot.file = `B-${caseId}-immediate.json`;
      r.settledSnapshot.file = `./B-${caseId}-after.json`;
    });
  }
  assert.equal(checkAttemptDir(rel.dir).completeness.status, 'COMPLETE',
    JSON.stringify(checkAttemptDir(rel.dir).errors));
}));

test('HF28 T2-02 坏 rounds 清单结构化诊断不崩溃，其他目录仍检查', () => withBase((base) => {
  const variants = [
    ['truncated', '{ incomplete'],
    ['null', 'null\n'],
    ['array', '[]\n'],
    ['string', '"rounds"\n'],
    ['rounds-not-array', null], // 下方单独构造
  ];
  for (const [name, raw] of variants) {
    const a = makeAttempt(base, { name: `bad-${name}`, sessionId: `sess-bad-${name}` });
    if (raw === null) {
      editJson(join(a.dir, 'A-rounds.json'), (d) => { d.rounds = { L1: {} }; });
    } else {
      writeFileSync(join(a.dir, 'A-rounds.json'), raw);
    }
    const attempt = checkAttemptDir(a.dir);
    assert.equal(attempt.completeness.status, 'INCOMPLETE', name);
    assert.equal(attempt.consistency, 'FAIL', name);
    assert.ok(codes(attempt).some((c) => c === 'ROUNDS_MANIFEST_INVALID_JSON' || c === 'ROUNDS_INVALID'),
      `${name}: ${codes(attempt).join(',')}`);
    assert.equal(summarize(checkRoots([a.dir])).ok, false, name);
  }

  const noManifest = makeAttempt(base, { name: 'no-manifest', sessionId: 'sess-no-manifest' });
  rmSync(join(noManifest.dir, 'A-rounds.json'));
  assert.equal(checkAttemptDir(noManifest.dir).completeness.status, 'NOT_RUN');
  assert.equal(summarize(checkRoots([noManifest.dir])).ok, false);

  const multi = makeAttempt(base, { name: 'multi', sessionId: 'sess-multi' });
  cpSync(join(multi.dir, 'A-rounds.json'), join(multi.dir, 'B-rounds.json'));
  const multiAttempt = checkAttemptDir(multi.dir);
  assert.ok(codes(multiAttempt).includes('MULTIPLE_ROUNDS_MANIFESTS'));
  assert.equal(multiAttempt.completeness.status, 'INCOMPLETE');

  // 坏清单 + 有效目录混合：普通/--json/--summarize --json 均 exit1、无栈、有效目录仍诊断
  const bad = makeAttempt(base, { name: 'mixed-bad', sessionId: 'sess-mixed-bad' });
  writeFileSync(join(bad.dir, 'A-rounds.json'), '{ incomplete');
  const good = makeAttempt(base, { group: 'B', name: 'mixed-good' });
  for (const args of [
    [bad.dir, good.dir],
    ['--json', bad.dir, good.dir],
    ['--summarize', '--json', bad.dir, good.dir],
    ['--summarize', bad.dir, good.dir],
  ]) {
    const run = cli(args);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stdout} ${run.stderr}`);
    assert.doesNotMatch(`${run.stdout}${run.stderr}`, /TypeError|at checkAttemptDir/);
  }
  const jsonRun = cli(['--json', bad.dir, good.dir]);
  const payload = JSON.parse(jsonRun.stdout);
  assert.equal(payload.attempts.length, 2);
  assert.equal(payload.attempts[0].completeness.status, 'INCOMPLETE');
  assert.equal(payload.attempts[1].completeness.status, 'COMPLETE');
  assert.equal(payload.businessResult, 'NOT_DERIVED');
  const summaryRun = cli(['--summarize', '--json', bad.dir, good.dir]);
  const summary = JSON.parse(summaryRun.stdout);
  assert.equal(summary.ok, false);
  assert.equal(summary.totalRounds, undefined);
  assert.ok(summary.problems.some((p) => p.includes('ROUNDS_MANIFEST_INVALID_JSON')));
}));

test('HF28 T2-03 eventSeqStart/End 缺失/类型错/反向/越界不判完整', () => withBase((base) => {
  const cases = [
    ['both-missing', (r) => { delete r.eventSeqStart; delete r.eventSeqEnd; }, 'EVENT_COVERAGE_UNKNOWN'],
    ['start-missing', (r) => { delete r.eventSeqStart; }, 'EVENT_COVERAGE_UNKNOWN'],
    ['end-missing', (r) => { delete r.eventSeqEnd; }, 'EVENT_COVERAGE_UNKNOWN'],
    ['start-string', (r) => { r.eventSeqStart = '1'; }, 'EVENT_COVERAGE_INVALID'],
    ['end-float', (r) => { r.eventSeqEnd = 9.5; }, 'EVENT_COVERAGE_INVALID'],
    ['negative', (r) => { r.eventSeqStart = -1; }, 'EVENT_COVERAGE_INVALID'],
    ['reversed', (r) => { r.eventSeqStart = 9; r.eventSeqEnd = 1; }, 'EVENT_COVERAGE_INVALID'],
    ['beyond-events', (r) => { r.eventSeqEnd = 999; }, 'EVENT_COVERAGE_MISSING'],
    ['user-seq-outside', (r) => { r.userEventSeq = 99; }, 'EVENT_COVERAGE_INVALID'],
    ['user-seq-type', (r) => { r.userEventSeq = '3'; }, 'EVENT_COVERAGE_INVALID'],
  ];
  for (const [name, mutate, expected] of cases) {
    const a = makeAttempt(base, { name, sessionId: `sess-${name}` });
    syncRound(a, 'L1', mutate);
    const attempt = checkAttemptDir(a.dir);
    assert.notEqual(attempt.completeness.status, 'COMPLETE', name);
    assert.ok([...codes(attempt), ...issueCodes(attempt)].includes(expected),
      `${name}: errors=${codes(attempt)} issues=${issueCodes(attempt)}`);
    const result = summarize(checkRoots([a.dir]));
    assert.equal(result.ok, false, name);
    assert.equal(result.totalRounds, undefined, name);
  }
}));

test('HF28 T2-04 真实 envelope 覆盖：少一条/payload seq/跨 session/旧格式/重复', () => withBase((base) => {
  const rewriteEvents = (a, fn) => {
    const p = join(a.dir, `${a.group}-session-events.jsonl`);
    const lines = readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    writeFileSync(p, `${fn(lines).map((o) => JSON.stringify(o)).join('\n')}\n`);
  };

  const missingOne = makeAttempt(base, { name: 'missing-one', sessionId: 'sess-missing-one' });
  rewriteEvents(missingOne, (lines) => lines.filter((o) => o.event.seq !== 5));
  const missingAttempt = checkAttemptDir(missingOne.dir);
  assert.ok(codes(missingAttempt).includes('EVENT_COVERAGE_MISSING'));
  assert.equal(summarize(checkRoots([missingOne.dir])).ok, false);

  // 只有 payload 内嵌 seq/sessionId：不算真实事件序号/身份
  const payloadOnly = makeAttempt(base, { name: 'payload-only', sessionId: 'sess-payload' });
  rewriteEvents(payloadOnly, (lines) => lines.map((o) => ({
    payload: { seq: o.event.seq, sessionId: payloadOnly.sessionId },
  })));
  const payloadAttempt = checkAttemptDir(payloadOnly.dir);
  assert.notEqual(payloadAttempt.completeness.status, 'COMPLETE');
  assert.ok(issueCodes(payloadAttempt).includes('EVENT_COVERAGE_UNKNOWN'));
  assert.ok(issueCodes(payloadAttempt).includes('EVENT_SESSION_UNKNOWN'));
  assert.equal(summarize(checkRoots([payloadOnly.dir])).ok, false);

  const nestedPayload = makeAttempt(base, { name: 'nested-payload', sessionId: 'sess-nested-payload' });
  rewriteEvents(nestedPayload, (lines) => lines.map((o) => ({
    seenAt: o.seenAt,
    event: { type: 'x', data: { payload: { seq: o.event.seq, sessionId: nestedPayload.sessionId } } },
  })));
  assert.notEqual(checkAttemptDir(nestedPayload.dir).completeness.status, 'COMPLETE');
  assert.equal(summarize(checkRoots([nestedPayload.dir])).ok, false);

  const crossSession = makeAttempt(base, { name: 'cross-session', sessionId: 'sess-cross' });
  rewriteEvents(crossSession, (lines) => [...lines, {
    seenAt: '2026-12-20T12:01:00.000Z',
    event: { type: 'session-log-deepseek/delivery-accepted', seq: 99, data: { sessionId: 'sess-other' } },
  }]);
  assert.ok(codes(checkAttemptDir(crossSession.dir)).includes('ATTEMPT_MIX'));
  assert.equal(summarize(checkRoots([crossSession.dir])).ok, false);

  // 合法裸 envelope 旧格式 {seq, sessionId}
  const bare = makeAttempt(base, { name: 'bare-envelope', sessionId: 'sess-bare' });
  rewriteEvents(bare, (lines) => lines.map((o) => ({
    seq: o.event.seq, sessionId: bare.sessionId,
  })));
  assert.equal(checkAttemptDir(bare.dir).completeness.status, 'COMPLETE',
    JSON.stringify(checkAttemptDir(bare.dir).errors));

  const duplicate = makeAttempt(base, { name: 'dup-seq', sessionId: 'sess-dup-seq' });
  rewriteEvents(duplicate, (lines) => [...lines, lines[0]]);
  const dupAttempt = checkAttemptDir(duplicate.dir);
  assert.ok(issueCodes(dupAttempt).includes('EVENT_SEQ_DUPLICATE'));
  assert.notEqual(dupAttempt.completeness.status, 'COMPLETE');
  assert.equal(summarize(checkRoots([duplicate.dir])).ok, false);

  const invalidSeq = makeAttempt(base, { name: 'invalid-seq', sessionId: 'sess-invalid-seq' });
  rewriteEvents(invalidSeq, (lines) => lines.map((o) => (o.event.seq === 5
    ? { ...o, event: { ...o.event, seq: '5' } } : o)));
  const invalidAttempt = checkAttemptDir(invalidSeq.dir);
  assert.ok(issueCodes(invalidAttempt).includes('EVENT_SEQ_INVALID'));
  assert.notEqual(invalidAttempt.completeness.status, 'COMPLETE');
}));

test('HF28 T2-05 父 attempt 不得借嵌套子 attempt/排除目录文件', () => withBase((base) => {
  const setup = (name) => {
    const parent = makeAttempt(base, { plan: ['L1'], name });
    const child = makeAttempt(base, {
      plan: ['L1'], name: `${name}/first-failures/old-attempt`,
      runId: 'old-run', scenarioId: 'SHORT', sessionId: 'old-session',
    });
    const childHash = JSON.parse(readFileSync(join(child.dir, 'A-rounds.json'), 'utf8'))
      .rounds[0].settledSnapshot.hash;
    rmSync(join(parent.dir, 'A-L1-after.json'));
    return { parent, child, childHash };
  };

  const variants = [
    ['relative-nested', ({ parent, childHash }) => {
      syncRound(parent, 'L1', (r) => {
        r.settledSnapshot.file = 'first-failures/old-attempt/A-L1-after.json';
        r.settledSnapshot.hash = childHash;
      });
    }, 'SNAPSHOT_ESCAPE'],
    ['absolute-child', ({ parent, child, childHash }) => {
      syncRound(parent, 'L1', (r) => {
        r.settledSnapshot.file = join(child.dir, 'A-L1-after.json');
        r.settledSnapshot.hash = childHash;
      });
    }, 'SNAPSHOT_ESCAPE'],
    ['old-abs-nested-name', ({ parent, childHash }) => {
      syncRound(parent, 'L1', (r) => {
        r.settledSnapshot.file = '/root/workspace/old-go/first-failures/old-attempt/A-L1-after.json';
        r.settledSnapshot.hash = childHash;
      });
    }, 'SNAPSHOT_ESCAPE'],
    ['same-basename', ({ parent, childHash }) => {
      // 旧绝对名/同 basename 只在本 inventory 找：父缺原件即缺失，不借子文件
      syncRound(parent, 'L1', (r) => { r.settledSnapshot.hash = childHash; });
    }, 'SNAPSHOT_FILE_MISSING'],
    ['relative-basename', ({ parent, childHash }) => {
      syncRound(parent, 'L1', (r) => {
        r.settledSnapshot.file = 'A-L1-after.json';
        r.settledSnapshot.hash = childHash;
      });
    }, 'SNAPSHOT_FILE_MISSING'],
  ];
  for (const [name, mutate, expected] of variants) {
    const ctx = setup(name);
    mutate(ctx);
    const parentAttempt = checkAttemptDir(ctx.parent.dir);
    assert.ok(codes(parentAttempt).includes(expected),
      `${name}: ${codes(parentAttempt).join(',')}`);
    assert.equal(parentAttempt.completeness.status, 'INCOMPLETE', name);
    // 子 attempt 单独检查仍完整；父子一起严格汇总拒绝父
    assert.equal(checkAttemptDir(ctx.child.dir).completeness.status, 'COMPLETE', name);
    assert.equal(summarize(checkRoots([ctx.parent.dir])).ok, false, name);
  }

  // 排除目录 seed 内的同名文件同样不得借
  const seeded = makeAttempt(base, { plan: ['L1'], name: 'seed-borrow' });
  mkdirSync(join(seeded.dir, 'seed'));
  cpSync(join(seeded.dir, 'A-L1-after.json'), join(seeded.dir, 'seed', 'A-L1-after.json'));
  rmSync(join(seeded.dir, 'A-L1-after.json'));
  syncRound(seeded, 'L1', (r) => { r.settledSnapshot.file = 'seed/A-L1-after.json'; });
  assert.ok(codes(checkAttemptDir(seeded.dir)).includes('SNAPSHOT_ESCAPE'));
  assert.equal(summarize(checkRoots([seeded.dir])).ok, false);
}));

test('HF28 T2-06 软链接/目录/坏链接统一文件归属拒绝', () => withBase((base) => {
  const external = (name, content) => {
    const p = join(base, name);
    writeFileSync(p, content);
    return p;
  };
  const cases = [
    ['round-external-link', (a) => {
      const ext = external('ext-round.json', readFileSync(join(a.dir, 'A-L1.json')));
      rmSync(join(a.dir, 'A-L1.json'));
      symlinkSync(ext, join(a.dir, 'A-L1.json'));
    }, /ROUND_FILE_(ESCAPE|SYMLINK)/],
    ['manifest-external-link', (a) => {
      const ext = external('ext-rounds.json', readFileSync(join(a.dir, 'A-rounds.json')));
      rmSync(join(a.dir, 'A-rounds.json'));
      symlinkSync(ext, join(a.dir, 'A-rounds.json'));
    }, /IDENTITY_FILE_(ESCAPE|SYMLINK)/],
    ['harness-external-link', (a) => {
      const ext = external('ext-harness.json', readFileSync(join(a.dir, 'harness.json')));
      rmSync(join(a.dir, 'harness.json'));
      symlinkSync(ext, join(a.dir, 'harness.json'));
    }, /IDENTITY_FILE_(ESCAPE|SYMLINK)/],
    ['snapshot-external-link', (a) => {
      const ext = external('ext-snap.json', readFileSync(join(a.dir, 'A-L1-after.json')));
      rmSync(join(a.dir, 'A-L1-after.json'));
      symlinkSync(ext, join(a.dir, 'A-L1-after.json'));
    }, /SNAPSHOT_(ESCAPE|SYMLINK)/],
    ['snapshot-internal-link', (a) => {
      rmSync(join(a.dir, 'A-L1-after.json'));
      symlinkSync(join(a.dir, 'A-L1-immediate.json'), join(a.dir, 'A-L1-after.json'));
    }, /SNAPSHOT_SYMLINK/],
    ['snapshot-excluded-link', (a) => {
      mkdirSync(join(a.dir, 'seed'));
      cpSync(join(a.dir, 'A-L1-after.json'), join(a.dir, 'seed', 'A-L1-after.json'));
      rmSync(join(a.dir, 'A-L1-after.json'));
      symlinkSync(join(a.dir, 'seed', 'A-L1-after.json'), join(a.dir, 'A-L1-after.json'));
    }, /SNAPSHOT_ESCAPE/],
    ['event-external-link', (a) => {
      const ext = external('ext-events.jsonl', readFileSync(join(a.dir, 'A-session-events.jsonl')));
      rmSync(join(a.dir, 'A-session-events.jsonl'));
      symlinkSync(ext, join(a.dir, 'A-session-events.jsonl'));
    }, /EVENT_(ESCAPE|SYMLINK)/],
    ['round-directory', (a) => {
      rmSync(join(a.dir, 'A-L1.json'));
      mkdirSync(join(a.dir, 'A-L1.json'));
    }, /ROUND_FILE_NOT_REGULAR/],
    ['snapshot-directory', (a) => {
      rmSync(join(a.dir, 'A-L1-after.json'));
      mkdirSync(join(a.dir, 'A-L1-after.json'));
    }, /SNAPSHOT_NOT_REGULAR/],
    ['event-directory', (a) => {
      rmSync(join(a.dir, 'A-session-events.jsonl'));
      mkdirSync(join(a.dir, 'A-session-events.jsonl'));
    }, /EVENT_NOT_REGULAR/],
    ['manifest-directory', (a) => {
      rmSync(join(a.dir, 'A-rounds.json'));
      mkdirSync(join(a.dir, 'A-rounds.json'));
    }, /IDENTITY_FILE_NOT_REGULAR/],
    ['round-broken-link', (a) => {
      rmSync(join(a.dir, 'A-L1.json'));
      symlinkSync(join(base, 'does-not-exist.json'), join(a.dir, 'A-L1.json'));
    }, /ROUND_FILE_ESCAPE/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const a = makeAttempt(base, { name, sessionId: `sess-${name}` });
    mutate(a);
    const attempt = checkAttemptDir(a.dir);
    assert.ok(codes(attempt).some((c) => pattern.test(c)),
      `${name}: ${codes(attempt).join(',')}`);
    assert.notEqual(attempt.completeness.status, 'COMPLETE', name);
    assert.equal(summarize(checkRoots([a.dir])).ok, false, name);
  }
}));

test('HF28 T2-07 snapshot 子字段不对称/显式失败声明原件核对', () => withBase((base) => {
  const roundOnly = [
    ['omit-status', (d) => { delete d.settledSnapshot.status; }, 'ROUND_FILE_FIELD_MISSING'],
    ['omit-file', (d) => { delete d.settledSnapshot.file; }, 'ROUND_FILE_FIELD_MISSING'],
    ['omit-hash', (d) => { delete d.settledSnapshot.hash; }, 'ROUND_FILE_FIELD_MISSING'],
    ['hash-type', (d) => { d.settledSnapshot.hash = 123; }, 'ATTEMPT_MIX'],
    ['hash-diff', (d) => { d.settledSnapshot.hash = '0'.repeat(64); }, 'ATTEMPT_MIX'],
    ['status-diff', (d) => { d.settledSnapshot.status = 'missing'; }, 'ATTEMPT_MIX'],
  ];
  for (const [name, mutate, expected] of roundOnly) {
    const a = makeAttempt(base, { name, sessionId: `sess-${name}` });
    editJson(join(a.dir, 'A-L1.json'), mutate);
    const attempt = checkAttemptDir(a.dir);
    assert.ok(codes(attempt).includes(expected), `${name}: ${codes(attempt).join(',')}`);
    assert.equal(summarize(checkRoots([a.dir])).ok, false, name);
  }

  // 清单省略 hash、round 声明：不对称 + 清单声明不完整
  const manifestOmits = makeAttempt(base, { name: 'manifest-omits-hash', sessionId: 'sess-manifest-omits' });
  editJson(join(manifestOmits.dir, 'A-rounds.json'), (d) => {
    delete d.rounds[0].settledSnapshot.hash;
  });
  const omitAttempt = checkAttemptDir(manifestOmits.dir);
  assert.ok(codes(omitAttempt).includes('ATTEMPT_MIX'));
  assert.ok(codes(omitAttempt).includes('SNAPSHOT_REFERENCE_INCOMPLETE'));
  assert.equal(summarize(checkRoots([manifestOmits.dir])).ok, false);

  // 显式 missing 仍声明 file/hash：原件缺失/hash 不符不得悄悄略过
  const declaredMissing = makeAttempt(base, { name: 'declared-missing', sessionId: 'sess-declared-missing' });
  syncRound(declaredMissing, 'L1', (r) => { r.settledSnapshot.status = 'missing'; });
  rmSync(join(declaredMissing.dir, 'A-L1-after.json'));
  const declaredAttempt = checkAttemptDir(declaredMissing.dir);
  assert.ok(issueCodes(declaredAttempt).includes('SNAPSHOT_EXPLICIT_FAILURE'));
  assert.ok(codes(declaredAttempt).includes('SNAPSHOT_FILE_MISSING'));
  assert.equal(declaredAttempt.firstFailure.caseId, 'L1');

  const declaredBadHash = makeAttempt(base, { name: 'declared-bad-hash', sessionId: 'sess-declared-bad' });
  syncRound(declaredBadHash, 'L1', (r) => {
    r.settledSnapshot.status = 'error';
    r.settledSnapshot.hash = '0'.repeat(64);
  });
  assert.ok(codes(checkAttemptDir(declaredBadHash.dir)).includes('SNAPSHOT_HASH_MISMATCH'));

  // 显式 missing/error 无 file/hash 声明：真实失败保留，PARTIAL 不冒充完整
  const explicit = makeAttempt(base, {
    name: 'explicit-failure', sessionId: 'sess-explicit',
    snapshotStatus: { L1: { settledSnapshot: 'missing' } },
  });
  const explicitAttempt = checkAttemptDir(explicit.dir);
  assert.equal(explicitAttempt.consistency, 'OK', JSON.stringify(explicitAttempt.errors));
  assert.equal(explicitAttempt.completeness.status, 'PARTIAL');
  assert.equal(explicitAttempt.firstFailure.caseId, 'L1');
  assert.equal(explicitAttempt.businessResult, 'NOT_DERIVED');
  assert.equal(summarize(checkRoots([explicit.dir])).ok, false);
}));

test('HF28 T2-08 A 混用拒绝、B PARTIAL 8/15、删文件与重复输入拒绝', () => withBase((base) => {
  // 等价夹具（HF25 原件另只读重放）：A 混 attempt
  const mixed = makeAttempt(base, { group: 'A', name: 'a-mixed' });
  editJson(join(mixed.dir, 'harness.json'), (d) => { d.sessionId = 'sess-a-other'; });
  writeJson(join(mixed.dir, 'A-L12.json'), { index: 12, caseId: 'L12' });
  const mixedAttempt = checkAttemptDir(mixed.dir);
  assert.equal(mixedAttempt.consistency, 'FAIL');
  assert.ok(codes(mixedAttempt).includes('ATTEMPT_MIX'));
  assert.equal(summarize(checkRoots([mixed.dir])).ok, false);

  const plan = Array.from({ length: 15 }, (_, i) => `L${i + 1}`);
  const b = makeAttempt(base, {
    group: 'B', plan, recorded: plan.slice(0, 8),
    snapshotStatus: { L8: { immediateSnapshot: 'missing', settledSnapshot: 'error' } },
    name: 'b-first-failure',
  });
  const attempt = checkAttemptDir(b.dir);
  assert.equal(attempt.consistency, 'OK', JSON.stringify(attempt.errors));
  assert.equal(attempt.completeness.status, 'PARTIAL');
  assert.equal(attempt.recordedRounds, 8);
  assert.equal(attempt.plannedRounds, 15);
  assert.equal(attempt.firstFailure.caseId, 'L8');
  assert.equal(attempt.businessResult, 'NOT_DERIVED');
  assert.equal(summarize(checkRoots([b.dir])).ok, false);

  const deleted = makeAttempt(base, {
    group: 'B', plan: plan.slice(0, 8), name: 'b-deleted', sessionId: 'sess-b-deleted',
  });
  rmSync(join(deleted.dir, 'B-L7.json'));
  rmSync(join(deleted.dir, 'B-L7-after.json'));
  const deletedAttempt = checkAttemptDir(deleted.dir);
  assert.ok(codes(deletedAttempt).includes('ROUND_FILE_MISSING'));
  assert.ok(codes(deletedAttempt).includes('SNAPSHOT_FILE_MISSING'));
  assert.equal(deletedAttempt.completeness.status, 'INCOMPLETE');
  assert.equal(summarize(checkRoots([deleted.dir])).ok, false);

  const duplicate = cli(['--summarize', '--json', b.dir, b.dir]);
  assert.equal(duplicate.status, 1);
  const duplicatePayload = JSON.parse(duplicate.stdout);
  assert.equal(duplicatePayload.ok, false);
  assert.equal(duplicatePayload.totalRounds, undefined);
  assert.ok(duplicatePayload.problems.some((p) => p.includes('DUPLICATE_ATTEMPT')));
}));

test('HF28 T2-09 身份复制件/root 别名/父子重叠不双计，独立 attempt 分别统计', () => withBase((base) => {
  const a = makeAttempt(base, { group: 'A', name: 'orig' });
  const copy = join(base, 'copy');
  cpSync(a.dir, copy, { recursive: true });
  assert.equal(summarize(checkRoots([a.dir, copy])).ok, false);
  assert.ok(summarize(checkRoots([a.dir, copy])).problems
    .some((p) => p.includes('DUPLICATE_ATTEMPT')));

  const alias = join(base, 'alias');
  symlinkSync(a.dir, alias, 'dir');
  for (const roots of [[a.dir, alias], [base, a.dir], [a.dir, relative(process.cwd(), a.dir)]]) {
    const result = summarize(checkRoots(roots));
    assert.equal(result.ok, false, JSON.stringify(roots));
    assert.equal(result.totalRounds, undefined);
  }

  // 父子嵌套但各自原件完整、身份不同：单独 root 分别统计不混并
  const parent = makeAttempt(base, { plan: ['L1'], name: 'nested-ok', sessionId: 'sess-parent' });
  const child = makeAttempt(base, {
    plan: ['L1'], name: 'nested-ok/first-failures/old-attempt',
    runId: 'old-run', scenarioId: 'SHORT', sessionId: 'old-session',
  });
  const both = summarize(checkRoots([parent.dir]));
  assert.equal(both.ok, true, both.problems?.join(' | '));
  assert.equal(both.attempts.length, 2);
  assert.equal(both.totalRounds, 2);
  assert.ok(existsSync(join(child.dir, 'A-L1-after.json')));

  const b = makeAttempt(base, { group: 'B', name: 'b-independent' });
  const independent = summarize(checkRoots([a.dir, b.dir]));
  assert.equal(independent.ok, true, independent.problems?.join(' | '));
  assert.equal(independent.totalRounds, 6);
}));

test('HF28 T2-10 CLI 普通与 --summarize --json 正负例、只读不改原件', () => withBase((base) => {
  const good = makeAttempt(base, { group: 'A', name: 'cli-good' });
  const beforeGood = treeHashes(good.dir);
  const normal = cli([good.dir]);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /consistency=OK/);
  assert.match(normal.stdout, /completeness=COMPLETE/);
  assert.match(normal.stdout, /businessResult=NOT_DERIVED/);
  const summary = cli(['--summarize', '--json', good.dir]);
  assert.equal(summary.status, 0, summary.stderr);
  const summaryPayload = JSON.parse(summary.stdout);
  assert.equal(summaryPayload.ok, true);
  assert.equal(summaryPayload.totalRounds, 3);
  assert.equal(summaryPayload.businessResult, 'NOT_DERIVED');
  assert.deepEqual(treeHashes(good.dir), beforeGood, '脚本不得改原件');

  const bad = makeAttempt(base, { group: 'B', name: 'cli-bad' });
  syncRound(bad, 'L1', (r) => { delete r.eventSeqStart; delete r.eventSeqEnd; });
  const beforeBad = treeHashes(bad.dir);
  const normalJson = cli(['--json', bad.dir]);
  assert.equal(normalJson.status, 0, normalJson.stderr); // 覆盖 UNKNOWN 为完整性缺项，普通模式可诊断
  const normalPayload = JSON.parse(normalJson.stdout);
  assert.equal(normalPayload.attempts[0].completeness.status, 'PARTIAL');
  assert.equal(normalPayload.attempts[0].businessResult, 'NOT_DERIVED');
  const refused = cli(['--summarize', '--json', bad.dir]);
  assert.equal(refused.status, 1);
  const refusedPayload = JSON.parse(refused.stdout);
  assert.equal(refusedPayload.ok, false);
  assert.equal(refusedPayload.totalRounds, undefined);
  assert.ok(refusedPayload.problems.some((p) => p.includes('EVENT_COVERAGE_UNKNOWN')
    || p.includes('事件覆盖 UNKNOWN')));
  assert.deepEqual(treeHashes(bad.dir), beforeBad, '脚本不得改原件');
}));
