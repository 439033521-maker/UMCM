-- S5 F01–F08：版本化增量迁移。不得修改冻结的 001.sql，也不得改写已交付的 002.sql。
-- 本迁移恢复 002 重建 task_sources 时意外移除的完整性约束，并为证据组/成员补齐引用完整性。

-- F04：恢复 task_sources 的外键与取值约束（002 重建时丢失）。
CREATE TABLE IF NOT EXISTS task_sources_v3(
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL CHECK(field_key IN ('title','goal','state','progress','pending')),
  segment TEXT NOT NULL CHECK(segment IN ('whole','confirmed','uncertain','remaining','observedAtMs','needsReview','nextStep','blocking','needsObservation','unconfirmedAction')),
  PRIMARY KEY(task_id,event_id,field_key,segment)
);
INSERT OR IGNORE INTO task_sources_v3(task_id,event_id,field_key,segment)
  SELECT task_id,event_id,field_key,segment FROM task_sources;
DROP TABLE task_sources;
ALTER TABLE task_sources_v3 RENAME TO task_sources;
CREATE INDEX IF NOT EXISTS idx_task_sources_event ON task_sources(event_id);

-- F04：证据组与成员必须属于真实记忆版本、真实事件，且成员不得跨版本引用其他组。
CREATE TABLE IF NOT EXISTS memory_evidence_groups_v3(
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  invalid_ms INTEGER,
  invalid_reason TEXT,
  PRIMARY KEY(memory_id,revision,group_key),
  FOREIGN KEY(memory_id,revision) REFERENCES memory_revisions(memory_id,revision) ON DELETE CASCADE
);
INSERT OR IGNORE INTO memory_evidence_groups_v3(memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason)
  SELECT memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason FROM memory_evidence_groups;
DROP TABLE memory_evidence_groups;
ALTER TABLE memory_evidence_groups_v3 RENAME TO memory_evidence_groups;

CREATE TABLE IF NOT EXISTS memory_evidence_members_v3(
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('direct','support','correction')),
  PRIMARY KEY(memory_id,revision,group_key,event_id),
  FOREIGN KEY(memory_id,revision,group_key) REFERENCES memory_evidence_groups(memory_id,revision,group_key) ON DELETE CASCADE,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
);
INSERT OR IGNORE INTO memory_evidence_members_v3(memory_id,revision,group_key,event_id,role)
  SELECT memory_id,revision,group_key,event_id,role FROM memory_evidence_members;
DROP TABLE memory_evidence_members;
ALTER TABLE memory_evidence_members_v3 RENAME TO memory_evidence_members;
CREATE INDEX IF NOT EXISTS idx_memory_evidence_members_event ON memory_evidence_members(event_id);

-- F05：控制生命周期代次列由迁移器以「已存在则跳过」的方式补齐（见 migrate.ts addColumnIfMissing），
-- 以便同一迁移在升级恢复路径上重复进入时保持幂等，不产生重复列错误。

-- F07：歧义遗忘控制的作用域扩展（保守保护，不扩大至无关来源或无关主题）。
CREATE TABLE IF NOT EXISTS control_scope_expansions(
  control_id TEXT NOT NULL REFERENCES memory_controls(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
  scope_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY(control_id,scope,scope_id)
);
