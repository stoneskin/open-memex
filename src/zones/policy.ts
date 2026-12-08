/**
 * Three-tier memory zones — policy (D101, zones spec §5).
 *
 * Pure module: no SQLite import, so smoke-pure can test it without a
 * database. The store-facing half (loading inputs, staging, durability)
 * lives in src/zones/store.ts; the rendering lives in
 * src/zones/report.ts.
 *
 * The spec's rules, in one place:
 * - Residence (Hot/Warm/Cold) governs where a memory lives in the
 *   context budget, never whether it is true and never whether it is
 *   kept. Demotion never deletes; deletion stays a separate, explicit
 *   human act (§1, principle 1).
 * - Hot is earned, not default. New memories land in Warm; the only
 *   exception is an explicit human pin (§2.2, Q1 decided).
 * - "Useful" is judged against the current work, not in the abstract
 *   (§2.3) — the counters are the prior, the working set is the
 *   query-time judgment (§4).
 * - Zones are derived state, computed from counters + rules and stored
 *   in the index, rebuildable — no new frontmatter field in v1, except
 *   the human pin (Q5 decided: frontmatter boolean, see
 *   src/store/markdown.ts), which must survive a rebuild (§2.8).
 *
 * Numbers below are INITIAL VALUES TO CALIBRATE, not constants (spec
 * §5): the observation phase (§8) calibrates them from the histogram of
 * useful-event intervals (80th percentile of observed successful
 * re-use). They are named, exported, and tunable — never magic numbers
 * inline in the rules.
 */

export type Zone = "hot" | "warm" | "cold";

/** Scope kinds the promotion thresholds distinguish (spec §5). */
export type ZoneScopeKind = "personal" | "project";

/** Lifecycle status as stored in the index (§3.3). */
export type ZoneLifecycleStatus =
  | "active"
  | "superseded"
  | "deprecated"
  | "retracted"
  | "archived";

/**
 * Tunable policy numbers (spec §5). Defaults are the spec's initial
 * values; the observation phase replaces the decay window with the
 * calibrated 80th-percentile value before the injection flip.
 */
export interface ZoneParams {
  /** Personal scope: useful_self at/above this promotes to Hot resident. */
  promotionUsefulSelf: number;
  /** Project scope: useful_self + useful_team at/above this promotes. */
  promotionUsefulTotal: number;
  /** reuse_rate at/above this (with enough retrievals) promotes. */
  promotionReuseRate: number;
  /** Minimum retrieved_count for the reuse_rate promotion rule. */
  promotionRetrievedMin: number;
  /** Search-retrieved at/above this with zero useful = zombie. */
  zombieRetrievedMin: number;
  /** Warm → Cold decay window in days (placeholder; calibrate per §8). */
  decayWindowDays: number;
  /** Hot token budget, shared by resident layer + working set in one scope. */
  hotBudgetTokens: number;
  /** Token estimate: characters per token (same ratio as token-cost.ts). */
  charsPerToken: number;
}

export const ZONE_PARAMS: ZoneParams = {
  promotionUsefulSelf: 2,
  promotionUsefulTotal: 2,
  promotionReuseRate: 0.5,
  promotionRetrievedMin: 5,
  zombieRetrievedMin: 5,
  decayWindowDays: 180,
  hotBudgetTokens: 500,
  charsPerToken: 4,
};

/** One memory's policy inputs — everything computeZone needs. */
export interface ZoneInput {
  id: string;
  scopeKey: string;
  scopeKind: ZoneScopeKind;
  status: ZoneLifecycleStatus;
  /** Human pin (frontmatter `pinned`, survives rebuilds). */
  pinned: boolean;
  /** D77 counters (search-retrieved only since D101 — injection no
   *  longer counts; see src/retrieve/inject.ts). */
  retrievedCount: number;
  usefulSelf: number;
  usefulTeam: number;
  /** RFC 3339 of the last useful mark, "" when never. */
  lastUsefulAt: string;
  /** Epoch ms the memory was created (frontmatter created_at). */
  createdAtMs: number;
  /** Body length in characters — Hot-budget token estimate. */
  contentChars: number;
  /** Durability axis (§11): short-term inbox vs long-term Knowledge. */
  durability: "short" | "long";
}

