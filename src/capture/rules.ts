/**
 * Auto-capture Layer A rules (D105 slice 1, spec
 * docs/design/auto-capture.md §4–§6): deterministic, zero LLM, pure.
 *
 * One turn's observable inputs (user text, assistant text, tool calls,
 * git diff stat) become candidate drafts: text + source + evidence
 * pointer + triage class (§5) + proposed route (§6). Candidates are
 * staged, never saved; the human's batch decision is the actual
 * triage, the classes only order the batch and set defaults.
 *
 * Restraint rules baked in here (tightened in slice 3, D107, after
 * the 9-day observation: 1114 pending, class 1 at 51% — the rules
 * were far too loose and nothing aggregated):
 * - Class 1 is reserved for the user's own voice (decision /
 *   correction / preference sentences) plus error+fix pairs.
 * - Assistant sentences stage as class 3 (ask) under narrower
 *   patterns — assistant narration ("always", "never", "switch to")
 *   is not a decision the user made.
 * - Repo-affecting tool calls aggregate into ONE class-3 candidate
 *   per turn, never one row per call.
 * - Class-2 audit rows do not stage by default
 *   (CAPTURE_PARAMS.stageClass2Audit); the observation they fed is
 *   done, and they were 258 of the 1114.
 * - Class 3 (ask) is the default bucket — not save, not drop (§5).
 * - A pattern that fires wrongly is a bug in the rule, fixed in the
 *   rule (fixture-pinned in smoke-pure) — never papered over with a
 *   model call.
 *
 * Every threshold is a named tunable in CAPTURE_PARAMS. The values
 * are starting points to be calibrated from the observation phase
 * (§9), not constants derived from intuition.
 */
import type {
  CandidateEvidence,
  CandidateSource,
  ProposedRoute,
  TriageClass,
} from "./pool.ts";

export interface TurnToolCall {
  /** Host tool-call id when known (evidence pointer). */
  id?: string;
  name: string;
  args?: unknown;
  success?: boolean;
  error?: string;
}

export interface TurnInput {
  userText?: string;
  assistantText?: string;
  toolCalls?: readonly TurnToolCall[];
  /** Raw `git diff --stat` output for the turn, when available. */
  gitDiffStat?: string;
}

export interface CandidateDraft {
  text: string;
  source: CandidateSource;
  evidence: CandidateEvidence;
  triageClass: TriageClass;
  proposedRoute: ProposedRoute;
}

export interface CaptureParams {
  /** Sentences shorter than this never stage (fragments, §5). */
  minSentenceChars: number;
  /** Candidate text is truncated to this length (evidence keeps the pointer). */
  maxCandidateChars: number;
  /**
   * A user message with no decision sentence stages one class-3
   * candidate only at/above this length — substantive statements are
   * asked about, short prompts and pure questions are not.
   */
  minUserTextChars: number;
  /** Per-turn staging cap (§11 Q6); overflow is counted, not staged. */
  maxCandidatesPerTurn: number;
  /** Assistant sentences staged per turn at most (D107 tightening). */
  maxAssistantSentencesPerTurn: number;
  /**
   * Stage the class-2 audit row for a no-outcome turn. Default off
   * since D107: the row fed the observation phase; keeping it costs
   * ~29 rows/day of pure noise in the review queue.
   */
  stageClass2Audit: boolean;
}

export const CAPTURE_PARAMS: CaptureParams = {
  minSentenceChars: 8,
  maxCandidateChars: 500,
  // 80 -> 160 (D107): at 80, ordinary task-spec prompts staged as
  // class-3 "substantive statements" (~32/day observed).
  minUserTextChars: 160,
  // 20 -> 8 (D107): one turn rarely holds 8 durable facts; the cap
  // is a flood guard, overflow still counted.
  maxCandidatesPerTurn: 8,
  maxAssistantSentencesPerTurn: 3,
  stageClass2Audit: false,
};

export interface ExtractResult {
  candidates: CandidateDraft[];
  /** Drafts dropped by the per-turn cap (Q6: noted, not silent). */
  droppedByCap: number;
}

type SentenceKind = "decision" | "rule" | "correction" | "preference" | "gotcha";

