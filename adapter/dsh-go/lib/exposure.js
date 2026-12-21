/**
 * HF11-01 生产化动态工具暴露层 + HF12-01/02 宿主接入与暴露事务收尾
 * + HF13-01 原生模块解析兼容（import-only/条件导出由 Node 原生 ESM
 * 解析，见 resolveNativeRegistry；受信 entryUrl binding 可选）。
 *
 * 同一套业务 definitions（tools.js buildTools 为唯一来源）两种暴露方式：
 *   - full：全部定义经 ctx.tools.register 直接注册（旧配置未声明的默认）；
 *   - lazy：定义 + loader（umcm_tools）注册到宿主原生 AgentToolRegistry，
 *     经 ctx.tools.include 一次纳入；每个 Agent 初始只见常驻入口 + loader
 *     （default 三入口=B4，lazyResidentProfile=read_only 两查询入口=B3，
 *     memory.update 可加载同 schema/权限，HF14-03），
 *     其余实际启用定义由 loader 按需为当前 Agent 加载（下一模型步骤生效，
 *     同一步未声明调用仍由宿主 ToolStep 冻结拒绝，本模块不模拟执行）。
 *
 * HF12-01 宿主原生 registry 解析：
 *   - 插件经 profile link: 装入外部目录时，裸包名解析跟随插件实际位置，
 *     不在宿主依赖树祖先链上，@deepseek-ai/dsh-tools 裸解析失败。可选可信
 *     配置 nativeRegistryHostAnchor（管理员启动配置，本地绝对路径/file URL，
 *     见 config.js）指向宿主依赖树内经核验的包入口/package.json，或可选
 *     受信 nativeRegistryEntryUrl（宿主侧真实 ESM 解析结果的 file URL）；
 *     resolver 以 Node 原生 ESM 解析（import 条件）优先、require 兼容回退
 *     解析固定公开导出 @deepseek-ai/dsh-tools/pipeline（子路径不可导出时
 *     退到裸包公开导出），核对 package name/version/真实 root/入口归属后
 *     按真实 ESM/CJS 语义加载同一原生模块实例（HF13-01，详见
 *     resolveNativeRegistry 注释）；
 *     不复制包、不自行实现 registry、不硬编码宿主路径、不扫描磁盘、
 *     不联网、不改 loader/cache、不 monkey patch。
 *   - 无锚点保留 HF11 标准裸解析（兼容本身装在宿主依赖树内的插件）。
 *   - 解析只发生在 apply/reload，不进入每轮/每工具路径。诊断仅有限字段
 *     resolverMode/packageVersion/moduleIdentity/capabilityCheck/
 *     fallbackReason，不泄露本地路径或凭据（moduleIdentity 为包名@版本
 *     加入口 realpath 的短哈希，只区分副本、不含路径）。
 *   - full 不解析 native 模块，锚点缺失/不可用不影响 full 启动。
 *
 * HF12-02 暴露事务与生命周期：
 *   - 状态机 phase：preparing/registering/committed/rolling_back/
 *     unloading/failed/disposed；cleanupStatus 报告最近一次清理结果
 *     （not_started/complete/residual/unknown）与有界 cleanupDetail。
 *   - 每个实际贡献（listener、definition、include、full 定义）进入同一
 *     ownership stack，失败回滚与正常卸载共用逆序清理路径，单个 cleanup
 *     异常不阻断其余。贡献所有权证明：返回的 disposer 函数、ctx.effect
 *     作用域句柄（宿主自动 cleanup 的合法形态）、或 listener 的 ctx.off。
 *   - 必须证明本次贡献完整可撤销才报告 lazy 成功：任一贡献缺句柄且未
 *     证明自动清理即中止提交，尽量撤销后核验宿主视图——核验无本组工具
 *     贡献才允许 full fallback（仅剩生成代次已阻断的惰性残留时
 *     cleanupStatus=residual 如实报告）；贡献可见残留或核验 UNKNOWN
 *     （getAll 异常/不可查不是无残留）则 effective=failed、
 *     errorCode=cleanup_unverified，不双重注册 full。残留入口由
 *     generation/attempt 守卫阻断 stale 执行，不代替宿主原生审批与
 *     Core 合同；无法回收时须隔离宿主正常停止/重启，不能声称已卸载。
 *   - 清理后从 live Agents 视图与可用宿主视图核验本组贡献消失，按定义
 *     对象身份与注册前基线名判定，保留其他插件同名定义，不按名称删
 *     所有工具。Agent 身份只认宿主给出的精确对象；已初始化/不确定状态
 *     用 WeakMap、已知 Agent 用 WeakRef 列表，不强引用历史 Agent。
 *   - 异步解析 pending 期间只注册一个受控 created listener 并排队；
 *     每 apply 独立 generation/cancellation，dispose 后迟到 promise
 *     不再注册、不再修改有效状态。dispose/reload 幂等；新 Agent 对象
 *     回初始集合，同一 live 对象不随意重置。
 *   - loader 同步执行读集合→校验合法并集→set→readback，重复/并发
 *     幂等；set 抛错或读回不符时尝试恢复原集合并核验，恢复失败将该
 *     Agent 标不确定并阻断其 loader 后续扩展直至可靠恢复/重载，不
 *     声称原状态未改变、不全局 fallback、不扩大权限。
 *   - 旧 full 宿主不因 lazy 强制提供 native registry；full 注册缺
 *     disposer 时按既有方式提交，但 cleanupStatus=unknown 如实报告，
 *     dispose 后核验残留则明确 failed。
 */

import { createRequire } from 'node:module';
import * as nodeModule from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { modelToolName } from './tools.js';
import { CAPABILITY_ROUTING, LOADER_CATALOG_LABELS } from './skill-guidance.js';

/** lazy 常驻业务入口（逻辑名；实际模型名经 modelToolName 一次映射）。
 * HF14-03：default=旧 lazy4 常驻三入口；read_only（B3）只保留两查询
 * 入口，memory.update 进 loader 目录仍可加载（同 schema/权限/守卫）。 */
export const RESIDENT_LOGICAL_NAMES = Object.freeze([
  'context.lookup', 'memory.search', 'memory.update',
]);
export const READ_ONLY_RESIDENT_LOGICAL_NAMES = Object.freeze([
  'context.lookup', 'memory.search',
]);
export const LAZY_RESIDENT_PROFILES = Object.freeze(['default', 'read_only']);
export function residentLogicalNames(lazyResidentProfile) {
  return lazyResidentProfile === 'read_only'
    ? READ_ONLY_RESIDENT_LOGICAL_NAMES : RESIDENT_LOGICAL_NAMES;
}
/** loader 逻辑名；空前缀实际名为 umcm_tools，非空前缀为 <prefix>umcm_tools。 */
export const LOADER_LOGICAL_NAME = 'umcm.tools';
export const EXPOSURE_STRATEGIES = Object.freeze(['full', 'lazy']);
/** 宿主原生 registry 包（固定公开导出，不扫描、不猜私有文件）。 */
export const NATIVE_REGISTRY_PACKAGE = '@deepseek-ai/dsh-tools';
const NATIVE_SPECIFIERS = Object.freeze([
  '@deepseek-ai/dsh-tools/pipeline', '@deepseek-ai/dsh-tools',
]);

/** loader 目录短标签：HF14-03 起唯一来源为 Skill 能力路由表生成常量
 * LOADER_CATALOG_LABELS（目录本身由 buildTools 实际定义派生）。 */
const CATALOG_LABELS = LOADER_CATALOG_LABELS;
/** 已知逻辑名全集，仅用于实际名→逻辑名反查标签；未知未来工具以实际名作标签。 */
const KNOWN_LOGICAL_NAMES = Object.freeze([
  ...RESIDENT_LOGICAL_NAMES, ...Object.keys(CATALOG_LABELS), LOADER_LOGICAL_NAME,
]);

export class ExposureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExposureError';
    this.code = code;
  }
}

const isObjectLike = (v) => (typeof v === 'object' && v !== null) || typeof v === 'function';
const boundedReason = (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 64) : null);
const namesOf = (defs) => (defs ?? []).map((d) => d?.name).filter((n) => typeof n === 'string');

/**
 * 由 buildTools 实际定义派生暴露计划：常驻/隐藏目录、loader 实际名。
 * 协作/Observation 关闭时 buildTools 不产出对应定义，目录自然不含未启用工具；
 * 不为凑数人为注册。重复名、常驻缺失、loader 名冲突为确定性计划错误。
 */