export interface ZoneResult {
  zone: Zone;
  /** Why, in one short clause — shown in the zones report. */
  reason: string;
  /** Search-retrieved ≥ 5, useful == 0: a demotion candidate (§4). */
  zombie: boolean;
}

/** reuse_rate = useful / retrieved; null when never retrieved (§4). */
export function reuseRateFor(input: Pick<ZoneInput, "retrievedCount" | "usefulSelf" | "usefulTeam">): number | null {
  if (input.retrievedCount <= 0) return null;
  return (input.usefulSelf + input.usefulTeam) / input.retrievedCount;
}

/** Token estimate for a body (chars/4, minimum 1). */
export function estimateTokens(contentChars: number, params: ZoneParams = ZONE_PARAMS): number {
  return Math.max(1, Math.ceil(contentChars / params.charsPerToken));
}

const DAY_MS = 86_400_000;

/**
 * Compute one memory's zone (spec §5).
 *
 * Order matters — each rule below is the spec's, in the spec's order:
 * 1. retracted/archived are never in Hot or Warm (§4) → Cold.
 * 2. A pin is immediate Hot (§5) — durable human intent; pins are
 *    never auto-evicted, and a pinned zombie keeps its pin (the pin
 *    is the human overruling the counters).
 * 3. Superseded/deprecated leave Hot immediately (§5); deprecated caps
 *    at Warm (§4). Both fall through to the decay rule below.
 * 4. Promotion to Hot resident (active only) on sustained evidence:
 *    useful_self ≥ 2 (personal), useful_self+useful_team ≥ 2 (project;
 *    useful_team ≥ 2 alone also qualifies), or reuse_rate ≥ 0.5 with
 *    retrieved_count ≥ 5.
 * 5. Decay (Warm → Cold): no useful signal within the decay window.
 *    The clock runs on usefulness, not retrieval — a memory searched
 *    every month but never useful still decays. The reference point is
 *    the last useful mark, or creation when never useful (a young
 *    memory nobody used yet stays Warm).
 * 6. There is NO silence clock for residents in v1 (§5): a Hot memory
 *    that goes unmarked stays Hot — absence of a useful mark is not
 *    evidence against it.
 */
export function computeZone(
  input: ZoneInput,
  params: ZoneParams = ZONE_PARAMS,
  nowMs: number = Date.now(),
): ZoneResult {
  const useful = input.usefulSelf + input.usefulTeam;
  const zombie = input.retrievedCount >= params.zombieRetrievedMin && useful === 0;

  if (input.status === "retracted" || input.status === "archived") {
    return { zone: "cold", reason: `${input.status} — never resident`, zombie };
  }
  if (input.pinned) {
    return { zone: "hot", reason: "pinned by a human", zombie };
  }
  if (input.status === "active") {
    const promotedPersonal =
      input.scopeKind === "personal" && input.usefulSelf >= params.promotionUsefulSelf;
    const promotedProject =
      input.scopeKind === "project" &&
      (useful >= params.promotionUsefulTotal || input.usefulTeam >= params.promotionUsefulTotal);
    const rate = reuseRateFor(input);
    const promotedRate =
      rate !== null &&
      rate >= params.promotionReuseRate &&
      input.retrievedCount >= params.promotionRetrievedMin;
    if (promotedPersonal) {
      return { zone: "hot", reason: `useful_self=${input.usefulSelf}`, zombie };
    }
    if (promotedProject) {
      return { zone: "hot", reason: `useful=${useful} (self ${input.usefulSelf}, team ${input.usefulTeam})`, zombie };
    }
    if (promotedRate) {
      return { zone: "hot", reason: `reuse_rate=${rate!.toFixed(2)} (retrieved=${input.retrievedCount})`, zombie };
    }
  }
  // Decay: last useful evidence, else creation. Superseded/deprecated
  // reach here too — they cap at Warm, never Hot.
  const lastEvidenceMs = input.lastUsefulAt
    ? Date.parse(input.lastUsefulAt)
    : input.createdAtMs;
  const ageDays = Math.floor((nowMs - lastEvidenceMs) / DAY_MS);
  if (ageDays > params.decayWindowDays) {
    const why = input.lastUsefulAt
      ? `no useful in ${ageDays}d (window ${params.decayWindowDays}d)`
      : `never useful, written ${ageDays}d ago (window ${params.decayWindowDays}d)`;
    return { zone: "cold", reason: why, zombie };
  }
  if (input.status === "superseded" || input.status === "deprecated") {
    return { zone: "warm", reason: `${input.status} — left Hot immediately`, zombie };
  }
  if (zombie) {
    return { zone: "warm", reason: `zombie — retrieved ${input.retrievedCount}×, never useful`, zombie };
  }
  if (useful > 0) {
    return { zone: "warm", reason: `useful=${useful}, below Hot bar`, zombie };
  }
  return { zone: "warm", reason: "new — incubating", zombie };
}

