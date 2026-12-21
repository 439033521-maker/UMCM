/**
 * A19：Go 宿主适配器长期运行与授权语义。
 * 宿主为模拟对象（fake client），不代表真实 DSH Go 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { CoreError } from '../lib/core-client.js';
import { decideWrite, decideHistoryOriginal } from '../lib/authz.js';
import { UsageObserver } from '../lib/usage-observe.js';
import { resolveConfig } from '../lib/config.js';
import { userMessage, resetSeq, waitFor } from './harness.mjs';

function newCollector(client, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a19-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const state = new AdapterState({ dir, logger });
  const collector = new Collector({
    config: {
      batchIntervalMs: 5,
      maxBatchEvents: 50,
      backoffMinMs: 5,
      backoffMaxMs: 20,
      host: 'go',
      profile: 'p',
      collectAssistantChunks: false,
      collectRequestHeader: false,
      ...over,
    },
    client,
    state,
    logger,
    now: () => Date.now(),
  });
  return { collector, state };
}

const AUTHZ_CFG = {
  writePolicy: 'human_turn',
  historyOriginalPolicy: 'human_turn',
  writeAuthorizationPhrases: ['请记住'],
  projectBindAuthorizationPhrases: ['绑定项目'],
};

function human(text) {
  return { turn: 1, seq: 1, eventKey: 'k1', text, live: true };
}

test('A19-01 授权短语必须是真人自己说出的激活短语：引用与否定不算授权', () => {
  // 直接说出：授权
  assert.equal(decideWrite({ config: AUTHZ_CFG, turnHuman: human('请记住我住在杭州') }).authorized, true);
  // 引用他人说法：不得授权
  const quoted = decideWrite({ config: AUTHZ_CFG, turnHuman: human('他刚才说“请记住”，我不这么认为') });
  assert.equal(quoted.authorized, false);
  assert.equal(quoted.reason, 'no_authorization_phrase');
  // 否定：不得授权
  assert.equal(decideWrite({ config: AUTHZ_CFG, turnHuman: human('不要请记住这件事') }).authorized, false);
  assert.equal(decideWrite({ config: AUTHZ_CFG, turnHuman: human('请不要记住这件事') }).authorized, false);
  // 显式原件查询走同一判定（短语只表达用途）
  assert.equal(decideHistoryOriginal({ config: AUTHZ_CFG, turnHuman: human('他说“请记住”') }).explicit, false);
  // H03：只有真人短语、没有 Core 签发的授权凭证时，适配器不得自行提权
  const noGrant = decideHistoryOriginal({ config: AUTHZ_CFG, turnHuman: human('请记住') });
  assert.equal(noGrant.explicit, false);
  assert.equal(noGrant.reason, 'no_explicit_read_grant');
  // 具备 Core 签发的授权凭证时才请求显式原件（最终是否成立由 Core 核验）
  const withGrant = decideHistoryOriginal({
    config: { ...AUTHZ_CFG, explicitGrantId: 'grant-1' },
    turnHuman: human('请记住'),
  });
  assert.equal(withGrant.explicit, true);
  assert.equal(withGrant.grantId, 'grant-1');
  // 默认 deny 边界不变
  assert.equal(decideWrite({ config: AUTHZ_CFG, turnHuman: human('请记住'), degraded: true }).authorized, false);
  assert.equal(decideWrite({ config: { ...AUTHZ_CFG, writePolicy: 'deny' }, turnHuman: human('请记住') }).authorized, false);
  // 绑定项目仍需专用短语
  assert.equal(
    decideWrite({ config: AUTHZ_CFG, turnHuman: human('请记住'), operation: 'project_bind' }).authorized,
    false,
  );
});

test('A19-02 已结束且队列为空的会话必须回收；仍有未 ACK 事件时不得回收', () => {
  resetSeq(0);
  const idle = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async () => {
      throw new Error('不应提交');
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector } = newCollector(idle);
  const session = { id: 'c1' };
  collector.onSessionEvent(session, userMessage('一条消息'));
  // 队列非空时结束会话：不得回收（否则丢事件）
  collector.onSessionDisposed(session);
  assert.equal(collector.sessions.has('c1'), true, '仍有未 ACK 事件时不得回收');
  // 清空队列后结束：必须回收
  const rec = collector.sessions.get('c1');
  rec.queue = [];
  rec.pendingSeqs.clear();
  collector.onSessionDisposed(session);
  assert.equal(collector.sessions.has('c1'), false, '已结束且队列为空的会话必须回收');
  assert.equal(collector.status().reclaimedSessions.length, 1);
});

test('A19-03 不可重试拒绝后队列仍有条目时必须补一次唤醒，不得停摆', async () => {
  resetSeq(0);
  let attempts = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async () => {
      attempts += 1;
      throw new CoreError('INVALID_INPUT', '输入非法', { status: 400, retryable: false });
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector } = newCollector(client, { maxBatchEvents: 1 });
  const session = { id: 'c1' };
  collector.onSessionEvent(session, userMessage('第一条'));
  collector.onSessionEvent(session, userMessage('第二条'));
  // 第一条被不可重试拒绝后，第二条必须仍然被提交（修复前会一直停到下一条新事件）
  await waitFor(() => attempts >= 2, 5000, '队列剩余条目必须继续提交');
});

test('A19-04 用量观察：提交失败必须放回队列，队列超限丢弃必须如实计数', async () => {
  const config = resolveConfig(
    {
      sourceId: 'src-a19',
      usageEventTypes: ['host/usage'],
      usagePaths: { requestKey: 'rid', attemptKey: 'aid', revision: 'rev', outTokens: 'out' },
    },
    {},
  );
  const failing = {
    call: async () => {
      throw Object.assign(new Error('down'), { code: 'CORE_UNREACHABLE' });
    },
  };
  const obs = new UsageObserver({ config, sourceId: 'src-a19', client: failing });
  obs.observe({ type: 'host/usage', rid: 'r1', aid: 'a1', rev: 1, out: 10 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(obs.pending.length, 1, '提交失败的条目必须放回队列，不得静默丢失');
  assert.ok(obs.stats.failed >= 1);
  assert.ok(obs.stats.restored >= 1);

  // 队列超限：丢弃必须计数并留痕
  const hanging = { call: () => new Promise(() => {}) };
  const obs2 = new UsageObserver({ config, sourceId: 'src-a19', client: hanging });
  for (let i = 0; i < 70; i += 1) {
    obs2.observe({ type: 'host/usage', rid: `r${i}`, aid: `a${i}`, rev: 1, out: 1 });
  }
  assert.equal(obs2.pending.length, 64, '队列长度必须受上限约束');
  assert.ok(obs2.stats.dropped >= 5, '超限丢弃必须如实计数');
});
