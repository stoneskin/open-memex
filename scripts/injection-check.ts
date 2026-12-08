// Regression check for issue #92 (D98) — session-start injection — and
// issue #99 (D100) — the compiled outline must carry real topics.
// Runs against a fresh scratch home it creates itself; never touches real
// data. Usage: node --experimental-strip-types scripts/injection-check.ts
// (repo root; no OPEN_MEMEX_HOME needed — the script sets its own.)
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapPlugin, injectOnce, surfaceWorkingStateOnce, MAX_INJECTION_ATTEMPTS } from "../src/plugin-core.ts";
import { buildContextBlock } from "../src/retrieve/inject.ts";
import { lastInjectionAttempt, recordInjectionAttempt } from "../src/store/injection.ts";
import { db } from "../src/store/db.ts";
import { writeWorkingState } from "../src/working-state.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "om-injection-"));
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), "om-injection-proj-"));
process.env.OPEN_MEMEX_HOME = HOME;
const CLI = `node --experimental-strip-types ${path.join(REPO_ROOT, "src", "cli.ts")}`;
const CLI_ENV = { ...process.env, OPEN_MEMEX_HOME: HOME };

let fails = 0;
function check(label: string, cond: boolean, detail = ""): void {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
}
function add(content: string, type: string): void {
  // A seed failure must say so plainly — swallowing CLI output turns it
  // into a confusing downstream failure (review Minor 3).
  try {
    execSync(`${CLI} add ${JSON.stringify(content)} --scope personal --type ${type}`, {
      env: CLI_ENV,
      stdio: "pipe",
    });
  } catch (err) {
    const e = err as { stderr?: Buffer };
    throw new Error(`seed failed for ${JSON.stringify(content)}: ${e.stderr?.toString().trim() ?? String(err)}`);
  }
}
/** Run a CLI verb in a given cwd, tolerating a non-zero exit (doctor FAILs by design). */
function runCliCwd(cwd: string, ...args: string[]): string {
  try {
    return execSync(`${CLI} ${args.join(" ")}`, { env: CLI_ENV, cwd, encoding: "utf8" });
  } catch (err) {
    return (err as { stdout?: string }).stdout ?? "";
  }
}
/** `runCliCwd` in the repo root (the personal-scope seeds live there). */
function runCli(...args: string[]): string {
  return runCliCwd(REPO_ROOT, ...args);
}
/** Seed one project memory in the scratch project dir (cwd matters: the
 *  project scope key derives from it). */
function addProject(content: string, type: string, tag?: string): void {
  try {
    execSync(
      `${CLI} add ${JSON.stringify(content)} --scope project --type ${type}${tag ? ` --tag ${tag}` : ""}`,
      { env: CLI_ENV, cwd: PROJECT, stdio: "pipe" },
    );
  } catch (err) {
    const e = err as { stderr?: Buffer };
    throw new Error(`project seed failed for ${JSON.stringify(content)}: ${e.stderr?.toString().trim() ?? String(err)}`);
  }
}

// Seed the #92 shape: oldest preference + 5 newer facts (cap is 5).
add("Respond to the user in Chinese; write all documentation and code in English", "preference");
add("Prefers concise diffs over long explanations", "fact");
add("Standup is at 9:30 on weekdays", "fact");
add("Uses pnpm for JavaScript projects", "fact");
add("Lives in the America/New_York timezone", "fact");
add("Drinks black coffee, no sugar", "fact");

const state = bootstrapPlugin(PROJECT);
const pref = "Respond to the user in Chinese";

// A: a transient first-turn failure must NOT lose the session.
const pushed: string[] = [];
const throwingPush = (_b: string): void => { throw new Error("simulated ev.system.push failure"); };
const workingPush = (b: string): void => { pushed.push(b); };
check("first injectOnce (throwing push) returns false", injectOnce("sess-A", state, throwingPush) === false);
check("second injectOnce (working push) retries and returns true", injectOnce("sess-A", state, workingPush) === true);
check("block was pushed on retry", pushed.length === 1);
check("retried block contains the oldest preference", pushed[0]?.includes(pref) ?? false);

