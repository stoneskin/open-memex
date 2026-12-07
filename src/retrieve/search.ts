import { db } from "../store/db.ts";
import { toFtsQuery } from "./query.ts";
import { BM25_WEIGHTS } from "./weights.ts";
import {
  loadAliasEntries,
  planAliasExpansions,
  mergeRounds,
} from "./alias-memory.ts";
import { recordRetrieved, loadUsageForIds, usefulCount } from "../store/usage.ts";
import {
  applyFeedbackRanking,
  FEEDBACK_MIN_RETRIEVED,
  DEFAULT_FEEDBACK_BAND_RATIO,
  type FeedbackHitInfo,
  type FeedbackSignal,
} from "./feedback.ts";

/** D83: which indexed column a hit's match came from. */
export type MatchedVia = "body" | "alias" | "expansion" | "other";

export interface SearchHit {
  id: string;
  scope_key: string;
  project_name: string;
  type: string;
  tags: string[];
  /** D61: capture-time aliases stored on this memory (search hits only).
   *  D83: user/authored only — D80 derived variants live in `expansions`. */
  aliases: string[];
  /** D83: which FTS column produced this hit's match — `body`, `alias`,
   *  `expansion`, or `other` (tags/type/cjk). Surfaces in `search --explain`
   *  so a surprising rank can be traced to the column that caused it. */
  matchedVia: MatchedVia;
  snippet: string;
  score: number;
  updated_at: number;
  status: string;
  review_state: string;
  /** D68: provenance + creation time for the plain-language inventory. */
  source: string;
  created_at: number;
  /**
   * D37/D39: pointer to the authoritative doc for a `reference` memory.
   * Carried through from the index so the inventory line can show it;
   * the search path never selects it (undefined there). Never resolved.
   */
  canonical_ref?: string;
  /**
   * D79: present only when feedback weighting ran for this search. `promoted`
   * is how many places this hit moved up (0 = stayed put); a negative value
   * would mean it moved down, which the band sort never does.
   */
  feedback?: FeedbackHitInfo & { promoted: number };
}

interface RawRow {
  id: string;
  scope_key: string;
  project_name: string;
  type: string;
  tags: string;
  aliases?: string;
  /** D83: D80 index-time synonym/translation variants — derived, never user-authored. */
  expansions?: string;
  /** D83: per-column FTS highlight, so attribution knows which column matched. */
  alias_hl?: string;
  exp_hl?: string;
  updated_at: number;
  snippet: string;
  score: number;
  status: string;
  superseded_by: string | null;
  review_state: string;
  source?: string;
  created_at?: number;
  /** D37/D39: canonical_ref — selected by list(), not by the FTS path. */
  canonical_ref?: string;
}

function toHit(r: RawRow): SearchHit {
  const aliases = r.aliases ? r.aliases.split(",").map((a) => a.trim()).filter(Boolean) : [];
  let snippet = r.snippet ?? "";
  // D83: attribution is per-column now. The aliases column holds only
  // user/authored phrasings (D61); the expansions column holds D80 derived
  // variants. Say which one matched — the hit otherwise looks unrelated to
  // the query when the body shows no highlight.
  const hlTerms = (s: string | undefined): string[] => {
    if (!s) return [];
    const m = s.match(/\[([^\]]+)\]/g);
    return m ? [...new Set(m.map((x) => x.slice(1, -1)))] : [];
  };
  const aliasTerms = hlTerms(r.alias_hl);
  const expTerms = hlTerms(r.exp_hl);
  // D83: attribute the hit to the column that matched, so `--explain` can
  // trace an unexpected rank. Order matters: a body highlight is the most
  // direct evidence, then an authored alias, then a derived expansion.
  const matchedVia: MatchedVia = /\[[^\]]+\]/.test(snippet)
    ? "body"
    : aliasTerms.length > 0
      ? "alias"
      : expTerms.length > 0
        ? "expansion"
        : "other";
  if (aliasTerms.length > 0 && aliases.length > 0) {
    snippet += ` (aka: ${aliases.join(", ")})`;
  } else if (expTerms.length > 0) {
    snippet += ` (synonym: ${expTerms.join(", ")})`;
  } else if (aliases.length > 0 && !/\[[^\]]+\]/.test(snippet)) {
    // Match came through another column (tags/type/cjk) — the authored
    // aliases are still honest context for the hit.
    snippet += ` (aka: ${aliases.join(", ")})`;
  }
  return {
    id: r.id,
    scope_key: r.scope_key,
    project_name: r.project_name,
    type: r.type,
    tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
    aliases,
    matchedVia,
    snippet,
    score: r.score,
    updated_at: r.updated_at,
    status: r.status,
    review_state: r.review_state ?? "draft",
    source: r.source ?? "",
    created_at: r.created_at ?? r.updated_at ?? 0,
    // D37/D39: present on list() rows; undefined on search rows.
    ...(r.canonical_ref ? { canonical_ref: r.canonical_ref } : {}),
  };
}

