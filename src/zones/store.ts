/**
 * Three-tier memory zones — store-facing half (D101).
 *
 * Loads policy inputs from the index, computes zones per scope, stages
 * the working set, owns the durability table, and assembles the report
 * data. The policy itself is pure (src/zones/policy.ts); the rendering
 * is pure (src/zones/report.ts).
 *
 * Discipline notes:
 * - Zones are DERIVED state: computed from counters + rules on every
 *   read, never stored as a zone assignment. There is no "apply zones"
 *   step — the computation IS the state.
 * - The durability table follows the D77 discipline: created IF NOT
 *   EXISTS beside the rebuildable index, never dropped by a rebuild
 *   (durability has no Markdown source to rebuild from — the pin is
 *   the only durable flag that lives in frontmatter, Q5 decided).
 * - Staging never records a retrieval (record: false / no record call):
 *   it is a background computation, not an explicit search, and v1 is
 *   observation-only — staging must not manufacture the reuse it
 *   measures (§4 counting rule).
 * - Pin/unpin write through atomicWriteTextSync via writeMemoryFile,
 *   like every other memory-file write (AGENTS.md).
 */

import fs from "node:fs";
import path from "node:path";
import { db } from "../store/db.ts";
import { runAudit } from "../store/audit.ts";
import { loadGraphNodes, loadGraphEdges, loadAllMemoryIds, getStoredGraph, refreshGraphQuiet } from "../store/graph.ts";
import { lintGraph } from "../graph/lint.ts";
import { search, type SearchHit } from "../retrieve/search.ts";
import { findMemoryFile } from "../store/lifecycle.ts";
import { writeMemoryFile } from "../store/markdown.ts";
import { upsertFromFile } from "../store/sync.ts";
import { paths } from "../paths.ts";
import {
  ZONE_PARAMS,
  computeZone,
  applyHotBudget,
  reuseRateFor,
  estimateTokens,
  usefulIntervalHistogram,
  buildReviewQueue,
  consolidationCandidates,
  type Zone,
  type ZoneInput,
  type ZoneParams,
  type ZoneResult,
  type HotResident,
  type StagedEntry,
  type ConsolidationCandidate,
  type ReviewQueueEntry,
} from "./policy.ts";
import type { ZoneReportData, ZoneScopeDistribution, StagedRow } from "./report.ts";

/** A policy input plus the store fields the report needs. */
export interface ZoneRow extends ZoneInput {
  updatedAtMs: number;
  snippet: string;
}

export interface ZoneComputation {
  rows: ZoneRow[];
  results: Map<string, ZoneResult>;
  scopes: ZoneScopeDistribution[];
  hotResidents: { id: string; scopeKey: string; reason: string; pinned: boolean }[];
}

const DAY_MS = 86_400_000;

/** Load every memory in the given scopes with its D77 counters + durability. */
export function loadZoneInputs(scopeKeys: string[]): ZoneRow[] {
  if (scopeKeys.length === 0) return [];
  const rows = db()
    .prepare(
      `SELECT m.id, m.scope_key, m.scope, m.status, m.pinned, m.created_at, m.updated_at,
              length(m.content) AS content_chars, substr(m.content, 1, 240) AS snippet,
              COALESCE(u.retrieved_count, 0) AS retrieved_count,
              COALESCE(u.useful_self, 0) AS useful_self,
              COALESCE(u.useful_team, 0) AS useful_team,
              COALESCE(u.last_useful_at, '') AS last_useful_at,
              COALESCE(d.status, 'short') AS durability
       FROM memories m
       LEFT JOIN memory_usage u ON u.id = m.id
       LEFT JOIN durability d ON d.id = m.id
       WHERE m.scope_key IN (${scopeKeys.map(() => "?").join(",")})`,
    )
    .all(...(scopeKeys as unknown[])) as Array<{
    id: string;
    scope_key: string;
    scope: string;
    status: string;
    pinned: number;
    created_at: number;
    updated_at: number;
    content_chars: number;
    snippet: string;
    retrieved_count: number;
    useful_self: number;
    useful_team: number;
    last_useful_at: string;
    durability: string;
  }>;
  return rows.map((r) => {
    // Durability is sticky but lost by lifecycle events (§11.2): a
    // stored long-term flag on a non-active memory reads as short-term.
    const durability: "short" | "long" =
      r.durability === "long" && r.status === "active" ? "long" : "short";
    return {
      id: r.id,
      scopeKey: r.scope_key,
      scopeKind: r.scope === "personal" ? "personal" : "project",
      status: r.status as ZoneRow["status"],
      pinned: r.pinned === 1,
      retrievedCount: Number(r.retrieved_count) || 0,
      usefulSelf: Number(r.useful_self) || 0,
      usefulTeam: Number(r.useful_team) || 0,
      lastUsefulAt: r.last_useful_at ?? "",
      createdAtMs: Number(r.created_at) || 0,
      contentChars: Number(r.content_chars) || 0,
      durability,
      updatedAtMs: Number(r.updated_at) || 0,
      snippet: r.snippet ?? "",
    };
  });
}