// ---------------------------------------------------------------------------
// Hot eviction (spec §5, "Eviction — Hot over budget")
// ---------------------------------------------------------------------------

export interface HotResident {
  id: string;
  pinned: boolean;
  useful: number;
  reuseRate: number | null;
  updatedAtMs: number;
  tokens: number;
}

export interface StagedEntry {
  id: string;
  /** BM25 score (query path) or null (standing-signal path). Lower is better for BM25. */
  relevance: number | null;
  tokens: number;
}

export interface EvictionResult {
  keptResidents: HotResident[];
  keptStaged: StagedEntry[];
  /** Unpinned residents evicted first, lowest-signal first. */
  evictedResidents: HotResident[];
  /** Working set trims last, lowest task-relevance first. */
  trimmedStaged: StagedEntry[];
  overBudget: boolean;
}

/**
 * Enforce the shared Hot token budget (§3): pins are never auto-evicted;
 * unpinned resident items evict first, lowest-signal first (lowest
 * useful, then lowest reuse_rate, then oldest updated_at) — the working
 * set is what the current task needs now, and residents are re-earnable
 * from their counters; the working set trims last, lowest task-relevance
 * first. Eviction demotes to Warm; it never deletes.
 */
export function applyHotBudget(
  residents: HotResident[],
  staged: StagedEntry[],
  params: ZoneParams = ZONE_PARAMS,
): EvictionResult {
  const total = (rs: HotResident[], ss: StagedEntry[]) =>
    rs.reduce((n, r) => n + r.tokens, 0) + ss.reduce((n, s) => n + s.tokens, 0);
  const keptResidents = [...residents];
  const keptStaged = [...staged];
  const evictedResidents: HotResident[] = [];
  const trimmedStaged: StagedEntry[] = [];

  const bySignal = (a: HotResident, b: HotResident) =>
    a.useful - b.useful ||
    (a.reuseRate ?? 0) - (b.reuseRate ?? 0) ||
    a.updatedAtMs - b.updatedAtMs;
  // Unpinned residents first, lowest-signal first.
  const evictable = keptResidents.filter((r) => !r.pinned).sort(bySignal);
  for (const r of evictable) {
    if (total(keptResidents, keptStaged) <= params.hotBudgetTokens) break;
    const i = keptResidents.indexOf(r);
    if (i !== -1) {
      keptResidents.splice(i, 1);
      evictedResidents.push(r);
    }
  }
  // Working set trims last, lowest task-relevance first. Standing-signal
  // staging (relevance null) trims by token size — the largest goes
  // first, since nothing distinguishes the entries' relevance.
  const byRelevance = (a: StagedEntry, b: StagedEntry) => {
    if (a.relevance === null && b.relevance === null) return b.tokens - a.tokens;
    if (a.relevance === null) return -1;
    if (b.relevance === null) return 1;
    return b.relevance - a.relevance; // BM25: higher score = worse rank
  };
  const trimmable = [...keptStaged].sort(byRelevance);
  for (const s of trimmable) {
    if (total(keptResidents, keptStaged) <= params.hotBudgetTokens) break;
    const i = keptStaged.indexOf(s);
    if (i !== -1) {
      keptStaged.splice(i, 1);
      trimmedStaged.push(s);
    }
  }
  return {
    keptResidents,
    keptStaged,
    evictedResidents,
    trimmedStaged,
    overBudget: total(keptResidents, keptStaged) > params.hotBudgetTokens,
  };
}

