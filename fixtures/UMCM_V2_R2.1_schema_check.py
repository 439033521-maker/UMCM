"""R2.1 SQL design fixture. Not UMCM runtime code or mobile integration test."""
import sqlite3, hashlib, tempfile, gzip, json, re
from pathlib import Path
SQL=Path(__file__).with_name('UMCM_V2_R2.1_001.sql').read_text()
passed=[]
def ok(name, condition):
    assert condition, name
    passed.append(name)
def reject(sql,args=()):
    try: db.execute(sql,args)
    except sqlite3.IntegrityError: return True
    return False
with tempfile.TemporaryDirectory() as t:
    db=sqlite3.connect(str(Path(t)/'test.sqlite'),isolation_level=None)
    db.execute('PRAGMA foreign_keys=ON')
    mode=db.execute('PRAGMA journal_mode=WAL').fetchone()[0]
    db.execute('PRAGMA synchronous=FULL')
    db.executescript(SQL)
    ok('DDL / WAL / FULL / foreign_keys',mode=='wal' and db.execute('PRAGMA synchronous').fetchone()[0]==2 and db.execute('PRAGMA foreign_keys').fetchone()[0]==1)
    for source in ('go','mika','cli'):
        db.execute('INSERT INTO sources(id,host,profile,created_ms) VALUES(?,?,?,0)',(source,source,'test'))
    for source,conv in [('go','g'),('go','old'),('mika','m')]:
        db.execute('INSERT INTO conversations(source_id,native_id) VALUES(?,?)',(source,conv))
    def add(key,text,occurred=100,source='go',conv='g'):
        raw=text.encode(); h=hashlib.sha256(raw).hexdigest()
        cur=db.execute('''INSERT INTO events(source_id,conversation_id,event_key,occurred_ms,received_ms,kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,extract_status) VALUES(?,?,?,?,1000,'user_message','native','human','visible','source_bytes',?,?,?,'pending')''',(source,conv,key,occurred,h,len(raw),text)); eid=cur.lastrowid
        db.execute('INSERT INTO event_payloads VALUES(?,?,?)',(eid,'gzip',gzip.compress(raw)))
        return eid
    db.execute('BEGIN IMMEDIATE'); eid=add('e','原始内容'); db.execute('COMMIT')
    raw=db.execute('SELECT raw FROM event_payloads WHERE event_id=?',(eid,)).fetchone()[0]
    ok('Cold payload round trip + SHA',hashlib.sha256(gzip.decompress(raw)).hexdigest()==db.execute('SELECT raw_sha256 FROM events WHERE id=?',(eid,)).fetchone()[0])
    try: add('e','重复')
    except sqlite3.IntegrityError: duplicate=True
    else: duplicate=False
    ok('Unique native event key',duplicate)
    db.execute('BEGIN IMMEDIATE'); rolled=add('rollback','rollback'); db.execute('ROLLBACK')
    ok('Atomic hot/cold rollback',not db.execute('SELECT 1 FROM events WHERE event_key="rollback"').fetchone() and not db.execute('SELECT 1 FROM event_payloads WHERE event_id=?',(rolled,)).fetchone())
    # Fixture manually follows specified conflict transaction (not product ingest).
    db.execute('BEGIN IMMEDIATE'); a=add('a','before'); variant=b'variant'; vh=hashlib.sha256(variant).hexdigest()
    q='INSERT INTO event_conflicts(event_id,raw_encoding,raw_sha256,raw_len,codec,raw,received_ms) VALUES(?,?,?,?,?,?,?)'
    args=(eid,'source_bytes',vh,len(variant),'raw',variant,1001)
    db.execute(q,args); b=add('b','after'); db.execute('UPDATE conversations SET checkpoint=?,coverage=? WHERE source_id=? AND native_id=?',('after','partial','go','g'));db.execute('COMMIT')
    ok('Conflict isolated with neighboring commits',db.execute('SELECT COUNT(*) FROM events WHERE id IN (?,?,?)',(eid,a,b)).fetchone()[0]==3 and db.execute('SELECT text FROM events WHERE id=?',(eid,)).fetchone()[0]=='原始内容' and db.execute('SELECT coverage FROM conversations WHERE source_id="go" AND native_id="g"').fetchone()[0]=='partial')
    ok('Conflict variant unique',reject(q,args))
    # Same event participates in two historical runs, with explicit release/claim.
    for run in ('run1','run2'):
        db.execute('BEGIN IMMEDIATE');db.execute('INSERT INTO extraction_runs(id,source_id,conversation_id,state,event_ids_json,trigger_kind,scope_revision,started_ms) VALUES(?,?,?,?,?,?,0,1)',(run,'go','g','running',json.dumps([eid]),'fixture'))
        n=db.execute('UPDATE events SET extract_status="running",extract_run_id=?,extract_attempts=extract_attempts+1 WHERE id=? AND extract_status="pending"',(run,eid)).rowcount;assert n==1
        outcome='failed' if run=='run1' else 'done'
        db.execute('UPDATE events SET extract_status=?,extract_run_id=NULL WHERE id=?',(outcome,eid));db.execute('UPDATE extraction_runs SET state=? WHERE id=?',(outcome,run));db.execute('COMMIT')
        if run=='run1':db.execute('UPDATE events SET extract_status="pending" WHERE id=?',(eid,))
    ok('Failed event reprocessed in new run',db.execute('SELECT extract_status,extract_attempts FROM events WHERE id=?',(eid,)).fetchone()==('done',2) and db.execute('SELECT COUNT(*) FROM extraction_runs').fetchone()[0]==2)
    ok('Run ownership constraint',reject('UPDATE events SET extract_status="running" WHERE id=?',(eid,)))
    db.execute('INSERT INTO tasks(id,title,goal,state,progress_json,pending_json,revision,updated_ms) VALUES(?,?,?,?,?,?,1,0)',('t','title','goal','active','{}','{}'))
    db.execute('UPDATE tasks SET last_source_id="go",last_conversation_id="old" WHERE id="t"')
    db.execute('UPDATE tasks SET last_source_id="mika",last_conversation_id="m" WHERE id="t"')
    db.execute('DELETE FROM conversations WHERE source_id="go" AND native_id="old"')
    db.execute('DELETE FROM conversations WHERE source_id="mika" AND native_id="m"')
    ok('Task CLI create, cross-host switch, last conversation deleted',db.execute('SELECT last_source_id,last_conversation_id,goal FROM tasks WHERE id="t"').fetchone()==(None,None,'goal'))
    ok('Composite last conversation rejects half-null',reject('UPDATE tasks SET last_source_id="go" WHERE id="t"'))
    db.execute('UPDATE tasks SET state="done",authority="user_confirmed",revision=2 WHERE id="t"')
    # Sample authority predicate as specified, not a product state machine.
    n=db.execute('UPDATE tasks SET state="active",revision=revision+1 WHERE id="t" AND revision=2 AND authority="inferred" AND state NOT IN ("done","cancelled")').rowcount
    ok('Authority predicate fixture',n==0 and db.execute('SELECT state FROM tasks WHERE id="t"').fetchone()[0]=='done')
    cut=db.execute('SELECT max(id) FROM events').fetchone()[0]
    db.execute('INSERT INTO memory_controls(id,scope,scope_id,subject_key,cutoff_event_id,cutoff_occurred_ms,created_ms,state) VALUES("c","global","*","device",?,500,500,"released")',(cut,))
    old=add('old-import','old phone',occurred=200);new=add('new','new phone',occurred=600)
    rows=db.execute('SELECT e.id FROM events e,memory_controls c WHERE c.id="c" AND e.id>c.cutoff_event_id AND e.occurred_ms>c.cutoff_occurred_ms ORDER BY e.id').fetchall()
    ok('Dual cutoff fixture for late historical import',rows==[(new,)] and old>cut)
    ins='INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,raw_json,cost_micros) VALUES(?,?,?,?,1,"model",1000,"final","{}",?)'
    db.execute(ins,('go','request','a','attempt',100)); db.execute(ins,('go','request','b','attempt',200));db.execute(ins,('go','request','@aggregate','aggregate',300))
    db.execute('UPDATE usage SET revision=2,cost_micros=120 WHERE source_id="go" AND request_key="request" AND attempt_key="a"')
    ok('Physical attempt billing and no aggregate double-count fixture',db.execute('SELECT SUM(cost_micros) FROM usage WHERE granularity="attempt"').fetchone()[0]==320 and reject(ins,('go','request','a','attempt',100)))
    ok('Aggregate/attempt identity check',reject(ins,('go','req2','@aggregate','attempt',100)))
    mem='INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,status,evidence,revision,created_ms,updated_ms,basis_event_id,source_required) VALUES(?,"global","*","fact","device",?,"active","explicit",1,0,0,?,?)'
    db.execute(mem,('m1','old fact',eid,1));ok('Unique active memory key',reject(mem,('m2','duplicate',eid,1)))
    db.execute('INSERT INTO memory_revisions VALUES("m1",1,"old fact","fixture",0)');db.execute('INSERT INTO memory_sources VALUES("m1",1,?,"direct")',(eid,))
    # Deletion transaction fixture uses precomputed dependent IDs, as required in spec.
    db.execute('BEGIN IMMEDIATE'); db.execute('UPDATE memories SET status="review" WHERE source_required=1 AND id IN (SELECT memory_id FROM memory_sources WHERE event_id=?)',(eid,));db.execute('DELETE FROM events WHERE id=?',(eid,));db.execute('COMMIT')
    ok('Dependent memory withdrawn and payload/conflict cascaded (fixture)',db.execute('SELECT status FROM memories WHERE id="m1"').fetchone()[0]=='review' and not db.execute('SELECT 1 FROM event_payloads WHERE event_id=?',(eid,)).fetchone() and not db.execute('SELECT 1 FROM event_conflicts WHERE event_id=?',(eid,)).fetchone())
    # These are representative pre-tokenized strings; tokenizer itself is not implemented.
    db.execute('INSERT INTO event_fts VALUES(?,?)',(new,'副 屏 金 融 市 场 メ モ リ techcpp 2k'))
    for query in ['"副 屏"','"金 融 市 场"','"メ モ"','"techcpp"','"2k"','"副"']:
        assert db.execute('SELECT event_id FROM event_fts WHERE event_fts MATCH ?',(query,)).fetchone()==(new,),query
    ok('Exact pretokenized CJK/Kana/technical/one-char FTS',not db.execute('SELECT event_id FROM event_fts WHERE event_fts MATCH ?',('"c"',)).fetchone())
    db.execute('INSERT INTO memory_fts VALUES("r1","金融 融市 市场 techcpp メモ モリ")');db.execute('INSERT INTO memory_fts VALUES("r2","手机 收费")')
    ok('Bigram candidate + BM25 fixture',db.execute('SELECT memory_id FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm25(memory_fts)',('"金融" OR "メモ"',)).fetchall()==[('r1',)])
    ok('No foreign key violations + integrity_check',not db.execute('PRAGMA foreign_key_check').fetchall() and db.execute('PRAGMA integrity_check').fetchone()[0]=='ok')
    # Additional audit counterexamples: SQL constraints and illustrative predicates only.
    ctl='INSERT INTO memory_controls VALUES(?,?,?,?,?,?,?,?,?)'
    ok('Reject invalid control scope and scope-id pair', all(reject(ctl,('bad',s,k,'device','[]',cut,500,500,'blocked')) for s,k in [('invalid_scope','*'),('global','x'),('project','*')]))
    ok('Reject orphan extract_run_id',reject('UPDATE events SET extract_status="running",extract_run_id="missing" WHERE id=?',(new,)))
    db.execute('INSERT INTO extraction_runs VALUES("run3","go","g","running",?,"fixture",0,1,NULL,NULL)',(json.dumps([new]),))
    db.execute('UPDATE events SET extract_status="running",extract_run_id="run3" WHERE id=?',(new,))
    ok('Run delete RESTRICT while owned',reject('DELETE FROM extraction_runs WHERE id="run3"'))
    db.execute('BEGIN IMMEDIATE'); db.execute('UPDATE events SET extract_status="pending",extract_run_id=NULL WHERE extract_run_id="run3"');db.execute('DELETE FROM extraction_runs WHERE id="run3"');db.execute('COMMIT')
    ok('Release owner then delete run',db.execute('SELECT extract_status,extract_run_id FROM events WHERE id=?',(new,)).fetchone()==('pending',None))
    ok('Supersedes lookup indexed',any('events_supersedes' in r[3] for r in db.execute('EXPLAIN QUERY PLAN SELECT id FROM events WHERE source_id="go" AND conversation_id="g" AND supersedes_key="x"')))
    ok('Reject forgotten as stored memory status',reject('UPDATE memories SET status="forgotten" WHERE id="m1"'))
    unknown=add('unknown-time','unknown date',occurred=None)
    permitted="""SELECT e.id FROM events e WHERE e.id IN (?,?,?) AND NOT EXISTS (SELECT 1 FROM memory_controls c WHERE c.scope='global' AND c.scope_id='*' AND c.subject_key='device' AND (c.state='blocked' OR e.id<=c.cutoff_event_id OR e.occurred_ms IS NULL OR e.occurred_ms<=c.cutoff_occurred_ms)) ORDER BY e.id"""
    args=(old,new,unknown)
    ok('Released control rejects old and unknown time',db.execute(permitted,args).fetchall()==[(new,)])
    db.execute(ctl,('c2','global','*','device','[]',cut,500,500,'blocked'))
    ok('Any matching blocked control prevents revival',db.execute(permitted,args).fetchall()==[])
    db.execute(ins,('go','aggregate-only','@aggregate','aggregate',250))
    db.execute(ins,('go','attempt-only','a','attempt',30))
    # No proof of complete physical coverage is encoded in SQL; report both if uncertain.
    sums=db.execute("""SELECT request_key,SUM(CASE WHEN granularity='attempt' THEN cost_micros END),SUM(CASE WHEN granularity='aggregate' THEN cost_micros END) FROM usage GROUP BY source_id,request_key ORDER BY request_key""").fetchall()
    ok('Mixed usage groups retain aggregate-only and physical subtotals',sums==[('aggregate-only',None,250),('attempt-only',30,None),('request',320,300)])
    manual='INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,status,evidence,revision,created_ms,updated_ms,source_required) VALUES("manual","global","*","fact","manual","independent","active","explicit",1,0,0,0)'
    db.execute(manual);db.execute('INSERT INTO memory_revisions VALUES("manual",1,"independent","fixture",0)');db.execute('INSERT INTO memory_sources VALUES("manual",1,?,"support")',(new,))
    db.execute('UPDATE tasks SET progress_json=?,pending_json=? WHERE id="t"',(json.dumps(['derived']),json.dumps(['independent'])))
    db.execute('INSERT INTO task_sources VALUES("t",?,"progress")',(new,))
    db.execute('BEGIN IMMEDIATE');affected=db.execute('SELECT task_id,field_key FROM task_sources WHERE event_id=?',(new,)).fetchall();assert affected==[('t','progress')]
    db.execute('UPDATE tasks SET progress_json="[]",revision=revision+1 WHERE id="t"');db.execute('UPDATE memories SET status="review" WHERE source_required=1 AND id IN (SELECT memory_id FROM memory_sources WHERE event_id=?)',(new,));db.execute('DELETE FROM events WHERE id=?',(new,));db.execute('COMMIT')
    ok('Manual memory survives source delete',db.execute('SELECT status,text FROM memories WHERE id="manual"').fetchone()==('active','independent'))
    ok('Only affected task field group withdrawn (fixture)',db.execute('SELECT progress_json,pending_json FROM tasks WHERE id="t"').fetchone()==('[]',json.dumps(['independent'])) and not db.execute('SELECT 1 FROM task_sources WHERE event_id=?',(new,)).fetchone())
    ok('Post-audit foreign keys and integrity',not db.execute('PRAGMA foreign_key_check').fetchall() and db.execute('PRAGMA integrity_check').fetchone()[0]=='ok')
    # ------------------------------------------------------------------------
    # S5-M2.1：迁移链 002→006 在「已有数据的 001 库」上顺序应用 + 006 幂等复核。
    # 001–005 冻结不改；006 只新增 recall_plans 两列与三个索引。
    # ------------------------------------------------------------------------
    migrations_dir=Path(__file__).resolve().parent.parent/'migrations'
    for name in ['002.sql','003.sql','004.sql','005.sql','006.sql']:
        db.executescript((migrations_dir/name).read_text())
    cols={r[1] for r in db.execute('PRAGMA table_info(recall_plans)')}
    ok('Migration chain 002-006 applies on populated 001 database',{'returned_ms','tool_call_ref'}<=cols)
    coltypes={r[1]:(r[2],r[3]) for r in db.execute('PRAGMA table_info(recall_plans)')}
    ok('006 columns are nullable INTEGER/TEXT',coltypes['returned_ms']==('INTEGER',0) and coltypes['tool_call_ref']==('TEXT',0))
    idx={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='index'")}
    ok('006 indexes present',{'idx_mvs_memory_revision','idx_memories_asof','idx_recall_plans_tool_call'}<=idx)
    partial=db.execute("SELECT sql FROM sqlite_master WHERE name='idx_recall_plans_tool_call'").fetchone()[0]
    ok('006 tool-call index is partial on non-null refs','WHERE tool_call_ref IS NOT NULL' in partial)
    # 语义复核：两列可写、可按 tool_call_ref 定位，且走新建的部分索引。
    db.execute("INSERT INTO recall_plans(plan_id,source_id,conversation_id,turn_key,request_key,mode,block_sha256,memory_revision,budget,estimated_tokens,token_estimate,status,created_ms) VALUES('p006','go','g','t1','r1','tool','abc',1,1000,10,'estimated','planned',1000)")
    db.execute("UPDATE recall_plans SET status='returned',returned_ms=1234,tool_call_ref='call-1' WHERE plan_id='p006'")
    ok('006 columns writable and queryable',db.execute("SELECT status,returned_ms,tool_call_ref FROM recall_plans WHERE tool_call_ref='call-1'").fetchone()==('returned',1234,'call-1'))
    plan=db.execute("EXPLAIN QUERY PLAN SELECT plan_id FROM recall_plans WHERE tool_call_ref='call-1'").fetchall()
    ok('006 tool-call index used by planner',any('idx_recall_plans_tool_call' in str(r[3]) for r in plan))
    # 幂等复核：与 src/core/migrate.ts 的 execMigration006 同语义——ADD COLUMN 前按 PRAGMA table_info 预检，
    # 索引一律 IF NOT EXISTS。重复应用不得报错，也不得改变列与索引集合。
    def apply_006(sql):
        body='\n'.join(l for l in sql.splitlines() if not l.strip().startswith('--'))
        for stmt in [x.strip() for x in body.split(';') if x.strip()]:
            m=re.match(r'(?is)ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)',stmt)
            if m:
                have={r[1] for r in db.execute(f'PRAGMA table_info({m.group(1)})')}
                if m.group(2) in have: continue
            db.execute(stmt)
    before=(sorted(cols),sorted(idx))
    apply_006((migrations_dir/'006.sql').read_text())
    after=(sorted({r[1] for r in db.execute('PRAGMA table_info(recall_plans)')}),sorted({r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='index'")}))
    ok('006 re-application is idempotent (columns and indexes unchanged)',before==after)
    ok('006 leaves data and integrity intact',db.execute("SELECT returned_ms,tool_call_ref FROM recall_plans WHERE plan_id='p006'").fetchone()==(1234,'call-1') and not db.execute('PRAGMA foreign_key_check').fetchall() and db.execute('PRAGMA integrity_check').fetchone()[0]=='ok')
    print('SQLite',sqlite3.sqlite_version)
    for n,name in enumerate(passed,1):print(f'{n:02d} PASS {name}')
    print('TOTAL',len(passed),'PASS; SQL and illustrative transaction fixtures only.')
    db.close()
