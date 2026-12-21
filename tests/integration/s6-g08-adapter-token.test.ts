/**
 * G08：Core 侧凭据交付契约。
 * 宿主只能拿到适配器 token（0600），绝不导出所有者 token 或完整 secrets.json；
 * 标准输出只给指纹，不回显 token。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeRoot, tempRoot } from '../helpers';

const CLI_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');

function cli(root: string, args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI_ENTRY, ...args, '--data-root', root], { encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

test('G08：adapter-token 只导出适配器 token，0600，不泄露所有者 token', () => {
  const root = tempRoot('umcm-g08-token-');
  try {
    const init = cli(root, ['init', '--port', '18811']);
    assert.equal(init.code, 0, `init 失败：${init.err}`);
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')) as {
      adapterToken: string;
      ownerToken: string;
    };
    const outFile = join(root, 'adapter.token');
    const r = cli(root, ['adapter-token', '--out', outFile]);
    assert.equal(r.code, 0, `导出失败：${r.err}`);
    assert.ok(existsSync(outFile), '必须生成凭据文件');
    assert.equal(lstatSync(outFile).mode & 0o777, 0o600, '凭据文件权限必须是 0600');
    const content = readFileSync(outFile, 'utf8').trim();
    assert.equal(content, secrets.adapterToken, '文件内容必须恰好是适配器 token');
    assert.ok(!content.includes(secrets.ownerToken), '不得包含所有者 token');
    assert.ok(!r.out.includes(secrets.adapterToken), '标准输出不得回显 token');
    assert.ok(!r.out.includes(secrets.ownerToken), '标准输出不得回显所有者 token');
    const secretsRaw = readFileSync(join(root, 'secrets.json'), 'utf8');
    assert.ok(!content.includes('ownerToken'), '不得导出完整 secrets.json');

    // 拒绝写入符号链接目标（防止把凭据写进被替换的路径）
    const link = join(root, 'link.token');
    symlinkSync(join(root, 'nowhere'), link);
    const r2 = cli(root, ['adapter-token', '--out', link]);
    assert.equal(r2.code, 2, '符号链接目标必须被拒绝');
    assert.equal(existsSync(join(root, 'nowhere')), false, '不得通过符号链接写出文件');

    // 缺少 --out 必须明确报错
    const r3 = cli(root, ['adapter-token']);
    assert.equal(r3.code, 2, '缺少 --out 必须报错');
    assert.ok(!secretsRaw.includes('MISSING'), 'sanity');
  } finally {
    removeRoot(root);
  }
});
