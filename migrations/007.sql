-- S5-M3.2 迁移007：通用实体身份、别名注册、来源有效性、冲突待确认与必要索引。
-- 用户正式授权范围仅限：实体身份 / 别名 / 来源有效性 / 冲突待确认 / 必要索引 / 迁移回填恢复。
-- 约束：
--   * 001.sql–006.sql 全部逐字节冻结，本文件只做增量新建表与索引，不改既有表语义。
--   * 不修改用户真实数据库正文：本迁移只建空表，回填由显式 API 分批触发（默认不激活）。
--   * 同 alias_norm 在不同作用域、甚至同作用域指向不同实体均允许（Go 三义），
--     禁止全局唯一；唯一索引只防同一目标重复登记。
--   * 全部 IF NOT EXISTS：中断回滚后重跑、或表已存在而 schema 仍为 006 时可重复检查。
--   * 版本兼容：执行器在同一事务内把 meta.schema_version 推进到 007 并更新 min_writer_version。

-- ============================================================================
-- 实体身份：稳定 id 为身份，entity_key 只是调用方/派生键（同名不同实体可同 key）。
-- ============================================================================
CREATE TABLE IF NOT EXISTS entities(
  id TEXT PRIMARY KEY,
  entity_key TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  canonical_norm TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'unknown'
    CHECK(entity_type IN ('person','project','organization','place','product','technology','concept','other','unknown')),
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('active','pending','rejected','revoked')),
  -- 来源五类资格：用户声明 / 已确认候选 / 可靠事实确定提取 / 推测候选 / 内置辅助
  source_kind TEXT NOT NULL
    CHECK(source_kind IN ('user_declared','confirmed_candidate','reliable_fact','speculative_candidate','builtin_aux')),
  source_ref TEXT,
  source_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  source_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  certainty TEXT NOT NULL DEFAULT 'candidate'
    CHECK(certainty IN ('confirmed','probable','candidate','unknown')),
  created_via TEXT NOT NULL DEFAULT 'user'
    CHECK(created_via IN ('user','candidate_confirm','extraction','backfill','builtin','migration')),
  valid_from_ms INTEGER,
  valid_to_ms INTEGER,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  decided_ms INTEGER,
  decided_by TEXT,
  revoked_ms INTEGER,
  revoke_reason TEXT,
  merged_into_id TEXT REFERENCES entities(id) ON DELETE SET NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*')),
  CHECK(valid_from_ms IS NULL OR valid_to_ms IS NULL OR valid_from_ms < valid_to_ms),
  CHECK((status='revoked') = (revoked_ms IS NOT NULL)),
  CHECK(merged_into_id IS NULL OR merged_into_id <> id)
);
CREATE INDEX IF NOT EXISTS idx_entities_scope_status ON entities(scope, scope_id, status);
CREATE INDEX IF NOT EXISTS idx_entities_canonical_norm ON entities(canonical_norm, status);
CREATE INDEX IF NOT EXISTS idx_entities_key ON entities(entity_key);
CREATE INDEX IF NOT EXISTS idx_entities_status_created ON entities(status, created_ms);
CREATE INDEX IF NOT EXISTS idx_entities_source_event ON entities(source_event_id) WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entities_source_memory ON entities(source_memory_id) WHERE source_memory_id IS NOT NULL;

-- ============================================================================
-- 别名注册：原始名 + 规范名 + 目标实体 + 作用域 + 来源证据引用 + 确定性 + 状态
-- + 创建 + 有效区间 + 撤销。别名作用域可窄于实体作用域。
-- ============================================================================
CREATE TABLE IF NOT EXISTS entity_aliases(
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias_text TEXT NOT NULL,
  alias_norm TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('active','pending','rejected','revoked')),
  certainty TEXT NOT NULL DEFAULT 'candidate'
    CHECK(certainty IN ('confirmed','probable','candidate','unknown')),
  source_kind TEXT NOT NULL
    CHECK(source_kind IN ('user_declared','confirmed_candidate','reliable_fact','speculative_candidate','builtin_aux')),
  source_ref TEXT,
  source_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  source_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  valid_from_ms INTEGER,
  valid_to_ms INTEGER,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  decided_ms INTEGER,
  decided_by TEXT,
  revoked_ms INTEGER,
  revoke_reason TEXT,
  supersedes_alias_id TEXT REFERENCES entity_aliases(id) ON DELETE SET NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*')),
  CHECK(valid_from_ms IS NULL OR valid_to_ms IS NULL OR valid_from_ms < valid_to_ms),
  CHECK((status='revoked') = (revoked_ms IS NOT NULL))
);
-- 只防同一目标在同一作用域重复登记同一规范名；不同实体/不同作用域同名一律允许。
CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_alias_dedupe
  ON entity_aliases(entity_id, alias_norm, scope, scope_id)
  WHERE status IN ('active','pending');
