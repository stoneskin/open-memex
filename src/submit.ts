/**
 * 2B/D26: submit — move outbox drafts into a git branch for review.
 *
 * The AI-driven sync loop:
 *   1. `open-memex sync-status` — what is waiting (outbox drafts, in-review, published)
 *   2. user picks memories to sync
 *   3. `open-memex submit <ids>` — new branch (default `mem/sync-*`), copy
 *      drafts into the repo dir as `proposed`, commit locally, move the
 *      outbox originals out (copy + verify + delete)
 *   4. push + open PR — done by the agent holding the user's approval, or by
 *      the human; the tool only prints the exact commands (D27)
 *
 * Git automation line (D27): the tool automates LOCAL git
 * only (branch, copy, commit). Nothing leaves the machine without the user's
 * explicit approval — push/PR are the agent's or the human's job.
 *
 * `submit` is idempotent: re-submitting an id whose file is already on the
 * branch with identical content just completes the outbox move. A same-id
 * file with DIFFERENT content is a conflict — abort, the human judges.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { inRepoMemoriesDir, memoriesDirPath, projectRoot } from "./paths.ts";
import { resolveProjectScope } from "./scope.ts";
import { contentHash } from "./store/lifecycle.ts";
import {
  msToRfc3339,
  parse as parseMemory,
  readMemoryFile,
  serialize,
  atomicWriteTextSync,
  type Frontmatter,
  type ReviewState,
} from "./store/markdown.ts";
import { upsertFromFile, recordSync, readSyncState } from "./store/sync.ts";
import { db } from "./store/db.ts";
import { currentAuthor } from "./review.ts";
import {
  planCuration,
  batchIdFor,
  formatBatchSummary,
  type BatchProposal,
  type CurationPlan,
  type CurationSkip,
} from "./curate.ts";
import {
  applyCurationPlan,
  applyBatchProposals,
  declineBatch,
  undoCuration,
  undoBatch,
  type AppliedCuration,
  type AppliedBatch,
} from "./store/curate.ts";
import {
  loadAllMemoryIds,
  loadGraphEdges,
  loadGraphNodes,
  refreshGraphQuiet,
} from "./store/graph.ts";
import { lintGraph, type LintFinding, type LintKind } from "./graph/lint.ts";

function fail(msg: string): never {
  throw new Error(`[open-memex] ${msg}`);
}

function curationPrBody(ids: string[], curation: CurationReport): string {
  const c = curation.lintCounts;
  const lint = `${curation.lintFindings.length} finding(s) (orphans ${c.orphan}, dangling ${c["dangling-edge"]}, stale ${c.stale}; report only)`;
  let applied = "Auto-applied 0.";
  if (curation.disabled) {
    applied = "Auto-apply skipped (--no-curate).";
  } else if (curation.applied.length > 0) {
    let merged = 0;
    let archived = 0;
    let normalized = 0;
    let typed = 0;
    let tagged = 0;
    for (const a of curation.applied) {
      if (a.action.kind === "merge-duplicate") merged++;
      else if (a.action.kind === "archive-empty") archived++;
      else if (a.action.kind === "infer-type") typed++;
      else if (a.action.kind === "infer-tags") tagged++;
      else normalized++;
    }
    applied = `Auto-applied ${curation.applied.length}: merged ${merged}, archived ${archived}, normalized ${normalized}, typed ${typed}, tagged ${tagged}.`;
  }
  let batch = "Batch-confirm: no proposals.";
  if (curation.batchDecision === "declined") {
    batch = `Batch-confirm declined (${curation.proposals.length} proposal(s), nothing changed).`;
  } else if (curation.batchDecision === "accepted") {
    let merges = 0;
    let splits = 0;
    let typed = 0;
    let tagged = 0;
    for (const a of curation.batchApplied) {
      if (a.proposal.kind === "semantic-merge") merges++;
      else if (a.proposal.kind === "split") splits++;
      else if (a.proposal.kind === "infer-type") typed++;
      else tagged++;
    }
    batch = `Batch-confirm accepted ${curation.batchApplied.length}: merged ${merges}, split ${splits}, typed ${typed}, tagged ${tagged} (undo: open-memex curate undo --batch ${curation.batchId}).`;
  }
  return `Submitted from the open-memex outbox. IDs: ${ids.join(" ")}. Lint before curation: ${lint}. ${applied} ${batch}`;
}

function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const detail = (err.stderr ?? err.message ?? "").trim().split("\n")[0];
    fail(`git ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
}

function snippetOf(body: string): string {
  const line = body.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > 60 ? line.slice(0, 60) + "…" : line;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export type OutboxLocation = "outbox" | "repo";
export type GitState = "uncommitted" | "committed" | "n/a";

export interface StatusEntry {
  id: string;
  title: string;
  reviewState: ReviewState;
  location: OutboxLocation;
  gitState: GitState;
}

export interface SyncStatus {
  scopeKey: string;
  projectName: string;
  outbox: StatusEntry[]; // appdata drafts waiting for submit
  /** D78: curated-out files (archived/superseded) kept as history in appdata */
  outboxHistory: number;
  inRepo: StatusEntry[]; // files in the repo dir (any review_state)
  uncommitted: StatusEntry[]; // repo files not yet committed (the untracked window)
  /** D104: the configured repo memory dir (default `.ai/open-memex`). */
  memoryDir: string;
  /** D104: memory-shaped .md files under the repo dir that the index does
      not know about — the index looks stale, `reindex` is the remedy. */
  staleRepoFiles: number;
}