// Decision sentences (§4): pattern rules over user + assistant text.
// English and Chinese, because sessions here mix both. Deliberately
// narrow: 以后 alone ("以后再说" = later) and a bare "don't" ("don't
// worry") must not fire — the fixture pins those negatives.
const DECISION_RE =
  /\b(decided|decision:|from now on|going forward|we(?:'ll| will) use|let'?s (?:use|go with|adopt)|switch(?:ing)? to|adopt(?:ing)?|settled on)\b|决定|定下来|以后都|从今以后|今后|改用|采用|就这么定/i;
const RULE_RE =
  /\b(always|never|do not (?:use|add|change|touch|run|commit|push|delete|write)|don'?t (?:use|add|change|touch|run|commit|push|delete|write)|must not|must always|no longer)\b|禁止|不要再|一律|永远不要|必须先|绝不/i;
const GOTCHA_RE =
  /\b(gotcha|turns out|the trick is|watch out for|pitfall)\b|踩坑|坑在于|原来是|要注意的是/i;
// Corrections and preferences are the user's voice; the same words in
// assistant text are usually narration, so these scan user text only.
const CORRECTION_RE =
  /\b(correction:|that'?s wrong|that is wrong|not correct|i was wrong)\b|不对|错了|应该是|纠正|更正/i;
const PREFERENCE_RE =
  /\b(i prefer|i like|i hate|my preference|my workflow|i usually)\b|我喜欢|我偏好|我习惯|我讨厌|我的习惯/i;

// Assistant text gets narrower patterns (D107): only explicit
// decision markers and gotchas. Bare "always/never/no longer/
// switch to/adopt" in assistant narration fired constantly in the
// observation window and is not a user decision.
const ASSISTANT_DECISION_RE =
  /\b(decided|decision:|from now on|going forward|settled on)\b|决定|定下来|以后都|从今以后|就这么定/i;

function sentenceKind(sentence: string, fromUser: boolean): SentenceKind | null {
  if (fromUser) {
    if (CORRECTION_RE.test(sentence)) return "correction";
    if (DECISION_RE.test(sentence)) return "decision";
    if (GOTCHA_RE.test(sentence)) return "gotcha";
    if (RULE_RE.test(sentence)) return "rule";
    if (PREFERENCE_RE.test(sentence)) return "preference";
    return null;
  }
  if (ASSISTANT_DECISION_RE.test(sentence)) return "decision";
  if (GOTCHA_RE.test(sentence)) return "gotcha";
  return null;
}

/** §6 routing suggestion by sentence kind; scope default otherwise. */
function routeForKind(kind: SentenceKind, defaultRoute: ProposedRoute): ProposedRoute {
  if (kind === "decision" || kind === "gotcha" || kind === "rule") return "agents-md";
  if (kind === "preference") return "personal";
  return defaultRoute; // correction: back to the scope it corrects
}

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, " ");
}

function splitSentences(text: string): string[] {
  return stripCodeFences(text)
    .split(/(?<=[.!?。！？])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isQuestion(sentence: string): boolean {
  return /[?？]\s*$/.test(sentence);
}

function capText(text: string, params: CaptureParams): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= params.maxCandidateChars
    ? t
    : t.slice(0, params.maxCandidateChars - 1).trimEnd() + "…";
}

function commandOf(call: TurnToolCall): string | null {
  const args = call.args as Record<string, unknown> | null | undefined;
  if (!args || typeof args !== "object") return null;
  for (const key of ["command", "cmd", "script"]) {
    if (typeof args[key] === "string" && (args[key] as string).trim()) {
      return (args[key] as string).trim();
    }
  }
  return null;
}

function filePathOf(call: TurnToolCall): string | null {
  const args = call.args as Record<string, unknown> | null | undefined;
  if (!args || typeof args !== "object") return null;
  for (const key of ["filePath", "file_path", "path", "file"]) {
    if (typeof args[key] === "string" && (args[key] as string).trim()) {
      return (args[key] as string).trim();
    }
  }
  return null;
}

// §5 class 1: a repo-affecting change — commit, branch switch, config
// change, dependency change.
const REPO_AFFECTING_CMD_RE =
  /\bgit\s+(commit|switch|checkout\s+-b|branch|merge|rebase|tag|push)\b|\b(npm\s+(install|i|add|uninstall)|pnpm\s+(add|install|remove)|yarn\s+(add|install|remove)|pip3?\s+install|cargo\s+add|go\s+get|uv\s+add)\b/;
const CONFIG_FILE_RE =
  /(^|[/\\])(package\.json|package-lock\.json|tsconfig[^/\\]*\.json|[^/\\]+\.config\.(ts|js|mjs|cjs|json)|Dockerfile|go\.mod|Cargo\.toml|pyproject\.toml)$|(^|[/\\])\.github[/\\]workflows[/\\]/;
const WRITE_TOOL_RE = /write|edit|create|patch|apply/i;

function isRepoAffecting(call: TurnToolCall): boolean {
  const cmd = commandOf(call);
  if (cmd && REPO_AFFECTING_CMD_RE.test(cmd)) return true;
  const file = filePathOf(call);
  if (file && WRITE_TOOL_RE.test(call.name) && CONFIG_FILE_RE.test(file)) return true;
  return false;
}

function describeCall(call: TurnToolCall): string {
  const cmd = commandOf(call);
  if (cmd) return `Ran \`${cmd}\``;
  const file = filePathOf(call);
  if (file) return `${call.name} ${file}`;
  return call.name;
}

/** Same retry target: same tool, and same command head or same file. */
function sameTarget(a: TurnToolCall, b: TurnToolCall): boolean {
  if (a.name !== b.name) return false;
  const ca = commandOf(a);
  const cb = commandOf(b);
  if (ca && cb) {
    const head = (c: string) => c.split(/\s+/).slice(0, 2).join(" ");
    return head(ca) === head(cb);
  }
  const fa = filePathOf(a);
  const fb = filePathOf(b);
  return !!fa && fa === fb;
}

interface DiffStat {
  files: string[];
  insertions: number;
  deletions: number;
}

function parseDiffStat(stat: string): DiffStat | null {
  const files: string[] = [];
  for (const line of stat.split("\n")) {
    const m = line.match(/^\s*(.+?)\s+\|\s+(?:\d+|Bin)/);
    if (m) files.push(m[1].trim());
  }
  const summary = stat.match(
    /(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/,
  );
  if (!summary && files.length === 0) return null;
  return {
    files,
    insertions: summary?.[2] ? Number(summary[2]) : 0,
    deletions: summary?.[3] ? Number(summary[3]) : 0,
  };
}

/**
 * Extract one turn's candidate drafts. Pure: same input, same output.
 * `scope` is the scope key label (drives the default route); `turnNo`
 * is the evidence pointer for turn-kind evidence.
 */
export function extractCandidates(
  turn: TurnInput,
  ctx: { scope: string; turnNo: number },
  params: CaptureParams = CAPTURE_PARAMS,
): ExtractResult {
  const defaultRoute: ProposedRoute = ctx.scope === "personal" ? "personal" : "project";
  const drafts: CandidateDraft[] = [];
  const seenText = new Set<string>();
  const push = (draft: CandidateDraft) => {
    const key = `${draft.source}\n${draft.text}`;
    if (seenText.has(key)) return;
    seenText.add(key);
    drafts.push(draft);
  };

  // Decision sentences from user + assistant text (§4). Questions
  // never stage as decisions ("should we switch to X?" decided
  // nothing yet).
  let userSentenceStaged = false;
  let assistantStaged = 0;
  const scanText = (text: string | undefined, fromUser: boolean) => {
    if (!text) return;
    for (const sentence of splitSentences(text)) {
      if (sentence.length < params.minSentenceChars || isQuestion(sentence)) continue;
      const kind = sentenceKind(sentence, fromUser);
      if (!kind) continue;
      if (fromUser) {
        userSentenceStaged = true;
      } else {
        if (assistantStaged >= params.maxAssistantSentencesPerTurn) continue;
        assistantStaged++;
      }
      push({
        text: capText(sentence, params),
        source: "decision-sentence",
        evidence: { kind: "turn", ref: String(ctx.turnNo) },
        // D107: class 1 is the user's voice only; assistant
        // sentences are class 3 (ask).
        triageClass: fromUser ? 1 : 3,
        proposedRoute: routeForKind(kind, defaultRoute),
      });
    }
  };
  scanText(turn.userText, true);
  scanText(turn.assistantText, false);

  // Substantive user statement with no decision sentence: class 3,
  // ask (§5 default bucket). Pure questions and short prompts stage
  // nothing here.
  const userText = (turn.userText ?? "").trim();
  if (
    !userSentenceStaged &&
    userText.length >= params.minUserTextChars &&
    !isQuestion(userText)
  ) {
    push({
      text: capText(stripCodeFences(userText), params),
      source: "user-text",
      evidence: { kind: "turn", ref: String(ctx.turnNo) },
      triageClass: 3,
      proposedRoute: PREFERENCE_RE.test(userText) ? "personal" : defaultRoute,
    });
  }

  // Tool calls: error+fix pairs are class 1 (§5); repo-affecting
  // changes aggregate into one class-3 candidate per turn (D107 —
  // per-call class-1 rows were the flood); everything else is
  // chatter and stages nothing.
  const calls = turn.toolCalls ?? [];
  const repoAffecting: TurnToolCall[] = [];
  const fixedFailures = new Set<number>();
  calls.forEach((call, i) => {
    const failed = call.success === false || !!call.error;
    if (failed) {
      // Error alone is not durable (§5); only the pair is. Look for a
      // later success on the same target.
      const fixIdx = calls.findIndex(
        (later, j) => j > i && later.success !== false && !later.error && sameTarget(call, later),
      );
      if (fixIdx >= 0 && !fixedFailures.has(i)) {
        fixedFailures.add(i);
        const errSnippet = call.error ? `: ${capText(call.error, params).slice(0, 160)}` : "";
        push({
          text: capText(
            `Error then fix — ${describeCall(call)} failed${errSnippet}; retry succeeded.`,
            params,
          ),
          source: "tool-call",
          evidence: { kind: "tool-call", ref: calls[fixIdx].id ?? call.id ?? call.name },
          triageClass: 1,
          proposedRoute: defaultRoute,
        });
      }
      return;
    }
    if (isRepoAffecting(call)) repoAffecting.push(call);
  });
  if (repoAffecting.length > 0) {
    const listed = repoAffecting.slice(0, 4).map(describeCall).join("; ");
    const more =
      repoAffecting.length > 4 ? `; +${repoAffecting.length - 4} more repo change(s)` : "";
    push({
      text: capText(`Repo changes this turn: ${listed}${more}`, params),
      source: "tool-call",
      evidence: {
        kind: "tool-call",
        ref: repoAffecting[0].id ?? repoAffecting[0].name,
      },
      triageClass: 3,
      proposedRoute: defaultRoute,
    });
  }

  // Repo state: the turn's diff stat (§4), class 3 (D107 — a diff
  // is uncommitted work that may still be reverted; ask, don't
  // pre-check, config files included).
  if (turn.gitDiffStat) {
    const diff = parseDiffStat(turn.gitDiffStat);
    if (diff && diff.files.length > 0) {
      const listed = diff.files.slice(0, 8).join(", ");
      const more = diff.files.length > 8 ? `, +${diff.files.length - 8} more` : "";
      push({
        text: capText(
          `Working tree diff: ${diff.files.length} file(s) changed ` +
            `(+${diff.insertions}/-${diff.deletions}): ${listed}${more}`,
          params,
        ),
        source: "git-diff",
        evidence: { kind: "diff-hunk", ref: diff.files[0] },
        triageClass: 3,
        proposedRoute: defaultRoute,
      });
    }
  }

  // Class 2 audit row (§5): a turn with no durable outcome stages at
  // most one noise row, pre-checked as discard — distribution data
  // for the observation phase without flooding the pool per tool call.
  if (
    params.stageClass2Audit &&
    drafts.length === 0 &&
    (calls.length > 0 || (userText && isQuestion(userText)))
  ) {
    push({
      text:
        calls.length > 0
          ? `Turn with ${calls.length} tool call(s), no decision or repo change recorded.`
          : "Question turn with no decision or repo change recorded.",
      source: calls.length > 0 ? "tool-call" : "user-text",
      evidence: { kind: "turn", ref: String(ctx.turnNo) },
      triageClass: 2,
      proposedRoute: "discard",
    });
  }

  // Per-turn cap (§11 Q6): keep the most valuable classes first.
  const ordered = [...drafts].sort((a, b) => a.triageClass - b.triageClass);
  const kept = ordered.slice(0, params.maxCandidatesPerTurn);
  return { candidates: kept, droppedByCap: ordered.length - kept.length };
}
