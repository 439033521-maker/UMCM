-- UMCM M4.2 迁移008（用户明确批准修订版）：多证据归纳身份、维护队列、扫描运行与依赖语义。
-- 约束：001-007 逐字节冻结；本文件只增量新建表/索引/触发器并扩展 memory_version_links。
-- 新表初始空、零回填、不认普通 inferred 为 Observation、不调用模型。
-- 执行器在单事务内执行本文件并同步推进 meta.schema_version 与 min_writer_version。

CREATE TABLE IF NOT EXISTS consolidation_identities(
  id TEXT PRIMARY KEY,
  identity_key TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  topic_key TEXT NOT NULL CHECK(length(topic_key) BETWEEN 1 AND 256),
  facet_key TEXT NOT NULL CHECK(length(facet_key) BETWEEN 1 AND 128),
  entity_id TEXT REFERENCES entities(id) ON DELETE RESTRICT,
  granularity TEXT NOT NULL CHECK(granularity IN ('overview','aspect','detail')),
  current_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  verified_revision INTEGER CHECK(verified_revision IS NULL OR verified_revision>=1),
  verified_fingerprint TEXT,
  state TEXT NOT NULL CHECK(state IN ('active','pending_verification','insufficient_support','invalidated','retired')),
  state_reason TEXT CHECK(state_reason IS NULL OR state_reason IN (
    'submitted','reverified','source_changed','source_revoked','source_erased','evidence_changed',
    'support_insufficient','conflict_detected','entity_changed','entity_merged','entity_removed',
    'control_applied','expired','owner_retired','restored_reverify','legacy_registered','maintenance_verified')),
  state_since_ms INTEGER NOT NULL,
  last_verified_ms INTEGER,
  change_generation INTEGER NOT NULL DEFAULT 1 CHECK(change_generation>=1),
  processed_generation INTEGER NOT NULL DEFAULT 0 CHECK(processed_generation>=0),
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*')),
  CHECK(state<>'active' OR (current_memory_id IS NOT NULL AND verified_revision IS NOT NULL AND verified_fingerprint IS NOT NULL)),
  CHECK(processed_generation<=change_generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_consolidation_identity_live
  ON consolidation_identities(scope,scope_id,topic_key,facet_key,granularity,COALESCE(entity_id,''))
  WHERE state<>'retired';
CREATE UNIQUE INDEX IF NOT EXISTS idx_consolidation_current_memory
  ON consolidation_identities(current_memory_id) WHERE current_memory_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_consolidation_state
  ON consolidation_identities(state,scope,scope_id);
CREATE INDEX IF NOT EXISTS idx_consolidation_entity
  ON consolidation_identities(entity_id) WHERE entity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_consolidation_topic
  ON consolidation_identities(scope,scope_id,topic_key,state);

CREATE TABLE IF NOT EXISTS maintenance_queue(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('verify_consolidation','rescan_scope','resolve_candidate')),
  dedupe_key TEXT NOT NULL CHECK(length(dedupe_key) BETWEEN 1 AND 512),
  scope TEXT CHECK(scope IS NULL OR scope IN ('global','project','conversation')),
  scope_id TEXT,
  identity_id TEXT REFERENCES consolidation_identities(id) ON DELETE CASCADE,
  target_memory_id TEXT,
  target_revision INTEGER CHECK(target_revision IS NULL OR target_revision>=1),
  source_memory_id TEXT,
  source_revision INTEGER CHECK(source_revision IS NULL OR source_revision>=1),
  target_generation INTEGER CHECK(target_generation IS NULL OR target_generation>=1),
  restore_epoch TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','running','retry','awaiting_foreground','done','dead','cancelled')),
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts>0),
  available_ms INTEGER NOT NULL,
  claimed_by TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error TEXT CHECK(last_error IS NULL OR length(last_error)<=256),
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  finished_ms INTEGER,
  CHECK((scope IS NULL)=(scope_id IS NULL)),
  CHECK(scope IS NULL OR scope!='global' OR scope_id='*'),
  CHECK(scope IS NULL OR scope='global' OR scope_id!='*'),
  CHECK((target_memory_id IS NULL)=(target_revision IS NULL)),
  CHECK((source_memory_id IS NULL)=(source_revision IS NULL)),
  CHECK(kind<>'verify_consolidation' OR identity_id IS NOT NULL),
  CHECK((state='running')=(claimed_by IS NOT NULL AND claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK(state NOT IN ('done','dead','cancelled') OR finished_ms IS NOT NULL),
  CHECK(state IN ('done','dead','cancelled') OR finished_ms IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_dedupe
  ON maintenance_queue(dedupe_key) WHERE state IN ('pending','running','retry','awaiting_foreground');
CREATE INDEX IF NOT EXISTS idx_maintenance_due
  ON maintenance_queue(state,available_ms,priority DESC,created_ms);
CREATE INDEX IF NOT EXISTS idx_maintenance_identity
  ON maintenance_queue(identity_id,state);

CREATE TABLE IF NOT EXISTS maintenance_runs(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('rescan_scope','verify_all','legacy_register')),
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  filter_key TEXT NOT NULL DEFAULT '',
  cursor_memory_id TEXT,
  watermark_ms INTEGER NOT NULL DEFAULT 0,
  restore_epoch TEXT,
  scanned INTEGER NOT NULL DEFAULT 0 CHECK(scanned>=0),
  enqueued INTEGER NOT NULL DEFAULT 0 CHECK(enqueued>=0),
  processed INTEGER NOT NULL DEFAULT 0 CHECK(processed>=0),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped>=0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK(failed>=0),
  status TEXT NOT NULL CHECK(status IN ('running','paused','done','interrupted','failed')),
  batch_size INTEGER NOT NULL CHECK(batch_size BETWEEN 1 AND 500),
  started_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*'))
);
CREATE INDEX IF NOT EXISTS idx_maintenance_runs_status
  ON maintenance_runs(status,updated_ms);
CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_runs_active
  ON maintenance_runs(kind,scope,scope_id,filter_key) WHERE status IN ('running','paused');

-- 精确依赖语义扩展：非 derived_from 三列必须 NULL（列 CHECK 引用已有列）；
-- 历史 derived_from 允许 NULL（不默认 verified）；新边完整性由触发器强制。
ALTER TABLE memory_version_links ADD COLUMN dep_role TEXT
  CHECK(link_kind='derived_from' OR dep_role IS NULL)
  CHECK(dep_role IS NULL OR dep_role IN ('support','contradict','context'));
ALTER TABLE memory_version_links ADD COLUMN dep_required INTEGER
  CHECK(link_kind='derived_from' OR dep_required IS NULL)
  CHECK(dep_required IS NULL OR dep_required IN (0,1));
ALTER TABLE memory_version_links ADD COLUMN dep_state TEXT
  CHECK(link_kind='derived_from' OR dep_state IS NULL)
  CHECK(dep_state IS NULL OR dep_state IN ('ok','stale','invalidated'));
CREATE INDEX IF NOT EXISTS idx_mvl_dep_to
  ON memory_version_links(to_memory_id,to_revision,link_kind);
CREATE INDEX IF NOT EXISTS idx_mvl_dep_from
  ON memory_version_links(from_memory_id,from_revision,link_kind);

CREATE TRIGGER IF NOT EXISTS trg_mvl_derived_insert
BEFORE INSERT ON memory_version_links
WHEN NEW.link_kind='derived_from'
  AND (NEW.dep_role IS NULL OR NEW.dep_required IS NULL OR NEW.dep_state IS NULL)
BEGIN
  SELECT RAISE(ABORT,'derived_from dependency fields required');
END;
CREATE TRIGGER IF NOT EXISTS trg_mvl_derived_update
BEFORE UPDATE OF dep_role,dep_required,dep_state,link_kind ON memory_version_links
WHEN NEW.link_kind='derived_from'
  AND (NEW.dep_role IS NULL OR NEW.dep_required IS NULL OR NEW.dep_state IS NULL)
  AND NOT (OLD.link_kind='derived_from' AND OLD.dep_role IS NULL AND OLD.dep_required IS NULL AND OLD.dep_state IS NULL
           AND NEW.dep_role IS NULL AND NEW.dep_required IS NULL AND NEW.dep_state IS NULL)
BEGIN
  SELECT RAISE(ABORT,'derived_from dependency fields required');
END;
