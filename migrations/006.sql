-- S5-M2.1 迁移006：把施工期落在 005.sql 的增量独立成最小迁移（召回账本两列 + 三个支撑索引）。
-- 背景：005.sql 已在上一正式 M2.1 发行包中冻结（SHA-256 ac0989c9…9237），不得再改；
--       已处于 schema005 的数据库会跳过 005 迁移，因此这些字段与索引必须由本迁移补齐。
-- 约束：
--   * 001.sql–005.sql 全部冻结，本文件只做增量：不新建表、不改既有列语义、不触碰用户真实数据库。
--   * 范围仅限：recall_plans.returned_ms、recall_plans.tool_call_ref 与三个索引。
--   * 可重复检查：索引一律 IF NOT EXISTS；ADD COLUMN 由迁移执行器按 PRAGMA table_info 预检，
--     列已存在（改版 005 数据库）时跳过该语句，不产生 duplicate column 错误。
--   * 版本兼容：执行器在同一个事务内把 meta.schema_version 推进到 006，并按规则更新 min_writer_version。

-- L02：工具实际返回时间（status 首次变为 returned 时写入，重试幂等，不覆盖首次值）
ALTER TABLE recall_plans ADD COLUMN returned_ms INTEGER;

-- L02/L03：宿主侧工具调用关联标识，用于识别自身召回回执
ALTER TABLE recall_plans ADD COLUMN tool_call_ref TEXT;

-- G01：历史查询有界化所需的支撑索引。
-- 作用域过滤 + 稳定排序（created_ms 升序）直接走索引；版本区间选择走 (memory_id, revision, recorded_ms)。
CREATE INDEX IF NOT EXISTS idx_mvs_memory_revision ON memory_version_states(memory_id, revision, recorded_ms);
CREATE INDEX IF NOT EXISTS idx_memories_asof ON memories(scope, scope_id, created_ms);

-- L02/L03：按宿主工具调用标识定位召回计划（仅索引非空值）。
CREATE INDEX IF NOT EXISTS idx_recall_plans_tool_call ON recall_plans(tool_call_ref) WHERE tool_call_ref IS NOT NULL;
