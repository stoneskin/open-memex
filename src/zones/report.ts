/**
 * Zones — pure report rendering (D101). No SQLite import: the data
 * comes from src/zones/store.ts. Split like reuse-report.ts so
 * smoke-pure can test the formatting without a database.
 *
 * Rendering rules: every list is capped and the cut is disclosed (D68
 * honesty rule); the staged working set is always labelled
 * "computed, NOT injected" — v1 is observation-only (§8) and the
 * first-turn injection stays recency-ordered (§6).
 */

import type { Zone } from "./policy.ts";
import {
  histogramBucketLabels,
  type UsefulHistogram,
  type ReviewQueueEntry,
  type ConsolidationCandidate,
} from "./policy.ts";

export interface ZoneScopeDistribution {
  label: string;
  scopeKey: string;
  hot: number;
  hotPinned: number;
  warm: number;
  cold: number;
  total: number;
}

export interface StagedRow {
  id: string;
  /** "query" (BM25 rank) or "standing-signal" (D77 signal rank). */
  via: "query" | "standing-signal";
  tokens: number;
  snippet: string;
}

export interface ZoneReportData {
  scopes: ZoneScopeDistribution[];
  /** Hot-resident memories with the reason each earned residence. */
  hotResidents: { id: string; scopeKey: string; reason: string; pinned: boolean }[];
  histogram: UsefulHistogram;
  /** Decay window currently in force (placeholder until calibrated). */
  decayWindowDays: number;
  /** Last staging-eval measurement, if one was ever run. */
  stagingEval: {
    recallAt5: number;
    queries: number;
    measuredAt: string;
    /** Flip bar (§10): recall@5 ≥ 0.7 — v1 measures only, never flips. */
    flipBar: number;
  } | null;
  staged: StagedRow[];
  stagedScopeLabel: string;
  /** Cold memories that matched the staging query but never stage (§5). */
  coldMatchesSkipped: number;
  reviewQueue: ReviewQueueEntry[];
  reviewQueueTotal: number;
  proposals: ConsolidationCandidate[];
  proposalsTotal: number;
  /** Hot-budget eviction the computation applied (reported, not stored —
   *  zones are derived, so there is nothing to persist). */
  evictedResidents: { id: string; reason: string }[];
  trimmedStaged: { id: string; reason: string }[];
}

export interface FormatZoneOptions {
  /** Entries shown per list before the "and N more" line. Default 5. */
  entryCap?: number;
  /**
   * Show the staged working set's entries (default true). sync-status
   * passes false: the summary carries the count, and the per-entry
   * snippets belong to `open-memex zones` — re-listing them would
   * duplicate the outbox/inventory lines sync-status already prints.
   */
  stagedDetail?: boolean;
}

function oneLine(s: string, max = 100): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

export function formatZoneDistribution(scopes: ZoneScopeDistribution[]): string[] {
  const lines: string[] = ["Zones (D101 — observation only; first-turn injection unchanged):"];
  if (scopes.length === 0 || scopes.every((s) => s.total === 0)) {
    lines.push("  no memories in scope yet");
    return lines;
  }
  for (const s of scopes) {
    if (s.total === 0) continue;
    lines.push(
      `  ${s.label}: Hot ${s.hot} (pinned ${s.hotPinned}) · Warm ${s.warm} · Cold ${s.cold} — ${s.total} memor${s.total === 1 ? "y" : "ies"}`,
    );
  }
  return lines;
}

export function formatHotResidents(
  residents: ZoneReportData["hotResidents"],
  opts: FormatZoneOptions = {},
): string[] {
  const cap = opts.entryCap ?? 5;
  const lines: string[] = [`  Hot residents (earned, not default): ${residents.length}`];
  for (const r of residents.slice(0, cap)) {
    lines.push(`    · ${r.id}${r.pinned ? " [pinned]" : ""} — ${r.reason}`);
  }
  if (residents.length > cap) {
    lines.push(`    … and ${residents.length - cap} more (full list: open-memex zones)`);
  }
  if (residents.length === 0) {
    lines.push("    (none — nothing has earned Hot yet; new memories incubate in Warm)");
  }
  return lines;
}

export function formatUsefulHistogram(h: UsefulHistogram, decayWindowDays: number): string[] {
  const labels = histogramBucketLabels();
  const parts = h.buckets.map((n, i) => `${labels[i]}: ${n}`);
  const lines: string[] = [
    `  useful-interval histogram (days from written to last useful, n=${h.n}): ${parts.join(" · ")}`,
  ];
  if (h.p80Days !== null) {
    lines.push(
      `  p80 = ${h.p80Days}d — decay-window calibration readout (§8); current placeholder ${decayWindowDays}d, replace with the calibrated p80 before the injection flip`,
    );
  } else {
    lines.push(
      `  no useful marks yet — nothing to calibrate the ${decayWindowDays}d decay placeholder against`,
    );
  }
  return lines;
}