CREATE INDEX IF NOT EXISTS idx_entity_alias_norm ON entity_aliases(alias_norm, status, scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_entity_alias_entity ON entity_aliases(entity_id, status);
CREATE INDEX IF NOT EXISTS idx_entity_alias_pending ON entity_aliases(status, created_ms);
CREATE INDEX IF NOT EXISTS idx_entity_alias_source_event ON entity_aliases(source_event_id) WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_alias_source_memory ON entity_aliases(source_memory_id) WHERE source_memory_id IS NOT NULL;

-- ============================================================================
-- 冲突 / 待确认表达：同名多实体、来源撤销、矛盾声明只表达与诊断，
-- 不自动合并、不自动选一；conflict_key 确定性编码，重复登记只更新 last_seen。
-- ============================================================================
CREATE TABLE IF NOT EXISTS entity_conflicts(
  id TEXT PRIMARY KEY,
  conflict_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL
    CHECK(kind IN ('same_alias_multiple_entities','same_name_multiple_entities','source_revoked','contradictory_declaration')),
  alias_norm TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  entity_ids_json TEXT NOT NULL DEFAULT '[]',
  alias_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  resolved_ms INTEGER,
  resolved_by TEXT,
  resolution TEXT,
  note TEXT,
  CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*'))
);
CREATE INDEX IF NOT EXISTS idx_entity_conflict_status ON entity_conflicts(status, scope, scope_id, alias_norm);
CREATE INDEX IF NOT EXISTS idx_entity_conflict_alias ON entity_conflicts(alias_norm, status);

-- ============================================================================
-- 生命周期审计：新建/确认/拒绝/纠正/撤销/改名/来源撤销/冲突/回填/归并留痕。
-- 撤销不删记忆、不改原始事件；失效别名不参与当前检索，历史仍可查。
-- ============================================================================
CREATE TABLE IF NOT EXISTS entity_lifecycle_events(
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias_id TEXT REFERENCES entity_aliases(id) ON DELETE SET NULL,
  event_kind TEXT NOT NULL
    CHECK(event_kind IN ('created','confirmed','rejected','corrected','revoked','renamed',
      'alias_added','alias_confirmed','alias_rejected','alias_revoked','source_revoked',
      'conflict_opened','conflict_resolved','backfilled','merged')),
  actor TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_entity_lifecycle_entity ON entity_lifecycle_events(entity_id, at_ms);
CREATE INDEX IF NOT EXISTS idx_entity_lifecycle_alias ON entity_lifecycle_events(alias_id, at_ms) WHERE alias_id IS NOT NULL;

-- ============================================================================
-- 回填运行状态：游标 + 计数，支持分批、 中断续跑与重试幂等。
-- ============================================================================
CREATE TABLE IF NOT EXISTS entity_backfill_runs(
  id TEXT PRIMARY KEY,
  cursor_memory_id TEXT,
  scanned INTEGER NOT NULL DEFAULT 0 CHECK(scanned >= 0),
  created_entities INTEGER NOT NULL DEFAULT 0 CHECK(created_entities >= 0),
  created_aliases INTEGER NOT NULL DEFAULT 0 CHECK(created_aliases >= 0),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped >= 0),
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','interrupted')),
  batch_size INTEGER NOT NULL CHECK(batch_size > 0),
  started_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_entity_backfill_status ON entity_backfill_runs(status, updated_ms);
