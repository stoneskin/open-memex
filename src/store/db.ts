import { createRequire } from "node:module";
import { paths } from "../paths.ts";
import {
  MIN_NODE_VERSION,
  nativeDriverFloorMessage,
  nodeSupportsNativeDriver,
} from "../runtime-floor.ts";

// Runtime-agnostic SQLite:
//   - Inside opencode (Bun runtime): bun:sqlite (built-in, no native module load)
//   - Under Node CLI: better-sqlite3
// Both expose the same shape: new Database(path), .exec(sql), .prepare(sql).{run,all,get}, .close()
const require = createRequire(import.meta.url);
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDatabase = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDatabaseCtor = new (path: string) => AnyDatabase;

function loadDatabase(): AnyDatabaseCtor {
  if (isBun) {
    // bun:sqlite is a built-in module; only resolvable under the Bun runtime.
    return require("bun:sqlite").Database as AnyDatabaseCtor;
  }
  // D74: better-sqlite3 13 is built against Node-API 10, which Node gained in
  // 22.14.0. Below that floor `require` succeeds and `new Database()` then
  // segfaults the process with no diagnostic — so refuse before we can crash
  // and say what to do instead (upstream: WiseLibs/better-sqlite3#1514).
  if (!nodeSupportsNativeDriver(process.versions.node)) {
    throw new Error(nativeDriverFloorMessage());
  }
  return require("better-sqlite3") as AnyDatabaseCtor;
}

let _db: AnyDatabase | null = null;

/**
 * Open a SQLite database on the common backend subset (bun:sqlite inside
 * opencode, better-sqlite3 under Node) with the shared pragmas. The index
 * (`db()` below) is one caller; the auto-capture pool (D105,
 * src/capture/pool.ts) is another — it lives in its own file at the data
 * root, outside the rebuildable index. This stays the only place that
 * resolves a driver: no other module imports better-sqlite3 / bun:sqlite.
 */
export function openDatabase(dbPath: string): AnyDatabase {
  const Database = loadDatabase();
  const d = new Database(dbPath);
  d.exec("PRAGMA journal_mode = WAL;");
  // Multiple processes share these databases (CLI, one MCP server per
  // editor, the opencode plugin). Without a busy timeout, bun:sqlite
  // defaults to 0 — any overlapping write fails instantly. 5s matches the
  // tolerance better-sqlite3 was already giving the CLI/MCP side (D57).
  d.exec("PRAGMA busy_timeout = 5000;");
  d.exec("PRAGMA synchronous = NORMAL;");
  d.exec("PRAGMA foreign_keys = ON;");
  return d;
}

const TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  scope_key    TEXT NOT NULL,
  scope        TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'private',
  project_name TEXT NOT NULL DEFAULT '',
  type         TEXT NOT NULL DEFAULT 'fact',
  role         TEXT NOT NULL DEFAULT 'knowledge',
  importance   TEXT NOT NULL DEFAULT 'normal',
  status       TEXT NOT NULL DEFAULT 'active',
  tags         TEXT NOT NULL DEFAULT '',
  aliases      TEXT NOT NULL DEFAULT '',
  expansions   TEXT NOT NULL DEFAULT '',
  alias        TEXT NOT NULL DEFAULT '',
  target       TEXT NOT NULL DEFAULT '',
  -- D37/D39: pointer to the authoritative doc for a reference memory.
  -- Plain text, never resolved: store + display only.
  canonical_ref TEXT NOT NULL DEFAULT '',
  -- D101 (zones Q5): human pin — durable Hot intent, survives rebuilds.
  pinned INTEGER NOT NULL DEFAULT 0,
  content      TEXT NOT NULL,
  cjk          TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  superseded_by TEXT,
  -- D91: the propose-copy's source memory id (frontmatter derived_from),
  -- so the graph layer can extract derived-from edges from the index
  -- alone. Nullable -- ordinary memories have none.
  derived_from TEXT,
  source       TEXT NOT NULL DEFAULT '',
  file_path    TEXT NOT NULL,
  mtime_ms     REAL NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'draft'
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_updated
  ON memories(scope_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
-- D81: the alias registry (retrieve/alias-memory.ts) runs on every search().
-- The predicate is a full table scan without this — the rows carrying a
-- defined alias pair are a tiny subset of a corpus that may be tens of
-- thousands. A partial index keeps the lookup proportional to the number of
-- aliases defined, not the size of the store.
--
-- No SCHEMA_VERSION bump: TABLE_SCHEMA runs on every db open (see db()), so
-- existing installs pick this up on next open. Deliberately NOT a result
-- cache — the alias registry must be re-read per query so a newly saved
-- alias memory applies on the very next query. This index accelerates the
-- lookup without caching results.
-- D87 correction to the "no bump" reasoning above: it holds only for stores
-- whose tables already have the alias/target columns. A pre-D81 store's
-- table lacks them, CREATE TABLE IF NOT EXISTS adds none, and creating this
-- index throws "no such column: alias" before the version check runs. db()
-- now rebuilds a stale table before creating the schema.
CREATE INDEX IF NOT EXISTS idx_memories_alias
  ON memories(scope_key) WHERE alias <> '' AND target <> '';
`;

// The `cjk` column holds pre-tokenized CJK unigrams+bigrams (see
// src/retrieve/cjk.ts). FTS5's unicode61 treats a CJK run as one token, so
// without this column CJK substring search cannot work. Kept as a separate
// column (rather than a custom tokenizer) so both runtimes stay on stock
// SQLite with zero native dependencies.
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content,
  tags,
  aliases,
  expansions,
  type,
  cjk,
  scope_key UNINDEXED,
  content='memories',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, tags, aliases, expansions, type, cjk, scope_key)
  VALUES (new.rowid, new.content, new.tags, new.aliases, new.expansions, new.type, new.cjk, new.scope_key);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, tags, aliases, expansions, type, cjk, scope_key)
  VALUES ('delete', old.rowid, old.content, old.tags, old.aliases, old.expansions, old.type, old.cjk, old.scope_key);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, tags, aliases, expansions, type, cjk, scope_key)
  VALUES ('delete', old.rowid, old.content, old.tags, old.aliases, old.expansions, old.type, old.cjk, old.scope_key);
  INSERT INTO memories_fts(rowid, content, tags, aliases, expansions, type, cjk, scope_key)
  VALUES (new.rowid, new.content, new.tags, new.aliases, new.expansions, new.type, new.cjk, new.scope_key);
END;
`;

/** Current index schema version. Bump when TABLE_SCHEMA/FTS_SCHEMA change.
 *  10 = D91 added the `derived_from` column (graph layer reads the chain
 *  and derive edges from the index alone).
 *  11 = D37/D39 added the `canonical_ref` column (reference memories
 *  point at the authoritative doc).
 *  12 = D101 added the `pinned` column (zones: human pin, Hot intent). */
const SCHEMA_VERSION = 12;

// D77-L2: reuse counters live in their own table, keyed by memory id. It is
// created on every open (CREATE IF NOT EXISTS) and deliberately NOT part of
// the rebuildable index: `rebuildIndexSchema` drops memories/memories_fts
// and re-derives them from the Markdown files, but the counters are
// accumulated telemetry with no source-of-truth file to rebuild from — so
// they must survive a rebuild (ids are stable: the files carry them).
// No SCHEMA_VERSION bump: the table is additive with IF NOT EXISTS.
const USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_usage (
  id                TEXT PRIMARY KEY,
  retrieved_count   INTEGER NOT NULL DEFAULT 0,
  useful_self       INTEGER NOT NULL DEFAULT 0,
  useful_team       INTEGER NOT NULL DEFAULT 0,
  last_retrieved_at TEXT NOT NULL DEFAULT '',
  last_useful_at    TEXT,
  updated_at        TEXT NOT NULL DEFAULT ''
);
`;

// D96: the cross-lingual rerank's vector cache. Like the D77 counters it is
// local, derived telemetry — keyed by a hash of the embedded text, never in
// frontmatter, and never dropped by a rebuild (the vectors stay valid as long
// as the text and model do). `model` is part of the key, so switching
// `embeddingModel` cannot mix vector spaces.
const EMBEDDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS embedding_vectors (
  model   TEXT NOT NULL,
  hash    TEXT NOT NULL,
  dim     INTEGER NOT NULL,
  vector  BLOB NOT NULL,
  PRIMARY KEY (model, hash)
);
`;

// D101 (zones §11): durability axis — short-term inbox vs long-term
// Knowledge. Like the D77 counters it is local, derived state keyed by
// memory id, never in frontmatter (the pin is the only durable flag
// that lives in a file), and never dropped by a rebuild: a human
// confirmation must not vanish because the index rebuilt. The loader
// reads it as long-term only while the memory is active (§11.2 —
// durability is lost by lifecycle events, never by disuse).
// No SCHEMA_VERSION bump: the table is additive with IF NOT EXISTS.
const DURABILITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS durability (
  id         TEXT PRIMARY KEY,
  status     TEXT NOT NULL DEFAULT 'short',
  updated_at TEXT NOT NULL DEFAULT ''
);
`;

// D98: session-start injection attempts (issue #92). Same discipline as
// the D77 counters and the D96 vector cache: a small IF NOT EXISTS table
// outside the rebuildable index, never dropped by a rebuild — the latest
// row is what `doctor` and `sync-status` report, and there is no
// Markdown source to rebuild it from. No SCHEMA_VERSION bump: additive.
const INJECTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS injection_attempts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL,
  at_ms         INTEGER NOT NULL,
  ok            INTEGER NOT NULL,
  profile_count INTEGER NOT NULL DEFAULT 0,
  project_count INTEGER NOT NULL DEFAULT 0,
  error         TEXT
);
`;

function userVersion(d: AnyDatabase): number {
  const row = d.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

/**
 * Any schema change: the query layer is fully derived from markdown (D1),
 * so wipe it and let the next syncScope() repopulate. The markdown files
 * themselves are untouched — `migrate --to-v2` handles the file format.
 * NOTE ordering matters: triggers are dropped BEFORE the wipe, and the FTS
 * table is rebuilt after. FTS5's 'delete' command corrupts
 * (SQLITE_CORRUPT_VTAB) when it targets a rowid that was never indexed, so
 * the wipe must not fire any FTS trigger while the index is out of sync
 * with the table (found 2026-09-26).
 */
function rebuildIndexSchema(d: AnyDatabase): void {
  d.exec(`DROP TRIGGER IF EXISTS memories_ai;
          DROP TRIGGER IF EXISTS memories_ad;
          DROP TRIGGER IF EXISTS memories_au;`);
  d.exec("DELETE FROM memories");
  d.exec(`DROP TABLE IF EXISTS memories_fts;`);
  d.exec(`DROP TABLE IF EXISTS memories;`);
  d.exec(TABLE_SCHEMA);
  d.exec(FTS_SCHEMA);
  d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

export function db(): AnyDatabase {
  if (_db) return _db;
  const { indexDb } = paths();
  const d = openDatabase(indexDb);
  // D87: a stale on-disk table predates columns that TABLE_SCHEMA's partial
  // index references (D85's idx_memories_alias needs alias/target, added by
  // D81). CREATE TABLE IF NOT EXISTS adds no columns to an existing table,
  // so creating that index first throws "no such column: alias" — and the
  // version check below never runs, wedging every open on a pre-D81 store.
  // When the table exists but the version is old, rebuild first: the table
  // exists, so rebuild's DELETE has something to delete. Fresh stores have
  // no table and fall through to creation below, exactly as before.
  const hasTable = d
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
    .get() as { name: string } | undefined;
  if (hasTable && userVersion(d) < SCHEMA_VERSION) rebuildIndexSchema(d);
  d.exec(TABLE_SCHEMA);
  d.exec(FTS_SCHEMA);
  d.exec(USAGE_SCHEMA);
  d.exec(EMBEDDING_SCHEMA);
  d.exec(INJECTION_SCHEMA);
  d.exec(DURABILITY_SCHEMA);
  if (userVersion(d) < SCHEMA_VERSION) rebuildIndexSchema(d);
  _db = d;
  return d;
}

/** Close the DB. Only used by tests / CLI teardown. */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/** Which backend this process is using. Useful for diagnostics. */
export function backendName(): "bun:sqlite" | "better-sqlite3" {
  return isBun ? "bun:sqlite" : "better-sqlite3";
}