// ---------------------------------------------------------------------------
// Useful-interval histogram (spec §8 calibration instrument)
// ---------------------------------------------------------------------------

export interface UsefulInterval {
  /** Days from the memory's creation to its last useful mark. */
  daysToLastUseful: number;
}

export interface UsefulHistogram {
  /** Bucket counts: 0–7, 8–30, 31–90, 91–180, 181–365, 365+ days. */
  buckets: number[];
  /** Memories with at least one useful mark (the histogram's n). */
  n: number;
  /** 80th percentile of days-to-last-useful — the decay-window
   *  calibration readout (§8): thresholds are set at the 80th
   *  percentile of observed successful re-use. */
  p80Days: number | null;
}

const HISTOGRAM_EDGES = [7, 30, 90, 180, 365];

/**
 * Histogram of useful-event intervals (§8). D77 keeps only the latest
 * useful timestamp per memory — there is no per-event log — so the
 * observable interval is creation → last useful mark, not the gap
 * between successive useful marks. The p80 of that distribution is
 * what the decay window calibrates against: 80% of the memories that
 * ever prove useful do so within p80 days of being written.
 */
export function usefulIntervalHistogram(intervals: UsefulInterval[]): UsefulHistogram {
  const days = intervals.map((i) => i.daysToLastUseful).sort((a, b) => a - b);
  const buckets = HISTOGRAM_EDGES.map(() => 0);
  buckets.push(0); // 365+ bucket
  for (const d of days) {
    let b = HISTOGRAM_EDGES.findIndex((e) => d <= e);
    if (b === -1) b = HISTOGRAM_EDGES.length;
    buckets[b]!++;
  }
  const p80Days =
    days.length === 0
      ? null
      : days[Math.min(days.length - 1, Math.floor(0.8 * (days.length - 1)))]!;
  return { buckets, n: days.length, p80Days };
}

export function histogramBucketLabels(): string[] {
  return ["0–7d", "8–30d", "31–90d", "91–180d", "181–365d", "365+d"];
}

// ---------------------------------------------------------------------------
// Review queue (spec §5: "Warm → delete queue — human only")
// ---------------------------------------------------------------------------

export interface ReviewQueueEntry {
  id: string;
  scopeKey: string;
  zone: Zone;
  reason: string;
}

export interface ReviewQueueSignals {
  /** Superseded/deprecated memories aged past the decay window. */
  agedNonActive: { id: string; scopeKey: string; status: string; ageDays: number }[];
  /** Audit stale actives (untouched ≥ STALE_DAYS, still in the pool). */
  auditStale: { id: string; scopeKey: string; ageDays: number }[];
  /** Near-duplicate pairs the audit found (active, never superseded). */
  auditDuplicatePairs: { a: string; b: string; scopeKey: string; score: number }[];
  /** Graph-lint stale findings (active near-dup of superseded/deprecated). */
  lintStale: { id: string; scopeKey: string; other: string }[];
}

/**
 * Rotted Warm memories surface here; the queue proposes, a human (or a
 * D78-style batch confirm) disposes. Nothing auto-deletes, nothing is
 * deleted or archived by this pass — it only reports. Entries are
 * capped per source with the cut disclosed by the renderer.
 */
