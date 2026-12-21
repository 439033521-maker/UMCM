PRAGMA foreign_keys=ON;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sources(
 id TEXT PRIMARY KEY, host TEXT NOT NULL, profile TEXT NOT NULL,
 version TEXT, created_ms INTEGER NOT NULL, capabilities_json TEXT NOT NULL DEFAULT '{}');
CREATE TABLE projects(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
 status TEXT NOT NULL CHECK(status IN ('active','archived')), updated_ms INTEGER NOT NULL);
CREATE TABLE conversations(
 source_id TEXT NOT NULL REFERENCES sources(id), native_id TEXT NOT NULL,
 project_id TEXT REFERENCES projects(id), title TEXT, last_event_ms INTEGER,
 checkpoint TEXT, coverage TEXT NOT NULL DEFAULT 'unknown'
 CHECK(coverage IN ('complete_range','partial','unknown')),
 PRIMARY KEY(source_id,native_id));
CREATE TABLE events(
 id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
 event_key TEXT NOT NULL, native_seq INTEGER, turn_key TEXT, occurred_ms INTEGER,
 supersedes_key TEXT, is_current INTEGER NOT NULL DEFAULT 1 CHECK(is_current IN (0,1)),
 received_ms INTEGER NOT NULL, kind TEXT NOT NULL, native_type TEXT NOT NULL,
 actor TEXT NOT NULL CHECK(actor IN ('human','assistant','tool','host_synthetic','unknown')),
 phase TEXT NOT NULL CHECK(phase IN ('visible','internal','staging')),
 raw_encoding TEXT NOT NULL CHECK(raw_encoding IN ('source_bytes','canonical_json')),
 raw_sha256 TEXT NOT NULL, raw_len INTEGER NOT NULL CHECK(raw_len>=0),
 text TEXT, index_partial INTEGER NOT NULL DEFAULT 0 CHECK(index_partial IN (0,1)),
 auto_eligible INTEGER NOT NULL DEFAULT 1 CHECK(auto_eligible IN (0,1)),
 extract_status TEXT NOT NULL DEFAULT 'none' CHECK(extract_status IN ('none','pending','running','done','blocked','failed','skipped')),
 extract_attempts INTEGER NOT NULL DEFAULT 0 CHECK(extract_attempts>=0),
 extract_available_ms INTEGER NOT NULL DEFAULT 0, extract_error TEXT,
 extract_run_id TEXT REFERENCES extraction_runs(id) ON DELETE RESTRICT,
 CHECK((extract_status='running')=(extract_run_id IS NOT NULL)),
 UNIQUE(source_id,conversation_id,event_key),
 FOREIGN KEY(source_id,conversation_id) REFERENCES conversations(source_id,native_id));
CREATE TABLE event_payloads(
 event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
 codec TEXT NOT NULL CHECK(codec IN ('raw','gzip')), raw BLOB NOT NULL);
CREATE TABLE event_conflicts(
 id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
 raw_encoding TEXT NOT NULL CHECK(raw_encoding IN ('source_bytes','canonical_json')),
 raw_sha256 TEXT NOT NULL, raw_len INTEGER NOT NULL CHECK(raw_len>=0),
 codec TEXT NOT NULL CHECK(codec IN ('raw','gzip')), raw BLOB NOT NULL,
 received_ms INTEGER NOT NULL, resolved_ms INTEGER,
 UNIQUE(event_id,raw_sha256,raw_encoding));
CREATE INDEX events_extract_due ON events(extract_status,extract_available_ms,id);
CREATE INDEX events_conv ON events(source_id,conversation_id,native_seq,id);
CREATE INDEX events_turn ON events(source_id,conversation_id,turn_key,id);
CREATE INDEX events_time ON events(occurred_ms,id);
CREATE INDEX events_supersedes ON events(source_id,conversation_id,supersedes_key) WHERE supersedes_key IS NOT NULL;
CREATE TABLE erased_event_keys(
 source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, event_key TEXT NOT NULL,
 erased_ms INTEGER NOT NULL, PRIMARY KEY(source_id,conversation_id,event_key));
CREATE TABLE blobs(
 sha256 TEXT PRIMARY KEY, byte_len INTEGER NOT NULL CHECK(byte_len>=0), mime TEXT,
 created_ms INTEGER NOT NULL);
CREATE TABLE event_attachments(
 event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, native_id TEXT NOT NULL,
 declared_sha256 TEXT, blob_hash TEXT REFERENCES blobs(sha256), mime TEXT, byte_len INTEGER,
 status TEXT NOT NULL CHECK(status IN ('missing','present','corrupt','pruned')),
 PRIMARY KEY(event_id,native_id), CHECK(status!='present' OR blob_hash IS NOT NULL));
