/**
 * §20 (D88), D91: the graph's persistence. The graph is a DERIVED layer —
 * rebuildable from the Markdown source of truth at any time — so it stores
 * into SQLite beside the FTS index, into tables created with
 * CREATE TABLE IF NOT EXISTS outside the versioned schema (same treatment
 * as the D77 `memory_usage` counters): `rebuildIndexSchema` never has to
 * think about it, and `refreshGraph` is the healer for any staleness.
 *
 * Storage per scope key:
 * - `graph_edges` — the structural edge list (see graph/extract.ts).
 * - `graph_meta`  — build stamp + the rendered compiled outline. The
 *   outline is stored text: the session-start injection reads it and is
 *   never responsible for rendering.
 * - `graph_verdict_queue` — staged semantic-edge verdicts awaiting human
 *   review (llm-half §8, D97). Written ONLY by the verdict ingress
 *   (`graph verdict`) after the admissibility check; never by the
 *   write-path refresh, never by the memory outbox (an edge verdict
 *   staged there would be published as a memory by submit). Rows stay
 *   `pending` until a human accepts or declines them (`graph review`,
 *   D102) — accept writes the semantic edge into `graph_edges`
 *   (INFERRED, `high`, `semantic` = 1); decline records the reason.
 *   The queue is the audit trail: decided rows are kept, never deleted.
 *
 * Project scope only in D91 (decision): personal memories stay out of the
 * graph per §20.5's sync rule; the entry point no-ops for the personal key
 * so the write-path hooks can call it unconditionally.
 */

import { db } from "./db.ts";
import type { MyOMemoryConfig } from "../config.ts";
import { PERSONAL_SCOPE } from "../scope.ts";
import { ulid } from "./markdown.ts";
import {
  extractEdges,
  type GraphEdge,
  type GraphNode,
  type Confidence,
} from "../graph/extract.ts";
import type { SemanticVerdict } from "../graph/admissibility.ts";
import { checkAdmissibility } from "../graph/admissibility.ts";
import { candidatePairKey } from "../graph/candidates.ts";
import { renderOutline } from "../graph/outline.ts";

const GRAPH_SCHEMA = `
CREATE TABLE IF NOT EXISTS graph_edges (
  scope_key  TEXT NOT NULL,
  from_id    TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  edge_type  TEXT NOT NULL,
  provenance TEXT NOT NULL,
  confidence TEXT NOT NULL,
  via        TEXT NOT NULL,
  semantic   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, from_id, to_id, edge_type)
);
CREATE TABLE IF NOT EXISTS graph_meta (
  scope_key   TEXT PRIMARY KEY,
  built_at    TEXT NOT NULL,
  node_count  INTEGER NOT NULL,
  edge_count  INTEGER NOT NULL,
  outline     TEXT NOT NULL DEFAULT '',
  outline_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS graph_verdict_queue (
  id               TEXT PRIMARY KEY,
  scope_key        TEXT NOT NULL,
  from_id          TEXT NOT NULL,
  to_id            TEXT NOT NULL,
  edge_type        TEXT NOT NULL,
  confidence       TEXT NOT NULL,
  model_confidence TEXT,
  span_from        TEXT NOT NULL,
  span_to          TEXT NOT NULL,
  relation         TEXT NOT NULL,
  resolution       TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  review_reason    TEXT,
  created_at       TEXT NOT NULL
);
`;

