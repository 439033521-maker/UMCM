-- S5 H01–H05：闭环修复增量迁移。不得修改冻结的 001.sql，也不得改写已交付的 002.sql / 003.sql。

-- H01：控制生命周期审计与版本关联（控制身份、状态转换、代次与时间）。
-- 只追加，不删除；恢复与合并按 id 幂等并集。
CREATE TABLE IF NOT EXISTS control_lifecycle_events(
  id TEXT PRIMARY KEY,
  control_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_kind TEXT NOT NULL CHECK(event_kind IN (
    'created','released','imported','merged','quarantined','scope_resolved','repaired','isolated')),
  generation INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_control_lifecycle_control ON control_lifecycle_events(control_id, seq);

-- H01：控制与原始证据之间的关系（控制命中的来源事件），用于恢复完整性核对与审计。
CREATE TABLE IF NOT EXISTS control_evidence_links(
  control_id TEXT NOT NULL REFERENCES memory_controls(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  link_kind TEXT NOT NULL CHECK(link_kind IN ('target_source','text_selector')),
  created_ms INTEGER NOT NULL,
  PRIMARY KEY(control_id, event_id, link_kind)
);
CREATE INDEX IF NOT EXISTS idx_control_evidence_event ON control_evidence_links(event_id);

-- H03：显式历史查阅授权凭证。授权只能由可信入口签发；客户端参数不构成授权。
CREATE TABLE IF NOT EXISTS explicit_read_grants(
  id TEXT PRIMARY KEY,
  caller_principal TEXT NOT NULL CHECK(caller_principal IN ('adapter','trusted_host')),
  caller_source_id TEXT NOT NULL,
  target_source_id TEXT,
  target_conversation_id TEXT,
  target_event_id INTEGER,
  operations_json TEXT NOT NULL,
  issued_by TEXT NOT NULL CHECK(issued_by IN ('owner','trusted_host')),
  issued_ms INTEGER NOT NULL,
  expires_ms INTEGER,
  revoked_ms INTEGER,
  control_generation INTEGER NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_explicit_read_grants_caller
  ON explicit_read_grants(caller_source_id, caller_principal);

-- H02：时间有效性边界索引（未来生效与到期），使「下一次状态转换时间」可索引求解，
-- 不需要全量扫描历史记录。
CREATE INDEX IF NOT EXISTS idx_memories_valid_from
  ON memories(valid_from_ms) WHERE status='active' AND auto_recall=1;
CREATE INDEX IF NOT EXISTS idx_memories_valid_to
  ON memories(valid_to_ms) WHERE status='active' AND auto_recall=1;
