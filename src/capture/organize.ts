/**
 * Auto-capture organizer-lite (D107 slice 3, spec
 * docs/design/auto-capture.md §7): the dedupe half of the daily
 * organizer, pulled forward because the observation pool reached
 * 1114 pending rows — review cannot start until exact duplicates
 * collapse. Expiry cleanup and the digest file stay slice 4.
 *
 * Two targets (§2.9), deliberately asymmetric after the
 * bitter-lesson consideration recorded in §7 (2026-12-23):
 * - Pool against itself: exact-text (whitespace-normalized) rows in
 *   the same scope collapse into the oldest survivor, keeping every
 *   evidence pointer. Losers are marked `merged`, never deleted.
 * - Pool against saved memories (outbox drafts included — they are
 *   indexed active rows): an exact content-hash match marks the row
 *   `merged` with the memory id. Semantic similarity — the 0.8–0.9
 *   band AND the ≥ 0.9 tier the spec originally auto-merged — is
 *   NOT merged here; review shows it as "similar to <id>" and the
 *   human decides (downgrade-to-proposal, D107).
 *
 * Idempotent: a second run folds and merges nothing. Organizes
 * only — never accepts, declines, or saves (§7/A9 shape).
 */
import { db } from "../store/db.ts";
import { contentHash, findDuplicates } from "../store/lifecycle.ts";
import {
  appendEvidenceRefs,
  listCandidates,
  markMerged,
  type PendingCandidate,
} from "./pool.ts";

export interface OrganizeResult {
  /** Pool rows folded into an exact-text survivor. */
  folded: number;
  /** Pool rows merged into an already-saved memory (exact hash). */
  mergedIntoMemory: number;
  /** Pending rows remaining after organizing. */
  pendingAfter: number;
}

function normalizedText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Run organizer-lite over the pending pool. Safe to run on review
 * open and standalone (`capture-review organize`); idempotent.
 */
export function organizePool(): OrganizeResult {
  const pending = listCandidates({ status: "pending" });
  let folded = 0;
  let mergedIntoMemory = 0;
  const gone = new Set<string>();

  // Pool against itself: exact-text collapse per scope. The oldest
  // row survives (listCandidates is oldest-first); siblings keep
  // their evidence pointers on the survivor.
  const survivorByKey = new Map<string, PendingCandidate>();
  for (const cand of pending) {
    const key = `${cand.scope}\n${normalizedText(cand.text)}`;
    const survivor = survivorByKey.get(key);
    if (!survivor) {
      survivorByKey.set(key, cand);
      continue;
    }
    if (markMerged(cand.id, survivor.id)) {
      appendEvidenceRefs(survivor.id, [
        cand.evidence.ref,
        ...(cand.evidence.also ?? []),
      ]);
      gone.add(cand.id);
      folded++;
    }
  }

  // Pool against saved memories: exact content-hash only. Preload
  // each scope's active hashes once — the pool can hold 1000+ rows
  // and findDuplicates reloads the scope per call.
  const survivors = pending.filter((c) => !gone.has(c.id));
  const byScope = new Map<string, PendingCandidate[]>();
  for (const cand of survivors) {
    const list = byScope.get(cand.scope) ?? [];
    list.push(cand);
    byScope.set(cand.scope, list);
  }
  for (const [scope, cands] of byScope) {
    let rows: { id: string; content_hash: string }[] = [];
    try {
      rows = db()
        .prepare(
          "SELECT id, content_hash FROM memories WHERE scope_key = ? AND status = 'active'",
        )
        .all(scope) as { id: string; content_hash: string }[];
    } catch {
      rows = []; // index not built yet — nothing recorded to merge into
    }
    if (rows.length === 0) continue;
    const memoryByHash = new Map<string, string>();
    for (const row of rows) {
      if (row.content_hash && !memoryByHash.has(row.content_hash)) {
        memoryByHash.set(row.content_hash, row.id);
      }
    }
    for (const cand of cands) {
      const memoryId = memoryByHash.get(contentHash(cand.text));
      if (memoryId && markMerged(cand.id, memoryId)) {
        gone.add(cand.id);
        mergedIntoMemory++;
      }
    }
  }

  return {
    folded,
    mergedIntoMemory,
    pendingAfter: pending.length - gone.size,
  };
}

export interface SimilarMemory {
  id: string;
  score: number;
  snippet: string;
}

/**
 * Semantic near-duplicates for the review listing (≥ 0.8, the
 * findDuplicates warn tier, ≥ 0.9 included): shown as "similar to
 * <id>", never auto-merged (D107 downgrade-to-proposal).
 */
export function similarMemories(cand: PendingCandidate): SimilarMemory[] {
  try {
    return findDuplicates(cand.scope, cand.text).near.map((n) => ({
      id: n.id,
      score: n.score,
      snippet: n.snippet,
    }));
  } catch {
    return [];
  }
}