let _graphSchemaReady = false;
function ensureSchema(): void {
  if (_graphSchemaReady) return;
  db().exec(GRAPH_SCHEMA);
  // Additive migrations for stores built before this slice (the graph
  // tables live outside the versioned schema by design, so columns
  // arrive here, not through SCHEMA_VERSION): a missing column is
  // added, never a rebuild — the graph is derived, but the verdict
  // queue's human decisions are not rebuildable from Markdown.
  const hasColumn = (table: string, column: string): boolean => {
    const rows = db().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((r) => r.name === column);
  };
  if (!hasColumn("graph_edges", "semantic")) {
    db().exec(`ALTER TABLE graph_edges ADD COLUMN semantic INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn("graph_verdict_queue", "review_reason")) {
    db().exec(`ALTER TABLE graph_verdict_queue ADD COLUMN review_reason TEXT`);
  }
  _graphSchemaReady = true;
}

export interface RefreshResult {
  scopeKey: string;
  nodes: number;
  edges: number;
  topics: number;
  /** Rendered outline line count the injection will show. */
  outlineLines: number;
}

/**
 * Rebuild the graph for one scope from the index in a single pass:
 * read rows → extract structural edges → replace the scope's edge set →
 * render + store the outline. Reads everything it needs up front so the
 * DELETE + INSERT sequence is short. The Markdown files are untouched.
 */
export function refreshGraph(scopeKey: string, cfg?: MyOMemoryConfig): RefreshResult {
  ensureSchema();
  // The index carries the chain as `superseded_by` (old → forward pointer,
  // §3.3); the frontmatter's back pointer (`supersedes` on the new file)
  // is not an indexed column. The graph derives the new → old direction
  // from the indexed one instead of adding yet another column the sync
  // layer must keep in lockstep.
  const rows = db()
    .prepare(
      `SELECT id, type, tags, content, status, superseded_by, derived_from
       FROM memories WHERE scope_key = ?`,
    )
    .all(scopeKey) as Array<{
    id: string;
    type: string;
    tags: string;
    content: string;
    status: string;
    superseded_by: string | null;
    derived_from: string | null;
  }>;
  // new → old: every row pointing forward via superseded_by means the
  // TARGET of that pointer is a newer memory that superseded it.
  const supersedesByTarget = new Map<string, string>();
  for (const r of rows) {
    if (r.superseded_by && r.superseded_by !== r.id) supersedesByTarget.set(r.superseded_by, r.id);
  }

  const nodes: GraphNode[] = rows.map((r) => ({
    id: r.id,
    status: r.status,
    type: r.type,
    tags: r.tags ? r.tags.split(",").map((t) => t.trim()).filter(Boolean) : [],
    body: r.content,
    supersedes: supersedesByTarget.get(r.id) ?? null,
    derived_from: r.derived_from,
    snippet: r.content.replace(/\s+/g, " ").trim().slice(0, 140),
  }));

  const edges: GraphEdge[] = extractEdges(nodes);

  const d = db();
  d.exec("BEGIN");
  try {
    // D102 (llm-half §8): the rebuild snapshots accepted semantic edges
    // BEFORE the DELETE and re-inserts them after — a write-path refresh
    // preserves them, it does not create them. Only rows whose endpoint
    // was superseded or retracted are dropped (the supersede chain
    // already says what they said); a missing endpoint is kept, like a
    // dangling structural edge, and stays lint-visible.
    const semanticBefore = d
      .prepare(
        `SELECT from_id, to_id, edge_type, provenance, confidence, via
         FROM graph_edges WHERE scope_key = ? AND semantic = 1`,
      )
      .all(scopeKey) as Array<{
      from_id: string;
      to_id: string;
      edge_type: string;
      provenance: string;
      confidence: string;
      via: string;
    }>;
    const statusById = new Map(rows.map((r) => [r.id, r.status]));
    const droppedSemantic = (e: { from_id: string; to_id: string }): boolean => {
      const s = statusById.get(e.from_id);
      if (s === "superseded" || s === "retracted") return true;
      const t = statusById.get(e.to_id);
      return t === "superseded" || t === "retracted";
    };
    const semanticKept = semanticBefore.filter((e) => !droppedSemantic(e));

    d.prepare(`DELETE FROM graph_edges WHERE scope_key = ?`).run(scopeKey);
    const insert = d.prepare(
      `INSERT OR IGNORE INTO graph_edges
       (scope_key, from_id, to_id, edge_type, provenance, confidence, via, semantic)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of edges) {
      insert.run(scopeKey, e.from, e.to, e.type, e.provenance, e.confidence, e.via, 0);
    }
    for (const e of semanticKept) {
      insert.run(scopeKey, e.from_id, e.to_id, e.edge_type, e.provenance, e.confidence, e.via, 1);
    }
    const totalEdges = edges.length + semanticKept.length;

    // The outline compiles the VISIBLE set (active memories — superseded
    // versions are history, not "what is in memory"; §20.4's query side
    // keeps the full graph including chains).
    const visible = nodes.filter((n) => n.status === "active");
    const visibleIds = new Set(visible.map((n) => n.id));
    const visibleEdges = edges.filter(
      (e) => visibleIds.has(e.from) && visibleIds.has(e.to),
    );
    const linesCfg = cfg ?? { graphOutlineLines: 10 } as MyOMemoryConfig;
    const rendered = renderOutline(visible, visibleEdges, {
      maxLines: linesCfg.graphOutlineLines ?? 10,
    });
    d.prepare(
      `INSERT INTO graph_meta (scope_key, built_at, node_count, edge_count, outline, outline_ids)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         built_at = excluded.built_at,
         node_count = excluded.node_count,
         edge_count = excluded.edge_count,
         outline = excluded.outline,
         outline_ids = excluded.outline_ids`,
    ).run(
      scopeKey,
      new Date().toISOString(),
      nodes.length,
      totalEdges,
      rendered.lines.join("\n"),
      JSON.stringify(rendered.exposureIds),
    );
    d.exec("COMMIT");
    return {
      scopeKey,
      nodes: nodes.length,
      edges: totalEdges,
      topics: rendered.topics.length,
      outlineLines: rendered.lines.length,
    };
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/**
 * The write-path ingest hook (§20.4): deterministic extraction is cheap at
 * memory-store sizes, so every mutating surface refreshes the project
 * graph right after its write. Never throws — the memory write is the
 * source of truth and must not fail on a derived-layer hiccup; problems
 * say so on stderr like every other diagnostic. Personal scope no-ops.
 */
export function refreshGraphQuiet(scopeKey: string, cfg?: MyOMemoryConfig): boolean {
  if (!scopeKey || scopeKey === PERSONAL_SCOPE.key) return false;
  try {
    refreshGraph(scopeKey, cfg);
    return true;
  } catch (e) {
    console.error(
      `[open-memex] graph refresh failed (outlines and graph queries may be stale): ${(e as Error).message}`,
    );
    return false;
  }
}

export interface StoredGraph {
  builtAt: string;
  nodes: number;
  edges: number;
  outline: string;
  outlineIds: string[];
}

/**
 * Read the stored graph, building it first when never built (lazy first
 * ingest so a fresh install shows the outline on turn one without waiting
 * for an explicit `graph build`). Refresh is quiet — a failed derived-layer
 * build yields null and the injection proceeds without it.
 */
export function ensureGraph(scopeKey: string, cfg?: MyOMemoryConfig): StoredGraph | null {
  ensureSchema();
  const has = db()
    .prepare(`SELECT built_at FROM graph_meta WHERE scope_key = ?`)
    .get(scopeKey) as { built_at: string } | undefined;
  if (!has) refreshGraphQuiet(scopeKey, cfg);
  return getStoredGraph(scopeKey);
}

/** Read the stored outline for a scope, or null when never built. */
export function getStoredGraph(scopeKey: string): StoredGraph | null {
  ensureSchema();
  const row = db()
    .prepare(
      `SELECT built_at, node_count, edge_count, outline, outline_ids
       FROM graph_meta WHERE scope_key = ?`,
    )
    .get(scopeKey) as
    | { built_at: string; node_count: number; edge_count: number; outline: string; outline_ids: string }
    | undefined;
  if (!row) return null;
  let ids: string[] = [];
  try {
    ids = JSON.parse(row.outline_ids) as string[];
  } catch {
    ids = [];
  }
  return {
    builtAt: row.built_at,
    nodes: row.node_count,
    edges: row.edge_count,
    outline: row.outline,
    outlineIds: ids,
  };
}

/** All edges for a scope (query layer input). */
export function loadGraphEdges(scopeKey: string): GraphEdge[] {
  ensureSchema();
  const rows = db()
    .prepare(
      `SELECT from_id, to_id, edge_type, provenance, confidence, via, semantic
       FROM graph_edges WHERE scope_key = ?`,
    )
    .all(scopeKey) as Array<{
    from_id: string;
    to_id: string;
    edge_type: GraphEdge["type"];
    provenance: GraphEdge["provenance"];
    confidence: GraphEdge["confidence"];
    via: string;
    semantic: number;
  }>;
  return rows.map((r) => ({
    from: r.from_id,
    to: r.to_id,
    type: r.edge_type,
    provenance: r.provenance,
    confidence: r.confidence,
    via: r.via,
    semantic: r.semantic === 1,
  }));
}

/** All nodes for a scope, as the query/lint layers see them. */
export function loadGraphNodes(scopeKey: string): GraphNode[] {
  const rows = db()
    .prepare(
      `SELECT id, type, tags, content, status, superseded_by, canonical_ref FROM memories WHERE scope_key = ?`,
    )
    .all(scopeKey) as Array<{ id: string; type: string; tags: string; content: string; status: string; superseded_by: string | null; canonical_ref: string }>;
  // Same derivation as refreshGraph: a row's `superseded_by` points forward
  // (old → new), so the target of that pointer is the newer memory that
  // superseded it. The admissibility check reads this for rule 4.
  const supersedesByTarget = new Map<string, string>();
  for (const r of rows) {
    if (r.superseded_by && r.superseded_by !== r.id) supersedesByTarget.set(r.superseded_by, r.id);
  }
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    type: r.type,
    tags: r.tags ? r.tags.split(",").map((t) => t.trim()).filter(Boolean) : [],
    body: r.content,
    supersedes: supersedesByTarget.get(r.id) ?? null,
    canonicalRef: r.canonical_ref ? r.canonical_ref : undefined,
  }));
}

