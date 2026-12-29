/**
 * Auto-capture pool — pure report rendering (D105, spec
 * docs/design/auto-capture.md §9). No SQLite import: the distribution
 * data comes from src/capture/pool.ts. Split like zones/report.ts so
 * smoke-pure can test the formatting without a database.
 *
 * Rendering rule: the block always says staged candidates are NOT
 * saved memories — v1 computes, stages, and reports only (§9); nothing
 * here is injected, searched, or counted until a human accepts it in
 * the batch review (slice 3).
 */

export interface PoolScopeCount {
  scope: string;
  pending: number;
}

export interface PoolDistribution {
  /** False when no pool database exists yet (nothing ever staged). */
  exists: boolean;
  pendingTotal: number;
  /** Pending per scope label, largest first. */
  pendingByScope: PoolScopeCount[];
  /** Pending per triage class (§5). */
  pendingByClass: { 1: number; 2: number; 3: number };
  /** All rows by status, for the observation mix (§9). */
  statusMix: { pending: number; accepted: number; declined: number; merged: number; expired: number };
  /** Epoch ms of the oldest pending row, null when none pending. */
  oldestPendingAtMs: number | null;
  /** Epoch ms of the last turn-end checkpoint (trigger health, D107). */
  lastCheckpointAtMs: number | null;
}

export const EMPTY_POOL_DISTRIBUTION: PoolDistribution = {
  exists: false,
  pendingTotal: 0,
  pendingByScope: [],
  pendingByClass: { 1: 0, 2: 0, 3: 0 },
  statusMix: { pending: 0, accepted: 0, declined: 0, merged: 0, expired: 0 },
  oldestPendingAtMs: null,
  lastCheckpointAtMs: null,
};

const DAY_MS = 86_400_000;

/** Whole-day age label for the oldest pending row ("today", "1d", "12d"). */
export function pendingAgeLabel(oldestPendingAtMs: number | null, nowMs: number): string {
  if (oldestPendingAtMs === null) return "none";
  const days = Math.floor(Math.max(0, nowMs - oldestPendingAtMs) / DAY_MS);
  return days === 0 ? "today" : `${days}d`;
}

/**
 * The sync-status pool block (§9 observation surface). Read-only
 * distribution: pending per scope and triage class, status mix, oldest
 * pending age. Counts only — candidate text belongs to the review UI
 * (slice 3), never to a status report.
 */
export function formatPoolReport(dist: PoolDistribution, nowMs: number = Date.now()): string[] {
  const lines: string[] = [];
  lines.push("Auto-capture pool (D105/D107 — staged, NOT saved; review: open-memex capture-review):");
  if (!dist.exists) {
    lines.push("  no candidates staged yet; nothing is auto-saved (human accept required)");
    return lines;
  }
  // Trigger health (D107): a stale checkpoint timestamp means the
  // turn-end trigger is not running (e.g. an old plugin held by a
  // resident opencode server) — visible here, not guessed at.
  lines.push(
    dist.lastCheckpointAtMs === null
      ? "  last checkpoint: none recorded (trigger has not run since upgrade)"
      : `  last checkpoint: ${new Date(dist.lastCheckpointAtMs).toISOString()} ` +
          `(${pendingAgeLabel(dist.lastCheckpointAtMs, nowMs)} ago)`,
  );
  const byScope =
    dist.pendingByScope.length > 0
      ? dist.pendingByScope.map((s) => `${s.scope}: ${s.pending}`).join(", ")
      : "none";
  lines.push(
    `  pending: ${dist.pendingTotal} (${byScope}) · ` +
      `class 1: ${dist.pendingByClass[1]}, class 2: ${dist.pendingByClass[2]}, class 3: ${dist.pendingByClass[3]}`,
  );
  lines.push(
    `  status mix: pending ${dist.statusMix.pending}, accepted ${dist.statusMix.accepted}, ` +
      `declined ${dist.statusMix.declined}, merged ${dist.statusMix.merged}, expired ${dist.statusMix.expired} · ` +
      `oldest pending: ${pendingAgeLabel(dist.oldestPendingAtMs, nowMs)}`,
  );
  return lines;
}
