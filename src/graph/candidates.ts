/**
 * LLM half (§20, docs/design/llm-half.md §4): deterministic candidate
 * generation for `graph semantic`. Pure — no DB, no model, no network.
 *
 * The plugin computes candidates; the agent loop judges them (each
 * candidate becomes a structured verdict through `graph verdict`, which
 * runs the admissibility check before staging); the human confirms
 * through `graph review`. With no agent loop available the command
 * lists candidates and judges nothing (spec §3 — that degradation is
 * the feature, not a bug).
 *
 * Ranking, per spec §4 (cheap signals, capped per run so the judgment
 * budget stays proportional to the corpus, not to its square):
 * - Rank 1: pairs sharing a `canonical_ref` or a rare tag that share
 *   no edge. Lexical overlap is a poor signal for the edges that matter
 *   most — contradictions often share no wording ("Use X" vs
 *   "Never use X") — so the shared-pointer / shared-rare-tag pairs
 *   come first.
 * - Rank 2: pairs with high lexical overlap (the existing `similarity()`
 *   used by lint's stale check, ≥ 0.8) that share no edge and are not
 *   in the same supersede chain.
 * The cap is a config number (default 20 pairs per run), recorded in
 * the report; overflow pairs wait for the next run. A run lists the
 * top N by rank — judged pairs leave the pool (they gain an edge or a
 * staged verdict), so the next run's top N advances on its own; no
 * cursor state is kept.
 *
 * Build-time decisions the spec leaves open (recorded in D102):
 * - "Rare tag" uses the repo's existing rarity notion: a tag carried by
 *   at most DISCRIMINATIVE_TAG_MAX_MEMORIES (3) active memories (D100).
 *   Provenance tags (`keyword`) never count (NON_TOPIC_TAGS, D100).
 * - The supersede-chain exclusion is stated for the overlap class in
 *   the spec; it applies to both ranks here — a pair on one chain is
 *   already linked by a deterministic edge (or one hop away from one),
 *   so no semantic proposal is needed for it.
 * - Pairs with a pending OR declined queue row are excluded: a pending
 *   pair is already under review, and a declined pair was already
 *   refused by a human — re-proposing it on every run would nag. The
 *   agent can still stage a fresh verdict directly with `graph verdict`.
 * - Only active memories are candidates: the admissibility check
 *   requires both endpoints active, so a non-active pair could never
 *   be staged.
 */

import {
  DISCRIMINATIVE_TAG_MAX_MEMORIES,
  NON_TOPIC_TAGS,
  type GraphEdge,
  type GraphNode,
} from "./extract.ts";
import { similarity } from "../store/lifecycle.ts";

/** Spec §4: the cap is a config number; 20 pairs per `graph semantic` run. */
export const CANDIDATE_CAP_DEFAULT = 20;

/** Spec §4: high lexical overlap, the same 0.8 lint's stale check uses. */
export const CANDIDATE_OVERLAP_MIN = 0.8;

export type CandidateReason = "canonical-ref" | "rare-tag" | "overlap";

export interface SemanticCandidate {
  /** Smaller id first — candidates are unordered pairs. */
  from: string;
  to: string;
  reason: CandidateReason;
  /** Human-readable evidence: `canonical-ref:<value>`, `rare-tag:<tag>`, or `overlap:<score>`. */
  detail: string;
  /** Jaccard overlap, present only for the overlap reason. */
  overlap?: number;
}

export interface CandidateReport {
  candidates: SemanticCandidate[];
  /** Pairs that qualified, before the cap. */
  total: number;
  shown: number;
  cap: number;
  /** total - shown: pairs waiting for the next run. */
  overflow: number;
}

/** Unordered pair key — shared by candidate generation and the verdict queue (a pair under review is one pair, either direction). */
export const candidatePairKey = (a: string, b: string) =>
  a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;

/** True when one id reaches the other by following `supersedes` links. */
function onSameChain(a: string, b: string, byId: Map<string, GraphNode>): boolean {
  const walk = (start: string, target: string): boolean => {
    const seen = new Set<string>();
    let cur: GraphNode | undefined = byId.get(start);
    while (cur && cur.supersedes && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.supersedes === target) return true;
      cur = byId.get(cur.supersedes);
    }
    return false;
  };
  return walk(a, b) || walk(b, a);
}

/**
 * Ranked semantic-edge candidates for one scope. `existingEdges` are the
 * stored graph edges (any type — a pair sharing one needs no proposal);
 * `excludedPairs` are unordered pair keys already in the verdict queue
 * (pending or declined). Deterministic: rank, then id order.
 */
export function findSemanticCandidates(
  nodes: GraphNode[],
  existingEdges: GraphEdge[],
  excludedPairs: Set<string>,
  cap: number,
): CandidateReport {
  const effectiveCap = Math.max(1, Math.floor(cap) || CANDIDATE_CAP_DEFAULT);
  const active = nodes.filter((n) => n.status === "active");
  const byId = new Map(active.map((n) => [n.id, n]));
  const edgePairs = new Set(existingEdges.map((e) => candidatePairKey(e.from, e.to)));

  // Tag document frequency over active memories — the rarity signal.
  const tagCounts = new Map<string, number>();
  for (const n of active) {
    for (const t of new Set(n.tags)) {
      if (NON_TOPIC_TAGS.has(t)) continue;
      tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    }
  }

  const ranked: Array<{ candidate: SemanticCandidate; rank: number }> = [];
  for (let i = 0; i < active.length; i++) {
    const a = active[i]!;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]!;
      const key = candidatePairKey(a.id, b.id);
      if (edgePairs.has(key) || excludedPairs.has(key)) continue;
      if (onSameChain(a.id, b.id, byId)) continue;

      const from = a.id < b.id ? a.id : b.id;
      const to = a.id < b.id ? b.id : a.id;

      // Rank 1: a shared canonical_ref, or a shared rare tag.
      const sharedRef =
        a.canonicalRef && a.canonicalRef === b.canonicalRef ? a.canonicalRef : null;
      if (sharedRef) {
        ranked.push({
          candidate: { from, to, reason: "canonical-ref", detail: `canonical-ref:${sharedRef}` },
          rank: 1,
        });
        continue;
      }
      const aTags = new Set(a.tags);
      const rare = b.tags
        .filter((t) => !NON_TOPIC_TAGS.has(t) && aTags.has(t))
        .filter((t) => (tagCounts.get(t) ?? 0) <= DISCRIMINATIVE_TAG_MAX_MEMORIES)
        .sort();
      if (rare.length > 0) {
        ranked.push({
          candidate: { from, to, reason: "rare-tag", detail: `rare-tag:${rare[0]!}` },
          rank: 1,
        });
        continue;
      }

      // Rank 2: high lexical overlap.
      const score = similarity(a.body, b.body);
      if (score >= CANDIDATE_OVERLAP_MIN) {
        ranked.push({
          candidate: { from, to, reason: "overlap", detail: `overlap:${score.toFixed(2)}`, overlap: score },
          rank: 2,
        });
      }
    }
  }

  ranked.sort(
    (x, y) =>
      x.rank - y.rank ||
      x.candidate.from.localeCompare(y.candidate.from) ||
      x.candidate.to.localeCompare(y.candidate.to),
  );
  const total = ranked.length;
  const shown = ranked.slice(0, effectiveCap);
  return {
    candidates: shown.map((s) => s.candidate),
    total,
    shown: shown.length,
    cap: effectiveCap,
    overflow: total - shown.length,
  };
}
