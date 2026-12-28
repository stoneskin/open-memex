/**
 * Threshold-learning suggestion report (D78/D95 follow-up, D109).
 * Pure: reads the curation_feedback counters and suggests — never
 * applies — a direction per (kind, signal). Stone's call
 * (2026-12-28): suggestion report only; thresholds stay fixed
 * constants until a human changes them in code.
 *
 * Reading: a signal humans almost always accept is a candidate for
 * promotion toward the auto tier (lower its bar); a signal often
 * declined or undone is a candidate for tightening (raise its bar).
 * Small samples say so instead of guessing.
 */
import type { CurationFeedbackRow } from "./store/curation-feedback.ts";

export const THRESHOLD_MIN_SAMPLE = 10;
export const THRESHOLD_PROMOTE_RATE = 0.9;
export const THRESHOLD_TIGHTEN_RATE = 0.5;

export type ThresholdSuggestionKind =
  | "insufficient-data"
  | "consider-promoting"
  | "consider-tightening"
  | "keep";

export interface ThresholdSuggestion {
  kind: string;
  signal: string;
  sample: number;
  acceptRate: number | null;
  suggestion: ThresholdSuggestionKind;
  reason: string;
}

export function suggestThresholds(
  rows: readonly CurationFeedbackRow[],
): ThresholdSuggestion[] {
  return rows.map((r) => {
    const sample = r.accepted + r.declined + r.undone;
    const acceptRate = sample === 0 ? null : r.accepted / sample;
    let suggestion: ThresholdSuggestionKind;
    let reason: string;
    if (sample < THRESHOLD_MIN_SAMPLE) {
      suggestion = "insufficient-data";
      reason = `${sample} decision(s) < ${THRESHOLD_MIN_SAMPLE} minimum — keep collecting`;
    } else if (acceptRate !== null && acceptRate >= THRESHOLD_PROMOTE_RATE && r.undone === 0) {
      suggestion = "consider-promoting";
      reason = `accept rate ${(acceptRate * 100).toFixed(0)}% over ${sample}, never undone — candidate for the auto tier`;
    } else if (acceptRate !== null && acceptRate < THRESHOLD_TIGHTEN_RATE) {
      suggestion = "consider-tightening";
      reason = `accept rate ${(acceptRate * 100).toFixed(0)}% over ${sample} (${r.declined} declined, ${r.undone} undone) — bar may be too loose`;
    } else {
      suggestion = "keep";
      reason = `accept rate ${acceptRate === null ? "n/a" : `${(acceptRate * 100).toFixed(0)}%`} over ${sample} — no clear direction`;
    }
    return { kind: r.kind, signal: r.signal, sample, acceptRate, suggestion, reason };
  });
}

export function formatThresholdSuggestions(
  suggestions: readonly ThresholdSuggestion[],
): string {
  if (suggestions.length === 0) {
    return "threshold suggestions: no curation decisions recorded yet — nothing to learn from.";
  }
  const lines = [
    "threshold suggestions (report only — no threshold changes automatically):",
  ];
  for (const s of suggestions) {
    lines.push(`  ${s.kind} ${s.signal}: ${s.suggestion} — ${s.reason}`);
  }
  lines.push(
    "To act on one, change the constant in code deliberately; this report never edits thresholds.",
  );
  return lines.join("\n");
}
