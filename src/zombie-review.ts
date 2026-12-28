/**
 * Zombie review queue (D92 follow-up, D109). Pure selection +
 * rendering over the D77 reuse entries.
 *
 * Stone's call (2026-12-28): mark for review only — nothing here
 * demotes, evicts, archives, or deletes. A zombie (retrieved often,
 * never confirmed useful) is a candidate for a human decision:
 * keep (pin it / mark useful when it pays off), supersede it with a
 * better version, or retire it deliberately. The queue makes that
 * decision visible instead of letting the counters sit unread.
 */
import type { ReuseEntry } from "./reuse-report.ts";

/** Matches the zones policy zombie bar (src/zones/policy.ts). */
export const ZOMBIE_REVIEW_MIN_RETRIEVED = 5;

export function selectZombieReviewQueue(
  entries: readonly ReuseEntry[],
  minRetrieved: number = ZOMBIE_REVIEW_MIN_RETRIEVED,
): ReuseEntry[] {
  return entries
    .filter(
      (e) => e.status === "active" && e.retrieved >= minRetrieved && e.useful === 0,
    )
    .sort((a, b) => b.retrieved - a.retrieved || a.id.localeCompare(b.id));
}

export function formatZombieReviewQueue(
  queue: readonly ReuseEntry[],
  minRetrieved: number = ZOMBIE_REVIEW_MIN_RETRIEVED,
): string {
  if (queue.length === 0) {
    return `zombie review: none marked (active, retrieved >= ${minRetrieved}, never useful). Nothing is auto-demoted or deleted.`;
  }
  const lines = [
    `zombie review queue: ${queue.length} marked for human review (retrieved >= ${minRetrieved}, never confirmed useful).`,
    "Marking only — nothing was demoted, evicted, or deleted. Decide per item:",
    "  keep: `open-memex zones pin <id>` (or memory_useful when it pays off)",
    "  replace: memory_supersede with a better version",
    "  retire: memory_forget soft=true (hidden, file kept) after confirming",
  ];
  for (const e of queue) {
    lines.push(
      `  · ${e.id} [${e.scopeLabel}/${e.type}] retrieved=${e.retrieved} useful=0 — ${e.snippet}`,
    );
  }
  return lines.join("\n");
}