export function planExposure({ tools, config }) {
  const prefix = config?.toolNamePrefix ?? '';
  const requested = config?.exposureStrategy ?? 'full';
  if (!EXPOSURE_STRATEGIES.includes(requested)) {
    throw new ExposureError('invalid_exposure_strategy',
      `exposureStrategy 只能是 full|lazy，收到 ${JSON.stringify(requested)}`);
  }
  const lazyResidentProfile = config?.lazyResidentProfile ?? 'default';
  if (!LAZY_RESIDENT_PROFILES.includes(lazyResidentProfile)) {
    throw new ExposureError('invalid_lazy_resident_profile',
      `lazyResidentProfile 只能是 default|read_only，收到 ${JSON.stringify(lazyResidentProfile)}`);
  }
  if (lazyResidentProfile === 'read_only' && requested !== 'lazy') {
    throw new ExposureError('invalid_lazy_resident_profile',
      "lazyResidentProfile='read_only' 仅适用于 exposureStrategy='lazy'");
  }
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new ExposureError('no_tool_definitions', 'buildTools 未产出任何工具定义');
  }
  const names = tools.map((t) => t?.name);
  if (names.some((n) => typeof n !== 'string' || n.length === 0)) {
    throw new ExposureError('invalid_tool_definition', '工具定义缺少合法 name');
  }
  if (new Set(names).size !== names.length) {
    throw new ExposureError('duplicate_tool_definition', 'buildTools 产出重复工具名');
  }
  const residentNames = residentLogicalNames(lazyResidentProfile).map((n) => modelToolName(n, prefix));
  const loaderName = modelToolName(LOADER_LOGICAL_NAME, prefix);
  const statusName = modelToolName('umcm.status', prefix);
  for (const n of residentNames) {
    if (!names.includes(n)) {
      throw new ExposureError('resident_tool_missing', `常驻工具定义缺失：${n}`);
    }
  }
  if (names.includes(loaderName)) {
    throw new ExposureError('loader_name_conflict', `loader 名与业务工具冲突：${loaderName}`);
  }
  const residentSet = new Set(residentNames);
  const hiddenNames = names.filter((n) => !residentSet.has(n));
  const logicalByActual = new Map(
    KNOWN_LOGICAL_NAMES.map((logical) => [modelToolName(logical, prefix), logical]),
  );
  const catalog = hiddenNames.map((name) => ({
    name,
    logicalName: logicalByActual.get(name) ?? null,
    label: CATALOG_LABELS[logicalByActual.get(name)] ?? name,
  }));
  return Object.freeze({
    requested,
    lazyResidentProfile,
    prefix,
    residentNames: Object.freeze(residentNames),
    hiddenNames: Object.freeze(hiddenNames),
    loaderName,
    statusName,
    allNames: Object.freeze([...names]),
    catalog: Object.freeze(catalog),
  });
}

/**
 * Agent 集合事务：读当前集合 → 计算合法目标 → set → readback 核验；
 * set 抛错或读回不符时尝试恢复原集合并核验。同步完成（读与 set 间无
 * await），并发调用在 JS 线程上串行。返回 {original, target, readback}；
 * 失败抛 ExposureError，err.agentUncertain=true 表示恢复未核验成功，
 * 调用方须将该 Agent 标不确定并阻断其 loader 扩展。
 * readback 核验口径：目标名全部可见、本组名不超出目标（防过度暴露），
 * 外来名不作失败（只动自己拥有的集合变化）。
 */
function transactAgentSet({ registry, agent, ownNames, computeTarget, failureCode }) {
  let original;
  try {
    original = new Set(namesOf(registry.getAll(agent)));
  } catch (err) {
    // 尚未 set，未改变状态的说法有据（读失败不产生变更）。
    throw new ExposureError(failureCode,
      `读取当前 Agent 工具集合失败，未改变暴露状态：${err?.code ?? err?.message ?? 'unknown'}`);
  }
  const target = computeTarget(new Set(original));
  const targetSet = new Set(target);
  const readbackNames = () => new Set(namesOf(registry.getAll(agent)));
  const matchesTarget = (readback) => [...targetSet].every((n) => readback.has(n))
    && [...readback].filter((n) => ownNames.has(n)).every((n) => targetSet.has(n));
  const matchesOriginal = (readback) => [...original].every((n) => readback.has(n))
    && [...readback].filter((n) => ownNames.has(n))
      .every((n) => original.has(n));
  if (matchesTarget(original)
    && [...original].filter((n) => ownNames.has(n)).length
      === [...targetSet].filter((n) => ownNames.has(n)).length) {
    return { original, target: targetSet, readback: original, changed: false };
  }
  let failure = null;
  try {
    registry.set(agent, [...targetSet]);
    const readback = readbackNames();
    if (matchesTarget(readback)) {
      return { original, target: targetSet, readback, changed: true };
    }
    failure = new ExposureError(failureCode, 'set 后读回集合与目标不一致');
  } catch (err) {
    // host 可能先变更后抛错：不能声称原状态未改变，走恢复核验。
    failure = err instanceof ExposureError ? err : new ExposureError(failureCode,
      `set 失败（宿主可能已先变更集合）：${err?.code ?? err?.message ?? 'unknown'}`);
  }
  // 尝试恢复原集合并核验；恢复 set 本身抛错时以读回为准裁决。
  try { registry.set(agent, [...original]); } catch { /* 读回核验裁决 */ }
  let restored = false;
  try { restored = matchesOriginal(readbackNames()); } catch { restored = false; }
  if (restored) {
    throw new ExposureError(failureCode,
      `${failure.message}；已恢复原集合并读回核验`);
  }
  const uncertain = new ExposureError(failureCode,
    `${failure.message}；恢复原集合未核验成功，该 Agent 暴露状态不确定，`
    + '其 loader 扩展已被阻断直至可靠恢复或重载');
  uncertain.agentUncertain = true;
  throw uncertain;
}

/**
 * 构造 loader 定义。参数为有限枚举实际名数组（≥1、有界、去重、额外属性
 * 拒绝）；仅本组隐藏目录；exec.agent 为唯一身份；不发 Core 请求、不写
 * 数据、不产生授权。集合变更走 transactAgentSet 事务（读→校验并集→
 * set→readback，失败恢复原集合核验，恢复失败阻断该 Agent 后续扩展）。
 * hooks.isAgentBlocked/markAgentUncertain 由 setupExposure 提供
 * （WeakMap 状态）；独立构造时用内部 WeakSet 同口径。
 */