/** Files under the configured repo memory dir (`memoryDir`, default
    `.ai/open-memex`) that git sees as new/modified/untracked. */
function uncommittedRepoFiles(root: string, repoDir: string): Set<string> {
  const out = new Set<string>();
  try {
    const porcelain = git(root, ["status", "--porcelain", "--", repoDir]);
    for (const line of porcelain.split("\n")) {
      const m = line.match(/^.{2}\s+(.*)$/);
      if (!m) continue;
      let p = m[1].trim();
      // handle renames: "R  old -> new"
      if (p.includes(" -> ")) p = p.split(" -> ")[1];
      // strip quotes git adds around unusual names
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      out.add(path.resolve(root, p));
    }
  } catch {
    /* not a git repo or git unavailable — no git state */
  }
  return out;
}

export function getSyncStatus(): SyncStatus {
  const root = projectRoot();
  const scope = resolveProjectScope(root);
  const cfg = loadConfig();
  const outboxDir = memoriesDirPath(scope.key);
  const repoDir = path.join(root, cfg.memoryDir);

  const rows = db()
    .prepare(
      `SELECT id, review_state, status, file_path, content FROM memories WHERE scope_key = ? ORDER BY updated_at DESC`,
    )
    .all(scope.key) as Array<{
    id: string;
    review_state: string;
    status: string;
    file_path: string;
    content: string;
  }>;

  const uncommitted = fs.existsSync(repoDir) ? uncommittedRepoFiles(root, repoDir) : new Set<string>();
  const outbox: StatusEntry[] = [];
  const inRepo: StatusEntry[] = [];
  const uncommittedList: StatusEntry[] = [];
  let outboxHistory = 0;

  for (const r of rows) {
    const inOutbox = r.file_path.startsWith(outboxDir + path.sep);
    const entry: StatusEntry = {
      id: r.id,
      title: snippetOf(r.content ?? ""),
      reviewState: (r.review_state ?? "draft") as ReviewState,
      location: inOutbox ? "outbox" : "repo",
      gitState: "n/a",
    };
    if (inOutbox) {
      // D78: a curated-out outbox file is history, not a pending draft. It
      // stays in appdata (the source of truth) but no longer reads as work.
      if (r.status !== "active") {
        outboxHistory++;
        continue;
      }
      outbox.push(entry);
    } else {
      entry.gitState = uncommitted.has(path.resolve(r.file_path)) ? "uncommitted" : "committed";
      inRepo.push(entry);
      if (entry.gitState === "uncommitted") uncommittedList.push(entry);
    }
  }
  // D104: repo files the index does not know about. A memory-shaped .md
  // file (parses as a memory) under the repo dir whose path is not among
  // this scope's indexed rows means the index is stale — e.g. the folder
  // was moved after a `memoryDir` change without a reindex. Stray
  // non-memory .md files do not count: `reindex` could not index them
  // either, so hinting at them would send the user on a dead errand.
  let staleRepoFiles = 0;
  if (fs.existsSync(repoDir)) {
    const indexedPaths = new Set(rows.map((r) => path.resolve(r.file_path)));
    for (const name of fs.readdirSync(repoDir)) {
      if (!name.endsWith(".md")) continue;
      const fp = path.join(repoDir, name);
      if (indexedPaths.has(path.resolve(fp))) continue;
      if (readMemoryFile(fp)) staleRepoFiles++;
    }
  }
  return {
    scopeKey: scope.key,
    projectName: scope.projectName,
    outbox,
    outboxHistory,
    inRepo,
    uncommitted: uncommittedList,
    memoryDir: cfg.memoryDir,
    staleRepoFiles,
  };
}

/**
 * D53: cheap outbox draft count — one indexed query, no git I/O — for the
 * push-not-poll note appended to mutating tool results and to the MCP
 * session-start instructions. Same outbox definition as getSyncStatus
 * (file under the scope's outbox dir), without the expensive parts.
 */
