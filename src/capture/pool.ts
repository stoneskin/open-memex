/**
 * Auto-capture pending pool — store (D105 slice 1, spec
 * docs/design/auto-capture.md §8).
 *
 * One `pending_candidates` table in its own database at the global data
 * root (`capture-pool.db`, beside `working-state/`, outside every
 * scope's `memories/` tree). All projects and the personal scope stage
 * into the one table, each row carrying its scope label (§2.8: no
 * privacy isolation between one user's projects).
 *
 * Candidates are NOT memories until a human accepts them: never
 * injected, never visible to search, never counted in the D77
 * counters. Nothing in this module writes to a memory index — the
 * accept action that saves a memory lives in review.ts (D107);
 * this store only stages rows and flips their status.
 *
 * Durability follows the D77 pattern: the table is created
 * `IF NOT EXISTS` and the pool database is separate from `index.db`,
 * so an index rebuild cannot drop pending rows — they have no
 * Markdown source to rebuild from.
 */
import fs from "node:fs";
import path from "node:path";
import { dataRootPath } from "../paths.ts";
import { openDatabase } from "../store/db.ts";
import { ulid } from "../store/markdown.ts";
import { EMPTY_POOL_DISTRIBUTION, type PoolDistribution } from "./pool-report.ts";

export type CandidateSource =
  | "user-text"
  | "tool-call"
  | "git-diff"
  | "decision-sentence"
  /** D61 auto-draft: agent checkpoint draft, staged for human confirm. */
  | "auto-draft";
export type ProposedRoute = "project" | "personal" | "agents-md" | "discard";
export type TriageClass = 1 | 2 | 3;
export type CandidateStatus = "pending" | "accepted" | "declined" | "merged" | "expired";

export interface CandidateEvidence {
  kind: "turn" | "tool-call" | "diff-hunk";
  ref: string;
  /**
   * Evidence refs folded in by organizer-lite exact-text collapse
   * (D107): the surviving row keeps every folded sibling's pointer.
   */
  also?: string[];
}

/** One staged row, as read back from the pool. */
export interface PendingCandidate {
  id: string;
  sessionId: string;
  /** Scope key label the candidate came from (and returns to on accept). */
  scope: string;
  turnNo: number;
  source: CandidateSource;
  text: string;
  evidence: CandidateEvidence;
  proposedRoute: ProposedRoute;
  triageClass: TriageClass;
  status: CandidateStatus;
  /** For `merged` rows: the memory id or surviving pool row id. */
  mergedInto: string | null;
  /** For `accepted` rows: the memory the accept saved (undo target). */
  acceptedMemoryId: string | null;
  createdAtMs: number;
}

/** What a caller stages; id/status/created_at are assigned by the store. */
export interface StageCandidateInput {
  sessionId: string;
  scope: string;
  turnNo: number;
  source: CandidateSource;
  text: string;
  evidence: CandidateEvidence;
  proposedRoute: ProposedRoute;
  triageClass: TriageClass;
}

export interface StageResult {
  /** Ids of rows actually inserted, in input order. */
  stagedIds: string[];
  /** Triage class of each inserted row, parallel to stagedIds. */
  stagedClasses: TriageClass[];
  /** Inputs skipped as exact duplicates of an already-pending row. */
  skippedDuplicates: number;
}

