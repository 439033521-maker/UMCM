// S5 收口：适配器配置中的 explicitGrantId 只声明一次、只解析一次，且类型受控。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveConfig, ConfigError } from '../lib/config.js';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'lib', 'config.js'), 'utf8');

test('DEFAULTS 中 explicitGrantId 只声明一次', () => {
  const start = source.indexOf('const DEFAULTS');
  const end = source.indexOf('const USAGE_PATH_KEYS');
  const block = source.slice(start, end);
  const matches = block.match(/^\s{2}explicitGrantId\s*:/gm) ?? [];
  assert.equal(matches.length, 1, 'explicitGrantId 不得重复声明');
});

test('缺省与空串等价于无凭证；非空字符串原样保留', () => {
  const base = { coreUrl: 'http://127.0.0.1:8766', sourceId: 'go' };
  assert.equal(resolveConfig({ ...base }).explicitGrantId, null);
  assert.equal(resolveConfig({ ...base, explicitGrantId: '' }).explicitGrantId, null);
  assert.equal(resolveConfig({ ...base, explicitGrantId: 'grant-1' }).explicitGrantId, 'grant-1');
});

test('非法类型必须显式报错，不得静默接受', () => {
  const base = { coreUrl: 'http://127.0.0.1:8766', sourceId: 'go' };
  assert.throws(() => resolveConfig({ ...base, explicitGrantId: 123 }), ConfigError);
  assert.throws(() => resolveConfig({ ...base, explicitGrantId: 'x'.repeat(257) }), ConfigError);
});