// A: the persistent record names the latest attempt.
const lastAfterRetry = lastInjectionAttempt();
check(
  "last injection attempt recorded and ok",
  lastAfterRetry !== null && lastAfterRetry.ok === true,
  lastAfterRetry ? `ok=${lastAfterRetry.ok} profile=${lastAfterRetry.profileCount} project=${lastAfterRetry.projectCount}` : "none",
);

// A: retry cap — failures, then the session gives up.
const state2 = bootstrapPlugin(PROJECT);
const results: boolean[] = [];
for (let i = 0; i < 4; i++) results.push(injectOnce("sess-B", state2, throwingPush));
check(
  `failure cap is ${MAX_INJECTION_ATTEMPTS} (attempts: ${results.join(",")})`,
  results.join(",") === "false,false,false,false" &&
    // Cap exhaustion moves the session to the done set and drops the
    // failure count (review Minor 5) — deleting the count alone would
    // reset the cap, so the done set is what remembers the give-up.
    state2.injectedSessions.has("sess-B") &&
    !state2.injectionFailures.has("sess-B"),
);
const lastAfterCap = lastInjectionAttempt();
check(
  "last attempt after the cap is the recorded failure",
  lastAfterCap !== null && lastAfterCap.ok === false && lastAfterCap.sessionId === "sess-B",
  lastAfterCap ? `ok=${lastAfterCap.ok} session=${lastAfterCap.sessionId} error=${lastAfterCap.error}` : "none",
);

// D98 surfaces: doctor + sync-status render the last (failed) attempt.
const doctorOut = runCli("doctor");
check(
  "doctor renders the last injection line",
  doctorOut.includes("last injection") && doctorOut.includes("FAILED"),
  doctorOut.split("\n").find((l) => l.includes("last injection"))?.trim() ?? "no line",
);
const statusOut = runCli("sync-status");
check(
  "sync-status renders the last injection line",
  statusOut.includes("Last injection:") && statusOut.includes("FAILED"),
  statusOut.split("\n").find((l) => l.includes("Last injection"))?.trim() ?? "no line",
);

// A: the working-state note gets the same retry discipline.
const state3 = bootstrapPlugin(PROJECT);
writeWorkingState(state3.scope.key, "resume the deploy; run smoke tests", 7, []);
const wstatePushed: string[] = [];
check("working-state first surfacing (throwing push) returns false", surfaceWorkingStateOnce("sess-C", state3, throwingPush) === false);
check("working-state retry (working push) returns true", surfaceWorkingStateOnce("sess-C", state3, (b) => { wstatePushed.push(b); }) === true);
check("retried working-state note contains the seeded text", wstatePushed[0]?.includes("resume the deploy") ?? false);

// Prune-to-20 + 240-char error truncation.
for (let i = 0; i < 24; i++) {
  recordInjectionAttempt({ sessionId: `sess-prune-${i}`, atMs: Date.now(), ok: true, profileCount: 0, projectCount: 0, error: null });
}
recordInjectionAttempt({ sessionId: "sess-long-error", atMs: Date.now(), ok: false, profileCount: 0, projectCount: 0, error: "x".repeat(500) });
const rowCount = (db().prepare("SELECT COUNT(*) AS n FROM injection_attempts").get() as { n: number }).n;
check("injection_attempts prunes to the newest 20 rows", rowCount === 20, `rows=${rowCount}`);
const lastLong = lastInjectionAttempt();
check("stored error truncates to 240 chars", lastLong !== null && (lastLong.error?.length ?? 0) === 240, `len=${lastLong?.error?.length}`);

// B: preferences first + disclosure.
const built = buildContextBlock(state.scope, state.cfg);
check("block built", built !== null);
check("oldest preference is in the block", built?.block.includes(pref) ?? false);
check("disclosure names the 1 hidden memory", built?.block.includes("1 more personal memory not shown") ?? false);
check("profile count is 5 (cap)", built?.profileCount === 5, `profileCount=${built?.profileCount}`);

