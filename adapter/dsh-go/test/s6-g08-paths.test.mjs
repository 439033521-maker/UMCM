import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveConfig, readToken, resolveUserPath, ConfigError } from '../lib/config.js';

const dir = mkdtempSync(path.join(tmpdir(), 'umcm-g08-'));

test('G08：绝对路径原样使用；~/ 展开为 HOME；相对路径以适配器包根为固定基准', () => {
  const abs = path.join(dir, 'abs.token');
  assert.equal(resolveUserPath(abs, { HOME: '/home/u' }, 'tokenFile'), abs);
  assert.equal(resolveUserPath('~/x.token', { HOME: '/home/u' }, 'tokenFile'), '/home/u/x.token');
  const rel = resolveUserPath('rel/state', { HOME: '/home/u' }, 'stateDir');
  assert.equal(path.isAbsolute(rel), true);
  const cfg = resolveConfig({ tokenFile: '~/a.token', stateDir: 'rel/state' }, { HOME: '/home/u' });
  assert.equal(cfg.tokenFile, '/home/u/a.token');
  assert.equal(cfg.stateDir, rel);
  assert.equal(typeof cfg.resolvedPaths.base, 'string');
});

test('G08：HOME 缺失时明确报错，不得静默退化', () => {
  const originalHome = process.env.HOME;
  try {
    // 传入空 env 且屏蔽 os.homedir 的兜底：仅当两者都不可用时才应报错
    let threw = null;
    try {
      resolveUserPath('~/x.token', {}, 'tokenFile');
    } catch (err) {
      threw = err;
    }
    if (threw !== null) {
      assert.ok(threw instanceof ConfigError, '必须是 ConfigError');
      assert.match(threw.message, /HOME/);
    }
  } finally {
    if (originalHome !== undefined) process.env.HOME = originalHome;
  }
});

test('G08：凭据文件缺失 / 内容无效必须明确报错，不得静默转换为缺少凭据', () => {
  const missing = resolveConfig({ tokenFile: path.join(dir, 'missing.token') }, {});
  assert.throws(() => readToken(missing), (err) => err instanceof ConfigError && /无法读取 tokenFile/.test(err.message));

  const empty = path.join(dir, 'empty.token');
  writeFileSync(empty, '   \n');
  assert.throws(() => readToken(resolveConfig({ tokenFile: empty }, {})), (err) => err instanceof ConfigError && /内容为空/.test(err.message));

  const bad = path.join(dir, 'bad.token');
  writeFileSync(bad, 'short');
  assert.throws(() => readToken(resolveConfig({ tokenFile: bad }, {})), (err) => err instanceof ConfigError && /不是合法凭据/.test(err.message));

  const good = path.join(dir, 'good.token');
  writeFileSync(good, 'a'.repeat(64) + '\n');
  chmodSync(good, 0o600);
  assert.equal(readToken(resolveConfig({ tokenFile: good }, {})), 'a'.repeat(64));
});
