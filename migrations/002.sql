-- S5 U01/U04/U07/U08：只增量扩展，不修改冻结的 001.sql。
CREATE TABLE IF NOT EXISTS migration_issues(
  id TEXT PRIMARY KEY,
  issue_kind TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);

-- U04：每次候选/显式证据提交形成一个共同依赖组；组内任一来源失效，该组整体失效。
CREATE TABLE IF NOT EXISTS memory_evidence_groups(
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  invalid_ms INTEGER,
  invalid_reason TEXT,
  PRIMARY KEY(memory_id,revision,group_key)
);
CREATE TABLE IF NOT EXISTS memory_evidence_members(
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY(memory_id,revision,group_key,event_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_members_event ON memory_evidence_members(event_id);

-- U04：任务证据细化到字段段，局部更新不得删除未改字段段的来源。
CREATE TABLE IF NOT EXISTS task_sources_v2(
  task_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  field_key TEXT NOT NULL,
  segment TEXT NOT NULL,
  PRIMARY KEY(task_id,event_id,field_key,segment)
);
INSERT OR IGNORE INTO task_sources_v2(task_id,event_id,field_key,segment)
  SELECT task_id,event_id,field_key,'whole' FROM task_sources;
DROP TABLE task_sources;
ALTER TABLE task_sources_v2 RENAME TO task_sources;
CREATE INDEX IF NOT EXISTS idx_task_sources_event ON task_sources(event_id);

-- U07：旧回执正文不得继续作为可重放业务内容；迁移层在 TypeScript 中按动作白名单压缩。
