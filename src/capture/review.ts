/**
 * Auto-capture batch review actions (D107 slice 3, spec
 * docs/design/auto-capture.md §7): accept / decline / undo over the
 * pending pool, driven by the `capture-review` CLI. Flag-driven and
 * scriptable; nothing here prompts.
 *
 * - Accept saves through the normal memory write path (redact →
 *   exact-dup check → writeMemoryFile → upsert → graph refresh) and
 *   lands Warm like any new memory (§2.6). Routing (§6) decides the
 *   scope: personal → personal; project/agents-md/discard → the
 *   candidate's labelled scope (an agents-md accept saves the memory
 *   so `distill-agents` can propose it — AGENTS.md is never written
 *   directly). An exact duplicate already in memory marks the row
 *   `merged` instead of saving a second copy (§2.9).
 * - Decline flips the pool row only: zero trace in the memory index
 *   and D77 counters (§2.7).
 * - Undo reverses either: decline/merged flip back to pending;
 *   accept additionally deletes the saved memory (file + index +
 *   usage row, D63 honest-delete rules).
 */
import fs from "node:fs";
import { loadConfig, type MyOMemoryConfig } from "../config.ts";
import { redact } from "../redact.ts";
import { db } from "../store/db.ts";
import { refreshGraphQuiet } from "../store/graph.ts";
import { findDuplicates } from "../store/lifecycle.ts";
import {
  msToRfc3339,
  readMemoryFile,
  ulid,
  writeMemoryFile,
  type Frontmatter,
} from "../store/markdown.ts";
import { deleteFromIndex, upsertFromFile } from "../store/sync.ts";
import { deleteUsage } from "../store/usage.ts";
import { scopeLabel } from "./pending-ledger.ts";
import {
  getCandidate,
  listCandidates,
  markAccepted,
  markDeclined,
  markMerged,
  undoToPending,
  type CandidateFilter,
  type PendingCandidate,
} from "./pool.ts";

export interface AcceptResult {
  candidateId: string;
  outcome: "saved" | "merged-exact" | "not-pending";
  /** Saved memory id (outcome saved) or existing id (merged-exact). */
  memoryId?: string;
  scope?: string;
  note?: string;
}

function acceptScope(cand: PendingCandidate): string {
  return cand.proposedRoute === "personal" ? "personal" : cand.scope;
}

function acceptType(cand: PendingCandidate): string {
  if (cand.proposedRoute === "personal") return "preference";
  if (cand.source === "decision-sentence") return "decision";
  return "fact";
}

/** Accept one pending candidate into memory (Warm, normal path). */
export function acceptCandidate(
  id: string,
  cfg: MyOMemoryConfig = loadConfig(),
): AcceptResult {
  const cand = getCandidate(id);
  if (!cand || cand.status !== "pending") {
    return { candidateId: id, outcome: "not-pending" };
  }
  const scope = acceptScope(cand);
  // Staged text was redacted at checkpoint time; redact again so the
  // accept path upholds the write-path invariant on its own.
  const { content } = redact(cand.text, cfg.redactPatterns);
  const dups = findDuplicates(scope, content);
  if (dups.exact) {
    markMerged(id, dups.exact.id);
    return {
      candidateId: id,
      outcome: "merged-exact",
      memoryId: dups.exact.id,
      scope,
      note: "identical memory already exists; candidate merged, not duplicated",
    };
  }
  const personal = scope === "personal";
  const rfc = msToRfc3339(Date.now());
  const fm: Frontmatter = {
    id: ulid(),
    schema_version: 2,
    scope_key: scope,
    scope: personal ? "personal" : "project",
    visibility: personal ? "private" : "internal",
    project_name: personal ? "" : scopeLabel(scope),
    type: acceptType(cand),
    role: "knowledge",
    importance: "normal",
    status: "active",
    tags: [],
    source: "auto-capture",
    created_at: rfc,
    updated_at: rfc,
    supersedes: null,
    superseded_by: null,
    review_state: "draft",
    proposed_by: null,
    approved_by: null,
    derived_from: null,
    review_note: null,
    review_history: [],
  };
  const { filePath } = writeMemoryFile(fm, content);
  const mf = readMemoryFile(filePath);
  if (mf) upsertFromFile(mf);
  refreshGraphQuiet(scope, cfg);
  markAccepted(id, fm.id);
  return {
    candidateId: id,
    outcome: "saved",
    memoryId: fm.id,
    scope,
    ...(cand.proposedRoute === "agents-md"
      ? {
          note: "saved as a memory; run `open-memex distill-agents` to propose it for AGENTS.md (never written directly)",
        }
      : {}),
  };
}

/** Decline one pending candidate: pool row only, zero memory trace. */
export function declineCandidate(id: string): boolean {
  return markDeclined(id);
}

export interface UndoResult {
  candidateId: string;
  outcome: "pending-again" | "not-decided" | "delete-failed";
  note?: string;
}

/**
 * Undo a review decision (§2.7/A6). Accept-undo deletes the saved
 * memory first (D63: only ENOENT counts as deleted; any other
 * unlink failure keeps everything and reports failure).
 */
export function undoCandidate(id: string): UndoResult {
  const cand = getCandidate(id);
  if (!cand || cand.status === "pending") {
    return { candidateId: id, outcome: "not-decided" };
  }
  if (cand.status === "accepted" && cand.acceptedMemoryId) {
    const memoryId = cand.acceptedMemoryId;
    const row = db()
      .prepare("SELECT file_path, scope_key FROM memories WHERE id = ?")
      .get(memoryId) as { file_path: string; scope_key: string } | undefined;
    if (row?.file_path) {
      try {
        fs.unlinkSync(row.file_path);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          return {
            candidateId: id,
            outcome: "delete-failed",
            note: `could not delete ${row.file_path} (${code ?? "error"}) — candidate stays accepted`,
          };
        }
      }
    }
    deleteFromIndex(memoryId);
    deleteUsage(memoryId);
    if (row) refreshGraphQuiet(row.scope_key);
  }
  return undoToPending(id)
    ? { candidateId: id, outcome: "pending-again" }
    : { candidateId: id, outcome: "not-decided" };
}

export interface BulkResult {
  matched: number;
  /** Per-candidate outcomes, in listing order. */
  results: Array<{ candidateId: string; outcome: string; memoryId?: string }>;
}

/** Pending candidates a bulk filter would touch (dry-run listing). */
export function bulkTargets(filter: CandidateFilter): PendingCandidate[] {
  return listCandidates({ ...filter, status: "pending" });
}

export function bulkAccept(
  filter: CandidateFilter,
  cfg: MyOMemoryConfig = loadConfig(),
): BulkResult {
  const targets = bulkTargets(filter);
  const results = targets.map((cand) => {
    const r = acceptCandidate(cand.id, cfg);
    return { candidateId: cand.id, outcome: r.outcome, memoryId: r.memoryId };
  });
  return { matched: targets.length, results };
}

export function bulkDecline(filter: CandidateFilter): BulkResult {
  const targets = bulkTargets(filter);
  const results = targets.map((cand) => ({
    candidateId: cand.id,
    outcome: declineCandidate(cand.id) ? "declined" : "not-pending",
  }));
  return { matched: targets.length, results };
}