/**
 * D30: review-state ranking tiers for shared (project) memories.
 * Reviewed knowledge (approved/published) outranks unreviewed outbox drafts;
 * personal memories are always `draft` by design and are NOT demoted.
 * Stable: order within a tier keeps the incoming score/recency order.
 *
 * Exported for the D96 cross-lingual rerank, which must reorder inside a
 * tier block only.
 */
export function hitReviewTier(h: Pick<SearchHit, "scope_key" | "review_state">): number {
  if (h.scope_key === "personal") return 1;
  if (h.review_state === "approved" || h.review_state === "published") return 0;
  if (h.review_state === "draft" || h.review_state === "rejected") return 2;
  return 1; // proposed and anything unexpected
}

function reviewTier(r: RawRow): number {
  return hitReviewTier(r);
}

/** D30: `[draft]` / `[proposed]` / … marker for project memories.
 *  Personal memories stay unmarked (always draft — the marker would be noise). */
export function hitStateLabel(h: Pick<SearchHit, "scope_key" | "review_state">): string {
  if (h.scope_key === "personal") return "";
  return ` [${h.review_state || "draft"}]`;
}

// D83: BM25_WEIGHTS / DEFAULT_EXPANSIONS_WEIGHT live in ./weights.ts, not
// here — smoke-pure.ts guards them and must stay free of any sqlite import.

/** Optional diagnostics out-param for `search --explain` (D57). */
export interface SearchStats {
  ftsQuery: string;
  candidates: number;
  hiddenSuperseded: number;
  hiddenExcluded: number;
  /** D81: query-time alias expansions actually run (rounds 2+, raw text). */
  aliasExpansions: string[];
  /** D79: feedback-weighting state and the hits it moved up. */
  feedback?: {
    enabled: boolean;
    minRetrieved: number;
    bandRatio: number;
    promotions: Array<{
      id: string;
      promoted: number;
      rate: number | null;
      retrieved: number;
      useful: number;
    }>;
  };
}

/**
 * Lifecycle-aware post-processing (§3.3):
 * - retracted / archived are excluded from retrieval (kept for audit);
 * - a superseded memory resolves to the newest of its chain (cycle-safe);
 * - D30: approved/published project memories rank first, project
 *   drafts/rejected rank after unreviewed content;
 * - deprecated stays visible as a warning but ranks after active.
 */
interface FeedbackOptions {
  minRetrieved?: number;
  bandRatio?: number;
}