CREATE INDEX attachment_blob ON event_attachments(blob_hash);
CREATE TABLE memories(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation')),
 scope_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','constraint','experience')),
 subject_key TEXT NOT NULL, text TEXT NOT NULL, keywords_json TEXT NOT NULL DEFAULT '[]',
 status TEXT NOT NULL CHECK(status IN ('active','superseded','expired','review')),
 evidence TEXT NOT NULL CHECK(evidence IN ('explicit','supported','tentative')),
 revision INTEGER NOT NULL CHECK(revision>=1), pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
 auto_recall INTEGER NOT NULL DEFAULT 1 CHECK(auto_recall IN (0,1)),
 authority TEXT NOT NULL DEFAULT 'inferred' CHECK(authority IN ('user_confirmed','inferred')),
 source_required INTEGER NOT NULL DEFAULT 1 CHECK(source_required IN (0,1)),
 valid_from_ms INTEGER, valid_to_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
 basis_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
 CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*')));
CREATE UNIQUE INDEX memory_active_key ON memories(scope,scope_id,subject_key) WHERE status='active';
CREATE INDEX memory_scope ON memories(scope,scope_id,status,updated_ms);
CREATE TABLE memory_revisions(
 memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
 text TEXT NOT NULL, reason TEXT NOT NULL, created_ms INTEGER NOT NULL,
 PRIMARY KEY(memory_id,revision));
CREATE TABLE memory_sources(
 memory_id TEXT NOT NULL, revision INTEGER NOT NULL,
 event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
 role TEXT NOT NULL CHECK(role IN ('direct','support','correction')),
 PRIMARY KEY(memory_id,revision,event_id),
 FOREIGN KEY(memory_id,revision) REFERENCES memory_revisions(memory_id,revision) ON DELETE CASCADE);
CREATE INDEX memory_source_event ON memory_sources(event_id);
CREATE TABLE memory_controls(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL,
 subject_key TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
 cutoff_event_id INTEGER NOT NULL, cutoff_occurred_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('blocked','released')),
 CHECK(scope IN ('global','project','conversation')),
 CHECK((scope='global' AND scope_id='*') OR (scope!='global' AND scope_id!='*')));
CREATE INDEX controls_scope ON memory_controls(scope,scope_id,state);
CREATE TABLE extraction_runs(
 id TEXT PRIMARY KEY, source_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('running','done','retry','blocked','failed','cancelled')),
 event_ids_json TEXT NOT NULL, trigger_kind TEXT NOT NULL, scope_revision INTEGER NOT NULL,
 started_ms INTEGER NOT NULL, finished_ms INTEGER, last_error TEXT,
 FOREIGN KEY(source_id,conversation_id) REFERENCES conversations(source_id,native_id) ON DELETE CASCADE);
CREATE TABLE tasks(
 id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id),
 last_source_id TEXT, last_conversation_id TEXT, title TEXT NOT NULL, goal TEXT NOT NULL,
 authority TEXT NOT NULL DEFAULT 'inferred' CHECK(authority IN ('user_confirmed','inferred')),
 last_confirmed_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
 state TEXT NOT NULL CHECK(state IN ('active','paused','done','cancelled')),
 progress_json TEXT NOT NULL, pending_json TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>=1), updated_ms INTEGER NOT NULL,
 CHECK((last_source_id IS NULL)=(last_conversation_id IS NULL)),
 FOREIGN KEY(last_source_id,last_conversation_id) REFERENCES conversations(source_id,native_id) ON DELETE SET NULL);
CREATE INDEX task_project ON tasks(project_id,state,updated_ms);
CREATE TABLE task_sources(
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
 field_key TEXT NOT NULL CHECK(field_key IN ('title','goal','state','progress','pending')),
 PRIMARY KEY(task_id,event_id,field_key));
CREATE TABLE usage(
 id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL REFERENCES sources(id),
 request_key TEXT NOT NULL, attempt_key TEXT NOT NULL,
 granularity TEXT NOT NULL CHECK(granularity IN ('attempt','aggregate')),
 revision INTEGER NOT NULL, category TEXT NOT NULL,
 provider TEXT, model TEXT, occurred_ms INTEGER NOT NULL,
 uncached_in INTEGER, cached_in INTEGER, cache_write INTEGER, total_in INTEGER, out_tokens INTEGER,
 status TEXT NOT NULL CHECK(status IN ('reserved','final','partial','unknown','not_sent')),
 reserved_in INTEGER, reserved_out INTEGER, reserved_cost_micros INTEGER, currency TEXT,
 raw_json TEXT NOT NULL, rate_version TEXT, cost_micros INTEGER,
 CHECK((granularity='aggregate' AND attempt_key='@aggregate') OR (granularity='attempt' AND attempt_key!='@aggregate')),
 UNIQUE(source_id,request_key,attempt_key));
CREATE INDEX usage_time ON usage(occurred_ms,category);
CREATE TABLE mutations(
 source_id TEXT NOT NULL REFERENCES sources(id), operation_id TEXT NOT NULL,
 action TEXT NOT NULL, request_sha256 TEXT NOT NULL, receipt_json TEXT NOT NULL,
 created_ms INTEGER NOT NULL, PRIMARY KEY(source_id,operation_id));
CREATE VIRTUAL TABLE event_fts USING fts5(event_id UNINDEXED, spaced, tokenize='unicode61');
CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, grams, tokenize='unicode61');