const POOL_SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_candidates (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL,
  scope          TEXT NOT NULL,
  turn_no        INTEGER NOT NULL,
  source         TEXT NOT NULL,
  text           TEXT NOT NULL,
  evidence       TEXT NOT NULL,
  proposed_route TEXT NOT NULL,
  triage_class   INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending',
  merged_into    TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_candidates_status_scope
  ON pending_candidates(status, scope, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_candidates_session
  ON pending_candidates(session_id, turn_no);
CREATE TABLE IF NOT EXISTS capture_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * Additive column migration (D107): pools created by slices 1-2 lack
 * `accepted_memory_id`. Checked once per open; the pool file is the
 * only state, so the migration must be in-place and idempotent.
 */
function ensureAcceptedMemoryColumn(d: AnyDatabase): void {
  const cols = d.prepare("PRAGMA table_info(pending_candidates)").all() as {
    name: string;
  }[];
  if (!cols.some((c) => c.name === "accepted_memory_id")) {
    d.exec("ALTER TABLE pending_candidates ADD COLUMN accepted_memory_id TEXT");
  }
}

/** Pool database path. Read-only helper — never creates anything. */
export function capturePoolDbPath(): string {
  return path.join(dataRootPath(), "capture-pool.db");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDatabase = any;

let _poolDb: AnyDatabase | null = null;

/**
 * Open (creating if needed) the pool database. Write paths use this;
 * read-only reporting goes through `poolDistribution()`, which does
 * not create the file for a machine that has never staged anything.
 */
function poolDb(): AnyDatabase {
  if (_poolDb) return _poolDb;
  const dbPath = capturePoolDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const d = openDatabase(dbPath);
  d.exec(POOL_SCHEMA);
  ensureAcceptedMemoryColumn(d);
  _poolDb = d;
  return d;
}

/** Close the pool DB. Only used by tests / CLI teardown. */
export function closePoolDb(): void {
  if (_poolDb) {
    _poolDb.close();
    _poolDb = null;
  }
}

interface CandidateRow {
  id: string;
  session_id: string;
  scope: string;
  turn_no: number;
  source: string;
  text: string;
  evidence: string;
  proposed_route: string;
  triage_class: number;
  status: string;
  merged_into: string | null;
  accepted_memory_id: string | null;
  created_at: number;
}

function rowToCandidate(row: CandidateRow): PendingCandidate {
  let evidence: CandidateEvidence = { kind: "turn", ref: String(row.turn_no) };
  try {
    const parsed = JSON.parse(row.evidence) as CandidateEvidence;
    if (parsed && typeof parsed.kind === "string" && typeof parsed.ref === "string") {
      evidence = {
        kind: parsed.kind,
        ref: parsed.ref,
        ...(Array.isArray(parsed.also)
          ? { also: parsed.also.filter((r) => typeof r === "string") }
          : {}),
      };
    }
  } catch {
    /* malformed evidence JSON — fall back to the turn pointer */
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    scope: row.scope,
    turnNo: row.turn_no,
    source: row.source as CandidateSource,
    text: row.text,
    evidence,
    proposedRoute: row.proposed_route as ProposedRoute,
    triageClass: row.triage_class as TriageClass,
    status: row.status as CandidateStatus,
    mergedInto: row.merged_into,
    acceptedMemoryId: row.accepted_memory_id ?? null,
    createdAtMs: row.created_at,
  };
}

/**
 * Stage one turn's candidates in a single synchronous write (A2's
 * write side: one SQLite transaction per turn, no model call).
 *
 * Idempotent per turn: an input identical to an already-pending row
 * (same session, scope, turn, source, and text) is skipped, so a
 * checkpoint that fires twice for one turn does not double-stage.
 * Cross-session dedupe is the daily organizer's job (§7, slice 4),
 * not the staging path's.
 */
export function stageCandidates(
  inputs: readonly StageCandidateInput[],
  nowMs: number = Date.now(),
): StageResult {
  if (inputs.length === 0) return { stagedIds: [], stagedClasses: [], skippedDuplicates: 0 };
  const d = poolDb();
  const stagedIds: string[] = [];
  const stagedClasses: TriageClass[] = [];
  let skippedDuplicates = 0;
  const findDup = d.prepare(
    `SELECT id FROM pending_candidates
     WHERE status = 'pending' AND session_id = ? AND scope = ?
       AND turn_no = ? AND source = ? AND text = ? LIMIT 1`,
  );
  const insert = d.prepare(
    `INSERT INTO pending_candidates
       (id, session_id, scope, turn_no, source, text, evidence,
        proposed_route, triage_class, status, merged_into, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
  );
  d.exec("BEGIN");
  try {
    for (const input of inputs) {
      const dup = findDup.get(
        input.sessionId,
        input.scope,
        input.turnNo,
        input.source,
        input.text,
      ) as { id: string } | undefined;
      if (dup) {
        skippedDuplicates++;
        continue;
      }
      const id = ulid();
      insert.run(
        id,
        input.sessionId,
        input.scope,
        input.turnNo,
        input.source,
        input.text,
        JSON.stringify(input.evidence),
        input.proposedRoute,
        input.triageClass,
        nowMs,
      );
      stagedIds.push(id);
      stagedClasses.push(input.triageClass);
    }
    d.exec("COMMIT");
  } catch (e) {
    try {
      d.exec("ROLLBACK");
    } catch {
      /* no transaction to roll back */
    }
    throw e;
  }
  return { stagedIds, stagedClasses, skippedDuplicates };
}

/** Pending rows, oldest first, optionally filtered to one scope. */
export function listPending(opts: { scope?: string; limit?: number } = {}): PendingCandidate[] {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return [];
  const d = poolDb();
  const limit = opts.limit ?? -1;
  const rows = (
    opts.scope
      ? d
          .prepare(
            `SELECT * FROM pending_candidates
             WHERE status = 'pending' AND scope = ?
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          )
          .all(opts.scope, limit)
      : d
          .prepare(
            `SELECT * FROM pending_candidates
             WHERE status = 'pending'
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          )
          .all(limit)
  ) as CandidateRow[];
  return rows.map(rowToCandidate);
}

export function getCandidate(id: string): PendingCandidate | null {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return null;
  const row = poolDb()
    .prepare("SELECT * FROM pending_candidates WHERE id = ?")
    .get(id) as CandidateRow | undefined;
  return row ? rowToCandidate(row) : null;
}

/**
 * Status transitions (store level; the review UI that drives them is
 * slice 3). Accept/decline/merge only apply to a pending row; undo
 * flips a decided row back to pending and clears `merged_into`.
 * Each returns true when a row actually changed — re-applying a
 * transition is a no-op, never an error.
 */
function transition(id: string, sql: string, params: unknown[]): boolean {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return false;
  const res = poolDb().prepare(sql).run(...params, id) as { changes: number };
  return res.changes > 0;
}

export function markAccepted(id: string, memoryId?: string): boolean {
  return transition(
    id,
    "UPDATE pending_candidates SET status = 'accepted', accepted_memory_id = ? " +
      "WHERE status = 'pending' AND id = ?",
    [memoryId ?? null],
  );
}

export function markDeclined(id: string): boolean {
  return transition(
    id,
    "UPDATE pending_candidates SET status = 'declined' WHERE status = 'pending' AND id = ?",
    [],
  );
}

export function markMerged(id: string, mergedInto: string): boolean {
  return transition(
    id,
    "UPDATE pending_candidates SET status = 'merged', merged_into = ? WHERE status = 'pending' AND id = ?",
    [mergedInto],
  );
}

/** Undo a decision: decided row back to pending (§2.7). */
export function undoToPending(id: string): boolean {
  return transition(
    id,
    "UPDATE pending_candidates SET status = 'pending', merged_into = NULL, accepted_memory_id = NULL WHERE status != 'pending' AND id = ?",
    [],
  );
}

export const DEFAULT_RETENTION_DAYS = 30;

/**
 * Slice 4 expiry (spec §7): pending rows older than the retention
 * window flip to `expired` — never auto-saved, never deleted. The
 * row stays in the pool as the trace (§2.7), and
 * `capture-review undo <id>` flips it back to pending, so expiry is
 * reversible like every other pool transition. Returns expired ids.
 */
export function expirePending(
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  nowMs: number = Date.now(),
): string[] {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return [];
  const cutoff = nowMs - retentionDays * 86_400_000;
  const d = poolDb();
  const rows = d
    .prepare(
      "SELECT id FROM pending_candidates WHERE status = 'pending' AND created_at < ? ORDER BY created_at ASC",
    )
    .all(cutoff) as { id: string }[];
  if (rows.length === 0) return [];
  d.prepare(
    "UPDATE pending_candidates SET status = 'expired' WHERE status = 'pending' AND created_at < ?",
  ).run(cutoff);
  return rows.map((r) => r.id);
}

/** Pending rows that expiry would flip, without flipping (dry-run). */
export function countExpirable(
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  nowMs: number = Date.now(),
): number {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return 0;
  const cutoff = nowMs - retentionDays * 86_400_000;
  const row = poolDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM pending_candidates WHERE status = 'pending' AND created_at < ?",
    )
    .get(cutoff) as { n: number };
  return row.n;
}

export interface CandidateFilter {
  status?: CandidateStatus;
  scope?: string;
  triageClass?: TriageClass;
  source?: CandidateSource;
  limit?: number;
}

/** Candidates matching a filter, oldest first (review listing, D107). */
export function listCandidates(filter: CandidateFilter = {}): PendingCandidate[] {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    where.push("status = ?");
    params.push(filter.status);
  }
  if (filter.scope) {
    where.push("scope = ?");
    params.push(filter.scope);
  }
  if (filter.triageClass) {
    where.push("triage_class = ?");
    params.push(filter.triageClass);
  }
  if (filter.source) {
    where.push("source = ?");
    params.push(filter.source);
  }
  const sql =
    "SELECT * FROM pending_candidates" +
    (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
    // rowid tie-break: rows staged in the same millisecond keep
    // insertion order, so the exact-text survivor is the first
    // staged, not whichever ULID sorts smaller.
    " ORDER BY created_at ASC, rowid ASC LIMIT ?";
  params.push(filter.limit ?? -1);
  const rows = poolDb().prepare(sql).all(...params) as CandidateRow[];
  return rows.map(rowToCandidate);
}

/**
 * Resolve a full id or a unique id prefix (review CLI ergonomics —
 * ULIDs are long to type). Returns the candidate, or null when the
 * prefix matches nothing or more than one row.
 */
export function resolveCandidate(idOrPrefix: string): PendingCandidate | null {
  const exact = getCandidate(idOrPrefix);
  if (exact) return exact;
  if (idOrPrefix.length < 6) return null;
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return null;
  const rows = poolDb()
    .prepare("SELECT * FROM pending_candidates WHERE id LIKE ? ESCAPE '\\' LIMIT 2")
    .all(`${idOrPrefix.replace(/[%_\\]/g, "\\$&")}%`) as CandidateRow[];
  return rows.length === 1 ? rowToCandidate(rows[0]) : null;
}

/**
 * Append folded siblings' evidence refs to the surviving row
 * (organizer-lite exact-text collapse keeps every pointer, §7).
 */
export function appendEvidenceRefs(id: string, refs: readonly string[]): boolean {
  const cand = getCandidate(id);
  if (!cand || refs.length === 0) return false;
  const also = [...(cand.evidence.also ?? [])];
  for (const ref of refs) if (!also.includes(ref)) also.push(ref);
  const res = poolDb()
    .prepare("UPDATE pending_candidates SET evidence = ? WHERE id = ?")
    .run(JSON.stringify({ ...cand.evidence, also }), id) as { changes: number };
  return res.changes > 0;
}

const LAST_CHECKPOINT_KEY = "last_checkpoint_at_ms";

/**
 * Record that a turn-end checkpoint ran (trigger health, D107).
 * Written even when the turn staged nothing — a stale timestamp is
 * how a dead trigger (old plugin in a resident server) shows up in
 * sync-status instead of being guessed at.
 */
export function recordCheckpoint(nowMs: number = Date.now()): void {
  poolDb()
    .prepare(
      "INSERT INTO capture_meta (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(LAST_CHECKPOINT_KEY, String(nowMs));
}

/** Last checkpoint time, read-only (never creates the pool file). */
export function lastCheckpointAtMs(): number | null {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) return null;
  try {
    const row = poolDb()
      .prepare("SELECT value FROM capture_meta WHERE key = ?")
      .get(LAST_CHECKPOINT_KEY) as { value: string } | undefined;
    const n = row ? Number(row.value) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null; // pool file predates capture_meta and is read-only here
  }
}

/**
 * Read-only distribution for the sync-status block (§9). Never
 * creates the pool file: a machine that has staged nothing reports
 * `exists: false` instead of growing an empty database.
 */
export function poolDistribution(): PoolDistribution {
  if (!_poolDb && !fs.existsSync(capturePoolDbPath())) {
    return { ...EMPTY_POOL_DISTRIBUTION };
  }
  const d = poolDb();
  const byScope = d
    .prepare(
      `SELECT scope, COUNT(*) AS n FROM pending_candidates
       WHERE status = 'pending' GROUP BY scope ORDER BY n DESC, scope ASC`,
    )
    .all() as { scope: string; n: number }[];
  const byClass = d
    .prepare(
      `SELECT triage_class, COUNT(*) AS n FROM pending_candidates
       WHERE status = 'pending' GROUP BY triage_class`,
    )
    .all() as { triage_class: number; n: number }[];
  const byStatus = d
    .prepare("SELECT status, COUNT(*) AS n FROM pending_candidates GROUP BY status")
    .all() as { status: string; n: number }[];
  const oldest = d
    .prepare(
      "SELECT MIN(created_at) AS oldest FROM pending_candidates WHERE status = 'pending'",
    )
    .get() as { oldest: number | null };

  const dist: PoolDistribution = {
    exists: true,
    pendingTotal: byScope.reduce((sum, s) => sum + s.n, 0),
    pendingByScope: byScope.map((s) => ({ scope: s.scope, pending: s.n })),
    pendingByClass: { 1: 0, 2: 0, 3: 0 },
    statusMix: { pending: 0, accepted: 0, declined: 0, merged: 0, expired: 0 },
    oldestPendingAtMs: oldest.oldest,
    lastCheckpointAtMs: lastCheckpointAtMs(),
  };
  for (const row of byClass) {
    if (row.triage_class === 1 || row.triage_class === 2 || row.triage_class === 3) {
      dist.pendingByClass[row.triage_class] = row.n;
    }
  }
  for (const row of byStatus) {
    if (
      row.status === "pending" ||
      row.status === "accepted" ||
      row.status === "declined" ||
      row.status === "merged" ||
      row.status === "expired"
    ) {
      dist.statusMix[row.status] = row.n;
    }
  }
  return dist;
}