/** Compute zones for every memory in the given scopes. */
export function computeZonesForScopes(
  scopeKeys: string[],
  labels: Map<string, string>,
  params: ZoneParams = ZONE_PARAMS,
  nowMs: number = Date.now(),
): ZoneComputation {
  const rows = loadZoneInputs(scopeKeys);
  const results = new Map<string, ZoneResult>();
  for (const row of rows) results.set(row.id, computeZone(row, params, nowMs));
  const scopes: ZoneScopeDistribution[] = scopeKeys.map((key) => {
    const inScope = rows.filter((r) => r.scopeKey === key);
    let hot = 0;
    let hotPinned = 0;
    let warm = 0;
    let cold = 0;
    for (const r of inScope) {
      const z = results.get(r.id)!.zone;
      if (z === "hot") {
        hot++;
        if (r.pinned) hotPinned++;
      } else if (z === "warm") warm++;
      else cold++;
    }
    return {
      label: labels.get(key) ?? key,
      scopeKey: key,
      hot,
      hotPinned,
      warm,
      cold,
      total: inScope.length,
    };
  });
  const hotResidents = rows
    .filter((r) => results.get(r.id)!.zone === "hot")
    .map((r) => ({
      id: r.id,
      scopeKey: r.scopeKey,
      reason: results.get(r.id)!.reason,
      pinned: r.pinned,
    }));
  return { rows, results, scopes, hotResidents };
}

// ---------------------------------------------------------------------------
// Working-set staging (spec §5, Q7 decided: scope-relative in v1)
// ---------------------------------------------------------------------------

export interface StagingResult {
  staged: StagedEntry[];
  /** Full rows for the staged ids (report rendering). */
  stagedRows: StagedRow[];
  /** Cold memories that matched the query but never stage (§5). */
  coldMatchesSkipped: number;
}

/**
 * Stage the working set for one project scope.
 *
 * Pool: Warm-zone, active memories only. Staging draws from Warm only —
 * a Cold memory never stages directly (§5); it must first return to
 * Warm on a useful mark. A Hot-resident memory is already in Hot and
 * needs no staging.
 *
 * With a query (the first user message, the upgrade path Q7 names),
 * staging ranks by BM25 through the existing search machinery,
 * scope-filtered. Without one — the v1 live path, where only the
 * project scope key exists — staging is scope-relative: the Warm pool
 * ranked by standing D77 signal (useful, retrieved, recency), i.e.
 * "what this project reaches for". Either way the staged memories keep
 * their home in Warm: staging is a load, not a move.
 *
 * Nothing here records a retrieval and nothing is injected — staging
 * is computed and logged only (§8, observation-only).
 */