export function formatStagingEval(
  stagingEval: ZoneReportData["stagingEval"],
): string[] {
  if (!stagingEval) {
    return [
      "  staging recall@5: not measured yet — run `node --experimental-strip-types scripts/staging-eval.ts`",
    ];
  }
  const meets = stagingEval.recallAt5 >= stagingEval.flipBar ? "meets" : "below";
  return [
    `  staging recall@5: ${stagingEval.recallAt5.toFixed(3)} (${stagingEval.queries} queries, measured ${stagingEval.measuredAt}) — flip bar ≥ ${stagingEval.flipBar.toFixed(3)} ${meets}; v1 measures only, no flip`,
  ];
}

export function formatStagedSet(data: ZoneReportData, opts: FormatZoneOptions = {}): string[] {
  const cap = opts.entryCap ?? 5;
  const lines: string[] = [
    `  staged working set (${data.stagedScopeLabel}, computed — NOT injected, observation only): ${data.staged.length}`,
  ];
  if (opts.stagedDetail === false) {
    // Summary only: no per-entry snippets (see FormatZoneOptions).
  } else {
    for (const s of data.staged.slice(0, cap)) {
      lines.push(`    · ${s.id} [${s.via}, ~${s.tokens} tokens] — ${oneLine(s.snippet)}`);
    }
    if (data.staged.length > cap) {
      lines.push(`    … and ${data.staged.length - cap} more (full list: open-memex zones)`);
    }
  }
  if (data.coldMatchesSkipped > 0) {
    lines.push(
      `    ${data.coldMatchesSkipped} Cold memor${data.coldMatchesSkipped === 1 ? "y" : "ies"} matched the staging query and were NOT staged — Cold never stages directly (§5)`,
    );
  }
  if (data.evictedResidents.length > 0) {
    lines.push(
      `    Hot over budget — evicted (demoted to Warm, never deleted): ${data.evictedResidents.map((e) => `${e.id} (${e.reason})`).join(", ")}`,
    );
  }
  if (data.trimmedStaged.length > 0) {
    lines.push(
      `    Hot over budget — working set trimmed last: ${data.trimmedStaged.map((e) => `${e.id} (${e.reason})`).join(", ")}`,
    );
  }
  return lines;
}

export function formatReviewQueue(
  queue: ReviewQueueEntry[],
  total: number,
  opts: FormatZoneOptions = {},
): string[] {
  const cap = opts.entryCap ?? 5;
  const lines: string[] = [
    `  review queue (rotted Warm memories — human disposes, nothing auto-deletes): ${total}`,
  ];
  for (const e of queue.slice(0, cap)) {
    lines.push(`    · ${e.id} [${e.zone}] — ${e.reason}`);
  }
  if (total > cap) {
    lines.push(`    … and ${total - cap} more (full list: open-memex zones)`);
  }
  if (total === 0) {
    lines.push("    (empty)");
  }
  return lines;
}

export function formatConsolidation(
  proposals: ConsolidationCandidate[],
  total: number,
  opts: FormatZoneOptions = {},
): string[] {
  const cap = opts.entryCap ?? 5;
  const lines: string[] = [
    `  consolidation proposals (short-term → long-term Knowledge; verified bar is human judgment — confirm with \`open-memex zones confirm <id>\`): ${total}`,
  ];
  for (const p of proposals.slice(0, cap)) {
    lines.push(
      `    · ${p.id} — reuse evidence: ${p.evidence}; verified bar: generalises? verified? meant to share? (all human)`,
    );
  }
  if (total > cap) {
    lines.push(`    … and ${total - cap} more (full list: open-memex zones)`);
  }
  if (total === 0) {
    lines.push("    (none — no short-term memory has cleared the reuse numbers yet)");
  }
  return lines;
}

/** The full zones block for `sync-status` (summary) and `zones` (detail). */
export function formatZoneReport(data: ZoneReportData, opts: FormatZoneOptions = {}): string[] {
  return [
    ...formatZoneDistribution(data.scopes),
    ...formatHotResidents(data.hotResidents, opts),
    ...formatUsefulHistogram(data.histogram, data.decayWindowDays),
    ...formatStagingEval(data.stagingEval),
    ...formatStagedSet(data, opts),
    ...formatReviewQueue(data.reviewQueue, data.reviewQueueTotal, opts),
    ...formatConsolidation(data.proposals, data.proposalsTotal, opts),
  ];
}
