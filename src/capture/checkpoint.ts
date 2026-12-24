/**
 * Auto-capture staging checkpoint (D105 slice 1, spec
 * docs/design/auto-capture.md §3 rung 1 / §4).
 *
 * Takes one completed turn's inputs plus its session/scope/turn
 * labels, runs the Layer A rules, redacts, and stages the candidates
 * in one synchronous pool write (A2's write side: zero LLM, one
 * SQLite transaction per turn).
 *
 * Deliberately NOT wired to `session.idle` or any host event: the
 * trigger wiring is slice 2, gated on the A1 live probe confirming
 * which signals actually arrive on each adapter. This function is
 * directly callable and fixture-tested; slice 2 only has to call it
 * from the confirmed trigger.
 */
import { loadConfig } from "../config.ts";
import { redact } from "../redact.ts";
import {
  recordCheckpoint,
  stageCandidates,
  type StageCandidateInput,
  type TriageClass,
} from "./pool.ts";
import {
  extractCandidates,
  CAPTURE_PARAMS,
  type CaptureParams,
  type TurnInput,
} from "./rules.ts";

export interface TurnCheckpointInput {
  sessionId: string;
  /** Scope key label the turn ran in. */
  scope: string;
  turnNo: number;
  turn: TurnInput;
  /** User redact patterns; defaults to the configured ones. */
  redactPatterns?: string[];
  params?: CaptureParams;
  nowMs?: number;
}

export interface TurnCheckpointResult {
  stagedIds: string[];
  /** Exact duplicates of already-pending rows, skipped at staging. */
  skippedDuplicates: number;
  /** Drafts dropped by the per-turn cap (§11 Q6). */
  droppedByCap: number;
  /** Staged count per triage class. */
  stagedByClass: Record<TriageClass, number>;
}

export function stageTurnCheckpoint(input: TurnCheckpointInput): TurnCheckpointResult {
  const params = input.params ?? CAPTURE_PARAMS;
  const patterns = input.redactPatterns ?? loadConfig().redactPatterns;
  const { candidates, droppedByCap } = extractCandidates(
    input.turn,
    { scope: input.scope, turnNo: input.turnNo },
    params,
  );

  // Every write path redacts (AGENTS.md write-path invariants) —
  // staged candidate text is no exception: a secret pasted into a
  // session must not sit readable in the pool waiting for review.
  const rows: StageCandidateInput[] = [];
  for (const draft of candidates) {
    const { content } = redact(draft.text, patterns);
    if (!content.trim()) continue;
    rows.push({
      sessionId: input.sessionId,
      scope: input.scope,
      turnNo: input.turnNo,
      source: draft.source,
      text: content,
      evidence: draft.evidence,
      proposedRoute: draft.proposedRoute,
      triageClass: draft.triageClass,
    });
  }

  // Trigger health (D107): every checkpoint records itself, even
  // one that staged nothing — sync-status reads the timestamp.
  recordCheckpoint(input.nowMs ?? Date.now());
  const { stagedIds, stagedClasses, skippedDuplicates } = stageCandidates(rows, input.nowMs);
  const stagedByClass: Record<TriageClass, number> = { 1: 0, 2: 0, 3: 0 };
  for (const cls of stagedClasses) stagedByClass[cls]++;
  return { stagedIds, skippedDuplicates, droppedByCap, stagedByClass };
}
