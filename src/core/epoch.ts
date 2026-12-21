/**
 * A04：依赖数据库局部 eventId 的写入必须在执行时核对恢复代次。
 *
 * 客户端在「检查」与「实际请求」之间可能发生恢复切换：此时旧代次下解析出的 eventId
 * 可能指向当前数据库中的另一条事件。Core 是实际持久化状态的权威，因此在执行相关
 * 操作时核对请求携带的代次条件，不一致或缺失一律拒绝，并给出可恢复的错误语义。
 */

import { UmcmError } from '../contracts/errors';
import type { Store } from './store';

export function assertEvidenceEpoch(
  store: Store,
  restoreEpoch: string | undefined,
  evidenceRefs: readonly { eventId: number }[] | undefined,
  opts: { trusted?: boolean } = {},
): void {
  const refs = evidenceRefs ?? [];
  if (refs.length === 0) return; // 不依赖局部 eventId 的请求不增加冗余检查
  // 所有者 CLI 与数据库同进程、eventId 解析自当前数据库，不存在跨代次映射
  if (opts.trusted === true) return;
  const current = store.restoreEpoch();
  if (restoreEpoch !== current) {
    throw new UmcmError(
      'EPOCH_MISMATCH',
      restoreEpoch === undefined
        ? '带事件证据的写入必须提供 restoreEpoch（当前数据库历史代次已变化或客户端未声明代次）；请重新对账后重试。'
        : `请求携带的恢复代次 ${restoreEpoch} 与当前有效代次 ${current} 不一致；旧代次下解析的 eventId 不可信，请重新对账后重试。`,
    );
  }
}