/**
 * Every id in the store across scopes (lint's cross-scope set): a propose
 * copy's derived_from legitimately points at the personal original, which
 * is not a node in the project graph — lint must skip it, not report it.
 */
export function loadAllMemoryIds(): string[] {
  ensureSchema();
  const rows = db()
    .prepare(`SELECT id FROM memories`)
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Verdict ingress staging (llm-half §4/§8, D97)
// ---------------------------------------------------------------------------

export interface StagedVerdict {
  id: string;
  scopeKey: string;
  from: string;
  to: string;
  type: string;
  confidence: Confidence;
  modelConfidence: string | null;
  spanFrom: string;
  spanTo: string;
  relation: string;
  resolution: string;
  status: string;
  /** Human's decline reason (D102); null while pending or when accepted. */
  reviewReason: string | null;
  createdAt: string;
}

type VerdictRow = {
  id: string;
  scope_key: string;
  from_id: string;
  to_id: string;
  edge_type: string;
  confidence: Confidence;
  model_confidence: string | null;
  span_from: string;
  span_to: string;
  relation: string;
  resolution: string;
  status: string;
  review_reason: string | null;
  created_at: string;
};

function rowToStaged(r: VerdictRow): StagedVerdict {
  return {
    id: r.id,
    scopeKey: r.scope_key,
    from: r.from_id,
    to: r.to_id,
    type: r.edge_type,
    confidence: r.confidence,
    modelConfidence: r.model_confidence,
    spanFrom: r.span_from,
    spanTo: r.span_to,
    relation: r.relation,
    resolution: r.resolution,
    status: r.status,
    reviewReason: r.review_reason,
    createdAt: r.created_at,
  };
}

/**
 * Stage one admissible verdict in the review queue. Idempotent per
 * (from, to, type) for identical content: a second verdict on a pair
 * already pending returns the existing row instead of staging a
 * duplicate — the human reviews the pair once. A re-stage with
 * DIFFERENT content (spans, relation, or resolution) is a conflict,
 * not a silent no-op: it returns the existing row with conflict true
 * so the caller can report it (the CLI exits 1 naming the staged row).
 * Callers must run `checkAdmissibility` first; this function stages,
 * it does not re-check. modelConfidence is recorded, never compared.
 */
export function stageVerdict(
  scopeKey: string,
  verdict: SemanticVerdict,
  cappedConfidence: Confidence,
): { staged: StagedVerdict; alreadyStaged: boolean; conflict: boolean } {
  ensureSchema();
  const existing = db()
    .prepare(
      `SELECT * FROM graph_verdict_queue
       WHERE scope_key = ? AND from_id = ? AND to_id = ? AND edge_type = ? AND status = 'pending'`,
    )
    .get(scopeKey, verdict.from, verdict.to, verdict.type) as VerdictRow | undefined;
  if (existing) {
    const same =
      existing.span_from === verdict.spanFrom &&
      existing.span_to === verdict.spanTo &&
      existing.relation === verdict.relation &&
      existing.resolution === (verdict.resolution ?? "unresolved");
    // Identical re-stage refreshes the recorded confidence: the first
    // value is not immutable metadata, the latest model verdict is.
    if (same && verdict.modelConfidence != null && existing.model_confidence !== verdict.modelConfidence) {
      db()
        .prepare(`UPDATE graph_verdict_queue SET model_confidence = ? WHERE id = ?`)
        .run(verdict.modelConfidence, existing.id);
      existing.model_confidence = verdict.modelConfidence;
    }
    return { staged: rowToStaged(existing), alreadyStaged: true, conflict: !same };
  }
  const id = ulid();
  const createdAt = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO graph_verdict_queue
       (id, scope_key, from_id, to_id, edge_type, confidence, model_confidence,
        span_from, span_to, relation, resolution, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      id,
      scopeKey,
      verdict.from,
      verdict.to,
      verdict.type,
      cappedConfidence,
      verdict.modelConfidence ?? null,
      verdict.spanFrom,
      verdict.spanTo,
      verdict.relation,
      verdict.resolution ?? "unresolved",
      createdAt,
    );
  const row = db()
    .prepare(`SELECT * FROM graph_verdict_queue WHERE id = ?`)
    .get(id) as VerdictRow;
  return { staged: rowToStaged(row), alreadyStaged: false, conflict: false };
}

/** Pending staged verdicts for a scope, oldest first. */
export function listStagedVerdicts(scopeKey: string): StagedVerdict[] {
  ensureSchema();
  const rows = db()
    .prepare(
      `SELECT * FROM graph_verdict_queue
       WHERE scope_key = ? AND status = 'pending' ORDER BY created_at ASC, id ASC`,
    )
    .all(scopeKey) as VerdictRow[];
  return rows.map(rowToStaged);
}

// ---------------------------------------------------------------------------
// Verdict review (llm-half §4/§8, D102) — the human is the only writer
// of semantic edges, through `graph review`.
// ---------------------------------------------------------------------------

/** One staged verdict by queue id (any status), or undefined. */
export function getStagedVerdict(scopeKey: string, id: string): StagedVerdict | undefined {
  ensureSchema();
  const row = db()
    .prepare(`SELECT * FROM graph_verdict_queue WHERE scope_key = ? AND id = ?`)
    .get(scopeKey, id) as VerdictRow | undefined;
  return row ? rowToStaged(row) : undefined;
}

/**
 * Unordered pair keys for every verdict ever staged in this scope
 * (pending or decided). Candidate generation excludes them: a pending
 * pair is already under review, and a declined pair was already refused
 * by a human — re-proposing it on every run would nag. The agent can
 * still stage a fresh verdict directly with `graph verdict`.
 */
export function listVerdictQueuePairKeys(scopeKey: string): Set<string> {
  ensureSchema();
  const rows = db()
    .prepare(`SELECT from_id, to_id FROM graph_verdict_queue WHERE scope_key = ?`)
    .all(scopeKey) as Array<{ from_id: string; to_id: string }>;
  return new Set(rows.map((r) => candidatePairKey(r.from_id, r.to_id)));
}

export interface ReviewResult {
  ok: boolean;
  reason: string;
  verdict?: StagedVerdict;
  /** The edge written by an accept (INFERRED / high / semantic). */
  edge?: GraphEdge;
}

/**
 * Accept a staged verdict: the edge enters the graph. Only a human
 * accept promotes an edge to `high` — the staged row's capped `medium`
 * is the model's ceiling, never the accepted confidence (D97 §4).
 * The verdict is re-checked against fresh nodes first: an endpoint
 * superseded or retracted since staging no longer satisfies rule 1,
 * so the accept refuses and the row stays pending for an explicit
 * decline. Idempotent: accepting an already-accepted row reports it,
 * it does not write a second edge (the edge PK + INSERT OR IGNORE
 * agree). Callers refresh the graph after a successful accept so the
 * stored edge count stays current.
 */
export function acceptStagedVerdict(
  scopeKey: string,
  id: string,
  nodes: GraphNode[],
): ReviewResult {
  ensureSchema();
  const row = db()
    .prepare(`SELECT * FROM graph_verdict_queue WHERE scope_key = ? AND id = ?`)
    .get(scopeKey, id) as VerdictRow | undefined;
  if (!row) return { ok: false, reason: `no staged verdict ${id} in this scope` };
  if (row.status !== "pending") {
    return { ok: false, reason: `verdict ${id} is already ${row.status}` };
  }
  const verdict: SemanticVerdict = {
    from: row.from_id,
    to: row.to_id,
    type: row.edge_type as SemanticVerdict["type"],
    spanFrom: row.span_from,
    spanTo: row.span_to,
    relation: row.relation,
    resolution: row.resolution as SemanticVerdict["resolution"],
    modelConfidence: row.model_confidence ?? undefined,
  };
  const check = checkAdmissibility(verdict, nodes);
  if (!check.admissible) {
    return { ok: false, reason: `no longer admissible: ${check.reason}` };
  }
  const edge: GraphEdge = {
    from: row.from_id,
    to: row.to_id,
    type: row.edge_type as GraphEdge["type"],
    provenance: "INFERRED",
    confidence: "high",
    via: `verdict:${row.id}`,
    semantic: true,
  };
  db()
    .prepare(
      `INSERT OR IGNORE INTO graph_edges
       (scope_key, from_id, to_id, edge_type, provenance, confidence, via, semantic)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(scopeKey, edge.from, edge.to, edge.type, edge.provenance, edge.confidence, edge.via);
  db().prepare(`UPDATE graph_verdict_queue SET status = 'accepted' WHERE id = ?`).run(id);
  return { ok: true, reason: "accepted", verdict: rowToStaged({ ...row, status: "accepted" }), edge };
}

/**
 * Decline a staged verdict: drop with the reason, counted. The row is
 * kept (status + reason) as the audit trail — declining deletes
 * nothing, and a later fresh verdict on the same pair can still be
 * staged. Idempotent: declining an already-decided row reports it.
 */
export function declineStagedVerdict(
  scopeKey: string,
  id: string,
  reason?: string,
): ReviewResult {
  ensureSchema();
  const row = db()
    .prepare(`SELECT * FROM graph_verdict_queue WHERE scope_key = ? AND id = ?`)
    .get(scopeKey, id) as VerdictRow | undefined;
  if (!row) return { ok: false, reason: `no staged verdict ${id} in this scope` };
  if (row.status !== "pending") {
    return { ok: false, reason: `verdict ${id} is already ${row.status}` };
  }
  const reviewReason = reason && reason.trim() ? reason.trim() : "declined by human review";
  db()
    .prepare(`UPDATE graph_verdict_queue SET status = 'declined', review_reason = ? WHERE id = ?`)
    .run(reviewReason, id);
  return {
    ok: true,
    reason: reviewReason,
    verdict: rowToStaged({ ...row, status: "declined", review_reason: reviewReason }),
  };
}
