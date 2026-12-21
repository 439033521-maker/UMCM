/**
 * S5（D8）卸载清理回归：真实宿主 cordis.patch.yml 的 `- insert:` 补丁列表。
 *
 * 声明：这里只验证脚本对文件文本的精确处理，不涉及真实宿主运行；
 * 宿主侧行为仍以 scripts/real-host-check.mjs 的实机结果为准。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './harness.mjs';

const UNINSTALL = fileURLToPath(new URL('../scripts/uninstall.mjs', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [UNINSTALL, ...args], { encoding: 'utf8' });
}

test('S5：patch 文件中属于本插件的 - insert: 条目被精确删除，其他补丁原样保留', () => {
  const root = tempDir('umcm-patch-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: other-plugin',
    '        config:',
    '          foo: 1',
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go',
    '        path: ./plugins/umcm-dsh-go',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '- insert:',
    '    settings:',
    '      theme: dark',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = readFileSync(patch, 'utf8');
  assert.equal(after.includes('umcm-dsh-go'), false, '本插件补丁条目必须被移除');
  assert.equal(after.includes('other-plugin'), true, '其他插件补丁必须保留');
  assert.equal(after.includes('theme: dark'), true, '宿主其他补丁必须保留');
  assert.equal(after.includes('coreUrl'), false, '本插件 config 段必须一并移除');
});

test('S5：patch 标量写法 - insert: umcm-dsh-go 同样精确清理', () => {
  const root = tempDir('umcm-patch-scalar-');
  const patch = join(root, 'cordis.patch.yml');
  const original = ['- insert: other-plugin', '- insert: umcm-dsh-go', '- insert: third', ''].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), ['- insert: other-plugin', '- insert: third', ''].join('\n'));
});

test('S5：标识不在子条目首行时拒绝自动修改并给出行号级人工说明', () => {
  const root = tempDir('umcm-patch-refuse-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - path: ./plugins/umcm',
    '        id: umcm-dsh-go',
    '- insert:',
    '    settings:',
    '      theme: dark',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, '拒绝时不得改动 patch 文件');
  assert.match(r.stdout, /拒绝自动修改/);
  assert.match(r.stdout, /人工清理说明/);
  assert.match(r.stdout, /第 1 行/);
});

test('S5：行内流式 - insert: 无法可靠判定边界时拒绝自动修改', () => {
  const root = tempDir('umcm-patch-flow-');
  const patch = join(root, 'cordis.patch.yml');
  const original = ['- insert: { plugins: [umcm-dsh-go] }', '- insert: other', ''].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original);
  assert.match(r.stdout, /流式/);
});

test('S5：patch 文件不含本插件时不做任何修改', () => {
  const root = tempDir('umcm-patch-none-');
  const patch = join(root, 'cordis.patch.yml');
  const original = ['- insert:', '    settings:', '      theme: dark', ''].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original);
});

test('S5：--dry-run 不写盘', () => {
  const root = tempDir('umcm-patch-dry-');
  const patch = join(root, 'cordis.patch.yml');
  const original = ['- insert: umcm-dsh-go', '- insert: other', ''].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch, '--dry-run']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, 'dry-run 不得写盘');
  assert.match(r.stdout, /dry-run/);
});