function resolveVisible(
  rows: RawRow[],
  limit: number,
  stats?: SearchStats,
  feedback?: FeedbackOptions,
): SearchHit[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const fullRow = (id: string): RawRow | undefined => {
    const cached = byId.get(id);
    if (cached) return cached;
    const r = db()
      .prepare(
        `SELECT id, scope_key, project_name, type, tags, updated_at, status,
                superseded_by, review_state, source, created_at, canonical_ref, substr(content, 1, 240) AS snippet
         FROM memories WHERE id = ?`,
      )
      .get(id) as
      | (Omit<RawRow, "score" | "snippet"> & { snippet: string })
      | undefined;
    if (!r) return undefined;
    const full: RawRow = { ...r, score: 0 };
    byId.set(id, full);
    return full;
  };

  const seen = new Set<string>();
  const tiers: SearchHit[][] = [[], [], [], []];
  const deprecated: SearchHit[] = [];

  for (const r of rows) {
    if (r.status === "retracted" || r.status === "archived") {
      if (stats) stats.hiddenExcluded++;
      continue;
    }
    let target = r;
    if (r.status === "superseded") {
      if (stats) stats.hiddenSuperseded++;
      let cur = r;
      const chain = new Set([r.id]);
      while (cur.status === "superseded" && cur.superseded_by) {
        if (chain.has(cur.superseded_by)) break; // cycle guard
        chain.add(cur.superseded_by);
        const nxt = fullRow(cur.superseded_by);
        if (!nxt) break;
        cur = nxt;
      }
      if (cur.status === "retracted" || cur.status === "archived") continue;
      target = cur;
    }
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    const hit = toHit(target);
    if (target.status === "deprecated") deprecated.push(hit);
    else tiers[reviewTier(target)].push(hit);
  }
  // D79: tiers are reordered independently, so feedback can never lift a
  // draft over reviewed knowledge. Without feedback this is exactly the old
  // concatenation.
  const before = [...tiers[0], ...tiers[1], ...tiers[2], ...deprecated];
  if (!feedback) return before.slice(0, limit);

  const usageById = loadUsageForIds(before.map((h) => h.id));
  const signals = new Map<string, FeedbackSignal>();
  for (const [id, u] of usageById) {
    signals.set(id, { retrieved: u.retrieved_count, useful: usefulCount(u) });
  }
  const beforeRank = new Map(before.map((h, i) => [h.id, i]));
  const infoById = new Map<string, FeedbackHitInfo>();
  const ordered: SearchHit[] = [];
  for (const tier of [...tiers, deprecated]) {
    const r = applyFeedbackRanking(tier, signals, feedback);
    ordered.push(...r.ordered);
    for (const [id, info] of r.info) infoById.set(id, info);
  }
  ordered.forEach((h, i) => {
    const info = infoById.get(h.id);
    if (!info) return;
    h.feedback = { ...info, promoted: (beforeRank.get(h.id) ?? i) - i };
  });
  if (stats) {
    stats.feedback = {
      enabled: true,
      minRetrieved: feedback.minRetrieved ?? FEEDBACK_MIN_RETRIEVED,
      bandRatio: feedback.bandRatio ?? DEFAULT_FEEDBACK_BAND_RATIO,
      promotions: ordered
        .filter((h) => (h.feedback?.promoted ?? 0) > 0)
        .map((h) => ({
          id: h.id,
          promoted: h.feedback!.promoted,
          rate: h.feedback!.rate,
          retrieved: h.feedback!.retrieved,
          useful: h.feedback!.useful,
        })),
    };
  }
  return ordered.slice(0, limit);
}

/**
 * FTS5 query construction lives in query.ts (pure, unit-tested): free-text
 * questions are split into content terms (OR-ed; bm25 ranks), with
 * function/question words filtered so they can't dilute the ranking.
 */
