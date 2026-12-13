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
 * accept action that saves a memory is slice 3; this store only
 * stages rows and flips their status.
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

export type CandidateSource = "user-text" | "tool-call" | "git-diff" | "decision-sentence";
export type ProposedRoute = "project" | "personal" | "agents-md" | "discard";
export type TriageClass = 1 | 2 | 3;
export type CandidateStatus = "pending" | "accepted" | "declined" | "merged";

export interface CandidateEvidence {
  kind: "turn" | "tool-call" | "diff-hunk";
  ref: string;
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
`;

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
  created_at: number;
}

function rowToCandidate(row: CandidateRow): PendingCandidate {
  let evidence: CandidateEvidence = { kind: "turn", ref: String(row.turn_no) };
  try {
    const parsed = JSON.parse(row.evidence) as CandidateEvidence;
    if (parsed && typeof parsed.kind === "string" && typeof parsed.ref === "string") {
      evidence = parsed;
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

export function markAccepted(id: string): boolean {
  return transition(
    id,
    "UPDATE pending_candidates SET status = 'accepted' WHERE status = 'pending' AND id = ?",
    [],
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
    "UPDATE pending_candidates SET status = 'pending', merged_into = NULL WHERE status != 'pending' AND id = ?",
    [],
  );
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
    statusMix: { pending: 0, accepted: 0, declined: 0, merged: 0 },
    oldestPendingAtMs: oldest.oldest,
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
      row.status === "merged"
    ) {
      dist.statusMix[row.status] = row.n;
    }
  }
  return dist;
}
