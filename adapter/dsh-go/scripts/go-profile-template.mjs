#!/usr/bin/env node
/**
 * HF13-03 · Go 测试部署统一生成器（A full / B lazy / D off）。
 *
 * 用法：
 *   node scripts/go-profile-template.mjs --spec <spec.json>
 *
 * spec 见 scripts/go-profile.spec.example.json。
 * spec 必须显式指定本轮独立 testRoot；三组 profile/skill/state/session/
 * storage 根在其内派生。写入前全量路径安全 preflight（拒 symlink/别名/
 * 越界/未受管/他 run），staging 构造后原子 rename 提交，失败回滚；
 * 只替换同 run 同组受管产物，永不删除未受管内容、旧目录或正式 profile。
 * 生成物是对齐 HF11 standard 形态的最小 patch 片段（不是全量 profile），
 * 宿主合成施工端 NOT_RUN，Go 现场合并进已验证 standard 基线后启用。
 * 路径带空格/中文可用（全程 argv/JSON 传参，不拼 shell）。
 * 生成后必须跑 skill-binding-check.mjs preflight；生成成功 ≠ 宿主已加载。
 */
import { readFileSync } from 'node:fs';
import { generateGoProfiles, GoProfileError } from './go-profile-lib.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const specPath = arg('spec');
if (!specPath || process.argv.includes('--help')) {
  console.error('用法：node scripts/go-profile-template.mjs --spec <spec.json>');
  process.exit(specPath ? 0 : 2);
}
try {
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  const summary = generateGoProfiles(spec);
  console.log(JSON.stringify(summary, null, 2));
  console.error(`已生成 run=${summary.runId} 三组（version=${summary.productVersion}，testRoot=${summary.testRoot}，宿主合成 NOT_RUN）。下一步：按 umcm-go-merge-instructions.json 合并进 standard 基线，逐组跑 skill-binding-check.mjs preflight，零模型接入通过后再开模型测试。`);
} catch (e) {
  if (e instanceof GoProfileError) console.error(`生成失败 [${e.code}] ${e.message}`);
  else console.error(`生成失败：${e.message}`);
  process.exit(1);
}
