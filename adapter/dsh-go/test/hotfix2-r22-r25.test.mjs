/** Hotfix2 R22/R25 Adapter：召回可重试错误映射；业务拒绝反馈不 futile 重试。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { AdapterLogger } from '../lib/log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function makeTools(client, evidence) {
  return buildTools({
    config: resolveConfig({}, {}),
    client,
    state: { sourceId: 's1', latestHumanEventId: () => null },
    collector: {
      turnHuman: () => null, currentTurnKey: () => 't1',
      sessions: new Map(), status: () => ({}),
    },
    logger: new AdapterLogger({ level: 'silent' }),
    evidence,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
}

test('R22 召回账本持久化失败：STORE_UNAVAILABLE 映射 core_unavailable 且 retryable 透传', async () => {
  const client = {
    call: async (method, path) => {
      if (path === '/v1/recall') {
        const e = new Error('召回账本持久化失败，请重试');
        e.code = 'STORE_UNAVAILABLE'; e.retryable = true; e.detail = 'recall_ledger_persist_failed';
        throw e;
      }
      return {};
    },
    status: () => ({}), health: async () => null, connection: {},
  };
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const lookup = makeTools(client, evidence).find((t) => t.name.endsWith('context_lookup'));
  const out = await lookup.execute({ userText: '我住在哪里' }, { callId: 'c1', agent: { session: { id: 'sess1' } } });
  assert.equal(out.ok, false);
  assert.equal(out.status, 'core_unavailable');
  assert.equal(out.data.code, 'STORE_UNAVAILABLE');
  assert.equal(out.data.retryable, true);
});

test('R25 反馈业务拒绝（retryable=false）只发一次，不 futile 重试', async () => {
  let attempts = 0;
  const client = {
    call: async (method, path) => {
      if (path === '/v1/recall') return { planId: 'plan-9', blockSha256: 'c'.repeat(64), blocks: [] };
      if (path === '/v1/context/feedback') {
        attempts += 1;
        return {
          accepted: false, status: 'unverified', submittedStatus: 'tool_returned',
          persistedStatus: null, transitioned: false, duplicate: false,
          ledgerPersisted: false, retryable: false, reason: 'plan_not_found_or_expired',
        };
      }
      return {};
    },
    status: () => ({}), health: async () => null, connection: {},
  };
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const lookup = makeTools(client, evidence).find((t) => t.name.endsWith('context_lookup'));
  await lookup.execute({ userText: 'x' }, { callId: 'c2', agent: { session: { id: 'sess1' } } });
  await sleep(900);
  assert.equal(attempts, 1);
});