export function search(
  query: string,
  opts: {
    scopeKeys?: string[];
    limit?: number;
    type?: string;
    stats?: SearchStats;
    /** Ablation toggles for query construction (default = shipped behavior). */
    stopwords?: boolean;
    orJoin?: boolean;
    prefix?: boolean;
    /**
     * D83: override the BM25 weight of the `expansions` column. Omitted =
     * `DEFAULT_EXPANSIONS_WEIGHT`. An ablation knob — it exists so the
     * fixture can pick the value; not a per-call tuning surface.
     */
    expansionsWeight?: number;
    /**
     * D77-L2: count an exposure for every id this call returns
     * (retrieved_count). Opt-in: the tool surfaces (memory_search /
     * memory_list) and the CLI read commands pass true; eval/bench scripts
     * leave it off so fixture runs never pollute real telemetry.
     */
    record?: boolean;
    /**
     * D79: apply the D77 reuse-signal nudge inside near-tied BM25 bands.
     * Default off — callers pass `cfg.feedbackWeighting`; the eval script
     * passes both values to measure the delta. The score is never changed.
     */
    feedback?: boolean;
    /** D79 ablation knobs; shipped defaults come from feedback.ts. */
    feedbackMinRetrieved?: number;
    feedbackBandRatio?: number;
  } = {},
): SearchHit[] {
  const qflags = { stopwords: opts.stopwords, orJoin: opts.orJoin, prefix: opts.prefix };
  const q = toFtsQuery(query, qflags);
  if (opts.stats) {
    opts.stats.ftsQuery = q;
    opts.stats.candidates = 0;
    opts.stats.hiddenSuperseded = 0;
    opts.stats.hiddenExcluded = 0;
    opts.stats.aliasExpansions = [];
    opts.stats.feedback = {
      enabled: opts.feedback === true,
      minRetrieved: opts.feedbackMinRetrieved ?? FEEDBACK_MIN_RETRIEVED,
      bandRatio: opts.feedbackBandRatio ?? DEFAULT_FEEDBACK_BAND_RATIO,
      promotions: [],
    };
  }
  if (!q) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 8, 50));
  // Over-fetch: lifecycle filtering (chain resolution, exclusions) happens
  // after the FTS query, so candidates must survive it.
  const fetchLimit = Math.min(limit * 3 + 10, 150);

  const scopeFilter =
    opts.scopeKeys && opts.scopeKeys.length > 0
      ? ` AND m.scope_key IN (${opts.scopeKeys.map(() => "?").join(",")})`
      : "";
  const typeFilter = opts.type ? ` AND m.type = ?` : "";

  const sql = `
    SELECT m.id, m.scope_key, m.project_name, m.type, m.tags, m.aliases, m.expansions, m.updated_at,
           m.status, m.superseded_by, m.review_state, m.source, m.created_at,
           snippet(memories_fts, 0, '[', ']', ' ... ', 12) AS snippet,
           highlight(memories_fts, 2, '[', ']') AS alias_hl,
           highlight(memories_fts, 3, '[', ']') AS exp_hl,
           bm25(memories_fts, ?, ?, ?, ?, ?, ?) AS score
    FROM memories_fts
    JOIN memories m ON m.rowid = memories_fts.rowid
    WHERE memories_fts MATCH ?${scopeFilter}${typeFilter}
    ORDER BY score ASC
    LIMIT ?
  `;
  type Row = {
    id: string;
    scope_key: string;
    project_name: string;
    type: string;
    tags: string;
    aliases?: string;
    expansions?: string;
    alias_hl?: string;
    exp_hl?: string;
    updated_at: number;
    status: string;
    superseded_by: string | null;
    review_state: string;
    source: string;
    created_at: number;
    snippet: string;
    score: number;
  };
  // D83: the weight vector is bound per statement, so it leads the parameter
  // list (it appears in the SELECT list, before the WHERE's MATCH).
  const weights =
    opts.expansionsWeight === undefined
      ? BM25_WEIGHTS
      : BM25_WEIGHTS.map((w, i) => (i === 3 ? opts.expansionsWeight! : w));
  const fetchFts = (matchExpr: string): RawRow[] => {
    const params: unknown[] = [...weights];
    params.push(matchExpr);
    if (opts.scopeKeys && opts.scopeKeys.length > 0) params.push(...opts.scopeKeys);
    if (opts.type) params.push(opts.type);
    params.push(fetchLimit);
    const rows = db()
      .prepare(sql)
      .all(...(params as any[])) as Row[];
    // FTS5 bm25: lower = better; invert for intuition.
    return rows.map((r) => ({ ...r, score: -r.score }));
  };

  const raw: RawRow[] = fetchFts(q);

  // D81: user-defined alias vocabulary — query-time expansion rounds.
  // Round 1 is the query as-is; each further round rewrites alias terms to
  // the other side of the relation (bidirectional, depth < 3). The trigger
  // is an exact registry hit (loadAliasEntries), not a count heuristic.
  const aliasEntries = loadAliasEntries(opts.scopeKeys);
  const expansions = planAliasExpansions(query, aliasEntries);
  let merged: RawRow[] = raw;
  if (expansions.length > 0) {
    const rounds: RawRow[][] = [raw];
    for (const eq of expansions) {
      const mq = toFtsQuery(eq, qflags);
      if (mq) rounds.push(fetchFts(mq));
    }
    // Normalized-max merge (alias-memory.ts): each round's scores are
    // divided by that round's best, so an alias-side champion competes
    // evenly with a literal-side champion — no down-weighting for being
    // from a later round.
    //
    // The merged pool is deliberately wider than `limit` (each round already
    // over-fetches by fetchLimit) so round-2 hits are never starved the way
    // D79's slice-to-K starved them. #53: that headroom is for RANKING only —
    // the return is still cut to the caller's `limit`, since `limit` is a cap
    // on what every caller (tools, MCP, cli) receives, not a hint.
    merged = mergeRounds(rounds).map((m) => ({ ...m.doc, score: m.score }));
    if (opts.stats) opts.stats.aliasExpansions = expansions;
  }

  // D80: the curated static map is solved at index time (synonyms.ts
  // expands variants into the indexed aliases column at sync time), so
  // without a user alias the query side stays a single FTS round.
  if (opts.stats) opts.stats.candidates = merged.length;
  const feedback = opts.feedback === true
    ? { minRetrieved: opts.feedbackMinRetrieved, bandRatio: opts.feedbackBandRatio }
    : undefined;
  const hits = resolveVisible(merged, limit, opts.stats, feedback);
  // D77-L2: record only the ids actually returned — the candidate pool is
  // not an exposure, and #53 guarantees the cut below is the final result.
  if (opts.record && hits.length > 0) recordRetrieved(hits.map((h) => h.id));
  return hits;
}

