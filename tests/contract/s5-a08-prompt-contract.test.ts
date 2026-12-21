import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseExtractionOutput,
  MAX_MEMORY_CANDIDATES,
  MAX_TASK_CANDIDATES,
  type ExtractionInput,
} from '../../src/contracts/extract';
import {
  MEMORY_ACTIONS,
  MEMORY_EVIDENCES,
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_SOURCE_ROLES,
  MEMORY_TEXT_MAX,
  SUBJECT_KEY_MAX,
} from '../../src/contracts/memory';
import { TASK_FIELD_KEYS, TASK_STATES } from '../../src/contracts/task';
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_OUTPUT_CONTRACT, buildPhysicalMessages } from '../../src/runtime/model';

/* ---------- A08：提示词必须完整覆盖实际解析器/校验器执行的契约 ---------- */

const PROMPT = EXTRACTION_SYSTEM_PROMPT;

test('A08：提示词枚举全部 action/kind/scope/evidence/role 与字段名', () => {
  for (const v of MEMORY_ACTIONS) assert.ok(PROMPT.includes(v), `缺少 memories.action 取值 ${v}`);
  for (const v of MEMORY_KINDS) assert.ok(PROMPT.includes(v), `缺少 kind 取值 ${v}`);
  for (const v of MEMORY_SCOPES) assert.ok(PROMPT.includes(v), `缺少 scope 取值 ${v}`);
  for (const v of MEMORY_EVIDENCES) assert.ok(PROMPT.includes(v), `缺少 evidence 取值 ${v}`);
  for (const v of MEMORY_SOURCE_ROLES) assert.ok(PROMPT.includes(v), `缺少 source role 取值 ${v}`);
  for (const v of TASK_STATES) assert.ok(PROMPT.includes(v), `缺少 task state 取值 ${v}`);
  for (const v of TASK_FIELD_KEYS) assert.ok(PROMPT.includes(v), `缺少 task fieldKey 取值 ${v}`);
  for (const f of ['action', 'kind', 'scope', 'scopeId', 'subjectKey', 'text', 'keywords', 'evidence', 'reason', 'sources', 'targetId', 'expectedRevision', 'validToMs']) {
    assert.ok(PROMPT.includes(f), `缺少 memories 字段 ${f}`);
  }
  for (const f of ['patch', 'projectId', 'title', 'goal', 'state', 'progress', 'pending', 'fieldKey']) {
    assert.ok(PROMPT.includes(f), `缺少 tasks 字段 ${f}`);
  }
  assert.ok(PROMPT.includes('version'), '缺少 version 说明');
  assert.ok(PROMPT.includes('quote'), '缺少 quote 逐字一致要求');
});

test('A08：提示词写明配对/上限/创建与修订规则，而不是只描述外层信封', () => {
  assert.ok(PROMPT.includes(String(MEMORY_TEXT_MAX)), '未写明记忆正文长度上限');
  assert.ok(PROMPT.includes(String(SUBJECT_KEY_MAX)), '未写明 subjectKey 长度上限');
  assert.ok(PROMPT.includes(String(MAX_MEMORY_CANDIDATES)), '未写明候选数量上限');
  assert.ok(PROMPT.includes(String(MAX_TASK_CANDIDATES)), '未写明任务候选数量上限');
  assert.ok(PROMPT.includes('global 必须为 "*"'), '未写明 global 与 "*" 的配对规则');
  assert.ok(PROMPT.includes('revise') && PROMPT.includes('expectedRevision') && PROMPT.includes('不得生成或猜测任何持久 ID'), '未写明修订必须带 targetId/expectedRevision 且不得编造 ID');
  assert.ok(PROMPT.includes('合法空结果'), '未说明合法空输出');
  assert.ok(PROMPT.includes('逐字一致'), '未要求引文与来源原文逐字匹配');
  assert.ok(EXTRACTION_OUTPUT_CONTRACT.length > 0);
});

/* ---------- 契约一致性：提示词中的示例必须是解析器实际接受的合法输出 ---------- */

function exampleObjects(): unknown[] {
  const out: unknown[] = [];
  for (const line of PROMPT.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{"version"')) continue;
    out.push(JSON.parse(t) as unknown);
  }
  return out;
}

function inputFixture(): ExtractionInput {
  const base = {
    version: 1 as const,
    nowMs: 1_700_000_000_000,
    sourceId: 'src',
    conversationId: 'conv',
    projectId: 'p_1',
    existingMemories: [{ id: 'm_1', revision: 2, subjectKey: 'trip.date', text: '出行在周一' }],
    existingTasks: [
      { id: 't_1', revision: 3, state: 'active', authority: 'inferred', goal: '准备行程', progress: {}, pending: {} },
    ],
  };
  const events: ExtractionInput['events'] = [
    { eventId: 7, actor: 'human', text: '我只喝美式', role: 'candidate' },
    { eventId: 9, actor: 'human', text: '不是周一，是下周三', role: 'candidate' },
    { eventId: 11, actor: 'human', text: '这件事先放一放', role: 'candidate' },
  ];
  return { ...base, events };
}

test('A08：提示词里的每一个 JSON 示例都能通过真实解析器（避免提示词与代码契约分叉）', () => {
  const input = inputFixture();
  const examples = exampleObjects();
  assert.ok(examples.length >= 3, `提示词应含至少 3 个结构示例，实际 ${examples.length}`);
  const normalize = (v: unknown): unknown => JSON.parse(JSON.stringify(v).replace(/<existingMemories 中的 id>/g, 'm_1').replace(/<existingTasks 中的 id>/g, 't_1')) as unknown;
  for (const ex of examples) {
    const parsed = parseExtractionOutput(normalize(ex), input);
    assert.equal(parsed.version, 1);
  }
});

test('A08：示例覆盖 create、revise 与 task update，且字段与代码契约一致', () => {
  const input = inputFixture();
  const examples = exampleObjects().map((e) =>
    parseExtractionOutput(
      JSON.parse(JSON.stringify(e).replace(/<existingMemories 中的 id>/g, 'm_1').replace(/<existingTasks 中的 id>/g, 't_1')) as unknown,
      input,
    ),
  );
  assert.ok(examples.some((e) => e.memories.some((m) => m.action === 'create')));
  assert.ok(examples.some((e) => e.memories.some((m) => m.action === 'revise' && m.targetId === 'm_1' && m.expectedRevision === 2)));
  assert.ok(examples.some((e) => e.tasks.some((t) => t.action === 'update' && t.sources[0]?.fieldKey === 'state')));
  assert.ok(PROMPT.includes('{"version":1,"memories":[],"tasks":[]}'), '应说明合法空输出');
  const empty = parseExtractionOutput({ version: 1, memories: [], tasks: [] }, input);
  assert.equal(empty.memories.length, 0);
  assert.equal(empty.tasks.length, 0);
});

test('A08：系统提示词随物理请求一同发送，估算与发送同源', () => {
  const msgs = buildPhysicalMessages(inputFixture());
  assert.equal(msgs[0]?.role, 'system');
  assert.equal(msgs[0]?.content, PROMPT);
  assert.equal(msgs[1]?.role, 'user');
  assert.ok((msgs[1]?.content ?? '').startsWith('{'));
});