export function buildLoaderDefinition({ plan, config, getRegistry, isDisposed, hooks }) {
  const hiddenSet = new Set(plan.hiddenNames);
  const ownNames = new Set([...plan.allNames, plan.loaderName]);
  const initialSet = new Set([...plan.residentNames, plan.loaderName]);
  const directory = plan.catalog.map((c) => `${c.name}（${c.label}）`).join('；');
  const resident = plan.residentNames.join('、');
  // HF14-03 路由组提示：由能力路由表 + 实际目录派生，一次同批加载
  // 已知必要组；目录无该能力（协作/Observation 关闭）不指向不可用入口。
  const catalogLogical = new Set(plan.catalog.map((c) => c.logicalName));
  const actual = (logical) => modelToolName(logical, plan.prefix ?? '');
  const routeHints = [];
  if (catalogLogical.has('memory.manage') && catalogLogical.has('memory.evidence')) {
    routeHints.push(`新事实一次加载 ${actual('memory.manage')}+${actual('memory.evidence')}（不需请记住）`);
  }
  if (catalogLogical.has('memory.update')) {
    routeHints.push(`明确控制加载 ${actual('memory.update')}`);
  }
  if (catalogLogical.has('memory.observation') && catalogLogical.has('memory.evidence')) {
    routeHints.push(`归纳一次加载 ${actual('memory.observation')}+${actual('memory.evidence')}`);
  }
  const routeHintText = routeHints.length > 0 ? `${routeHints.join('；')}。` : '';
  const internalBlocked = new WeakSet();
  const isBlocked = hooks?.isAgentBlocked ?? ((agent) => internalBlocked.has(agent));
  const markUncertain = hooks?.markAgentUncertain ?? ((agent) => internalBlocked.add(agent));
  return {
    name: plan.loaderName,
    description:
      `按需加载 UMCM 工具，只影响当前 Agent，下一模型步骤起可调用，不要同一步调用刚加载的工具。`
      + `常驻 ${resident} 与本工具 ${plan.loaderName} 无需加载。目录：${directory}。`
      + routeHintText
      + `只选当前任务需要的，不全加载、不重复；加载不等于授权，业务工具仍走原权限。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['load'],
      properties: {
        load: {
          type: 'array',
          minItems: 1,
          maxItems: plan.hiddenNames.length,
          uniqueItems: true,
          items: { type: 'string', enum: [...plan.hiddenNames] },
          description: '要加载的 UMCM 工具实际名（目录内有限枚举），一次选少量当前任务需要的。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'newlyLoaded', 'alreadyLoaded', 'nextStep'],
        properties: {
          ok: { type: 'boolean' },
          newlyLoaded: { type: 'array', items: { type: 'string' } },
          alreadyLoaded: { type: 'array', items: { type: 'string' } },
          nextStep: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs: config?.toolTimeoutMs ?? 2500,
    // 同步完成校验→事务 set→readback：函数体内无 await，避免并发丢更新。
    async execute(args, exec) {
      if (typeof isDisposed === 'function' && isDisposed()) {
        throw new ExposureError('exposure_disposed', `${plan.loaderName} 已卸载，不能加载工具`);
      }
      const agent = exec?.agent;
      if (!isObjectLike(agent)) {
        throw new ExposureError('agent_required',
          `${plan.loaderName} 需要宿主给出的当前 Agent 身份；无 Agent 不做全局加载`);
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new ExposureError('invalid_input', `${plan.loaderName} 参数必须是对象 {load:[...]}`);
      }
      const extra = Object.keys(args).filter((k) => k !== 'load');
      if (extra.length > 0) {
        throw new ExposureError('invalid_input',
          `${plan.loaderName} 拒绝额外参数：${extra.slice(0, 8).join(', ')}（身份只认宿主 Agent，不接受 agentId/sourceId 等自报字段）`);
      }
      const load = args.load;
      if (!Array.isArray(load) || load.length === 0) {
        throw new ExposureError('invalid_input', 'load 必须是非空工具名数组');
      }
      if (load.length > plan.hiddenNames.length) {
        throw new ExposureError('invalid_input',
          `load 超过目录上限 ${plan.hiddenNames.length} 项，已拒绝（不一次全解锁）`);
      }
      if (load.some((n) => typeof n !== 'string')) {
        throw new ExposureError('invalid_input', 'load 元素必须是工具名字符串');
      }
      const requestedNames = [...new Set(load)];
      const invalid = requestedNames.filter((n) => !hiddenSet.has(n));
      if (invalid.length > 0) {
        throw new ExposureError('invalid_input',
          `不可加载（不在本组隐藏目录，或已常驻/未启用）：${invalid.slice(0, 8).join(', ')}`);
      }
      if (isBlocked(agent)) {
        throw new ExposureError('exposure_agent_uncertain',
          '该 Agent 暴露状态不确定（此前加载恢复未核验成功），loader 扩展已阻断，'
          + '直至可靠恢复或重载；不影响其他 Agent');
      }
      const registry = getRegistry();
      if (!registry || typeof registry.getAll !== 'function' || typeof registry.set !== 'function') {
        throw new ExposureError('registry_unavailable', 'native registry 不可用，未加载任何工具');
      }
      let tx;
      try {
        tx = transactAgentSet({
          registry, agent, ownNames, failureCode: 'exposure_load_failed',
          computeTarget: (current) => [...new Set([...current, ...initialSet, ...requestedNames])],
        });
      } catch (err) {
        if (err?.agentUncertain) markUncertain(agent);
        throw err;
      }
      const alreadyLoaded = requestedNames.filter((n) => tx.original.has(n));
      const newlyLoaded = requestedNames.filter((n) => !tx.original.has(n));
      return {
        ok: true,
        newlyLoaded,
        alreadyLoaded,
        nextStep: newlyLoaded.length > 0
          ? `已为当前 Agent 加载 ${newlyLoaded.join('、')}，从下一模型步骤起按其 schema 调用；不要重复加载。`
          : '所请求工具已加载，直接按其 schema 调用；不要重复加载。',
      };
    },
  };
}

/** 从模块命名空间取 AgentToolRegistry 构造器；缺失即不兼容导出。 */
function pickRegistryClass(mod) {
  const cls = mod?.AgentToolRegistry
    ?? mod?.default?.AgentToolRegistry
    ?? (typeof mod?.default === 'function' ? mod.default : null);
  if (typeof cls !== 'function') {
    throw new ExposureError('native_registry_export_missing',
      `${NATIVE_REGISTRY_PACKAGE} 未导出 AgentToolRegistry`);
  }
  return cls;
}

/**
 * 由入口 realpath 向上定位所属 package root 并核对身份：manifest name
 * 必须是固定宿主包名；无 name 的嵌套 type 标记 manifest 继续向上；
 * name 为其他包即入口越界/串包。返回 {root, manifest} 或 null。
 */
function findNativePackageRoot(entryRealPath) {
  let dir = path.dirname(entryRealPath);
  for (let depth = 0; depth < 32; depth += 1) {
    let manifest = null;
    try {
      manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch { /* 该层无 manifest，继续向上 */ }
    if (manifest && typeof manifest === 'object') {
      if (manifest.name === NATIVE_REGISTRY_PACKAGE) return { root: dir, manifest };
      if (typeof manifest.name === 'string' && manifest.name.length > 0) return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/**
 * HF13-01 宿主原生 registry resolver（正式入口与 real-host-check 共用）。
 *
 * 解析优先级（宿主真实解析结果优先、标准包解析兼容、安全 fallback）：
 *   1. 受信宿主 binding nativeRegistryEntryUrl（entryUrl）：宿主侧以其
 *      真实 ESM 解析上下文 import.meta.resolve 固定公开导出后经管理员
 *      启动配置传入的 file URL；本模块只验证包身份后 import/require
 *      该入口，不接受模型参数、远程 URL、query/hash 或任意 JS 路径。
 *   2. nativeRegistryHostAnchor（anchor）/ 无锚点裸解析：以锚点所在
 *      目录（裸解析为本模块目录）为基准，用 Node 自身 ESM 解析
 *      import.meta.resolve 解析固定公开导出
 *      @deepseek-ai/dsh-tools/pipeline（子路径不可导出时退裸包导出）。
 *      import.meta.resolve 只以当前模块为基准且无公开 parent 参数，
 *      故锚点场景以固定脚本、锚点目录为 cwd 启动同一 Node 二进制的
 *      一次性子进程执行 import.meta.resolve——exports 条件顺序、
 *      node/default/嵌套/数组/路径模式全部由 Node 原生解释，本模块
 *      不手写 exports 解释器、不猜 key 顺序、不写宿主目录、不改
 *      loader/cache。子进程脚本与 specifier 均为固定常量，
 *      无 shell、超时与输出有界，NODE_OPTIONS 不转发（避免重跑宿主
 *      preload），宿主 execArgv 的 --conditions 原样转发。
 *   3. require 兼容路径：ESM 解析不可用/失败（如 require-only 导出、
 *      子进程被宿主策略禁止）时 createRequire(锚点).resolve 同一固定
 *      导出；require 失败不直接否定 ESM（import-only 由第 2 步解决），
 *      ESM 失败也不直接否定 CJS。两者皆失败明确报
 *      native_registry_anchor_unresolvable / native_registry_unresolvable
 *      并在消息中给出有界错误码，不选错类、不静默退回另一副本。
 *
 * 入口身份验证（加载前）：入口 realpath 必须属于 manifest name 为固定
 * 宿主包名的 package root 内；与锚点/裸基准经 Node findPackageJSON
 * （不可用时 node_modules 祖先查找）定位的同一包 root 必须一致，
 * entryUrl 与 anchor 同时给出时两处 root 必须一致（同名第二份拒绝）；
 * 可选 expectedVersion 与 manifest version 必须一致。不一致报
 * native_registry_identity_mismatch 且不加载。越界 symlink 因
 * realpath 落在 root 外被拒绝。
 *
 * 加载语义：ESM 入口以规范 file URL（realpath）动态 import，与宿主
 * 正常 import 同一模块实例（Node 默认 realpath 解析）；CJS 入口
 * require 同一 realpath，与宿主 require/import(CJS) 同一缓存实例。
 * 真实宿主是否已加载同一实例无法在本进程证明，diagnostics
 * .hostInstanceConsistency 如实标 'unverified'，不声称已证。
 * 同步返回 {RegistryClass, diagnostics}，ESM 入口返回 Promise；
 * diagnostics 为有限字段（resolverMode/resolutionDetail/
 * packageVersion/moduleIdentity/capabilityCheck/
 * hostInstanceConsistency，无本地路径/凭据）。
 */

/** 子进程固定解析脚本：只解析固定 specifier，输出一行 JSON。 */
const ESM_RESOLVE_SCRIPT = [
  "const specs = ['@deepseek-ai/dsh-tools/pipeline', '@deepseek-ai/dsh-tools'];",
  'const out = {};',
  'for (const spec of specs) {',
  '  try { out[spec] = { url: import.meta.resolve(spec) }; }',
  '  catch (err) { out[spec] = { code: String(err && err.code || "unknown").slice(0, 64) }; }',
  '}',
  'console.log(JSON.stringify(out));',
].join('\n');

/**
 * 以 dir 为基准用 Node 原生 ESM 解析固定导出。返回
 * {results: {spec: {url}|{code}}} 或 {unavailable: code}（子进程
 * 不可用：execPath 缺失/被策略禁止/超时/输出不可解析）。
 */
function nativeEsmResolveFromDir(dir) {
  if (typeof process.execPath !== 'string' || process.execPath.length === 0) {
    return { unavailable: 'execpath_unavailable' };
  }
  // 基准目录可能不存在（裸解析基准文件已移动）：以最近已存在祖先为
  // cwd，不存在的中间目录不可能含 node_modules，查找结果不变。
  let cwd = dir;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (statSync(cwd).isDirectory()) break;
    } catch { /* 继续向上 */ }
    const parent = path.dirname(cwd);
    if (parent === cwd) return { unavailable: 'base_dir_unavailable' };
    cwd = parent;
  }
  const conditionArgs = [];
  const argv = process.execArgv ?? [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--conditions=') && /^[A-Za-z0-9._-]+$/.test(arg.slice(13))) {
      conditionArgs.push(arg);
    } else if (arg === '--conditions' && /^[A-Za-z0-9._-]+$/.test(argv[i + 1] ?? '')) {
      conditionArgs.push(arg, argv[i + 1]);
      i += 1;
    }
  }
  // NODE_OPTIONS 不整体转发（避免在子进程重跑宿主 preload/loader），
  // 仅提取其中的 --conditions 以保持与宿主一致的条件集合。
  const nodeOptions = typeof process.env.NODE_OPTIONS === 'string'
    ? process.env.NODE_OPTIONS.split(/\s+/).filter(Boolean) : [];
  for (let i = 0; i < nodeOptions.length; i += 1) {
    const arg = nodeOptions[i];
    if (arg.startsWith('--conditions=') && /^[A-Za-z0-9._-]+$/.test(arg.slice(13))) {
      conditionArgs.push(arg);
    } else if (arg === '--conditions' && /^[A-Za-z0-9._-]+$/.test(nodeOptions[i + 1] ?? '')) {
      conditionArgs.push(arg, nodeOptions[i + 1]);
      i += 1;
    }
  }
  // 子进程最小环境：不继承宿主 NODE_* 影响解析的变量（条件已显式转发）。
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR']) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  let result;
  try {
    result = spawnSync(process.execPath,
      [...conditionArgs, '--input-type=module', '-e', ESM_RESOLVE_SCRIPT],
      {
        cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
        env, windowsHide: true, shell: false,
      });
  } catch {
    return { unavailable: 'spawn_failed' };
  }
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    return { unavailable: result.error?.code === 'ETIMEDOUT' ? 'spawn_timeout' : 'spawn_failed' };
  }
  try {
    const line = result.stdout.trim().split('\n').at(-1);
    const results = JSON.parse(line);
    if (!results || typeof results !== 'object') return { unavailable: 'spawn_bad_output' };
    return { results };
  } catch {
    return { unavailable: 'spawn_bad_output' };
  }
}

/**
 * 从基准文件位置定位宿主包 manifest（身份交叉核验用，不解释 exports）：
 * 首选 Node 原生 findPackageJSON；不可用时按 Node 查找规则走
 * node_modules 祖先（先自引用：最近 package.json name 为固定包名）。
 * 返回 {root, manifest} 或 null（基准树内无该包）。
 */
function locateNativePackage(baseFilePath) {
  const findPackageJSON = nodeModule.findPackageJSON;
  if (typeof findPackageJSON === 'function') {
    try {
      const manifestPath = findPackageJSON(
        NATIVE_REGISTRY_PACKAGE, pathToFileURL(baseFilePath).href);
      if (typeof manifestPath === 'string' && manifestPath.length > 0) {
        const root = realpathSync(path.dirname(manifestPath));
        const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
        return { root, manifest };
      }
      return null;
    } catch {
      return null;
    }
  }
  const baseDir = path.dirname(baseFilePath);
  // 自引用：最近的 package.json 若为固定包名，基准就在该包内。
  let dir = baseDir;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (manifest && typeof manifest === 'object'
        && typeof manifest.name === 'string' && manifest.name.length > 0) {
        if (manifest.name === NATIVE_REGISTRY_PACKAGE) {
          return { root: realpathSync(dir), manifest };
        }
        break;
      }
    } catch { /* 该层无 manifest，继续向上 */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dir = baseDir;
  for (let depth = 0; depth < 64; depth += 1) {
    if (path.basename(dir) !== 'node_modules') {
      const candidate = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools');
      try {
        const manifest = JSON.parse(
          readFileSync(path.join(candidate, 'package.json'), 'utf8'));
        return { root: realpathSync(candidate), manifest };
      } catch { /* 该层无此包，继续向上 */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 入口身份验证：realpath 属固定包名 package root、与期望 root
 * （锚点/基准定位）一致、expectedVersion 一致。返回
 * {entryRealPath, pkg}；不一致抛 native_registry_identity_mismatch。
 */
function verifyNativeEntry(entryPath, { expectedRoot = null, expectedVersion = null } = {}) {
  let entryRealPath;
  try {
    entryRealPath = realpathSync(entryPath);
  } catch {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包入口 realpath 不可核验');
  }
  const pkg = findNativePackageRoot(entryRealPath);
  if (pkg === null || !entryRealPath.startsWith(`${pkg.root}${path.sep}`)) {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包入口不属于经核验的 package root（越界、串包或任意 JS 路径），拒绝加载');
  }
  let pkgRootReal;
  try {
    pkgRootReal = realpathSync(pkg.root);
  } catch {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包 package root realpath 不可核验');
  }
  if (!entryRealPath.startsWith(`${pkgRootReal}${path.sep}`)) {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包入口越出 package root（越界 symlink），拒绝加载');
  }
  if (expectedRoot !== null && pkgRootReal !== expectedRoot) {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包入口与锚点定位的包 root 不一致（同名第二份副本），拒绝混用');
  }
  const version = typeof pkg.manifest.version === 'string'
    ? pkg.manifest.version.slice(0, 64) : null;
  if (expectedVersion !== null && version !== expectedVersion) {
    throw new ExposureError('native_registry_identity_mismatch',
      '宿主原生包 version 与受信配置期望版本不一致，拒绝加载');
  }
  return { entryRealPath, pkg: { root: pkgRootReal, manifest: pkg.manifest }, version };
}

/** 按入口真实格式加载（ESM import 规范 file URL / CJS require realpath）。 */
function loadNativeEntry({ entryRealPath, pkg, req, diag }) {
  diag.packageVersion = typeof pkg.manifest.version === 'string'
    ? pkg.manifest.version.slice(0, 64) : null;
  const entryHash = createHash('sha256').update(entryRealPath).digest('hex').slice(0, 12);
  diag.moduleIdentity = `${NATIVE_REGISTRY_PACKAGE}@${diag.packageVersion ?? 'unknown'}#${entryHash}`;
  const ext = path.extname(entryRealPath).toLowerCase();
  const isEsm = ext === '.mjs' || (ext === '.js' && pkg.manifest.type === 'module');
  const finish = (mod) => ({ RegistryClass: pickRegistryClass(mod), diagnostics: diag });
  const importEntry = () => import(pathToFileURL(entryRealPath).href).then(finish, (err) => {
    if (err instanceof ExposureError) throw err;
    throw new ExposureError('native_registry_load_failed',
      `宿主原生包 ESM 入口加载失败（${err?.code ?? 'unknown'}）`);
  });
  if (isEsm) return importEntry();
  if (ext !== '.cjs' && ext !== '.js') {
    throw new ExposureError('native_registry_load_failed',
      '宿主原生包入口不是可加载的 JS 模块（扩展名不受支持），拒绝加载');
  }
  try {
    return finish(req(entryRealPath));
  } catch (err) {
    if (err instanceof ExposureError) throw err;
    if (err?.code === 'ERR_REQUIRE_ESM' || /top-level await/i.test(String(err?.message ?? ''))) {
      return importEntry();
    }
    throw new ExposureError('native_registry_load_failed',
      `宿主原生包入口加载失败（${err?.code ?? 'unknown'}）`);
  }
}

/** anchor 形态归一：本地绝对路径/file URL -> 已存在路径与基准目录。 */
function normalizeAnchor(anchor) {
  let anchorPath = anchor;
  if (typeof anchor === 'string' && anchor.startsWith('file:')) {
    try {
      anchorPath = fileURLToPath(anchor);
    } catch {
      throw new ExposureError('native_registry_anchor_unavailable',
        'nativeRegistryHostAnchor 不是合法 file URL');
    }
  }
  if (typeof anchorPath !== 'string' || !path.isAbsolute(anchorPath)) {
    throw new ExposureError('native_registry_anchor_unavailable',
      'nativeRegistryHostAnchor 必须是本地绝对路径或 file URL');
  }
  let anchorStat;
  try {
    anchorStat = statSync(anchorPath);
  } catch {
    throw new ExposureError('native_registry_anchor_unavailable',
      'nativeRegistryHostAnchor 指向的本地路径不存在或不可访问');
  }
  // 锚点是包入口/package.json 文件，或宿主依赖树内目录（以其
  // package.json 位置为解析基准）；锚点本身不作为待执行脚本加载。
  const baseFilePath = anchorStat.isDirectory()
    ? path.join(anchorPath, 'package.json') : anchorPath;
  return { anchorPath, baseFilePath, baseDir: path.dirname(baseFilePath) };
}

export function resolveNativeRegistry({
  anchor = null, entryUrl = null, expectedVersion = null,
  baseUrl = import.meta.url, diagnostics = null,
} = {}) {
  const diag = diagnostics ?? {};
  diag.resolverMode = entryUrl ? 'host_entry_url' : anchor ? 'host_anchor' : 'plugin_bare';
  diag.resolutionDetail = null;
  diag.packageVersion = null;
  diag.moduleIdentity = null;
  diag.capabilityCheck = 'pending';
  diag.hostInstanceConsistency = 'unverified';
  const expected = typeof expectedVersion === 'string' && expectedVersion.length > 0
    ? expectedVersion.slice(0, 64) : null;

  const anchorInfo = anchor ? normalizeAnchor(anchor) : null;

  // 1. 受信宿主 binding：宿主侧真实 ESM 解析结果传入的入口 file URL。
  if (entryUrl) {
    diag.resolutionDetail = 'trusted_entry_url';
    let url;
    try {
      url = new URL(entryUrl);
    } catch {
      throw new ExposureError('native_registry_identity_mismatch',
        'nativeRegistryEntryUrl 不是合法 file URL，拒绝加载');
    }
    if (url.protocol !== 'file:' || url.username || url.password
      || (url.hostname !== '' && url.hostname !== 'localhost')
      || url.search || url.hash) {
      throw new ExposureError('native_registry_identity_mismatch',
        'nativeRegistryEntryUrl 只接受本地 file URL（不接受远程/凭据/query/hash），拒绝加载');
    }
    let entryPath;
    try {
      entryPath = fileURLToPath(url);
    } catch {
      throw new ExposureError('native_registry_identity_mismatch',
        'nativeRegistryEntryUrl 不是合法本地 file URL，拒绝加载');
    }
    // 与 anchor 同时给出时，入口必须属于锚点树内同一定位包 root。
    let expectedRoot = null;
    if (anchorInfo) {
      const located = locateNativePackage(anchorInfo.baseFilePath);
      if (located === null) {
        throw new ExposureError('native_registry_identity_mismatch',
          '锚点依赖树内定位不到宿主原生包，entryUrl 入口无法与锚点核对一致，拒绝加载');
      }
      expectedRoot = located.root;
    }
    const verified = verifyNativeEntry(entryPath, { expectedRoot, expectedVersion: expected });
    const req = createRequire(pathToFileURL(verified.entryRealPath).href);
    return loadNativeEntry({ ...verified, req, diag });
  }

  // 2/3. 锚点或裸基准：Node 原生 ESM 解析优先，require 兼容回退。
  let baseFilePath;
  let baseDir;
  let requireBase;
  if (anchorInfo) {
    baseFilePath = anchorInfo.baseFilePath;
    baseDir = anchorInfo.baseDir;
    requireBase = pathToFileURL(baseFilePath).href;
  } else {
    try {
      baseFilePath = fileURLToPath(baseUrl);
    } catch {
      throw new ExposureError('native_registry_unresolvable',
        '插件基准不是本地 file URL，宿主原生包不可解析');
    }
    baseDir = path.dirname(baseFilePath);
    requireBase = baseUrl;
  }
  const located = locateNativePackage(baseFilePath);
  const expectedRoot = located?.root ?? null;
  const req = createRequire(requireBase);
  const failureCodes = [];

  // 2. Node 原生 ESM 解析（import 条件、条件顺序、嵌套/数组/模式）。
  let esmResults = null;
  if (!anchorInfo && baseUrl === import.meta.url) {
    diag.resolutionDetail = 'esm_import_meta_resolve';
    esmResults = {};
    for (const spec of NATIVE_SPECIFIERS) {
      try {
        esmResults[spec] = { url: import.meta.resolve(spec) };
      } catch (err) {
        esmResults[spec] = { code: String(err?.code ?? 'unknown').slice(0, 64) };
      }
    }
  } else {
    const native = nativeEsmResolveFromDir(baseDir);
    if (native.results) {
      diag.resolutionDetail = anchorInfo ? 'esm_native_anchor_resolve' : 'esm_native_bare_resolve';
      esmResults = native.results;
    } else {
      failureCodes.push(`esm_resolve_unavailable:${native.unavailable}`);
    }
  }
  if (esmResults) {
    for (const spec of NATIVE_SPECIFIERS) {
      const hit = esmResults[spec];
      if (!hit?.url) {
        failureCodes.push(`${spec}:${hit?.code ?? 'unknown'}`);
        continue;
      }
      let entryPath;
      try {
        const url = new URL(hit.url);
        if (url.protocol !== 'file:' || url.search || url.hash) {
          throw new ExposureError('native_registry_identity_mismatch',
            '宿主原生包 ESM 解析结果不是本地 file URL 入口，拒绝加载');
        }
        entryPath = fileURLToPath(url);
      } catch (err) {
        if (err instanceof ExposureError) throw err;
        throw new ExposureError('native_registry_identity_mismatch',
          '宿主原生包 ESM 解析结果不可核验，拒绝加载');
      }
      // ESM 解析结果指向不存在文件（如无 exports 的 legacy 包子路径
      // 解析为无扩展名路径，宿主 ESM import 本身也会失败）：该
      // specifier 记解析失败，继续裸包导出/require 兼容路径。
      let entryIsFile = false;
      try { entryIsFile = statSync(entryPath).isFile(); } catch { entryIsFile = false; }
      if (!entryIsFile) {
        failureCodes.push(`${spec}:entry_not_found`);
        continue;
      }
      // 身份不一致是确定性拒绝，不回退 require 选另一入口/副本。
      const verified = verifyNativeEntry(entryPath,
        { expectedRoot, expectedVersion: expected });
      return loadNativeEntry({ ...verified, req, diag });
    }
  }

  // 3. require 兼容路径（require-only/CJS 导出、子进程不可用时标准形态）。
  for (const spec of NATIVE_SPECIFIERS) {
    let entryPath;
    try {
      entryPath = req.resolve(spec);
    } catch (err) {
      failureCodes.push(`require ${spec}:${err?.code ?? 'unknown'}`);
      continue;
    }
    diag.resolutionDetail = 'require_resolve';
    const verified = verifyNativeEntry(entryPath,
      { expectedRoot, expectedVersion: expected });
    return loadNativeEntry({ ...verified, req, diag });
  }

  diag.resolutionDetail = 'esm_and_require_failed';
  throw new ExposureError(
    anchorInfo ? 'native_registry_anchor_unresolvable' : 'native_registry_unresolvable',
    `宿主原生包公开导出不可解析（${failureCodes.join('; ').slice(0, 256)}），`
    + '不硬编码路径、不扫描、不联网；可改用受信 nativeRegistryEntryUrl 或 full fallback');
}

let generationCounter = 0;

/**
 * 建立暴露层。同步返回 handle；full 与同步解析的 lazy 在返回前完成注册，
 * 仅 ESM/动态 import 的 lazy 为 pending（handle.ready 结算，期间单个
 * created listener 已监听并排队，dispose 可取消）。handle:
 *   { requested, effective, fallbackReason, generation, plan, ready,
 *     snapshot(agent?), dispose() }
 * effective: 'full' | 'lazy' | 'pending' | 'failed'。
 * options.loadNativeRegistry 仅供测试注入 mock（明确非宿主实机）或宿主
 * 合法 resolver；正式路径走 resolveNativeRegistry（锚点来自 config）。
 */
export function setupExposure({ ctx, tools, config, logger, evidence, loadNativeRegistry }) {
  const plan = planExposure({ tools, config });
  const log = logger ?? { info() {}, warn() {}, error() {} };
  const generation = (generationCounter += 1);
  const state = {
    phase: 'preparing',
    effective: 'pending',
    fallbackReason: null,
    errorCode: null,
    cleanupStatus: 'not_started',
    cleanupDetail: null,
    disposed: false,
    cancelled: false,
    registry: null,
    registeredCount: 0,
    resolverMode: null,
    resolutionDetail: null,
    packageVersion: null,
    moduleIdentity: null,
    capabilityCheck: plan.requested === 'lazy' ? 'pending' : 'not_run',
    hostInstanceConsistency: 'unverified',
  };
  /** ownership stack：本次全部贡献逆序统一清理（回滚与卸载共用）。 */
  const ownership = [];
  /** 已证明不可回收但生成代次已阻断的惰性残留（有界代码，持久如实报告）。 */
  let inertResidualDetail = null;
  /** 当前注册 attempt 的执行守卫令牌；回滚/卸载/残留时先失效。 */
  let currentAttempt = null;
  /** 本 attempt 注册的定义对象（清理核验按身份判定，防误删他插件同名）。 */
  let attemptDefObjects = new Set();
  /** 注册前宿主已可见名基线（其他插件同名保留依据）；不可查为 null。 */
  let baselineNames = null;
  const agentStates = new WeakMap();
  let knownAgentRefs = [];
  let setupComplete = false;
  let pendingAgents = [];
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const ownNames = new Set([...plan.allNames, plan.loaderName]);

  const rememberAgent = (agent) => {
    if (!isObjectLike(agent)) return;
    knownAgentRefs = knownAgentRefs.filter((ref) => ref.deref() !== undefined);
    if (!knownAgentRefs.some((ref) => ref.deref() === agent)) {
      knownAgentRefs.push(new WeakRef(agent));
    }
  };
  const liveKnownAgents = () => {
    const live = [];
    knownAgentRefs = knownAgentRefs.filter((ref) => {
      const agent = ref.deref();
      if (agent === undefined) return false;
      live.push(agent);
      return true;
    });
    return live;
  };

  const snapshot = (agent) => {
    let visibleCount = null;
    let loadedHiddenCount = null;
    if (isObjectLike(agent) && typeof ctx?.tools?.getAll === 'function'
      && (state.effective === 'lazy' || state.effective === 'full')) {
      try {
        const visible = new Set(namesOf(ctx.tools.getAll(agent)));
        const ours = [...plan.allNames, ...(state.effective === 'lazy' ? [plan.loaderName] : [])];
        visibleCount = ours.filter((n) => visible.has(n)).length;
        loadedHiddenCount = plan.hiddenNames.filter((n) => visible.has(n)).length;
      } catch {
        visibleCount = null;
        loadedHiddenCount = null;
      }
    }
    return {
      requested: plan.requested,
      lazyResidentProfile: plan.lazyResidentProfile,
      effective: state.effective,
      // HF14-03 status capability 短字段：由实际注册定义集派生（协作/
      // Observation 工具是否真实存在），模型不必从截断状态猜开关。
      capability: {
        mode: state.effective,
        lazyResidentProfile: plan.lazyResidentProfile,
        collaborative: plan.allNames.includes(modelToolName('memory.manage', plan.prefix))
          && plan.allNames.includes(modelToolName('memory.evidence', plan.prefix)),
        observation: plan.allNames.includes(modelToolName('memory.observation', plan.prefix)),
        writeEntry: plan.allNames.includes(modelToolName('memory.manage', plan.prefix))
          ? 'memory_manage+memory_evidence' : 'memory_update_explicit_only',
        loader: state.effective === 'lazy' ? plan.loaderName : null,
      },
      fallbackReason: state.fallbackReason,
      ...(state.errorCode ? { errorCode: state.errorCode } : {}),
      loader: state.effective === 'lazy' ? plan.loaderName : null,
      residentCount: plan.residentNames.length,
      hiddenCount: plan.hiddenNames.length,
      // HF13-01 计数口径：planned 为计划定义数（lazy 含 loader），
      // registered 为实际已注册数（失败/pending 不冒充全量），
      // agentVisible 为当前 Agent 实际可见数（不可查为 null）。
      plannedDefinitionCount: plan.allNames.length + (plan.requested === 'lazy' ? 1 : 0),
      registeredCount: state.registeredCount,
      visibleCount,
      agentVisibleCount: visibleCount,
      loadedHiddenCount,
      phase: state.phase,
      cleanupStatus: state.cleanupStatus,
      cleanupDetail: state.cleanupDetail,
      generation,
      resolverMode: state.resolverMode,
      resolutionDetail: state.resolutionDetail,
      packageVersion: state.packageVersion,
      moduleIdentity: state.moduleIdentity,
      capabilityCheck: state.capabilityCheck,
      hostInstanceConsistency: state.hostInstanceConsistency,
    };
  };

  /**
   * HF26 S3：当前真实 Agent 的 UMCM 工具可见集（只读查询，供执行路径
   * 投影生成一次 load 缺项建议）。只认宿主给出的 agent 实例与
   * ctx.tools.getAll(agent) 实查结果，不根据 model args 的 agentId、
   * 全局注册数或旧 session 推断。pending/failed/disposed、无 agent、
   * getAll 不可用/抛错时 available=false、visibleNames=null（未知，
   * 不宣称已载、也不生成加载建议）；full/lazy 已结算且实查成功才
   * available=true。loaderName 仅 lazy 且 loader 对该 Agent 实际
   * 可见时给出。返回本组工具名子集，不泄露宿主其他工具清单。
   */
  const agentToolCapability = (agent) => {
    const base = {
      effective: state.effective,
      available: false,
      loaderName: null,
      visibleNames: null,
      hiddenNames: [...plan.hiddenNames],
      residentNames: [...plan.residentNames],
      allNames: [...plan.allNames],
    };
    if (state.disposed || (state.effective !== 'lazy' && state.effective !== 'full')) return base;
    if (!isObjectLike(agent) || typeof ctx?.tools?.getAll !== 'function') return base;
    let visible;
    try {
      visible = new Set(namesOf(ctx.tools.getAll(agent)));
    } catch {
      return base;
    }
    const ours = [...plan.allNames, ...(state.effective === 'lazy' ? [plan.loaderName] : [])];
    return {
      ...base,
      available: true,
      loaderName: state.effective === 'lazy' && visible.has(plan.loaderName)
        ? plan.loaderName : null,
      visibleNames: ours.filter((n) => visible.has(n)),
    };
  };

  const settle = (effective, fallbackReason, errorCode) => {
    state.effective = effective;
    state.fallbackReason = boundedReason(fallbackReason);
    state.errorCode = boundedReason(errorCode);
    if (plan.requested === 'lazy' && state.capabilityCheck === 'pending') {
      state.capabilityCheck = effective === 'lazy' ? 'ok' : 'failed';
    }
    const snap = snapshot();
    try { evidence?.record('exposure_setup', snap); } catch { /* 证据失败不影响注册结果 */ }
    if (effective === 'failed') log.error('exposure_failed', snap);
    else if (fallbackReason) log.warn('exposure_fallback', snap);
    else log.info('exposure_setup', snap);
    resolveReady(snap);
    return snap;
  };

  /** umcm_status 定义包装：注入有界 exposure 字段（原 execute/合同不变）。 */
  const wrapStatus = (def) => {
    if (def.name !== plan.statusName || typeof def.execute !== 'function') return def;
    return {
      ...def,
      async execute(args, exec) {
        const result = await def.execute(args, exec);
        if (result && typeof result === 'object' && result.data
          && typeof result.data === 'object' && !Array.isArray(result.data)) {
          const snap = snapshot(exec?.agent);
          return { ...result, data: { ...result.data, exposure: snap, capability: snap.capability } };
        }
        return result;
      },
    };
  };

  /**
   * attempt 执行守卫：定义 execute 仅在所属 attempt 活跃时放行。回滚、
   * 卸载、残留阻断后旧代 loader/业务入口一律拒绝，不代替宿主原生
   * 审批/身份与 Core 合同（原 execute/authz/输出语义不变）。
   */
  const guardDef = (def, attempt) => {
    const base = wrapStatus(def);
    if (typeof base.execute !== 'function') return base;
    return {
      ...base,
      async execute(args, exec) {
        if (!attempt.active) {
          throw new ExposureError('exposure_disposed',
            `${def.name} 所属暴露代次已失效（卸载/回滚/残留阻断），拒绝 stale 执行`);
        }
        return base.execute(args, exec);
      },
    };
  };

  /**
   * 登记一项贡献并取得所有权证明。优先 ctx.effect 作用域（宿主自动
   * cleanup 的合法形态，probe 已证 ctx.effect(() => registry.register)
   * 用法）；无 effect 时以返回的 disposer / listener 的 ctx.off 为证明。
   * registerFn 抛错时贡献可能已先产生（先变更后抛错）：登记惰性残留
   * 条目后原样抛出，由统一清理核验裁决。
   * 返回 {value, owned}；owned=false 表示缺句柄且未证明自动清理。
   */
  const contribute = (kind, name, registerFn, inertDetail) => {
    const entry = {
      kind, name, dispose: null, owned: false, inertDetail, disposeCalled: false,
    };
    ownership.push(entry);
    let value;
    try {
      if (typeof ctx?.effect === 'function') {
        let inner;
        const effectDispose = ctx.effect(() => {
          inner = registerFn();
          return typeof inner === 'function' ? inner : undefined;
        });
        value = inner;
        if (typeof effectDispose === 'function') {
          entry.owned = true;
          entry.dispose = effectDispose;
        } else if (typeof inner === 'function') {
          // effect 未返回句柄时退回贡献自身的 disposer，不丢所有权证明。
          entry.owned = true;
          entry.dispose = inner;
        } else if (kind === 'listener' && typeof ctx?.off === 'function'
          && isObjectLike(inner) && typeof inner.handler === 'function') {
          entry.owned = true;
          entry.dispose = () => ctx.off('agent/created', inner.handler);
        }
      } else {
        value = registerFn();
        if (typeof value === 'function') {
          entry.owned = true;
          entry.dispose = value;
        } else if (kind === 'listener' && typeof ctx?.off === 'function') {
          entry.owned = true;
          entry.dispose = () => ctx.off('agent/created', value?.handler);
        }
      }
    } catch (err) {
      // 先变更后抛错的贡献可能已产生；是否残留由统一清理核验裁决
      // （可见残留/孤儿残留/未知/已证明无贡献），不在此预判。
      entry.threw = true;
      throw err;
    }
    return { value, owned: entry.owned };
  };

  /** 注册前基线：宿主已可见名（其他插件同名保留依据）；不可查为 null。 */
  const captureBaseline = () => {
    baselineNames = null;
    if (typeof ctx?.tools?.getAll !== 'function') return null;
    try {
      baselineNames = new Set(namesOf(ctx.tools.getAll()));
    } catch {
      baselineNames = null;
    }
    return baselineNames;
  };

  const agentsListFn = () => {
    const svc = (typeof ctx?.get === 'function' ? safeGet(ctx, 'agents') : null) ?? ctx?.agents ?? null;
    if (typeof svc?.list === 'function') return () => svc.list();
    if (typeof svc?.getAll === 'function') return () => svc.getAll();
    return null;
  };

  /**
   * 清理后核验本组贡献是否消失：live Agents 视图 + 可用宿主视图。
   * 按定义对象身份判定残留；同名但非本组对象且在注册前基线内为其他
   * 插件保留；基线不可查时同名异物记 UNKNOWN。getAll 异常/不可查
   * 不是无残留：无参视图不可用时改查 live Agents（枚举成功且全部
   * 干净才算核验通过），任一 Agent 视图异常记 UNKNOWN。
   */
  const verifyNoResidue = () => {
    if (typeof ctx?.tools?.getAll !== 'function') {
      return { status: 'unknown', detail: 'getall_unavailable' };
    }
    let sawUnknownName = false;
    const checkDefs = (defs) => {
      for (const def of defs ?? []) {
        if (attemptDefObjects.has(def)) return 'residue';
        if (ownNames.has(def?.name)) {
          if (baselineNames?.has(def.name)) continue; // 其他插件同名，保留
          if (baselineNames === null) sawUnknownName = true;
          else return 'residue';
        }
      }
      return 'clean';
    };
    let unscopedChecked = false;
    try {
      if (checkDefs(ctx.tools.getAll()) === 'residue') {
        return { status: 'residue', detail: 'visible_residue' };
      }
      unscopedChecked = true;
    } catch { /* 无参视图不可用，改查 live Agents */ }
    const agents = new Set(liveKnownAgents());
    let enumerated = false;
    const listFn = agentsListFn();
    if (listFn) {
      try {
        for (const agent of listFn() ?? []) if (isObjectLike(agent)) agents.add(agent);
        enumerated = true;
      } catch { /* 枚举失败不单独判残留，视图结果为准 */ }
    }
    let agentChecked = 0;
    for (const agent of agents) {
      try {
        if (checkDefs(ctx.tools.getAll(agent)) === 'residue') {
          return { status: 'residue', detail: 'visible_residue' };
        }
        agentChecked += 1;
      } catch {
        return { status: 'unknown', detail: 'getall_failed' };
      }
    }
    if (sawUnknownName) return { status: 'unknown', detail: 'baseline_unavailable' };
    if (!unscopedChecked && !(enumerated && agentChecked > 0)) {
      return { status: 'unknown', detail: 'getall_unavailable' };
    }
    return { status: 'clean', detail: null };
  };

  /**
   * 统一清理路径（失败回滚与正常卸载共用）：先失效 attempt 执行守卫，
   * 再逆序撤销 ownership stack，单个异常不阻断其余；最后核验宿主视图。
   * 返回 {status, detail, toolClean}：toolClean 表示核验无本组工具贡献
   * （允许 full fallback 的前提）；status=residual 含仅剩惰性残留情形。
   */
  const cleanupAttempt = () => {
    if (currentAttempt) currentAttempt.active = false;
    let disposerFailed = false;
    const popped = [];
    while (ownership.length > 0) {
      const entry = ownership.pop();
      popped.push(entry);
      if (entry.dispose && !entry.disposeCalled) {
        entry.disposeCalled = true;
        try { entry.dispose(); } catch {
          disposerFailed = true;
          entry.disposeFailed = true;
        }
      }
    }
    const registryAtCleanup = state.registry;
    state.registry = null;
    state.registeredCount = 0;
    const verification = verifyNoResidue();
    attemptDefObjects = new Set();
    if (verification.status === 'residue') {
      return { status: 'residual', detail: verification.detail, toolClean: false };
    }
    if (verification.status === 'unknown') {
      return { status: 'unknown', detail: verification.detail, toolClean: false };
    }
    // 宿主视图已核验无本组工具。剩余裁决：缺句柄贡献为惰性残留；
    // 抛错贡献按种类区分孤儿残留/未知/已证明无贡献，不一律预判。
    let inert = null;
    let unknownDetail = null;
    for (const entry of popped) {
      if (!entry.owned && !entry.threw) {
        inert ??= entry.inertDetail;
      } else if (entry.threw && entry.kind === 'definition') {
        // 定义可能留在未 include 的孤儿 registry 中：查 registry 本身。
        try {
          const remaining = namesOf(registryAtCleanup?.getAll?.() ?? [])
            .filter((n) => ownNames.has(n));
          if (remaining.length > 0) inert ??= 'definition_not_included';
        } catch {
          unknownDetail ??= 'definition_threw_unverified';
        }
      } else if (entry.threw && entry.kind === 'include') {
        // include 可能已先变更后抛错，宿主 included 集合不可查：
        // 可见工具已核验干净（可 fallback），贡献本身记 UNKNOWN。
        unknownDetail ??= 'include_threw_unverified';
      } else if (entry.threw && entry.kind === 'listener') {
        inert ??= 'listener_inert';
      }
      // full-definition 抛错且可见核验干净：已证明无贡献。
      if (entry.disposeFailed && entry.kind === 'listener') {
        inert ??= 'listener_inert';
      }
    }
    if (inert && !inertResidualDetail) inertResidualDetail = inert;
    if (inertResidualDetail) {
      return { status: 'residual', detail: inertResidualDetail, toolClean: true };
    }
    if (unknownDetail) {
      return { status: 'unknown', detail: unknownDetail, toolClean: true };
    }
    return {
      status: 'complete',
      detail: disposerFailed ? 'disposer_failed_but_verified_clean' : null,
      toolClean: true,
    };
  };

  const applyCleanupResult = (cleanup) => {
    state.cleanupStatus = cleanup.status;
    state.cleanupDetail = boundedReason(cleanup.detail);
  };

  const registerFull = (fallbackReason) => {
    if (typeof ctx?.tools?.register !== 'function') {
      state.phase = 'failed';
      return settle('failed', fallbackReason, 'tools_register_unavailable');
    }
    state.phase = 'registering';
    const attempt = { active: true };
    currentAttempt = attempt;
    attemptDefObjects = new Set();
    captureBaseline();
    for (const def of tools) {
      const wrapped = guardDef(def, attempt);
      attemptDefObjects.add(wrapped);
      try {
        const { owned } = contribute('full-definition', def.name,
          () => ctx.tools.register(wrapped), 'full_definition_no_disposer');
        if (!owned && state.cleanupStatus === 'not_started') {
          // 旧 full 宿主缺 disposer：按既有方式提交，清理可核验性如实标 unknown。
          state.cleanupStatus = 'unknown';
          state.cleanupDetail = 'full_definition_no_disposer';
        }
        state.registeredCount += 1;
      } catch (err) {
        log.error('tool_register_failed',
          { tool: def.name, code: err?.code ?? 'unknown' });
        state.phase = 'rolling_back';
        const cleanup = cleanupAttempt();
        applyCleanupResult(cleanup);
        state.phase = 'failed';
        return settle('failed', fallbackReason,
          cleanup.toolClean ? 'tool_registration_failed' : 'tool_registration_failed_residue');
      }
    }
    setupComplete = true;
    state.phase = 'committed';
    return settle('full', fallbackReason, null);
  };

  /**
   * lazy 失败裁决：统一清理后核验无本组工具贡献才 full fallback；
   * 可见残留或核验 UNKNOWN 则 failed/cleanup_unverified，不双重注册。
   */
  const fallbackOrFail = (reason) => {
    state.phase = 'rolling_back';
    const cleanup = cleanupAttempt();
    applyCleanupResult(cleanup);
    if (cleanup.toolClean) return registerFull(reason);
    state.phase = 'failed';
    log.error('exposure_cleanup_unverified',
      { reason, cleanupStatus: cleanup.status, cleanupDetail: cleanup.detail });
    return settle('failed', reason, 'cleanup_unverified');
  };

  const agentState = (agent) => {
    let st = agentStates.get(agent);
    if (!st) {
      st = { initialized: false, uncertain: false };
      agentStates.set(agent, st);
    }
    return st;
  };

  /**
   * 初始化/恢复单个 Agent 的初始集合（事务 set+readback）。同一 live
   * 对象已初始化不重置；不确定 Agent 在 created 重发时尝试可靠恢复。
   * 失败抛错（agentUncertain 标记恢复未核验），由调用方裁决。
   */
  const initAgent = (agent) => {
    if (!isObjectLike(agent)) return;
    rememberAgent(agent);
    const st = agentState(agent);
    if (st.initialized && !st.uncertain) return;
    const registry = state.registry;
    try {
      transactAgentSet({
        registry, agent, ownNames, failureCode: 'agent_init_failed',
        computeTarget: (current) => [...new Set([
          ...[...current].filter((n) => ownNames.has(n)),
          ...plan.residentNames, plan.loaderName,
        ])],
      });
    } catch (err) {
      if (err?.agentUncertain) st.uncertain = true;
      throw err;
    }
    st.initialized = true;
    st.uncertain = false;
  };

  const onAgentCreated = (payload) => {
    if (state.disposed || state.cancelled || state.effective === 'failed') return;
    const agent = isObjectLike(payload?.agent) ? payload.agent : payload;
    if (!isObjectLike(agent)) return;
    rememberAgent(agent);
    if (!setupComplete) {
      if (!pendingAgents.includes(agent)) pendingAgents.push(agent);
      return;
    }
    if (state.effective !== 'lazy') return;
    try {
      initAgent(agent);
    } catch (err) {
      // 运行中新 Agent 初始化失败：有界日志，不全量注册、不全局放权；
      // 未标记已初始化，重复 created 可重试/恢复。
      log.error('exposure_agent_init_failed',
        { code: err?.code ?? 'unknown', agentUncertain: err?.agentUncertain === true });
    }
  };

  /**
   * 注册单个受控 created listener（pending 与 committed 共用同一份，
   * 不做 listener 替换）。缺句柄且未证明自动清理抛
   * listener_cleanup_unprovable，由 fallbackOrFail 裁决。
   */
  const registerCreatedListener = () => {
    const handler = onAgentCreated;
    const { owned } = contribute('listener', 'agent/created', () => {
      const off = ctx.on('agent/created', handler);
      // 无 off 时把 handler 交回 contribute 以便 ctx.off 证明路径使用。
      return typeof off === 'function' ? off : { handler };
    }, 'listener_inert');
    if (!owned) {
      throw new ExposureError('listener_cleanup_unprovable',
        'agent/created listener 缺注销句柄且未证明宿主自动清理，不报告 lazy 成功');
    }
  };

  const startLazy = (RegistryClass) => {
    if (state.disposed || state.cancelled) return null;
    state.phase = 'registering';
    const attempt = { active: true };
    currentAttempt = attempt;
    attemptDefObjects = new Set();
    try {
      if (typeof RegistryClass !== 'function') {
        throw new ExposureError('native_registry_export_missing', 'AgentToolRegistry 不是构造器');
      }
      const registry = new RegistryClass();
      for (const method of ['register', 'getAll', 'set']) {
        if (typeof registry?.[method] !== 'function') {
          throw new ExposureError('native_registry_probe_failed', `registry 缺少 ${method}`);
        }
      }
      state.registry = registry;

      const listFn = agentsListFn();
      if (!listFn) {
        throw new ExposureError('agents_service_unavailable', 'agents 服务不可列举已有 Agent');
      }
      const existingAgents = [];
      for (const agent of listFn() ?? []) {
        if (isObjectLike(agent)) {
          existingAgents.push(agent);
          rememberAgent(agent);
        }
      }
      // 原生 registry + 宿主 API + listener 所有权均已证明：能力核验通过。
      // （listener 在解析前已注册并证明所有权，见下方 lazy 启动顺序。）
      state.capabilityCheck = 'ok';

      // 名称冲突检查：宿主已可见同名工具（他插件/未卸载旧实例）时不双重注册。
      const baseline = captureBaseline();
      if (baseline) {
        const conflict = [...ownNames].filter((n) => baseline.has(n));
        if (conflict.length > 0) {
          throw new ExposureError('tool_name_conflict', `工具名已被宿主占用：${conflict.join(', ')}`);
        }
      }

      const loader = buildLoaderDefinition({
        plan, config,
        getRegistry: () => state.registry,
        isDisposed: () => !attempt.active,
        hooks: {
          isAgentBlocked: (agent) => agentStates.get(agent)?.uncertain === true,
          markAgentUncertain: (agent) => { agentState(agent).uncertain = true; },
        },
      });
      const wrappedLoader = guardDef(loader, attempt);
      for (const def of tools) {
        const wrapped = guardDef(def, attempt);
        attemptDefObjects.add(wrapped);
        const { owned } = contribute('definition', def.name,
          () => registry.register(wrapped), 'definition_not_included');
        state.registeredCount += 1;
        if (!owned) {
          throw new ExposureError('definition_cleanup_unprovable',
            `registry.register(${def.name}) 缺注销句柄且未证明宿主自动清理，不报告 lazy 成功`);
        }
      }
      attemptDefObjects.add(wrappedLoader);
      {
        const { owned } = contribute('definition', plan.loaderName,
          () => registry.register(wrappedLoader), 'definition_not_included');
        state.registeredCount += 1;
        if (!owned) {
          throw new ExposureError('definition_cleanup_unprovable',
            `registry.register(${plan.loaderName}) 缺注销句柄且未证明宿主自动清理，不报告 lazy 成功`);
        }
      }
      {
        const { owned } = contribute('include', 'tools.include',
          () => ctx.tools.include(registry), 'include_inert');
        if (!owned) {
          throw new ExposureError('include_cleanup_unprovable',
            'ctx.tools.include 缺注销句柄且未证明宿主自动清理，不报告 lazy 成功');
        }
      }

      // 初始化已有 + pending 期间创建的 Agent；初始化期间重入的 created
      // 继续排队，逐轮排空后再标记完成，防竞态遗漏。
      const knownAgents = [...existingAgents];
      for (;;) {
        for (const agent of pendingAgents) {
          if (!knownAgents.includes(agent)) knownAgents.push(agent);
        }
        pendingAgents = [];
        for (const agent of knownAgents) initAgent(agent);
        if (pendingAgents.length === 0) break;
      }

      // 提交前可见性核验：已知 Agent 须见常驻+loader，隐藏工具不得
      // 未经 loader 提前可见；不可查不是成功。
      for (const agent of knownAgents) {
        let visible;
        try {
          visible = new Set(namesOf(ctx.tools.getAll(agent)));
        } catch {
          throw new ExposureError('exposure_visibility_unverified',
            '提交前 Agent 可见集合不可查，不报告 lazy 成功');
        }
        const missing = [...plan.residentNames, plan.loaderName]
          .filter((n) => !visible.has(n));
        const leakedHidden = plan.hiddenNames.filter((n) => visible.has(n));
        if (missing.length > 0 || leakedHidden.length > 0) {
          throw new ExposureError('exposure_visibility_mismatch',
            `提交前可见集合不符（缺失 ${missing.join(', ') || '无'}；`
            + `隐藏提前可见 ${leakedHidden.join(', ') || '无'}）`);
        }
      }

      setupComplete = true;
      state.phase = 'committed';
      return settle('lazy', null, null);
    } catch (err) {
      const reason = err instanceof ExposureError ? err.code : 'lazy_setup_failed';
      log.warn('exposure_lazy_failed', { reason, code: err?.code ?? 'unknown' });
      return fallbackOrFail(reason);
    }
  };

  const dispose = () => {
    if (state.disposed) return snapshot();
    state.disposed = true;
    state.cancelled = true;
    pendingAgents = [];
    const wasPending = state.effective === 'pending';
    state.phase = 'unloading';
    const cleanup = cleanupAttempt();
    applyCleanupResult(cleanup);
    state.phase = 'disposed';
    if (wasPending) {
      settle('failed', null, 'disposed_before_ready');
      state.phase = 'disposed';
    } else if (cleanup.status === 'residual' && !cleanup.toolClean) {
      // 可见残留：明确 failed，不声称已卸载；stale 入口已被守卫阻断，
      // 须隔离宿主正常停止/重启回收。
      state.effective = 'failed';
      state.errorCode = 'cleanup_unverified';
      const snap = snapshot();
      try { evidence?.record('exposure_dispose', snap); } catch { /* 忽略 */ }
      log.error('exposure_dispose_residual', snap);
    } else {
      const snap = snapshot();
      try { evidence?.record('exposure_dispose', snap); } catch { /* 忽略 */ }
      if (cleanup.status === 'complete') log.info('exposure_disposed', snap);
      else log.warn('exposure_disposed', snap);
    }
    return snapshot();
  };

  const handle = {
    requested: plan.requested,
    get effective() { return state.effective; },
    get fallbackReason() { return state.fallbackReason; },
    generation,
    plan,
    ready,
    snapshot,
    agentToolCapability,
    dispose,
  };

  if (plan.requested === 'full') {
    // full 不解析 native 模块，锚点缺失/不可用不影响启动。
    registerFull(null);
    return handle;
  }

  // lazy：先探测宿主公开能力，缺失即 full fallback，不解析 native 模块。
  // agents 服务为可选依赖（不进 inject，旧 full 不因缺 agents 被拒），
  // 在 startLazy 内探测，缺失走同一 fallback 裁决。
  const probeFailure =
    typeof ctx?.tools?.include !== 'function' ? 'tools_include_unavailable'
    : typeof ctx?.tools?.getAll !== 'function' ? 'tools_getall_unavailable'
    : typeof ctx?.tools?.register !== 'function' ? 'tools_register_unavailable'
    : typeof ctx?.on !== 'function' ? 'agent_created_event_unavailable'
    : null;
  if (probeFailure) {
    state.capabilityCheck = 'failed';
    registerFull(probeFailure);
    return handle;
  }

  // 注册前基线先捕获：解析失败回滚核验时区分其他插件同名与本组残留。
  captureBaseline();
  // 单个受控 listener 先于解析注册：pending 期间 created 排队，解析
  // 完成后同一 listener 转入 committed，不做替换、不双份。
  try {
    registerCreatedListener();
  } catch (err) {
    const reason = err instanceof ExposureError ? err.code : 'agent_created_event_unavailable';
    state.capabilityCheck = 'failed';
    fallbackOrFail(reason);
    return handle;
  }

  const diagnostics = {};
  let loaded;
  try {
    if (loadNativeRegistry) {
      state.resolverMode = 'injected';
      loaded = loadNativeRegistry();
      // 注入路径可返回 class 或 {RegistryClass, diagnostics}（正式 resolver 形状）。
      if (loaded && typeof loaded === 'object' && typeof loaded.then !== 'function'
        && 'RegistryClass' in loaded) {
        Object.assign(diagnostics, loaded.diagnostics ?? {});
        loaded = loaded.RegistryClass;
      }
    } else {
      loaded = resolveNativeRegistry({
        anchor: config?.nativeRegistryHostAnchor ?? null,
        entryUrl: config?.nativeRegistryEntryUrl ?? null,
        expectedVersion: config?.nativeRegistryExpectedVersion ?? null,
        diagnostics,
      });
      if (loaded && typeof loaded === 'object' && typeof loaded.then !== 'function') {
        loaded = loaded.RegistryClass;
      }
    }
  } catch (err) {
    state.resolverMode = diagnostics.resolverMode ?? state.resolverMode;
    state.resolutionDetail = diagnostics.resolutionDetail ?? state.resolutionDetail;
    state.packageVersion = diagnostics.packageVersion ?? null;
    state.moduleIdentity = diagnostics.moduleIdentity ?? null;
    state.hostInstanceConsistency = diagnostics.hostInstanceConsistency
      ?? state.hostInstanceConsistency;
    state.capabilityCheck = 'failed';
    fallbackOrFail(err instanceof ExposureError ? err.code : 'native_registry_unresolvable');
    return handle;
  }
  const applyDiagnostics = () => {
    state.resolverMode = diagnostics.resolverMode ?? state.resolverMode;
    state.resolutionDetail = diagnostics.resolutionDetail ?? state.resolutionDetail;
    state.packageVersion = diagnostics.packageVersion ?? state.packageVersion;
    state.moduleIdentity = diagnostics.moduleIdentity ?? state.moduleIdentity;
    state.hostInstanceConsistency = diagnostics.hostInstanceConsistency
      ?? state.hostInstanceConsistency;
  };
  applyDiagnostics();

  if (loaded && typeof loaded.then === 'function') {
    loaded.then(
      (result) => {
        // dispose/reload 后迟到 promise 不再注册、不再修改有效状态。
        if (state.disposed || state.cancelled) return;
        const cls = result && typeof result === 'object' && 'RegistryClass' in result
          ? result.RegistryClass : result;
        applyDiagnostics();
        startLazy(cls);
      },
      (err) => {
        if (state.disposed || state.cancelled) return;
        applyDiagnostics();
        state.capabilityCheck = 'failed';
        fallbackOrFail(err instanceof ExposureError ? err.code : 'native_registry_unresolvable');
      },
    );
    return handle;
  }
  startLazy(loaded);
  return handle;
}

function safeGet(ctx, name) {
  try { return ctx.get(name); } catch { return null; }
}