export function list(
  scopeKey: string,
  opts: { type?: string; limit?: number; include?: "active" | "all"; record?: boolean } = {},
): SearchHit[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const fetchLimit = Math.min(limit * 3 + 10, 150);
  const typeFilter = opts.type ? ` AND type = ?` : "";
  const sql = `
    SELECT id, scope_key, project_name, type, tags, updated_at, status,
           superseded_by, review_state, source, created_at, canonical_ref, substr(content, 1, 240) AS snippet
    FROM memories
    WHERE scope_key = ?${typeFilter}
    ORDER BY updated_at DESC
    LIMIT ?
  `;
  const params: unknown[] = [scopeKey];
  if (opts.type) params.push(opts.type);
  params.push(fetchLimit);

  const rows = db()
    .prepare(sql)
    .all(...(params as any[])) as Array<{
    id: string;
    scope_key: string;
    project_name: string;
    type: string;
    tags: string;
    updated_at: number;
    status: string;
    superseded_by: string | null;
    review_state: string;
    source: string;
    created_at: number;
    canonical_ref: string;
    snippet: string;
  }>;

  const raw: RawRow[] = rows.map((r) => ({ ...r, score: 1 }));
  if (opts.include === "all") {
    // D68: the audit view — every row as stored (superseded versions,
    // retracted, archived), no chain collapsing, capped at limit.
    // NOT an exposure (D77-L2): the audit view is inspection for pruning
    // decisions; counting it would inflate memories the user never saw.
    return raw.slice(0, limit).map(toHit);
  }
  const hits = resolveVisible(raw, limit);
  if (opts.record && hits.length > 0) recordRetrieved(hits.map((h) => h.id));
  return hits;
}

/**
 * True totals for the inventory's truncation disclosure (D68). Under
 * `active` the visible set is the newest of each chain, which in a
 * consistent store is exactly the rows whose status is active/deprecated.
 *
 * D70: one deliberate exception — a `superseded` row whose chain target is
 * missing (a dangling pointer, which the read path self-heals with a
 * warning) is returned as a visible hit by resolveVisible but is not
 * counted here, so the total can read one low in that state. Not worth
 * widening the query for a self-healing case; the disclosure stays honest
 * in every state a user can reach deliberately.
 */
export function countList(
  scopeKey: string,
  opts: { type?: string; include?: "active" | "all" } = {},
): number {
  const typeFilter = opts.type ? ` AND type = ?` : "";
  const statusFilter =
    opts.include === "all" ? "" : ` AND status IN ('active', 'deprecated')`;
  const params: unknown[] = [scopeKey];
  if (opts.type) params.push(opts.type);
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS n FROM memories WHERE scope_key = ?${statusFilter}${typeFilter}`,
    )
    .get(...(params as any[])) as { n: number };
  return row.n;
}