export function stageWorkingSet(
  scopeKey: string,
  rows: ZoneRow[],
  results: Map<string, ZoneResult>,
  opts: { query?: string; limit?: number; params?: ZoneParams } = {},
): StagingResult {
  const params = opts.params ?? ZONE_PARAMS;
  const pool = rows.filter(
    (r) => r.scopeKey === scopeKey && results.get(r.id)?.zone === "warm" && r.status === "active",
  );
  const poolIds = new Set(pool.map((r) => r.id));
  const byId = new Map(pool.map((r) => [r.id, r]));
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 50));

  let ordered: { id: string; relevance: number | null }[];
  let coldMatchesSkipped = 0;
  if (opts.query) {
    const hits: SearchHit[] = search(opts.query, { scopeKeys: [scopeKey], limit: 50 });
    coldMatchesSkipped = hits.filter((h) => results.get(h.id)?.zone === "cold").length;
    ordered = hits
      .filter((h) => poolIds.has(h.id))
      .map((h) => ({ id: h.id, relevance: typeof h.score === "number" ? h.score : null }));
  } else {
    ordered = [...pool]
      .sort(
        (a, b) =>
          b.usefulSelf + b.usefulTeam - (a.usefulSelf + a.usefulTeam) ||
          b.retrievedCount - a.retrievedCount ||
          b.updatedAtMs - a.updatedAtMs,
      )
      .map((r) => ({ id: r.id, relevance: null }));
  }
  const staged: StagedEntry[] = ordered.slice(0, limit).map((o) => ({
    id: o.id,
    relevance: o.relevance,
    tokens: estimateTokens(byId.get(o.id)!.contentChars, params),
  }));
  const stagedRows: StagedRow[] = staged.map((s) => {
    const row = byId.get(s.id)!;
    return {
      id: s.id,
      via: s.relevance !== null ? "query" : "standing-signal",
      tokens: s.tokens,
      snippet: row.snippet,
    };
  });
  return { staged, stagedRows, coldMatchesSkipped };
}

// ---------------------------------------------------------------------------
// Durability store (§11) — index-only, survives rebuilds (D77 discipline)
// ---------------------------------------------------------------------------

export function getDurability(id: string): "short" | "long" {
  const row = db()
    .prepare(`SELECT status FROM durability WHERE id = ?`)
    .get(id) as { status: string } | undefined;
  return row?.status === "long" ? "long" : "short";
}

