// Regression check for issue #92 (D98) — session-start injection.
// Runs against a fresh scratch home it creates itself; never touches real
// data. Usage: node --experimental-strip-types scripts/injection-check.ts
// (repo root; no OPEN_MEMEX_HOME needed — the script sets its own.)
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapPlugin, injectOnce, MAX_INJECTION_ATTEMPTS } from "../src/plugin-core.ts";
import { buildContextBlock } from "../src/retrieve/inject.ts";
import { lastInjectionAttempt } from "../src/store/injection.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "om-injection-"));
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), "om-injection-proj-"));
process.env.OPEN_MEMEX_HOME = HOME;
const CLI = `node --experimental-strip-types ${path.join(REPO_ROOT, "src", "cli.ts")}`;

let fails = 0;
function check(label: string, cond: boolean, detail = ""): void {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
}
function add(content: string, type: string): void {
  execSync(`${CLI} add ${JSON.stringify(content)} --scope personal --type ${type}`, {
    env: { ...process.env, OPEN_MEMEX_HOME: HOME },
    stdio: "ignore",
  });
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
    (state2.injectionFailures.get("sess-B") ?? 0) === MAX_INJECTION_ATTEMPTS,
);
const lastAfterCap = lastInjectionAttempt();
check(
  "last attempt after the cap is the recorded failure",
  lastAfterCap !== null && lastAfterCap.ok === false && lastAfterCap.sessionId === "sess-B",
  lastAfterCap ? `ok=${lastAfterCap.ok} session=${lastAfterCap.sessionId} error=${lastAfterCap.error}` : "none",
);

// B: preferences first + disclosure.
const built = buildContextBlock(state.scope, state.cfg);
check("block built", built !== null);
check("oldest preference is in the block", built?.block.includes(pref) ?? false);
check("disclosure names the 1 hidden memory", built?.block.includes("1 more personal memory not shown") ?? false);
check("profile count is 5 (cap)", built?.profileCount === 5, `profileCount=${built?.profileCount}`);

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
