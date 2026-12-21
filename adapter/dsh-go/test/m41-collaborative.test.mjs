import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools, renderStructuredResult, COLLABORATIVE_TOOL_NAMES } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

function deps(config) {
  return {
    config,
    client: { call: async () => ({}), health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {} },
    state: { sourceId: 'test-src', registered: false, coreIdentity: { restoreEpoch: 'epoch-1' }, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} },
    evidence: null,
    runtime: {},
  };
}

test('M4.1 Adapter 默认不暴露协作工具，启用后暴露三工具', () => {
  const off = buildTools(deps(resolveConfig({})));
  assert.equal(off.some((t) => t.name === 'memory_manage'), false);
  const on = buildTools(deps(resolveConfig({ collaborativeEnabled: true })));
  for (const logical of COLLABORATIVE_TOOL_NAMES) {
    assert.ok(on.some((t) => t.name === logical.replace(/\./g, '_')), logical);
  }
  assert.equal(on.some((t) => t.name.includes('m40')), false);
});

test('M4.1 结构化渲染超预算仍完整可解析且标记 truncated', () => {
  const data = { result: { items: Array.from({ length: 50 }, (_, i) => ({ eventId: i, text: '证据'.repeat(200) })) } };
  const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
  const json = part.text.slice(part.text.indexOf('\n') + 1);
  const parsed = JSON.parse(json);
  // Hotfix1 R02：按业务结构渲染，截断标记位于 result 内（原通用裁剪在顶层）。
  assert.equal(parsed.result.truncated, true);
  assert.ok(parsed.result.totalChars > 4000);
  assert.ok(part.text.length <= 4000 + 10);
});