export function buildReviewQueue(
  signals: ReviewQueueSignals,
  zoneOf: (id: string) => Zone,
  capPerSource: number = 10,
): ReviewQueueEntry[] {
  const out: ReviewQueueEntry[] = [];
  for (const e of signals.agedNonActive.slice(0, capPerSource)) {
    out.push({
      id: e.id,
      scopeKey: e.scopeKey,
      zone: zoneOf(e.id),
      reason: `${e.status} and aged ${e.ageDays}d — rotted, propose for the delete queue`,
    });
  }
  for (const e of signals.auditStale.slice(0, capPerSource)) {
    out.push({
      id: e.id,
      scopeKey: e.scopeKey,
      zone: zoneOf(e.id),
      reason: `stale — untouched ${e.ageDays}d (audit)`,
    });
  }
  for (const p of signals.auditDuplicatePairs.slice(0, capPerSource)) {
    out.push({
      id: p.a,
      scopeKey: p.scopeKey,
      zone: zoneOf(p.a),
      reason: `near-duplicate of ${p.b} (similarity ${p.score.toFixed(2)}, audit) — supersede, don't keep both`,
    });
  }
  for (const e of signals.lintStale.slice(0, capPerSource)) {
    out.push({
      id: e.id,
      scopeKey: e.scopeKey,
      zone: zoneOf(e.id),
      reason: `near-duplicate of superseded/deprecated ${e.other} (graph lint) — should have entered the supersede chain`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Consolidation pass (spec §11.4 — proposes, never auto-promotes)
// ---------------------------------------------------------------------------

export interface ConsolidationCandidate {
  id: string;
  scopeKey: string;
  /** Which reuse-numbers rule the memory cleared (§5 Hot-promotion numbers). */
  evidence: string;
  /** The verified bar (Q8 decided) is human judgment — the pass can only
   *  list the checklist, not tick it. Confirmation is human (or a
   *  D78-style batch confirm) via `open-memex zones confirm`. */
  verifiedBar: { generalises: boolean; verified: boolean; meantToShare: boolean };
}

/**
 * Propose short-term → long-term promotions. Candidacy is the reuse
 * numbers (§5); Knowledge status itself needs the verified bar, which
 * only a human can judge. A memory clearing only the reuse numbers
 * stays short-term — the pass proposes it, nothing more. Re-extracted
 * or re-consolidated memories never count as new independent evidence
 * (§10): this pass reads current counters only and writes nothing.
 */
export function consolidationCandidates(
  inputs: ZoneInput[],
  params: ZoneParams = ZONE_PARAMS,
): ConsolidationCandidate[] {
  const out: ConsolidationCandidate[] = [];
  for (const m of inputs) {
    if (m.durability !== "short") continue;
    if (m.status !== "active") continue;
    const useful = m.usefulSelf + m.usefulTeam;
    const rate = reuseRateFor(m);
    let evidence: string | null = null;
    if (m.scopeKind === "personal" && m.usefulSelf >= params.promotionUsefulSelf) {
      evidence = `useful_self=${m.usefulSelf}`;
    } else if (
      m.scopeKind === "project" &&
      (useful >= params.promotionUsefulTotal || m.usefulTeam >= params.promotionUsefulTotal)
    ) {
      evidence = `useful=${useful} (self ${m.usefulSelf}, team ${m.usefulTeam})`;
    } else if (
      rate !== null &&
      rate >= params.promotionReuseRate &&
      m.retrievedCount >= params.promotionRetrievedMin
    ) {
      evidence = `reuse_rate=${rate.toFixed(2)} (retrieved=${m.retrievedCount})`;
    }
    if (evidence) {
      out.push({
        id: m.id,
        scopeKey: m.scopeKey,
        evidence,
        verifiedBar: { generalises: false, verified: false, meantToShare: false },
      });
    }
  }
  return out;
}
