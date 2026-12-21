/** Hotfix3 R28 Adapter：观察时间业务拒绝（retryable=false）不重试且留痕。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { AdapterLogger } from '../lib/log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('R28 反馈观察时间非法拒绝：只发一次、evidence 记录 reason', async () => {
  let attempts = 0;
  const client = {
    call: async (method, path) => {
      if (path === '/v1/recall') return { planId: 'plan-r28', blockSha256: 'd'.repeat(64), blocks: [] };
      if (path === '/v1/context/feedback') {
        attempts += 1;
        return {
          accepted: false, status: 'unverified', submittedStatus: 'tool_returned',
          persistedStatus: 'returned', transitioned: false, duplicate: false,
          ledgerPersisted: false, retryable: false, reason: 'observed_at_after_receive',
        };
      }
      return {};
    },
    status: () => ({}), health: async () => null, connection: {},
  };
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const tools = buildTools({
    config: resolveConfig({}, {}), client,
    state: { sourceId: 's1', latestHumanEventId: () => null },
    collector: { turnHuman: () => null, currentTurnKey: () => 't1', sessions: new Map(), status: () => ({}) },
    logger: new AdapterLogger({ level: 'silent' }), evidence,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
  const lookup = tools.find((t) => t.name.endsWith('context_lookup'));
  await lookup.execute({ userText: 'x' }, { callId: 'c-r28', agent: { session: { id: 'sess1' } } });
  await sleep(900);
  assert.equal(attempts, 1, '业务拒绝不 futile 重试');
  const failed = evidence.records.find((r) => r.type === 'feedback_failed');
  assert.ok(failed, '拒绝留 evidence');
  assert.equal(failed.reason, 'observed_at_after_receive');
});
