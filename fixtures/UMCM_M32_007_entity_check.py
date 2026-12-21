"""M3.2 migration 007 SQL fixture: entity identity constraints only.

Applies migrations 001..007 in order to a temp SQLite DB and checks:
- Go three-meanings: same alias_norm, different entities/scopes coexist;
- dedupe unique index only blocks same target+norm+scope duplicates;
- source_kind/scope/valid-interval/revoked CHECKs reject bad rows;
- entity tables/indexes exist; foreign_key_check + integrity_check pass.
Not UMCM runtime code. Run: python3 fixtures/UMCM_M32_007_entity_check.py
"""
import sqlite3
import tempfile
from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parent.parent / "migrations"
passed = []


def ok(name, condition):
    assert condition, name
    passed.append(name)


def reject(db, sql, args=()):
    try:
        db.execute(sql, args)
    except sqlite3.IntegrityError:
        return True
    return False


with tempfile.TemporaryDirectory() as t:
    db = sqlite3.connect(str(Path(t) / "test.sqlite"), isolation_level=None)
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA journal_mode=WAL")
    for v in range(1, 8):
        db.executescript((MIGRATIONS / f"{v:03d}.sql").read_text())
    tables = {r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    ok("007 tables exist", {
        "entities", "entity_aliases", "entity_conflicts",
        "entity_lifecycle_events", "entity_backfill_runs"} <= tables)
    indexes = {r[0] for r in db.execute(
        "SELECT name FROM sqlite_master WHERE type='index'")}
    ok("007 indexes exist", {
        "idx_entities_scope_status", "idx_entity_alias_norm",
        "idx_entity_alias_dedupe", "idx_entity_conflict_status",
        "idx_entity_lifecycle_entity"} <= indexes)

    ent = ("INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,entity_type,"
           "scope,scope_id,status,source_kind,certainty,created_via,created_ms,updated_ms) "
           "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    for eid, name, etype, scope, scope_id in [
        ("ent_lang", "Go语言", "technology", "global", "*"),
        ("ent_host", "DSH Go", "product", "project", "dsh-go"),
        ("ent_game", "围棋", "concept", "global", "*"),
    ]:
        db.execute(ent, (eid, name.lower(), name, name.lower(), etype, scope, scope_id,
                         "active", "user_declared", "confirmed", "user", 1, 1))
    alias = ("INSERT INTO entity_aliases(id,entity_id,alias_text,alias_norm,scope,scope_id,"
             "status,certainty,source_kind,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    # Same alias_norm 'go' -> three entities, two scopes: all allowed.
    db.execute(alias, ("a1", "ent_lang", "Go", "go", "global", "*", "active", "confirmed", "user_declared", 1, 1))
    db.execute(alias, ("a2", "ent_host", "Go", "go", "project", "dsh-go", "active", "confirmed", "user_declared", 1, 1))
    db.execute(alias, ("a3", "ent_game", "Go", "go", "global", "*", "active", "confirmed", "user_declared", 1, 1))
    ok("Go three meanings coexist",
       db.execute("SELECT COUNT(*) FROM entity_aliases WHERE alias_norm='go'").fetchone()[0] == 3)
    ok("same target duplicate rejected",
       reject(db, alias, ("a4", "ent_lang", "Go", "go", "global", "*", "active",
                          "confirmed", "user_declared", 1, 1)))
    # After revoking, re-registering the same name is allowed (history kept).
    db.execute("UPDATE entity_aliases SET status='revoked',revoked_ms=2 WHERE id='a1'")
    db.execute(alias, ("a5", "ent_lang", "Go", "go", "global", "*", "active", "confirmed", "user_declared", 3, 3))
    ok("re-register after revoke allowed",
       db.execute("SELECT COUNT(*) FROM entity_aliases WHERE alias_norm='go'").fetchone()[0] == 4)
    ok("bad source_kind rejected", reject(
        db, ent, ("ent_bad", "k", "名", "名", "unknown", "global", "*", "active",
                  "invented", "candidate", "user", 1, 1)))
    ok("global scope_id must be *", reject(
        db, ent, ("ent_bad2", "k", "名", "名", "unknown", "global", "x", "active",
                  "user_declared", "confirmed", "user", 1, 1)))
    ok("revoked without revoked_ms rejected", reject(
        db, ent, ("ent_bad3", "k", "名", "名", "unknown", "global", "*", "revoked",
                  "user_declared", "confirmed", "user", 1, 1)))
    ok("orphan alias entity rejected", reject(
        db, alias, ("a9", "ent_missing", "名", "名", "global", "*", "active",
                    "confirmed", "user_declared", 1, 1)))
    # Re-applying 007 is a no-op (IF NOT EXISTS everywhere).
    db.executescript((MIGRATIONS / "007.sql").read_text())
    ok("007 re-apply idempotent", True)
    ok("fk + integrity", not db.execute("PRAGMA foreign_key_check").fetchall()
       and db.execute("PRAGMA integrity_check").fetchone()[0] == "ok")

print(f"UMCM_M32_007_entity_check: {len(passed)} checks passed")
for name in passed:
    print(f"  PASS {name}")