export function outboxDraftCount(scopeKey: string): number {
  const outboxDir = memoriesDirPath(scopeKey);
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS n FROM memories WHERE scope_key = ? AND status = 'active' AND instr(file_path, ?) = 1`,
    )
    .get(scopeKey, outboxDir + path.sep) as { n: number } | undefined;
  return row?.n ?? 0;
}

export function formatSyncStatus(st: SyncStatus, opts: { cap?: number } = {}): string {
  const lines: string[] = [];
  lines.push(`project: ${st.projectName} (${st.scopeKey})`);
  // D31: when the index was last synced and what triggered it.
  const last = readSyncState(st.scopeKey);
  if (last) {
    lines.push(
      `last sync: ${last.lastSyncAt} (${last.lastSyncKind}) — +${last.added} ~${last.updated} -${last.removed} (scanned ${last.scanned})`,
    );
  } else {
    lines.push(`last sync: never`);
  }
  // Agent-facing renders cap each section so a big store can't flood a
  // tool result; the cap line points at the CLI, which shows everything.
  const CAP = opts.cap ?? 20;
  const more = (n: number) =>
    `  … and ${n} more (full list: open-memex sync-status)`;
  lines.push(`outbox (appdata, pending sync): ${st.outbox.length}`);
  for (const e of st.outbox.slice(0, CAP)) {
    lines.push(`  ${e.id}  [${e.reviewState}] ${e.title}`);
  }
  if (st.outbox.length > CAP) lines.push(more(st.outbox.length - CAP));
  if (st.outboxHistory > 0) {
    lines.push(`outbox history (curated, not submitted): ${st.outboxHistory} - files kept in appdata`);
  }
  const byState = new Map<string, number>();
  for (const e of st.inRepo) byState.set(e.reviewState, (byState.get(e.reviewState) ?? 0) + 1);
  const breakdown = [...byState.entries()].map(([s, n]) => `${n} ${s}`).join(", ") || "none";
  lines.push(`repo ${st.memoryDir}: ${st.inRepo.length} (${breakdown})`);
  for (const e of st.inRepo.slice(0, CAP)) {
    const u = e.gitState === "uncommitted" ? " (uncommitted)" : "";
    lines.push(`  ${e.id}  [${e.reviewState}]${u} ${e.title}`);
  }
  if (st.inRepo.length > CAP) lines.push(more(st.inRepo.length - CAP));
  if (st.uncommitted.length > 0) {
    lines.push(`note: ${st.uncommitted.length} repo file(s) not yet committed — they ride with the working tree until you commit.`);
  }
  // D104: never silently report repo: 0 while memory-shaped files sit in
  // the repo dir unindexed — the index is stale, `reindex` rebuilds it.
  if (st.staleRepoFiles > 0) {
    lines.push(
      `note: ${st.staleRepoFiles} repo file(s) in ${st.memoryDir}/ are not in the index — the index looks stale, run \`open-memex reindex\`.`,
    );
  }
  if (st.outbox.length > 0) {
    lines.push(`next: open-memex submit ${st.outbox.map((e) => e.id).join(" ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// submit
// ---------------------------------------------------------------------------

export interface SubmitOptions {
  /** Create this branch and submit onto it. If omitted, submit stays on the
      current branch — D36: no auto-created branches; branch creation is the
      human's call (or the agent's, only with explicit approval). */
  branch?: string;
  /** PR base override (default: the branch the submit ran on). */
  base?: string;
  /** D78: skip the deterministic auto-apply tier. Lint still reports. */
  noCurate?: boolean;
  /**
   * D95: the ONE decision for the batch-confirm tier. When proposals exist and
   * this is omitted, submit stops before writing anything and throws
   * BatchDecisionRequired with the summary screen. "decline" leaves every
   * memory untouched; "accept" applies the whole batch.
   */
  batch?: "accept" | "decline";
}

/** D95: submit is holding for the batch decision - nothing has been written. */
export class BatchDecisionRequired extends Error {
  readonly plan: CurationPlan;
  readonly ids: string[];
  constructor(plan: CurationPlan, ids: string[]) {
    super(
      `batch decision required - nothing was written. Submit again with --accept-batch or --decline-batch.\n${formatBatchSummary(plan, { ids })}`,
    );
    this.name = "BatchDecisionRequired";
    this.plan = plan;
    this.ids = ids;
  }
}

export interface CurationReport {
  /** true when `--no-curate` skipped the deterministic tier */
  disabled: boolean;
  lintFindings: LintFinding[];
  lintCounts: Record<LintKind, number>;
  plan: CurationPlan | null;
  applied: AppliedCuration[];
  skipped: CurationSkip[];
  /** D95: batch-confirm proposals (never applied without a decision) */
  proposals: BatchProposal[];
  batchId: string | null;
  batchDecision: "none" | "accepted" | "declined";
  batchApplied: AppliedBatch[];
  /** split only: memories created for a second half (also submitted) */
  batchCreated: string[];
  /** non-fatal problems (lint unavailable, planner failure, ...) */
  warnings: string[];
}

export interface SubmitResult {
  branch: string;
  base: string;
  /** true when --branch created a new branch for this submit */
  createdBranch: boolean;
  submitted: Array<{ id: string; filePath: string; reviewState: ReviewState }>;
  /** already on the branch with identical content — outbox move completed */
  skippedIdentical: string[];
  /** false when everything was already on the branch (nothing new to commit) */
  committed: boolean;
  pushCommand: string;
  prCommand: string;
  /** D78: lint + deterministic curation receipts */
  curation: CurationReport;
}

interface Validated {
  id: string;
  srcPath: string;
  body: string;
  fm: Frontmatter;
  reviewState: ReviewState;
}

export function submitMemories(ids: string[], opts: SubmitOptions = {}): SubmitResult {
  if (ids.length === 0) fail("submit needs at least one memory id");
  const root = projectRoot();
  // submit needs a git repo — the memories land in the repo memory dir
  // (`memoryDir`, default `.ai/open-memex/`) and are committed locally.
  // Branch creation is never automatic (D36).
  git(root, ["rev-parse", "--git-dir"]);

  const scope = resolveProjectScope(root);
  const cfg = loadConfig();
  const outboxDir = memoriesDirPath(scope.key);
  const repoDir = inRepoMemoriesDir(root, cfg.memoryDir);

  // 1. Validate everything first (all-or-nothing — nothing is written yet).
  //    Read the outbox files directly from disk: the index resolves same-id
  //    collisions in favor of the repo copy, which would hide a genuine
  //    outbox-vs-branch conflict from us.
  const problems: string[] = [];
  const validated: Validated[] = [];
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      problems.push(`${id}: not a valid memory id`);
      continue;
    }
    const srcPath = path.join(outboxDir, `${id}.md`);
    if (!fs.existsSync(srcPath)) {
      problems.push(`${id}: not in the outbox (never staged, or already submitted? see sync-status)`);
      continue;
    }
    const mf = readMemoryFile(srcPath);
    if (!mf) {
      problems.push(`${id}: unreadable outbox file`);
      continue;
    }
    if (mf.fm.id !== id) {
      problems.push(`${id}: outbox file's frontmatter id is ${mf.fm.id} — not submitting a mislabeled file`);
      continue;
    }
    if (mf.fm.scope !== "project") {
      problems.push(`${id}: scope is ${mf.fm.scope}, only project memories can be submitted`);
      continue;
    }
    // D78: curation archives empties and supersedes duplicate copies in the
    // outbox. A non-active record is history, not something to submit.
    if (mf.fm.status !== "active") {
      problems.push(`${id}: status is ${mf.fm.status}, only active memories can be submitted`);
      continue;
    }
    const rs = (mf.fm.review_state ?? "draft") as ReviewState;
    // draft/rejected move to proposed; a local-approved copy keeps its approval.
    if (rs !== "draft" && rs !== "rejected" && rs !== "approved") {
      problems.push(`${id}: review_state is ${rs}, only draft/rejected/approved can be submitted`);
      continue;
    }
    validated.push({ id, srcPath, body: mf.body, fm: mf.fm, reviewState: rs });
  }
  if (problems.length > 0) {
    fail(`submit aborted — nothing was written:\n  ${problems.join("\n  ")}`);
  }

  // 2. Resolve the target branch.
  //    D36: submit never creates a branch on its own — it works on the branch
  //    you're already on. Pass --branch <name> (explicitly) only when the user
  //    approved the full chain (branch + push + PR).
  const startBranch = git(root, ["branch", "--show-current"]) || git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  let branch: string = startBranch;
  let createdBranch = false;
  if (opts.branch) {
    branch = opts.branch;
    let n = 0;
    let candidate = branch;
    while (true) {
      const exists = git(root, ["branch", "--list", candidate]);
      if (!exists) break;
      n++;
      candidate = `${branch}-${n}`;
    }
    branch = candidate;
    git(root, ["checkout", "-b", branch]);
    createdBranch = true;
  }
  const base = opts.base ?? startBranch;
  const author = currentAuthor();

  // 3. Preflight the branch copies BEFORE curation. Same id + different
  //    content on the branch = conflict -> abort, human judges. Nothing is
  //    curated or written yet, so an abort leaves no trace.
  const submitted: Array<{ id: string; filePath: string; reviewState: ReviewState }> = [];
  const skippedIdentical: string[] = [];
  const written: Array<{ id: string; srcPath: string; destPath: string; hash: string }> = [];
  const conflicts: string[] = [];
  for (const v of validated) {
    const destPath = path.join(repoDir, `${v.id}.md`);
    const raw = fs.existsSync(destPath) ? fs.readFileSync(destPath, "utf8") : null;
    if (raw === null) continue;
    const existing = parseMemory(raw);
    const sameContent = existing !== null && contentHash(existing.body) === contentHash(v.body);
    if (sameContent) {
      skippedIdentical.push(v.id);
      written.push({ id: v.id, srcPath: v.srcPath, destPath, hash: contentHash(v.body) });
      continue;
    }
    conflicts.push(`${v.id}: already on branch ${branch} with different content - resolve it manually, then re-submit`);
  }
  if (conflicts.length > 0) {
    if (createdBranch) {
      try {
        git(root, ["checkout", "--quiet", startBranch]);
        git(root, ["branch", "--quiet", "-D", branch]);
      } catch {
        /* best effort - the error below is what matters */
      }
    }
    fail(`submit aborted - nothing was committed:\n  ${conflicts.join("\n  ")}`);
  }
  const skippedSet = new Set(skippedIdentical);

  // 3b. D78: report existing graph lint, then auto-apply only the
  //     deterministic tier. Lint is report-only and never blocks submit.
  const warnings: string[] = [];
  let lintFindings: LintFinding[] = [];
  const lintCounts: Record<LintKind, number> = {
    orphan: 0,
    "dangling-edge": 0,
    stale: 0,
  };
  try {
    refreshGraphQuiet(scope.key, cfg);
    lintFindings = lintGraph(
      loadGraphNodes(scope.key),
      loadGraphEdges(scope.key),
      loadAllMemoryIds(),
    );
    for (const f of lintFindings) lintCounts[f.kind]++;
  } catch (e) {
    warnings.push(`lint report unavailable: ${(e as Error).message}`);
  }

  let plan: CurationPlan | null = null;
  let applied: AppliedCuration[] = [];
  let curationSkipped: CurationSkip[] = [];
  let batchDecision: "none" | "accepted" | "declined" = "none";
  let batchApplied: AppliedBatch[] = [];
  let batchCreated: string[] = [];
  if (opts.noCurate) {
    // Explicit opt-out: the lint report still prints, the files are untouched.
  } else {
    try {
      plan = planCuration(
        validated.map((v) => ({
          id: v.id,
          body: v.body,
          status: v.fm.status,
          createdAt: v.fm.created_at,
          supersedes: v.fm.supersedes,
          supersededBy: v.fm.superseded_by,
          type: v.fm.type,
          tags: v.fm.tags,
          source: v.fm.source,
        })),
      );
      // A record already on the branch needs no action of its own, but it can
      // still be the canonical target for a duplicate in this batch.
      plan.actions = plan.actions.filter((a) => !skippedSet.has(a.id));
      plan.proposals = plan.proposals.filter((p) => !skippedSet.has(p.id));
      // The id must describe the set actually shown/decided, not the batch
      // before the already-on-branch filter.
      plan.batchId = plan.proposals.length > 0 ? batchIdFor(plan.proposals) : null;

      // D95: the batch tier is one decision, taken BEFORE the first write.
      // No flag means "ask": nothing (not even the auto tier) has run yet, so
      // the re-run starts from an untouched store.
      if (plan.proposals.length > 0 && !opts.batch) {
        if (createdBranch) {
          try {
            git(root, ["checkout", "--quiet", startBranch]);
            git(root, ["branch", "--quiet", "-D", branch]);
          } catch {
            /* best effort - the decision prompt is what matters */
          }
        }
        throw new BatchDecisionRequired(plan, ids);
      }

      const result = applyCurationPlan(plan, { by: author });
      applied = result.applied;
      curationSkipped = result.skipped;

      if (plan.proposals.length > 0 && opts.batch === "decline") {
        declineBatch(plan.proposals);
        batchDecision = "declined";
      } else if (plan.proposals.length > 0 && opts.batch === "accept") {
        try {
          const b = applyBatchProposals(plan.proposals, {
            by: author,
            batchId: plan.batchId!,
          });
          batchApplied = b.applied;
          batchCreated = b.created.map((c) => c.id);
          batchDecision = "accepted";
        } catch (e) {
          // The write half rolls a partial batch back before rethrowing; a
          // curation hiccup is reported, never fatal to the human's submit.
          warnings.push(`batch curation failed and was rolled back: ${(e as Error).message}`);
        }
      }
      if (applied.length > 0 || batchApplied.length > 0) refreshGraphQuiet(scope.key, cfg);
    } catch (e) {
      if (e instanceof BatchDecisionRequired) throw e;
      warnings.push(`curation planning failed: ${(e as Error).message}`);
      plan = null;
    }
  }

  // Curation can archive or supersede a batch member. Re-read every file and
  // submit only what is still active - history stays in the outbox, never as
  // a proposed memory on the branch.
  const activeValidated: Validated[] = [];
  for (const v of validated) {
    if (skippedSet.has(v.id)) continue;
    const after = readMemoryFile(v.srcPath);
    if (!after) {
      warnings.push(`${v.id}: outbox file vanished during curation - not submitted`);
      continue;
    }
    if (after.fm.status !== "active") continue;
    activeValidated.push({ ...v, body: after.body, fm: after.fm });
  }
  // D95: an accepted split created a second memory in the outbox. It is part
  // of the same batch, so it rides the same submit.
  for (const id of batchCreated) {
    if (activeValidated.some((v) => v.id === id)) continue;
    const mf = readMemoryFile(path.join(outboxDir, `${id}.md`));
    if (!mf) {
      warnings.push(`${id}: split part vanished during curation - not submitted`);
      continue;
    }
    if (mf.fm.status !== "active") continue;
    activeValidated.push({
      id,
      srcPath: mf.filePath,
      body: mf.body,
      fm: mf.fm,
      reviewState: (mf.fm.review_state ?? "draft") as ReviewState,
    });
  }

  const now = msToRfc3339(Date.now());
  let committed = false;
  let commitDone = false;
  try {
    // 4. Copy drafts into the repo dir as proposed (same id - one memory, one id).
    for (const v of activeValidated) {
      const destPath = path.join(repoDir, `${v.id}.md`);
      const parsed = parseMemory(fs.readFileSync(v.srcPath, "utf8"));
      if (!parsed) fail(`${v.id}: unreadable source file`);
      // draft/rejected -> proposed; a local-approved copy arrives already
      // approved and keeps its approval (and its approved_by).
      const destState: ReviewState = v.reviewState === "approved" ? "approved" : "proposed";
      const fm = {
        ...parsed.fm,
        review_state: destState,
        updated_at: now,
        proposed_by: parsed.fm.proposed_by ?? author,
        // D29: the outbox -> repo move is part of the audit trail.
        review_history: [
          ...(parsed.fm.review_history ?? []),
          {
            at: now,
            by: author,
            from: parsed.fm.review_state ?? "draft",
            to: destState,
            note: `submitted to branch ${branch}`,
          },
        ],
      };
      atomicWriteTextSync(destPath, serialize(fm, parsed.body));
      written.push({ id: v.id, srcPath: v.srcPath, destPath, hash: contentHash(parsed.body) });
      submitted.push({ id: v.id, filePath: destPath, reviewState: destState });
    }

    // 5. Commit locally (tool automates local git only - D27 line).
    //    Only our own files are committed: anything else the user staged stays
    //    staged and untouched.
    const destPaths = written.map((w) => w.destPath);
    const relPaths = destPaths.map((p: string) => path.relative(root, p));
    git(root, ["add", "--", ...destPaths]);
    const staged = git(root, ["diff", "--cached", "--name-only", "--", ...relPaths]);
    if (staged.trim()) {
      const short = submitted.map((s) => s.id.slice(0, 8)).join(" ");
      git(root, ["commit", "-m", `mem: submit ${submitted.length} ${submitted.length === 1 ? "memory" : "memories"} for review (${short})`, "--", ...relPaths]);
      committed = true;
    }
    commitDone = true;

    // 6. Verify the committed copies, then move the outbox originals out
    //    (copy + verify + delete - never a bare rename across the move).
    for (const w of written) {
      const back = fs.readFileSync(w.destPath, "utf8");
      const bParsed = parseMemory(back);
      if (!bParsed || contentHash(bParsed.body) !== w.hash) {
        fail(`${w.id}: verification failed after commit - outbox copy kept at ${w.srcPath}`);
      }
      // Same id, new home: ON CONFLICT(id) rewrites the row to the repo path.
      upsertFromFile({
        fm: bParsed.fm,
        body: bParsed.body,
        filePath: w.destPath,
        mtimeMs: fs.statSync(w.destPath).mtimeMs,
      });
      fs.unlinkSync(w.srcPath);
    }
  } catch (e) {
    // Nothing reached the branch: undo the deterministic curation and the
    // copies so a failed submit leaves the outbox exactly as it was.
    if (!commitDone) {
      if (batchApplied.length > 0 && plan?.batchId) {
        try {
          undoBatch(plan.batchId, scope.key, { by: author });
        } catch {
          /* best effort - the original submit error is what matters */
        }
      }
      for (const a of applied.slice().reverse()) {
        try {
          undoCuration(a.action.id, { by: author });
        } catch {
          /* best effort - the original submit error is what matters */
        }
      }
      if (applied.length > 0 || batchApplied.length > 0) refreshGraphQuiet(scope.key, cfg);
      for (const w of written) {
        if (submitted.some((s) => s.id === w.id) && fs.existsSync(w.destPath)) {
          try {
            fs.unlinkSync(w.destPath);
          } catch {
            /* best effort */
          }
        }
      }
      if (createdBranch) {
        try {
          git(root, ["checkout", "--quiet", startBranch]);
          git(root, ["branch", "--quiet", "-D", branch]);
        } catch {
          /* best effort */
        }
      }
    }
    throw e;
  }

  const curationReport: CurationReport = {
    disabled: opts.noCurate === true,
    lintFindings,
    lintCounts,
    plan,
    applied,
    skipped: curationSkipped,
    proposals: plan?.proposals ?? [],
    batchId: plan?.batchId ?? null,
    batchDecision,
    batchApplied,
    batchCreated,
    warnings,
  };
  const submittedIds8 = submitted.map((s) => s.id.slice(0, 8));
  const submittedCount = submitted.length;
  const prTitle = `mem: review ${submittedCount} ${submittedCount === 1 ? "memory" : "memories"}`;
  const prBody = curationPrBody(submittedIds8, curationReport);
  const ghPr = `gh pr create --base ${base} --title "${prTitle}" --body "${prBody}"`;
  // D31: the submit itself is a sync event - visible in sync-status.
  recordSync(scope.key, "submit", {
    added: submitted.length,
    updated: skippedIdentical.length,
    removed: 0,
    scanned: validated.length,
  });
  // D36: no auto-branch - the commit sits on the branch you were already on.
  // Next steps are printed, not run. For a separate memory PR, create a branch
  // first (the commit comes along), then push + open the PR.
  const branchCmd = `git checkout -b mem/sync-YYYYMMDD`;
  return {
    branch,
    base,
    submitted,
    skippedIdentical,
    committed,
    createdBranch,
    pushCommand: `git push -u origin ${branch}`,
    prCommand:
      submittedCount === 0
        ? "nothing to submit after curation - no PR to open."
        : createdBranch
          ? ghPr
          : `${branchCmd}  # if you want a separate memory PR (else push ${branch} directly)\n  git push -u origin <new-branch> && ${ghPr}`,
    curation: curationReport,
  };
}