// D100 (issue #99): the outline must carry a real topic, not just the
// disclosure line. Two project memories share one ticket tag (count 2,
// discriminative); a third is unrelated and stays outside every topic.
addProject("QA audit.log is readable", "fact", "SHRTEC-14741");
addProject("NYL daily SSO report", "fact", "SHRTEC-14741");
addProject("Unrelated deploy note", "fact");
runCliCwd(PROJECT, "graph", "build");
const builtWithOutline = buildContextBlock(state.scope, state.cfg);
check("block contains the Project memory map section", builtWithOutline?.block.includes("Project memory map") ?? false);
check("outline carries the ticket topic (D100)", builtWithOutline?.block.includes("SHRTEC-14741") ?? false);
check("outline discloses the unrelated memory as outside every topic",
  builtWithOutline?.block.includes("1 memory not in any topic") ?? false,
  builtWithOutline?.block.split("\n").filter((l) => l.includes("memory map") || l.includes("SHRTEC") || l.includes("not in any topic")).join(" | ") ?? "no block");

// D101 (zones §4 counting rule): first-turn injection must NOT count as
// exposure — only an explicit search/list/tool use does. All the
// injectOnce/buildContextBlock calls above must have left zero rows.
const usageBefore = (db().prepare("SELECT COUNT(*) AS n FROM memory_usage").get() as { n: number }).n;
check("injection records no exposure (D101 counting rule)", usageBefore === 0, `memory_usage rows=${usageBefore}`);
// Positive control: an explicit CLI search still counts.
runCli("search", "Chinese");
const prefRow = db().prepare(`SELECT id FROM memories WHERE content LIKE '%Respond to the user in Chinese%'`).get() as { id: string } | undefined;
const prefUsage = prefRow
  ? (db().prepare(`SELECT retrieved_count FROM memory_usage WHERE id = ?`).get(prefRow.id) as { retrieved_count: number } | undefined)
  : undefined;
check("explicit search still records exposure", (prefUsage?.retrieved_count ?? 0) >= 1, `retrieved_count=${prefUsage?.retrieved_count}`);

// D37/D39: canonical_ref round-trips file -> index -> inventory line.
// No write path exposes it yet, so the field is set by editing the file;
// the CLI sync then indexes it and the inventory line shows the pointer.
addProject("PingPilot design summary", "reference");
const projScopeDir = fs.readdirSync(path.join(HOME, "memories")).find((d) => d.startsWith("project__"));
const refFile = fs.readdirSync(path.join(HOME, "memories", projScopeDir!)).find((f) => {
  const t = fs.readFileSync(path.join(HOME, "memories", projScopeDir!, f), "utf8");
  return t.includes("PingPilot design summary");
});
const refId = refFile!.replace(/\.md$/, "");
const refPath = path.join(HOME, "memories", projScopeDir!, refFile!);
const refRaw = fs.readFileSync(refPath, "utf8");
if (!/^type: reference$/m.test(refRaw)) throw new Error("seeded reference memory has no `type: reference` line to attach canonical_ref to");
fs.writeFileSync(refPath, refRaw.replace(/^type: reference$/m, "type: reference\ncanonical_ref: docs/design/pingpilot.md"));
const listOut = runCliCwd(PROJECT, "list");
check("inventory line shows the canonical_ref pointer",
  listOut.includes("ref=docs/design/pingpilot.md"),
  listOut.split("\n").find((l) => l.includes("PingPilot design")) ?? "no line");
const refRow = db().prepare("SELECT canonical_ref FROM memories WHERE id = ?").get(refId) as { canonical_ref: string } | undefined;
check("index row carries canonical_ref",
  refRow?.canonical_ref === "docs/design/pingpilot.md",
  `canonical_ref=${refRow?.canonical_ref}`);

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