export function setDurability(id: string, status: "short" | "long"): void {
  db()
    .prepare(
      `INSERT INTO durability (id, status, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
    )
    .run(id, status, new Date().toISOString());
}

/**
 * Human confirmation of the verified bar (Q8 decided): mark short-term
 * memories as long-term Knowledge. Only active memories can be
 * confirmed — durability is lost by lifecycle events (§11.2), so a
 * superseded/deprecated/retracted/archived memory is refused, and an
 * already-long-term memory is reported, not re-written. The caller
 * prints the verified-bar checklist the human just asserted.
 */
export function confirmLongTerm(ids: string[]): { id: string; outcome: "confirmed" | "already-long" | "refused"; detail: string }[] {
  const out: { id: string; outcome: "confirmed" | "already-long" | "refused"; detail: string }[] = [];
  for (const id of ids) {
    const mf = findMemoryFile(id);
    if (!mf) {
      out.push({ id, outcome: "refused", detail: "no memory with that id" });
      continue;
    }
    if (mf.fm.status !== "active") {
      out.push({ id, outcome: "refused", detail: `status is ${mf.fm.status} — durability is lost by lifecycle events, not granted to them` });
      continue;
    }
    if (getDurability(id) === "long") {
      out.push({ id, outcome: "already-long", detail: "already long-term Knowledge" });
      continue;
    }
    setDurability(id, "long");
    out.push({ id, outcome: "confirmed", detail: "short-term → long-term Knowledge (verified bar asserted by a human)" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pins (Q5 decided: frontmatter boolean — Markdown is source of truth)
// ---------------------------------------------------------------------------

export function pinMemory(id: string): { id: string; pinned: boolean; detail: string } {
  const mf = findMemoryFile(id);
  if (!mf) throw new Error(`no memory found with id "${id}".`);
  if (mf.fm.pinned === true) return { id, pinned: true, detail: "already pinned" };
  const now = new Date().toISOString();
  const fm = { ...mf.fm, pinned: true, updated_at: now };
  const { filePath, mtimeMs } = writeMemoryFile(fm, mf.body);
  upsertFromFile({ fm, body: mf.body, filePath, mtimeMs });
  // AGENTS.md: every mutating path refreshes the graph in the same change
  // (pinned is not a graph input today, but the path must not silently
  // become one that skips the refresh).
  refreshGraphQuiet(fm.scope_key);
  return { id, pinned: true, detail: "pinned — Hot resident, survives rebuilds" };
}

export function unpinMemory(id: string): { id: string; pinned: boolean; detail: string } {
  const mf = findMemoryFile(id);
  if (!mf) throw new Error(`no memory found with id "${id}".`);
  if (mf.fm.pinned !== true) return { id, pinned: false, detail: "not pinned" };
  const now = new Date().toISOString();
  const fm = { ...mf.fm, pinned: false, updated_at: now };
  const { filePath, mtimeMs } = writeMemoryFile(fm, mf.body);
  upsertFromFile({ fm, body: mf.body, filePath, mtimeMs });
  refreshGraphQuiet(fm.scope_key);
  return { id, pinned: false, detail: "unpinned — back to evidence-earned residence" };
}

// ---------------------------------------------------------------------------
// Staging-eval measurement record (last run, for sync-status)
// ---------------------------------------------------------------------------

export interface StagingEvalRecord {
  recallAt5: number;
  queries: number;
  measuredAt: string;
  flipBar: number;
}

function stagingEvalPath(rootDir?: string): string {
  return path.join(rootDir ?? paths().root, "staging-eval.json");
}

export function readLastStagingEval(): StagingEvalRecord | null {
  try {
    const raw = fs.readFileSync(stagingEvalPath(), "utf8");
    const parsed = JSON.parse(raw) as StagingEvalRecord;
    if (
      typeof parsed.recallAt5 !== "number" ||
      typeof parsed.queries !== "number" ||
      typeof parsed.measuredAt !== "string" ||
      typeof parsed.flipBar !== "number"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Best-effort: a failed write never breaks the eval that measured it. */
export function writeStagingEval(record: StagingEvalRecord, rootDir?: string): void {
  try {
    fs.writeFileSync(stagingEvalPath(rootDir), JSON.stringify(record, null, 2), "utf8");
  } catch {
    /* advisory — never fail an eval over it */
  }
}

// ---------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------

export interface LoadZoneReportOptions {
  /** Staging query when one exists (first user message); without one,
   *  staging is scope-relative (Q7). */
  query?: string;
  params?: ZoneParams;
  nowMs?: number;
}

/** Assemble everything `open-memex zones` and the sync-status zones block print. */
export function loadZoneReportData(
  scopes: ReadonlyArray<{ scopeKey: string; label: string }>,
  opts: LoadZoneReportOptions = {},
): ZoneReportData {
  const params = opts.params ?? ZONE_PARAMS;
  const nowMs = opts.nowMs ?? Date.now();
  const keys = scopes.map((s) => s.scopeKey);
  const labels = new Map(scopes.map((s) => [s.scopeKey, s.label]));
  const { rows, results, scopes: dist, hotResidents } = computeZonesForScopes(keys, labels, params, nowMs);

  // Staging runs for the project scope only (the working set belongs to
  // the project, §2.4); the personal scope has residents but no staging.
  const projectScope = scopes.find((s) => s.scopeKey.startsWith("project__"));
  let stagedRows: StagedRow[] = [];
  let coldMatchesSkipped = 0;
  let evictedResidents: { id: string; reason: string }[] = [];
  let trimmedStaged: { id: string; reason: string }[] = [];
  const zoneOf = (id: string): Zone => results.get(id)?.zone ?? "warm";
  if (projectScope) {
    const staging = stageWorkingSet(projectScope.scopeKey, rows, results, {
      query: opts.query,
      params,
    });
    coldMatchesSkipped = staging.coldMatchesSkipped;
    // Shared Hot budget within the project scope (§3): residents +
    // staged working set, pins never evicted.
    const residents: HotResident[] = rows
      .filter((r) => r.scopeKey === projectScope.scopeKey && results.get(r.id)?.zone === "hot")
      .map((r) => ({
        id: r.id,
        pinned: r.pinned,
        useful: r.usefulSelf + r.usefulTeam,
        reuseRate: reuseRateFor(r),
        updatedAtMs: r.updatedAtMs,
        tokens: estimateTokens(r.contentChars, params),
      }));
    const ev = applyHotBudget(residents, staging.staged, params);
    evictedResidents = ev.evictedResidents.map((r) => ({
      id: r.id,
      reason: `lowest signal (useful=${r.useful})`,
    }));
    const keptStaged = new Set(ev.keptStaged.map((s) => s.id));
    trimmedStaged = staging.staged
      .filter((s) => !keptStaged.has(s.id))
      .map((s) => ({ id: s.id, reason: "lowest task-relevance" }));
    stagedRows = staging.stagedRows.filter((s) => keptStaged.has(s.id));
  }
  // Personal-scope Hot budget (residents only, no staging there).
  const personalScope = scopes.find((s) => s.scopeKey === "personal");
  if (personalScope) {
    const residents: HotResident[] = rows
      .filter((r) => r.scopeKey === personalScope.scopeKey && results.get(r.id)?.zone === "hot")
      .map((r) => ({
        id: r.id,
        pinned: r.pinned,
        useful: r.usefulSelf + r.usefulTeam,
        reuseRate: reuseRateFor(r),
        updatedAtMs: r.updatedAtMs,
        tokens: estimateTokens(r.contentChars, params),
      }));
    const ev = applyHotBudget(residents, [], params);
    evictedResidents.push(
      ...ev.evictedResidents.map((r) => ({ id: r.id, reason: `lowest signal (useful=${r.useful})` })),
    );
  }

  // Useful-interval histogram: creation → last useful, for memories
  // that ever proved useful (D77 keeps only the latest timestamp — see
  // policy.ts for why this is the observable interval).
  const intervals = rows
    .filter((r) => r.usefulSelf + r.usefulTeam > 0 && r.lastUsefulAt)
    .map((r) => ({
      daysToLastUseful: Math.max(
        0,
        Math.floor((Date.parse(r.lastUsefulAt) - r.createdAtMs) / DAY_MS),
      ),
    }));
  const histogram = usefulIntervalHistogram(intervals);

  // Review queue: aged non-active + audit stale + audit near-dups +
  // graph-lint stale (only when a graph is already stored — loading the
  // stored graph never builds one; a never-built scope simply has no
  // lint findings in v1).
  const audit = (() => {
    try {
      return runAudit(keys);
    } catch {
      return null;
    }
  })();
  const lintStale: { id: string; scopeKey: string; other: string }[] = [];
  if (projectScope && getStoredGraph(projectScope.scopeKey)) {
    try {
      const findings = lintGraph(
        loadGraphNodes(projectScope.scopeKey),
        loadGraphEdges(projectScope.scopeKey),
        loadAllMemoryIds(),
      );
      for (const f of findings) {
        if (f.kind === "stale") {
          lintStale.push({ id: f.id, scopeKey: projectScope.scopeKey, other: f.other ?? "" });
        }
      }
    } catch {
      /* lint is advisory — a failure must not lose the zones report */
    }
  }
  const reviewQueue = buildReviewQueue(
    {
      agedNonActive: rows
        .filter(
          (r) =>
            (r.status === "superseded" || r.status === "deprecated") &&
            nowMs - r.updatedAtMs > params.decayWindowDays * DAY_MS,
        )
        .map((r) => ({
          id: r.id,
          scopeKey: r.scopeKey,
          status: r.status,
          ageDays: Math.floor((nowMs - r.updatedAtMs) / DAY_MS),
        })),
      auditStale: (audit?.stale ?? []).map((s) => ({ id: s.id, scopeKey: s.scopeKey, ageDays: s.ageDays })),
      auditDuplicatePairs: (audit?.duplicatePairs ?? []).map((p) => ({
        a: p.a,
        b: p.b,
        scopeKey: p.scopeKey,
        score: p.score,
      })),
      lintStale,
    },
    zoneOf,
  );
  const reviewQueueTotal =
    rows.filter(
      (r) =>
        (r.status === "superseded" || r.status === "deprecated") &&
        nowMs - r.updatedAtMs > params.decayWindowDays * DAY_MS,
    ).length +
    (audit?.stale.length ?? 0) +
    (audit?.duplicatePairs.length ?? 0) +
    lintStale.length;

  const proposals: ConsolidationCandidate[] = consolidationCandidates(rows, params);

  return {
    scopes: dist,
    hotResidents,
    histogram,
    decayWindowDays: params.decayWindowDays,
    stagingEval: readLastStagingEval(),
    staged: stagedRows,
    stagedScopeLabel: projectScope?.label ?? "this project",
    coldMatchesSkipped,
    reviewQueue,
    reviewQueueTotal,
    proposals,
    proposalsTotal: proposals.length,
    evictedResidents,
    trimmedStaged,
  };
}
