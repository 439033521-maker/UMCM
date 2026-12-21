-- S5-M2.1 迁移005：版本级双时间、时间不确定性、版本关系、冲突身份、来源血缘与召回账本。
-- 约束：
--   * 001.sql 冻结，002.sql / 003.sql / 004.sql 逐字节不变；本文件只做增量。
--   * 不修改用户真实数据库；本迁移在施工工作树与测试数据库实施。
--   * 不把事实版本、冲突与来源关系继续编码进 JSON 或文本字段。
--   * 回填只写入可由既有数据证明的关系；不可证明的一律标记为未知，不生成替代关系。

-- ============================================================================
-- D02 版本级双时间持久化（权威版本数据）
-- ============================================================================
-- memory_revisions 继续保存「版本正文 + 记录时间」；本表保存每个事实版本的完整时间语义。
-- 权威性：版本级事实区间与记录时间以本表为唯一权威来源；
--         memories.valid_from_ms / valid_to_ms 只是「当前认识」的投影，由写入事务同步生成，
--         重启与恢复时按 memory_version_states 重新校验（见 src/core/version-state.ts）。
-- 事实时间（fact_*）与记录时间（recorded_ms / recognized_until_ms）严格分离：
--   fact_from_ms / fact_to_ms        事实实际在何时成立（半开区间 [from, to)）
--   recorded_ms                      系统首次记录该版本的时间
--   recognized_until_ms              系统停止认可该版本为当前认识的时间（NULL = 仍为当前认识）
CREATE TABLE IF NOT EXISTS memory_version_states(
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  -- 事实时间
  fact_from_ms INTEGER,
  fact_from_certainty TEXT NOT NULL DEFAULT 'unknown'
    CHECK(fact_from_certainty IN ('exact','coarse','open_evidence','unknown','inferred')),
  fact_to_ms INTEGER,
  fact_to_certainty TEXT NOT NULL DEFAULT 'unknown'
    CHECK(fact_to_certainty IN ('exact','coarse','open_evidence','unknown','inferred')),
  -- 时间来源与精度说明（例如 'user_explicit' / 'evidence_occurred' / 'backfill_from_current_row'）
  time_source TEXT NOT NULL DEFAULT 'unknown',
  time_precision TEXT,
  -- 事实状态
  fact_status TEXT NOT NULL
    CHECK(fact_status IN ('asserted','historical','superseded','retracted','erroneous','pending_confirmation')),
  -- 记录时间
  recorded_ms INTEGER NOT NULL,
  recognized_until_ms INTEGER,
  -- 版本变化类型
  change_kind TEXT NOT NULL
    CHECK(change_kind IN ('initial','revise','fact_change','user_correction','expire','historical_insert',
                          'conflict_resolution','restore','backfill')),
  -- 相关证据（可选单点指针；完整证据仍在 memory_sources / memory_evidence_members）
  evidence_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  note TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY(memory_id, revision),
  FOREIGN KEY(memory_id, revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE,
  -- 已知边界必须自洽：from < to；未知边界不得携带数值
  CHECK(fact_from_ms IS NULL OR fact_from_certainty <> 'unknown'),
  CHECK(fact_to_ms IS NULL OR fact_to_certainty <> 'unknown'),
  CHECK(fact_from_ms IS NULL OR fact_to_ms IS NULL OR fact_from_ms < fact_to_ms),
  CHECK(recognized_until_ms IS NULL OR recognized_until_ms >= recorded_ms)
);
CREATE INDEX IF NOT EXISTS idx_mvs_fact ON memory_version_states(fact_from_ms, fact_to_ms);
CREATE INDEX IF NOT EXISTS idx_mvs_recorded ON memory_version_states(recorded_ms, memory_id, revision);
CREATE INDEX IF NOT EXISTS idx_mvs_recognized ON memory_version_states(memory_id, recognized_until_ms);
CREATE INDEX IF NOT EXISTS idx_mvs_status ON memory_version_states(fact_status, memory_id);

-- G01：历史查询有界化所需的支撑索引。
-- 作用域过滤 + 稳定排序（created_ms 升序）直接走索引；版本区间选择走 (memory_id, revision, recorded_ms)。
CREATE INDEX IF NOT EXISTS idx_mvs_memory_revision ON memory_version_states(memory_id, revision, recorded_ms);
CREATE INDEX IF NOT EXISTS idx_memories_asof ON memories(scope, scope_id, created_ms);

-- ============================================================================
-- D04 版本关系（引用完整性约束）
-- ============================================================================
CREATE TABLE IF NOT EXISTS memory_version_links(
  from_memory_id TEXT NOT NULL,
  from_revision INTEGER NOT NULL,
  to_memory_id TEXT NOT NULL,
  to_revision INTEGER NOT NULL,
  link_kind TEXT NOT NULL CHECK(link_kind IN (
    'revises',              -- 同记忆的下一个版本（可由 revision 递增证明）
    'fact_change',          -- 事实内容变化
    'user_correction',      -- 真人纠正
    'supersedes',           -- 明确取代另一版本
    'earlier_history',      -- 更早的历史事实
    'explicit_invalidation',-- 显式作废
    'evidence_supported_change',
    'derived_from',         -- 派生（来源血缘）
    'duplicate_of',         -- 重复身份
    'conflict_with'         -- 冲突对
  )),
  certainty TEXT NOT NULL DEFAULT 'confirmed' CHECK(certainty IN ('confirmed','probable','unknown')),
  evidence_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_ms INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY(from_memory_id, from_revision, to_memory_id, to_revision, link_kind),
  FOREIGN KEY(from_memory_id, from_revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE,
  FOREIGN KEY(to_memory_id, to_revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE,
  CHECK(NOT (from_memory_id = to_memory_id AND from_revision = to_revision))
);
CREATE INDEX IF NOT EXISTS idx_mvl_to ON memory_version_links(to_memory_id, to_revision);
CREATE INDEX IF NOT EXISTS idx_mvl_kind ON memory_version_links(link_kind, created_ms);

-- ============================================================================
-- D05 冲突身份与完整处理记录
-- ============================================================================
-- conflict_key 为对称规范化身份：两端版本身份按字典序排序后编码，
-- 因此「A 与 B 冲突」与「B 与 A 冲突」得到同一个键，重复登记只更新 last_seen_ms。
CREATE TABLE IF NOT EXISTS memory_conflicts(
  conflict_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  left_memory_id TEXT NOT NULL,
  left_revision INTEGER NOT NULL,
  right_memory_id TEXT NOT NULL,
  right_revision INTEGER NOT NULL,
  conflict_kind TEXT NOT NULL CHECK(conflict_kind IN (
    'contradictory_fact','competing_value','scope_overlap','evidence_disagreement','stale_versus_new')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed','superseded')),
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  evidence_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  -- 完整处理记录（仅在 status 离开 open 时填写）
  resolution_kind TEXT CHECK(resolution_kind IN (
    'kept_left','kept_right','new_version','both_historical','dismissed_unproven','superseded_by_time')),
  resolution_memory_id TEXT,
  resolution_revision INTEGER,
  resolved_ms INTEGER,
  resolved_by TEXT,
  note TEXT,
  CHECK((status = 'open') = (resolution_kind IS NULL)),
  FOREIGN KEY(left_memory_id, left_revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE,
  FOREIGN KEY(right_memory_id, right_revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE,
  CHECK(NOT (left_memory_id = right_memory_id AND left_revision = right_revision))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conflict_pair
  ON memory_conflicts(left_memory_id, left_revision, right_memory_id, right_revision);
CREATE INDEX IF NOT EXISTS idx_conflict_status ON memory_conflicts(status, scope, scope_id, subject_key);
CREATE INDEX IF NOT EXISTS idx_conflict_seen ON memory_conflicts(last_seen_ms);

-- ============================================================================
-- L01–L03 轻量来源血缘（对齐 W3C PROV 的 Entity / Activity / Agent 语义，不引入 RDF）
-- ============================================================================
CREATE TABLE IF NOT EXISTS provenance_edges(
  edge_id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_kind TEXT NOT NULL CHECK(from_kind IN (
    'event','memory_version','recall_plan','tool_return','assistant_turn','host_summary','derived_content','agent')),
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL CHECK(to_kind IN (
    'event','memory_version','recall_plan','tool_return','assistant_turn','host_summary','derived_content','agent')),
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN (
    'wasGeneratedBy',     -- 实体由活动生成
    'used',               -- 活动使用了实体
    'wasDerivedFrom',     -- 派生关系
    'wasQuotedFrom',      -- 引用关系
    'wasRevisionOf',      -- 修订关系
    'wasAttributedTo',    -- 归属到 Agent
    'wasInvalidatedBy',   -- 作废关系
    'recalledInto'        -- 召回内容进入某次请求/轮次
  )),
  certainty TEXT NOT NULL DEFAULT 'confirmed' CHECK(certainty IN ('confirmed','probable','unknown')),
  plan_id TEXT,
  event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  created_ms INTEGER NOT NULL,
  note TEXT,
  UNIQUE(from_kind, from_id, to_kind, to_id, relation),
  CHECK(NOT (from_kind = to_kind AND from_id = to_id))
);
CREATE INDEX IF NOT EXISTS idx_prov_from ON provenance_edges(from_kind, from_id, relation);
CREATE INDEX IF NOT EXISTS idx_prov_to ON provenance_edges(to_kind, to_id, relation);
CREATE INDEX IF NOT EXISTS idx_prov_plan ON provenance_edges(plan_id) WHERE plan_id IS NOT NULL;

-- ============================================================================
-- V01–V04 召回账本与可见性状态
-- ============================================================================
-- 账本只记录身份、版本、指纹与状态；不保存注入正文。
CREATE TABLE IF NOT EXISTS recall_plans(
  plan_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  turn_key TEXT NOT NULL,
  request_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('tool','dynamic')),
  block_sha256 TEXT NOT NULL,
  memory_revision INTEGER NOT NULL,
  budget INTEGER NOT NULL,
  estimated_tokens INTEGER NOT NULL,
  token_estimate TEXT NOT NULL CHECK(token_estimate IN ('estimated','host')),
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK(status IN ('planned','returned','applied','skipped','unverified','expired','withdrawn')),
  -- 宿主可见性：未知是独立状态，不得默认视为可见或不可见
  visibility_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK(visibility_state IN ('unknown','visible','not_visible','host_compacted','host_restarted')),
  visibility_source TEXT,
  visibility_evidence TEXT,
  visibility_checked_ms INTEGER,
  host_message_ref TEXT,
  -- L02：工具实际返回时间（status 首次变为 returned 时写入，重试幂等，不覆盖首次值）
  returned_ms INTEGER,
  -- L02/L03：宿主侧工具调用关联标识，用于识别自身召回回执
  tool_call_ref TEXT,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER,
  note TEXT,
  UNIQUE(source_id, conversation_id, request_key, mode)
);
CREATE INDEX IF NOT EXISTS idx_recall_plans_conv ON recall_plans(source_id, conversation_id, created_ms);
CREATE INDEX IF NOT EXISTS idx_recall_plans_turn ON recall_plans(source_id, conversation_id, turn_key);
CREATE INDEX IF NOT EXISTS idx_recall_plans_status ON recall_plans(status, visibility_state, created_ms);
CREATE INDEX IF NOT EXISTS idx_recall_plans_tool_call ON recall_plans(tool_call_ref) WHERE tool_call_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS recall_plan_items(
  plan_id TEXT NOT NULL REFERENCES recall_plans(plan_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  -- 实际返回版本的正文指纹（用于识别「已更新记忆」与防回流）
  content_sha256 TEXT NOT NULL,
  -- 实际注入块指纹（用于识别自身召回块）
  block_sha256 TEXT NOT NULL,
  char_len INTEGER NOT NULL CHECK(char_len >= 0),
  estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens >= 0),
  item_status TEXT NOT NULL DEFAULT 'selected'
    CHECK(item_status IN ('selected','omitted_duplicate','omitted_budget','omitted_stale','withdrawn','replaced')),
  created_ms INTEGER NOT NULL,
  PRIMARY KEY(plan_id, seq),
  FOREIGN KEY(memory_id, revision) REFERENCES memory_revisions(memory_id, revision) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_recall_items_memory ON recall_plan_items(memory_id, revision);
CREATE INDEX IF NOT EXISTS idx_recall_items_block ON recall_plan_items(block_sha256);
CREATE INDEX IF NOT EXISTS idx_recall_items_content ON recall_plan_items(content_sha256);

-- ============================================================================
-- E01–E03 统一证据治理：事件来源分类与证据身份权威表
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_source_class(
  event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL CHECK(origin_kind IN (
    'user_message','assistant_reply','tool_call','tool_return','host_synthetic',
    'umcm_recall_block','umcm_tool_return','host_summary','derived','unknown')),
  -- 是否允许进入自动提取（自身召回块、宿主摘要、UMCM 工具回执一律不允许）
  extract_eligible INTEGER NOT NULL DEFAULT 0 CHECK(extract_eligible IN (0,1)),
  -- 与 UMCM 召回内容是否独立：1 独立；0 已知派生自召回；certainty 标记是否经过验证
  independent_of_recall INTEGER NOT NULL DEFAULT 1 CHECK(independent_of_recall IN (0,1)),
  certainty TEXT NOT NULL DEFAULT 'unknown' CHECK(certainty IN ('verified','unknown')),
  classifier TEXT NOT NULL,
  basis_json TEXT NOT NULL DEFAULT '{}',
  classified_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_source_class_kind ON event_source_class(origin_kind, extract_eligible);

CREATE TABLE IF NOT EXISTS evidence_identity_map(
  event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  content_key TEXT,
  canonical_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  duplicate_of INTEGER REFERENCES events(id) ON DELETE SET NULL,
  independent INTEGER NOT NULL DEFAULT 1 CHECK(independent IN (0,1)),
  basis TEXT NOT NULL DEFAULT 'event_identity',
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_identity_key ON evidence_identity_map(identity_key);
CREATE INDEX IF NOT EXISTS idx_evidence_identity_content ON evidence_identity_map(content_key) WHERE content_key IS NOT NULL;
