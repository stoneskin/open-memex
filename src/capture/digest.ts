/**
 * Auto-capture daily digest (slice 4, spec docs/design/auto-capture.md
 * §7/§9, D109). Pure rendering: the CLI (`capture-digest`) runs the
 * organizer + expiry, then this module turns the pool distribution
 * into the digest file at the data root. No SQLite, no fs — smoke-pure
 * pins the format.
 *
 * The digest organizes and reports; it never accepts, declines, or
 * saves. Notification stays with the session-start ledger line.
 */
import type { PoolDistribution } from "./pool-report.ts";
import { pendingAgeLabel } from "./pool-report.ts";

export interface DigestRun {
  /** Exact-text duplicates folded by the organizer this run. */
  folded: number;
  /** Rows merged into already-saved memories (exact hash) this run. */
  mergedIntoMemory: number;
  /** Pending rows flipped to `expired` this run. */
  expired: number;
  /** Retention window applied, in days. */
  retentionDays: number;
  /** True when nothing was changed (preview only). */
  dryRun: boolean;
}

function rate(n: number, d: number): string {
  return d === 0 ? "n/a (no decisions yet)" : `${((n / d) * 100).toFixed(1)}% (${n}/${d})`;
}

/** Render the digest markdown for one organizer run. */
export function formatCaptureDigest(
  dist: PoolDistribution,
  run: DigestRun,
  nowMs: number = Date.now(),
): string {
  const decided = dist.statusMix.accepted + dist.statusMix.declined;
  const lines: string[] = [
    "# open-memex capture digest",
    "",
    `Generated: ${new Date(nowMs).toISOString()}${run.dryRun ? " (dry-run — nothing changed)" : ""}`,
    "",
    "Staged candidates are NOT saved memories. Review with",
    "`open-memex capture-review`; accept is always explicit.",
    "",
    "## This run",
    "",
    `- organizer: folded ${run.folded} exact-text duplicate(s), merged ${run.mergedIntoMemory} into already-saved memories`,
    `- expiry: ${run.expired} pending row(s) past the ${run.retentionDays}-day retention window flipped to expired (row kept, undoable via \`capture-review undo <id>\`, never auto-saved)`,
    "",
    "## Pool",
    "",
    `- pending: ${dist.pendingTotal} (class 1: ${dist.pendingByClass[1]}, class 2: ${dist.pendingByClass[2]}, class 3: ${dist.pendingByClass[3]})`,
  ];
  if (dist.pendingByScope.length > 0) {
    lines.push("- pending by scope:");
    for (const s of dist.pendingByScope) lines.push(`  - ${s.scope}: ${s.pending}`);
  }
  lines.push(
    `- status mix: pending ${dist.statusMix.pending}, accepted ${dist.statusMix.accepted}, declined ${dist.statusMix.declined}, merged ${dist.statusMix.merged}, expired ${dist.statusMix.expired}`,
    `- accept rate: ${rate(dist.statusMix.accepted, decided)} · decline rate: ${rate(dist.statusMix.declined, decided)}`,
    `- oldest pending: ${pendingAgeLabel(dist.oldestPendingAtMs, nowMs)}`,
    "",
    "Schedule daily (cron / Task Scheduler): `open-memex capture-digest`.",
    "No resident process; the session-start ledger line is the notification.",
    "",
  );
  return lines.join("\n");
}
