/**
 * Auto-capture pending ledger (D106 slice 2, spec
 * docs/design/auto-capture.md §7): the ONE session-start announcement
 * line covering both pending queues — capture candidates in the
 * global pool and outbox drafts awaiting submit — so the pre-existing
 * D53 outbox count never competes as a second announcement (A11).
 *
 * Count and distribution only: candidate/draft text lives in the
 * review UI (slice 3) and `sync-status`, never in the wake note.
 * Zero pending on both queues renders nothing (silence). Storage does
 * not move; only the announcement unifies.
 */
import fs from "node:fs";
import path from "node:path";
import { dataRootPath } from "../paths.ts";
import { outboxDraftCount } from "../submit.ts";
import { poolDistribution } from "./pool.ts";
import { pendingAgeLabel, type PoolDistribution } from "./pool-report.ts";

/** Retention placeholder (§7): unreviewed candidates older than this
 *  are dropped by the organizer (slice 4), never auto-saved. */
export const CAPTURE_RETENTION_DAYS = 30;
/** The ledger says so plainly once the oldest candidate is this close
 *  to the retention limit (§7 escalation). */
export const CAPTURE_EXPIRY_WARN_DAYS = 25;

export interface OutboxScopeCount {
  scope: string;
  drafts: number;
}

/** Human label for a scope key: `personal`, or the project name out
 *  of `project__<name>__<hash>`. */
export function scopeLabel(scopeKey: string): string {
  if (scopeKey === "personal") return "personal";
  const m = scopeKey.match(/^project__(.+)__[0-9a-f]{12}$/);
  return m ? m[1] : scopeKey;
}

function distribution(counts: Array<{ scope: string; n: number }>): string {
  return counts.map((c) => `${scopeLabel(c.scope)} ${c.n}`).join(", ");
}

/**
 * Render the ledger line, or null when nothing is pending. Pure:
 * distribution data in, line out (smoke-pure pinned).
 */
export function formatPendingLedger(
  pool: PoolDistribution,
  outbox: OutboxScopeCount[],
  nowMs: number = Date.now(),
): string | null {
  const draftsTotal = outbox.reduce((sum, o) => sum + o.drafts, 0);
  if (pool.pendingTotal === 0 && draftsTotal === 0) return null;

  const parts: string[] = [];
  if (pool.pendingTotal > 0) {
    const byScope = distribution(
      pool.pendingByScope.map((s) => ({ scope: s.scope, n: s.pending })),
    );
    const age = pendingAgeLabel(pool.oldestPendingAtMs, nowMs);
    const ageDays =
      pool.oldestPendingAtMs === null
        ? 0
        : Math.floor(Math.max(0, nowMs - pool.oldestPendingAtMs) / 86_400_000);
    const expiry =
      ageDays >= CAPTURE_EXPIRY_WARN_DAYS
        ? `; oldest expires soon — unreviewed past ${CAPTURE_RETENTION_DAYS} days is dropped`
        : "";
    parts.push(
      `${pool.pendingTotal} capture candidate${pool.pendingTotal === 1 ? "" : "s"} to review ` +
        `(${byScope}; oldest ${age}${expiry})`,
    );
  }
  if (draftsTotal > 0) {
    const byScope = distribution(outbox.map((o) => ({ scope: o.scope, n: o.drafts })));
    parts.push(
      `${draftsTotal} outbox draft${draftsTotal === 1 ? "" : "s"} to submit (${byScope})`,
    );
  }
  // Review hint: the batch review UI is slice 3; until it lands the
  // honest pointers are the sync-memory ritual and sync-status
  // (build decision, D106 — spec §7's /memex-capture hint ships with
  // the command it names).
  return `Pending: ${parts.join(" · ")} — say 'sync memory' or run open-memex sync-status.`;
}

/**
 * Outbox draft counts across every project scope on this machine.
 * Personal-scope files are not submit-pending (submit is the project
 * review flow), so only `project__*` scope dirs count — same outbox
 * definition as D53's `outboxDraftCount`, enumerated globally the way
 * the pool already is (§7: counting across all scopes).
 */
export function outboxDraftCountsByScope(): OutboxScopeCount[] {
  const memoriesRoot = path.join(dataRootPath(), "memories");
  let names: string[] = [];
  try {
    names = fs.readdirSync(memoriesRoot);
  } catch {
    return [];
  }
  const counts: OutboxScopeCount[] = [];
  for (const name of names) {
    if (!name.startsWith("project__")) continue;
    const drafts = outboxDraftCount(name);
    if (drafts > 0) counts.push({ scope: name, drafts });
  }
  return counts.sort((a, b) => b.drafts - a.drafts);
}

/** Collect both queues and render the ledger line (null = silence). */
export function collectPendingLedger(nowMs: number = Date.now()): string | null {
  return formatPendingLedger(poolDistribution(), outboxDraftCountsByScope(), nowMs);
}
