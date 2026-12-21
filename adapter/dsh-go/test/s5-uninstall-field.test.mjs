/**
 * S5 实机首轮缺陷修复：Go 精确卸载回归。
 *
 * 覆盖：真实包名 umcm-dsh-go-adapter、混合 insert 块只删目标子条目、
 * 仅当块内无其他插件才删空 insert 块、相似名称、重复执行、dry-run、无法解析结构。
 *
 * 声明：这里只验证脚本对文件文本的精确处理，不涉及真实宿主运行；
 * 宿主侧行为仍以 scripts/real-host-check.mjs 的实机结果为准。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './harness.mjs';

const UNINSTALL = fileURLToPath(new URL('../scripts/uninstall.mjs', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [UNINSTALL, ...args], { encoding: 'utf8' });
}

function backups(root) {
  return readdirSync(root).filter((f) => f.includes('umcm-backup'));
}

test('F1：真实包名 umcm-dsh-go-adapter 且块内无其他插件 → 删除整个 insert 块', () => {
  const root = tempDir('umcm-f1-realname-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        path: ./plugins/umcm-dsh-go-adapter',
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
  assert.equal(after.includes('umcm-dsh-go-adapter'), false, '本插件条目必须被移除');
  assert.equal(after.includes('coreUrl'), false, '本插件 config 段必须一并移除');
  assert.equal(after, ['- insert:', '    settings:', '      theme: dark', ''].join('\n'), after);
  assert.match(r.stdout, /整个条目/);
});

test('F1：混合 insert 块只删除本插件子条目，保留该 insert 块与其他插件', () => {
  const root = tempDir('umcm-f1-mixed-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '          stateDir: /data/umcm',
    '      - name: other-plugin',
    '        config:',
    '          foo: 1',
    '      - id: third-plugin',
    '        config:',
    '          bar: 2',
    '- insert:',
    '    settings:',
    '      theme: dark',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = readFileSync(patch, 'utf8');
  assert.equal(
    after,
    [
      '- insert:',
      '    plugins:',
      '      - name: other-plugin',
      '        config:',
      '          foo: 1',
      '      - id: third-plugin',
      '        config:',
      '          bar: 2',
      '- insert:',
      '    settings:',
      '      theme: dark',
      '',
    ].join('\n'),
    after,
  );
  assert.match(r.stdout, /子条目/);
  assert.match(r.stdout, /其他插件条目/);
});

test('F1：块内除本插件外还有无法识别首行的子条目 → 保留 insert 块，只删本插件子条目', () => {
  const root = tempDir('umcm-f1-unknown-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '      - path: ./plugins/other',
    '        config:',
    '          foo: 1',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = readFileSync(patch, 'utf8');
  assert.equal(
    after,
    ['- insert:', '    plugins:', '      - path: ./plugins/other', '        config:', '          foo: 1', ''].join('\n'),
    after,
  );
});

test('F1：相似名称（umcm-dsh-go-adapter-extra / my-umcm-dsh-go）不得被删除', () => {
  const root = tempDir('umcm-f1-similar-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter-extra',
    '        config:',
    '          foo: 1',
    '      - id: my-umcm-dsh-go',
    '        config:',
    '          bar: 2',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, '相似名称不得被删除');
  assert.equal(backups(root).length, 0, '没有可删除内容时不得产生备份');
  assert.match(r.stdout, /相似名称/);
});

test('F1：重复执行第二次为幂等（不改动、不再产生备份）', () => {
  const root = tempDir('umcm-f1-idempotent-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '      - name: other-plugin',
    '        config:',
    '          foo: 1',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const first = run(['--patch', patch]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const afterFirst = readFileSync(patch, 'utf8');
  const backupsAfterFirst = backups(root).length;
  assert.equal(backupsAfterFirst, 1, '首次执行应产生一份备份');

  const second = run(['--patch', patch]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(readFileSync(patch, 'utf8'), afterFirst, '第二次执行不得再改动文件');
  assert.equal(backups(root).length, backupsAfterFirst, '第二次执行不得再产生备份');
});

test('F1：混合块的 --dry-run 不写盘且不产生备份', () => {
  const root = tempDir('umcm-f1-dry-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '      - name: other-plugin',
    '        config:',
    '          foo: 1',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch, '--dry-run']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, 'dry-run 不得写盘');
  assert.equal(backups(root).length, 0, 'dry-run 不得产生备份');
  assert.match(r.stdout, /dry-run/);
});

test('F1：本插件标识出现在子条目范围之外（块头）时安全拒绝且不写盘', () => {
  const root = tempDir('umcm-f1-outside-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    note: 保留 umcm-dsh-go 的历史说明',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, '拒绝时不得改动 patch 文件');
  assert.equal(backups(root).length, 0, '拒绝时不得产生备份');
  assert.match(r.stdout, /拒绝自动修改/);
  assert.match(r.stdout, /人工清理说明/);
});

test('F1：映射式 plugins（无 "- " 子条目）无法可靠判定 → 安全拒绝', () => {
  const root = tempDir('umcm-f1-map-');
  const patch = join(root, 'cordis.patch.yml');
  const original = ['- insert:', '    plugins:', '      umcm-dsh-go-adapter:', '        config: {}', ''].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original);
  assert.equal(backups(root).length, 0);
});

test('F1：块内存在更深层的另一份插件列表时拒绝删除整个块', () => {
  const root = tempDir('umcm-f1-deep-');
  const patch = join(root, 'cordis.patch.yml');
  const original = [
    '- insert:',
    '    plugins:',
    '      - name: umcm-dsh-go-adapter',
    '        config:',
    '          coreUrl: http://127.0.0.1:8766',
    '    extraPlugins:',
    '        - name: other-plugin',
    '          config:',
    '            foo: 1',
    '',
  ].join('\n');
  writeFileSync(patch, original, 'utf8');

  const r = run(['--patch', patch]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(patch, 'utf8'), original, '无法确认块内没有其他插件时不得改动');
  assert.equal(backups(root).length, 0);
  assert.match(r.stdout, /无法确认块内没有其他插件/);
});

test('F1：profile 的 plugins 块识别真实包名并保留相似名称', () => {
  const root = tempDir('umcm-f1-profile-');
  const profile = join(root, 'cordis.yml');
  const original = [
    'plugins:',
    '  - name: umcm-dsh-go-adapter',
    '    config:',
    '      coreUrl: http://127.0.0.1:8766',
    '  - id: umcm-dsh-go-adapter-extra',
    '    config:',
    '      foo: 1',
    '  - name: other-plugin',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = run(['--profile', profile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = readFileSync(profile, 'utf8');
  assert.equal(
    after,
    ['plugins:', '  - id: umcm-dsh-go-adapter-extra', '    config:', '      foo: 1', '  - name: other-plugin', ''].join('\n'),
    after,
  );
});

test('F1：profile 条目值带行内注释时仍能精确识别', () => {
  const root = tempDir('umcm-f1-comment-');
  const profile = join(root, 'cordis.yml');
  const original = ['plugins:', '  - name: umcm-dsh-go-adapter  # 本插件', '  - name: other-plugin', ''].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = run(['--profile', profile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(profile, 'utf8'), ['plugins:', '  - name: other-plugin', ''].join('\n'));
});

test('F1：插件链接按真实包名删除，指向其他包的链接不动', () => {
  const root = tempDir('umcm-f1-link-');
  const realPlugin = join(root, 'real-umcm');
  const otherPlugin = join(root, 'real-other');
  mkdirSync(realPlugin, { recursive: true });
  mkdirSync(otherPlugin, { recursive: true });
  writeFileSync(join(realPlugin, 'package.json'), JSON.stringify({ name: 'umcm-dsh-go-adapter' }), 'utf8');
  writeFileSync(join(otherPlugin, 'package.json'), JSON.stringify({ name: 'umcm-dsh-go-adapter-extra' }), 'utf8');

  const links = join(root, 'plugins');
  mkdirSync(links, { recursive: true });
  const ourLink = join(links, 'umcm');
  const otherLink = join(links, 'other');
  symlinkSync(realPlugin, ourLink);
  symlinkSync(otherPlugin, otherLink);

  const r = spawnSync(process.execPath, [UNINSTALL, '--plugin-dir', ourLink, '--plugin-dir', otherLink], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(ourLink), false, '本插件链接应被删除');
  assert.equal(lstatSync(otherLink).isSymbolicLink(), true, '相似包名的链接不得删除');
  assert.equal(existsSync(join(realPlugin, 'package.json')), true, '插件真实目录不得删除');
});