// ---------------------------------------------------------------------------
// unsubmit (D104)
// ---------------------------------------------------------------------------

/**
 * D104: is the repo copy already committed in git — i.e. does the team
 * already hold a copy that only a removal commit will retract? The check
 * is "does HEAD contain any file named `<id>.md`": the id is unique per
 * memory, so any such file IS this memory (or a copy of it). A HEAD-tree
 * check, not a pathspec-scoped status/log query: those see only the new,
 * uncommitted side of a rename (a filtered `git status` reports a staged
 * rename as `A `, and `git log --follow` cannot follow an uncommitted
 * rename at all), so they miss staged renames, unstaged moves and
 * copies. No HEAD (fresh repo) or no git repo at all means uncommitted.
 */
function isCommittedInGit(root: string, id: string): boolean {
  try {
    const out = git(root, ["ls-tree", "-r", "HEAD", "--name-only"]);
    return out
      .split("\n")
      .some((l) => {
        const t = l.trim();
        return t === `${id}.md` || t.endsWith(`/${id}.md`);
      });
  } catch {
    return false;
  }
}

export interface UnsubmitResult {
  id: string;
  fromPath: string;
  toPath: string;
  reviewState: ReviewState;
  /** True when the repo copy is already committed in git — the team still
      has that copy until the removal is committed (and pushed). */
  committedInGit: boolean;
}

