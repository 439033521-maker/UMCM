import { DbAdapter } from './db';

export type OrderableEvent = {
  id: number;
  source_id: string;
  conversation_id: string;
  native_seq: number | null;
  occurred_ms: number | null;
  received_ms: number;
};

/**
 * U08：同一 source+conversation 内，只有全部事件都带唯一 native_seq 时才声明宿主顺序已知。
 * 否则使用确定性 (occurred_ms/received_ms,id) 回退，并明确 orderKnown=false；不声明跨宿主全局因果顺序。
 */
export function orderConversationEvents<T extends OrderableEvent>(rows: T[]): { rows: T[]; orderKnown: boolean } {
  const seqs = rows.map((r) => r.native_seq);
  const nativeKnown = rows.length > 0 && seqs.every((s): s is number => s !== null) && new Set(seqs).size === rows.length;
  const ordered = [...rows].sort((a, b) => {
    if (nativeKnown) return a.native_seq! - b.native_seq! || a.id - b.id;
    const at = a.occurred_ms ?? a.received_ms;
    const bt = b.occurred_ms ?? b.received_ms;
    return at !== bt ? at - bt : a.id - b.id;
  });
  return { rows: ordered, orderKnown: nativeKnown };
}

export function conversationOrder(db: DbAdapter, sourceId: string, conversationId: string): { rows: OrderableEvent[]; orderKnown: boolean } {
  const rows = db.all<OrderableEvent>(
    'SELECT id,source_id,conversation_id,native_seq,occurred_ms,received_ms FROM events WHERE source_id=? AND conversation_id=?',
    sourceId,
    conversationId,
  );
  return orderConversationEvents(rows);
}