/**
 * D104: take one submitted memory back to the local outbox — the inverse
 * of `submitMemories` for a single id. The file moves (copy + verify +
 * delete, never a bare rename); the index row follows it to the outbox
 * path; review_state and status are left exactly as they were (a proposed
 * memory comes back proposed, not reset to draft); the move is appended
 * to review_history (D29) and the graph is refreshed so neighbours/audit
 * stay consistent. The supersede chain is untouched — the memory still
 * exists, just relocated — so `audit` keeps reporting 0 broken chains.
 *
 * Refuses with a clear error and no partial move when: the id is unknown;
 * the memory is not a project memory; it is already in the outbox; its
 * repo file is missing from disk; it is not active; the repo file is
 * mislabeled; or a file with the same name already sits in the outbox.
 * No MCP tool: the MCP surface stays at 13 tools, CLI only.
 */
export function unsubmitMemory(id: string): UnsubmitResult {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) fail(`"${id}": not a valid memory id`);
  const root = projectRoot();
  const scope = resolveProjectScope(root);
  const cfg = loadConfig();
  const outboxDir = memoriesDirPath(scope.key);

  // 1. Validate everything first (all-or-nothing — nothing is written yet).
  const row = db()
    .prepare(`SELECT id, file_path, status, review_state, scope_key FROM memories WHERE id = ?`)
    .get(id) as
    | { id: string; file_path: string; status: string; review_state: string; scope_key: string }
    | undefined;
  if (!row) fail(`no memory with id "${id}".`);
  if (row.scope_key !== scope.key)
    fail(`only project-scope memories can be unsubmitted (memory "${id}" is ${row.scope_key}).`);
  const inOutbox = !!row.file_path && row.file_path.startsWith(outboxDir + path.sep);
  if (inOutbox) fail(`memory "${id}" is already in the outbox — nothing to unsubmit.`);
  if (!row.file_path || !fs.existsSync(row.file_path))
    fail(
      `memory "${id}" has no file in the repo dir (${cfg.memoryDir}/) — it may have been deleted; run \`open-memex reindex\` to reconcile the index.`,
    );
  if (row.status !== "active")
    fail(`memory "${id}" is ${row.status} — only active memories can be unsubmitted.`);
  const mf = readMemoryFile(row.file_path);
  if (!mf) fail(`memory "${id}": unreadable repo file at ${row.file_path}.`);
  if (mf.fm.id !== id)
    fail(`memory "${id}": repo file's frontmatter id is ${mf.fm.id} — not moving a mislabeled file.`);
  const destPath = path.join(outboxDir, `${id}.md`);
  if (fs.existsSync(destPath))
    fail(`the outbox already has ${id}.md — move or rename it first, then retry.`);

  // 2. Is the repo copy already committed? See `isCommittedInGit` for the
  // yardstick: any `<id>.md` in HEAD counts, so staged renames, unstaged
  // moves and copies all still warn.
  const committedInGit = isCommittedInGit(root, id);

  // 3. Copy + verify + delete — never a bare rename across the move
  // (same pattern as submit step 6). The review_state stays as it is;
  // the move itself is recorded in review_history (D29).
  const now = msToRfc3339(Date.now());
  const reviewState = (mf.fm.review_state ?? "draft") as ReviewState;
  const fm: Frontmatter = {
    ...mf.fm,
    updated_at: now,
    review_history: [
      ...(mf.fm.review_history ?? []),
      {
        at: now,
        by: currentAuthor(),
        from: reviewState,
        to: reviewState,
        note: "unsubmitted back to outbox",
      },
    ],
  };
  atomicWriteTextSync(destPath, serialize(fm, mf.body));
  const back = fs.readFileSync(destPath, "utf8");
  const bParsed = parseMemory(back);
  if (!bParsed || contentHash(bParsed.body) !== contentHash(mf.body)) {
    try {
      fs.unlinkSync(destPath);
    } catch {
      /* best effort — the error below is what matters */
    }
    fail(`${id}: verification failed after copy — repo copy kept at ${row.file_path}`);
  }
  // Same id, new home: ON CONFLICT(id) rewrites the row to the outbox path.
  upsertFromFile({
    fm: bParsed.fm,
    body: bParsed.body,
    filePath: destPath,
    mtimeMs: fs.statSync(destPath).mtimeMs,
  });
  try {
    fs.unlinkSync(row.file_path);
  } catch (e) {
    // D63 honesty: only ENOENT counts as deleted. Anything else leaves
    // the repo file in place, so roll the outbox copy back too — a
    // half-moved memory (two live copies, one id) is worse than none.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      try {
        fs.unlinkSync(destPath);
      } catch {
        /* best effort */
      }
      // Re-point the index at the surviving repo copy.
      upsertFromFile({
        fm: bParsed.fm,
        body: bParsed.body,
        filePath: row.file_path,
        mtimeMs: fs.statSync(row.file_path).mtimeMs,
      });
      fail(`${id}: could not remove the repo copy (${(e as NodeJS.ErrnoException).code ?? "error"}) — nothing was moved`);
    }
  }
  refreshGraphQuiet(scope.key, cfg);
  return { id, fromPath: row.file_path, toPath: destPath, reviewState, committedInGit };
}
