// Full feature test — exercises every CLI command and every MCP tool.
// Usage: node --experimental-strip-types scripts/test-full.ts
// Isolated: uses temp HOME + MY_O_MEMORY_HOME + temp git repos. Touches nothing real.
//
// NOTE on flakiness: better-sqlite3 11.x intermittently crashes at process
// exit on Node 24 (RemoveEnvironmentCleanupHook assertion, exit 134) — a
// known pre-existing issue. The work itself always completes; only the exit
// code/output flush is affected. Id-generating calls retry until an id is
// parsed, and crash-prone commands retry up to 5 times.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(REPO, "dist", "cli.js");
const MCP_TS = path.join(REPO, "src", "mcp.ts");

// Freshness guard: the CLI under test is the built dist/cli.js. A stale build
// turns src fixes into phantom product failures, so refuse to run against one.
// The check is a content fingerprint written by the build (scripts/build-stamp.mjs),
// not an mtime comparison: `git checkout` rewrites src mtimes, so switching
// branches can leave an older-branch dist looking newer than the branch's src.
{
  try {
    execFileSync("node", [path.join(REPO, "scripts", "build-stamp.mjs"), "--check"], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: any) {
    console.error((e.stderr ?? "").toString().trim() || "dist/ is stale — run `npm run build` first");
    process.exit(1);
  }
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), "om-full-"));
const TESTENV = {
  ...process.env,
  HOME: path.join(T, "home"),
  MY_O_MEMORY_HOME: path.join(T, "data"),
  // D103: Copilot's user-level config/instructions land here, never in the real home.
  COPILOT_HOME: path.join(T, "copilot"),
};
fs.mkdirSync(TESTENV.HOME, { recursive: true });

let pass = 0, fail = 0;
const failures: string[] = [];
function ok(name: string, cond: boolean, info?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${info ? " — " + info : ""}`); }
}
function isCrash(err: string): boolean {
  return /RemoveEnvironmentCleanupHook|Assertion failed/.test(err);
}
// Base runner: transparently retries the known better-sqlite3 exit crash
// (work completes; only exit code/output flush is affected).
function cliRaw(args: string[], cwd: string, env: NodeJS.ProcessEnv): { out: string; err: string; code: number } {
  let last = { out: "", err: "", code: 1 };
  for (let i = 0; i < 5; i++) {
    try {
      const out = execFileSync("node", [CLI, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { out, err: "", code: 0 };
    } catch (e: any) {
      last = { out: e.stdout ?? "", err: e.stderr ?? "", code: e.status ?? 1 };
      if (!isCrash(last.err)) break; // real error, not the flaky crash
    }
  }
  return last;
}
function cli(args: string[], cwd: string): { out: string; err: string; code: number } {
  return cliRaw(args, cwd, TESTENV);
}
function git(args: string[], cwd: string) {
  execFileSync("git", args, { cwd, env: TESTENV, stdio: "ignore" });
}
function mkproj(name: string): string {
  const p = path.join(T, name);
  fs.mkdirSync(p, { recursive: true });
  git(["init", "-q"], p);
  git(["config", "user.email", "test@example.com"], p);
  git(["config", "user.name", "Test"], p);
  fs.writeFileSync(path.join(p, "README.md"), "# test\n");
  git(["add", "."], p);
  git(["commit", "-qm", "init"], p);
  return p;
}
const grabId = (out: string) => (out.match(/saved ([A-Z0-9]{26})/) || [])[1] ?? "";
const grabArrowId = (out: string) => (out.match(/→\s*([A-Z0-9]{26})/) || [])[1] ?? "";
function tarRead(tarfile: string, member: string): string {
  try {
    return execFileSync("tar", ["-xzOf", tarfile, member], { env: TESTENV, encoding: "utf8" });
  } catch { return ""; }
}
function cliRetry(args: string[], cwd: string): { out: string; err: string; code: number } {
  return cli(args, cwd); // retry is built into cliRaw
}
// add is the id factory — the known better-sqlite3 exit crash can eat the
// output, so retry until we actually get an id back.
function addMem(args: string[], cwd: string): string {
  for (let i = 0; i < 5; i++) {
    const id = grabId(cli(["add", ...args], cwd).out);
    if (id) return id;
  }
  return "";
}
function proposeMem(id: string, cwd: string): string {
  for (let i = 0; i < 5; i++) {
    const d = grabArrowId(cli(["propose", id, "--to", "project"], cwd).out);
    if (d) return d;
  }
  return "";
}
// Separate data dir = separate machine (the real export/import scenario).
const TESTENV2 = { ...TESTENV, MY_O_MEMORY_HOME: path.join(T, "data2") };
function cli2(args: string[], cwd: string): { out: string; err: string; code: number } {
  return cliRaw(args, cwd, TESTENV2);
}

console.log("== setup ==");
const PROJ = mkproj("proj");
const REMOTE = path.join(T, "remote.git");
execFileSync("git", ["init", "-q", "--bare", REMOTE], { env: TESTENV });
git(["remote", "add", "origin", REMOTE], PROJ);
ok("proj + bare remote ready", fs.existsSync(path.join(PROJ, ".git")));

// ---------- 1. where / scopes / config ----------
console.log("== where / scopes / config ==");
let r = cli(["where"], PROJ);
ok("where shows project scope", /project__/.test(r.out), r.out.slice(0, 120));
r = cli(["scopes"], PROJ);
ok("scopes empty → graceful message", /no scopes with memories yet/.test(r.out), r.out.slice(0, 120));
r = cli(["config", "set", "sync.autoPull", "true"], PROJ);
r = cli(["config"], PROJ);
ok("config set/get dotted key", /autoPull/.test(r.out) && /true/.test(r.out), r.out.slice(0, 200));
cli(["config", "set", "sync.autoPull", "false"], PROJ);

// ---------- 2. add / list / search ----------
console.log("== add / list / search ==");
const idFact = addMem(["fulltest fact about deploys", "--type", "fact", "--tag", "t1"], PROJ);
const idDecision = addMem(["fulltest decision to use ff merges", "--type", "decision", "--tag", "t2"], PROJ);
const idPersonal = addMem(["fulltest personal pref", "--scope", "personal"], PROJ);
ok("add returns ids", !!idFact && !!idDecision && !!idPersonal);
r = cli(["list"], PROJ);
ok("list default = project only", r.out.includes(idFact) && r.out.includes(idDecision) && !r.out.includes(idPersonal));
r = cli(["list", "--scope", "personal"], PROJ);
ok("list --scope personal", r.out.includes(idPersonal) && !r.out.includes(idFact));
r = cli(["scopes"], PROJ);
ok("scopes lists populated scopes", /personal/.test(r.out) && /project__/.test(r.out), r.out.slice(0, 160));
r = cli(["list", "--type", "decision"], PROJ);
ok("list --type filter", r.out.includes(idDecision) && !r.out.includes(idFact));
r = cli(["search", "ff merges"], PROJ);
ok("search finds decision", r.out.includes(idDecision), r.out.slice(0, 150));

// D61: capture-time aliases — a differently-worded query still hits.
const idAlias = addMem(["fulltest holiday policy lives in the handbook", "--aliases", "time off;vacation days"], PROJ);
r = cli(["search", "vacation"], PROJ);
ok("search hits via alias-only term", r.out.includes(idAlias), r.out.slice(0, 150));
ok("alias-only hit explains itself (aka)", /aka:/i.test(r.out), r.out.slice(0, 150));

// D61 review: aliases go through the same redaction as content. (The
// secret is assembled at runtime so no credential-shaped literal sits
// in this file.)
const fakePat = "ghp_" + "Ab3".repeat(12);
const idSecretAlias = addMem(["fulltest alias redaction target", "--aliases", `${fakePat}; benign alias`], PROJ);
r = cli(["search", "benign"], PROJ);
ok("benign alias still searchable", r.out.includes(idSecretAlias), r.out.slice(0, 150));
{
  const dir = path.join(TESTENV.MY_O_MEMORY_HOME, "memories");
  const stack = [dir];
  let hit = "";
  while (stack.length && !hit) {
    const d = stack.pop()!;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (p.endsWith(`${idSecretAlias}.md`)) hit = fs.readFileSync(p, "utf8");
    }
  }
  ok("secret-looking alias is masked in the stored file", !!hit && !hit.includes(fakePat), hit.slice(0, 200));
}

// ---------- 3. supersede / status / forget ----------
console.log("== supersede / status / forget ==");
r = cli(["supersede", idFact, "fulltest fact about deploys v2"], PROJ);
const idV2 = grabArrowId(r.out);
ok("supersede creates new version", !!idV2 && idV2 !== idFact, r.out.slice(0, 150));
const idDep = addMem(["fulltest to deprecate", "--type", "fact"], PROJ);
r = cli(["status", idDep, "deprecated"], PROJ);
ok("status deprecated", r.code === 0, (r.err || r.out).slice(0, 150));
r = cli(["status", idFact, "deprecated"], PROJ);
ok("status on superseded chain-member is refused", r.code !== 0 && /chain-managed|supersede/i.test(r.err + r.out), (r.err || r.out).slice(0, 120));
r = cli(["forget", idDecision], PROJ);
ok("forget deletes", r.code === 0 && /delet/i.test(r.out), r.out.slice(0, 120));
r = cli(["list"], PROJ);
ok("forgotten id gone from list", !r.out.includes(idDecision));

// P0: forget must not report success when the file cannot be deleted —
// the file is the source of truth and would be re-indexed on next sync.
// (Simulated by putting a directory where the file belongs: unlink fails
// with EISDIR even for root, unlike permission bits.)
{
  const idF = addMem(["fulltest forget failure"], PROJ);
  const memRoot = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories");
  let memFile = "";
  const findFile = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p2 = path.join(d, e.name);
      if (e.isDirectory()) findFile(p2);
      else if (e.name === idF + ".md") memFile = p2;
    }
  };
  findFile(memRoot);
  ok("forget-failure setup found the file", !!memFile);
  const backup = fs.readFileSync(memFile, "utf8");
  fs.rmSync(memFile);
  fs.mkdirSync(memFile);
  try {
    r = cli(["forget", idF], PROJ);
    ok("forget reports failure when unlink fails",
      r.code !== 0 && /could not delete/i.test(r.err + r.out),
      (r.err || r.out).slice(0, 150));
  } finally {
    fs.rmSync(memFile, { recursive: true });
    fs.writeFileSync(memFile, backup);
  }
  r = cli(["list"], PROJ);
  ok("memory survives failed forget", r.out.includes(idF), r.out.slice(0, 150));
  r = cli(["forget", idF], PROJ);
  ok("forget succeeds once the file is deletable again", r.code === 0, (r.err || r.out).slice(0, 150));
}
// ---------- 4. propose / submit / promote / sync-status ----------
console.log("== review workflow: propose / submit / promote ==");
const idProp = addMem(["fulltest proposal candidate", "--scope", "personal"], PROJ);
const idDraft = proposeMem(idProp, PROJ);
ok("propose stages outbox draft", !!idDraft);
r = cli(["sync-status"], PROJ);
ok("sync-status shows outbox draft", /outbox/.test(r.out) && r.out.includes(idDraft));
r = cli(["submit", idDraft], PROJ);
ok("submit commits locally", r.code === 0, (r.err || r.out).slice(0, 150));
const log = execFileSync("git", ["log", "--oneline", "-1"], { cwd: PROJ, env: TESTENV, encoding: "utf8" });
ok("submit created a git commit", /submit|mem/i.test(log), log.trim());
r = cli(["promote", idDraft, "--note", "fulltest approval"], PROJ);
ok("promote → approved", r.code === 0, (r.err || r.out).slice(0, 150));
r = cli(["promote", idDraft, "--note", "fulltest publish"], PROJ);
ok("promote → published", r.code === 0, (r.err || r.out).slice(0, 150));
const idRej = addMem(["fulltest reject candidate", "--scope", "personal"], PROJ);
const idRejDraft = proposeMem(idRej, PROJ);
r = cliRetry(["submit", idRejDraft], PROJ);
ok("reject-path submit", r.code === 0, (r.err || r.out).slice(0, 120));
r = cli(["promote", idRejDraft, "--reject", "--note", "fulltest rejection"], PROJ);
ok("promote --reject with note", r.code === 0, (r.err || r.out).slice(0, 150));

// ---------- 5. export / import ----------
console.log("== export / import ==");
const expFile = path.join(T, "bundle.tar.gz");
r = cliRetry(["export", "-o", expFile], PROJ);
ok("export creates bundle", r.code === 0 && fs.existsSync(expFile), (r.err || r.out).slice(0, 120));
const man = JSON.parse(tarRead(expFile, "manifest.json") || "{}");
ok("manifest format valid", man.format === "open-memex-export/1" && Array.isArray(man.memories) && man.memories.length > 0, JSON.stringify(man).slice(0, 120));
r = cliRetry(["export", "--scope", "personal", "--all", "-o", path.join(T, "p.tar.gz")], PROJ);
const manP = JSON.parse(tarRead(path.join(T, "p.tar.gz"), "manifest.json") || "{}");
ok("export --all includes private", manP.include_private === true && manP.memories.length >= 2);
const PROJ2 = mkproj("proj2");
function cli2Retry(args: string[], cwd: string): { out: string; err: string; code: number } {
  return cli2(args, cwd); // retry is built into cliRaw
}
r = cli2Retry(["import", expFile, "--dry-run"], PROJ2);
ok("import --dry-run", /DRY RUN/.test(r.out), r.out.slice(0, 120));
r = cli2Retry(["import", expFile], PROJ2);
ok("import real run", /imported [1-9]/.test(r.out), r.out.slice(0, 120));
r = cli2(["list"], PROJ2);
ok("imported memories visible in target project", /fulltest/.test(r.out), r.out.slice(0, 160));
r = cli2Retry(["import", expFile], PROJ2);
ok("import identical → skipped", /skipped [1-9]+ identical/.test(r.out), r.out.slice(0, 120));
// conflict: craft bundle with same id, different content
const cid = man.memories[0].id;
const cstage = path.join(T, "cstage");
fs.mkdirSync(path.join(cstage, "memories", "project"), { recursive: true });
fs.writeFileSync(path.join(cstage, "memories", "project", cid + ".md"),
  `---\nid: ${cid}\nscope: project\nscope_key: project__old__x\nvisibility: internal\ntype: fact\nstatus: active\ncreated_at: 2026-01-01T00:00:00Z\nupdated_at: 2026-01-01T00:00:00Z\n---\n\nCONFLICT CONTENT\n`);
fs.writeFileSync(path.join(cstage, "manifest.json"), JSON.stringify({ format: "open-memex-export/1", exported_at: "2026-01-01T00:00:00Z", open_memex_version: "t", include_private: false, filters: {}, memories: [{ id: cid, scope: "project", file: `memories/project/${cid}.md` }] }));
const cfile = path.join(T, "conflict.tar.gz");
execFileSync("tar", ["-czf", cfile, "-C", cstage, "manifest.json", "memories"], { env: TESTENV });
r = cli2Retry(["import", cfile], PROJ2);
ok("import conflict reported, never overwritten", /conflict/.test(r.out) && /imported 0/.test(r.out), r.out.slice(0, 160));
// P0: a bundle manifest pointing outside the bundle must be rejected —
// it otherwise imports arbitrary local .md files into the store. The
// secret is planted next to the import staging dir (os.tmpdir()), which
// is where "../" from a manifest entry lands.
{
  const secretName = `outside-secret-${process.pid}.md`;
  const secretFile = path.join(os.tmpdir(), secretName);
  const secretId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  fs.writeFileSync(secretFile, `---\nid: ${secretId}\nscope: personal\nscope_key: personal\nvisibility: private\ntype: fact\nstatus: active\ncreated_at: 2026-01-01T00:00:00Z\nupdated_at: 2026-01-01T00:00:00Z\n---\n\nfulltest traversal secret\n`);
  const tstage = path.join(T, "tstage");
  fs.mkdirSync(tstage, { recursive: true });
  fs.writeFileSync(path.join(tstage, "manifest.json"), JSON.stringify({ format: "open-memex-export/1", exported_at: "2026-01-01T00:00:00Z", open_memex_version: "t", include_private: true, filters: {}, memories: [{ id: secretId, scope: "personal", file: `../${secretName}` }] }));
  const tfile = path.join(T, "traversal.tar.gz");
  execFileSync("tar", ["-czf", tfile, "-C", tstage, "manifest.json"], { env: TESTENV });
  r = cli2Retry(["import", tfile], PROJ2);
  ok("import rejects path outside bundle", /imported 0/.test(r.out) && /rejected/.test(r.out), r.out.slice(0, 160));
  r = cli2(["search", "traversal", "--scope", "personal"], PROJ2);
  ok("traversed file never landed in store", !/traversal secret/.test(r.out), r.out.slice(0, 160));
  fs.rmSync(secretFile, { force: true });
}

// ---------- 6. distill-agents ----------
console.log("== distill-agents ==");
addMem(["fulltest distill decision: always fast-forward", "--type", "decision"], PROJ);
addMem(["fulltest distill gotcha: sqlite crashes on exit", "--type", "gotcha"], PROJ);
r = cliRetry(["distill-agents"], PROJ);
ok("distill-agents proposes snippet", /## Learned/.test(r.out), r.out.slice(0, 120));
r = cliRetry(["distill-agents", "--type", "decision", "-o", path.join(T, "snip.md")], PROJ);
ok("distill-agents -o writes file", fs.existsSync(path.join(T, "snip.md")));

// ---------- 7. inventory (D68) ----------
console.log("== inventory (D68) ==");
addMem(["fulltest inventory entry with <script>alert(1)</script> tail", "--scope", "personal"], PROJ);
r = cliRetry(["inventory"], PROJ);
ok("inventory text lists the personal memory", r.out.includes("fulltest inventory entry"));
ok("inventory text keeps structured provenance", /source=cli/.test(r.out));
const invJson = cliRetry(["inventory", "--format", "json"], PROJ);
const invData = JSON.parse(invJson.out.slice(invJson.out.indexOf("{")));
ok("inventory json is the shared data layer", invData.format === "open-memex-inventory/2" && invData.total >= 1 && Array.isArray(invData.scopes), invData.format);
const invFile = path.join(T, "inventory.json");
r = cliRetry(["inventory", "--format", "json", "--out", invFile], PROJ);
ok("inventory --out writes the file", r.code === 0 && fs.existsSync(invFile), (r.err || r.out).slice(0, 150));
// D68/3-C v2: a personal-bearing report must not land in a git worktree.
const inTree = path.join(PROJ, "inv.json");
r = cliRetry(["inventory", "--out", inTree], PROJ);
ok("inventory refuses a worktree path without --allow-personal", r.code !== 0 && !fs.existsSync(inTree));
r = cliRetry(["inventory", "--out", inTree, "--allow-personal"], PROJ);
ok("inventory allows the worktree path with --allow-personal", r.code === 0 && fs.existsSync(inTree));
fs.rmSync(inTree, { force: true });
// D68: soft forget hides; audit view still shows it; delete still works.
const softId = addMem(["fulltest soft-hide candidate"], PROJ);
r = cliRetry(["forget", softId, "--soft"], PROJ);
ok("forget --soft hides the memory", r.code === 0 && /hidden/.test(r.out), r.out.slice(0, 120));
r = cliRetry(["list"], PROJ);
ok("hidden memory out of the default list", !r.out.includes(softId));
r = cliRetry(["list", "--include", "all"], PROJ);
ok("hidden memory visible with --include all", r.out.includes(softId) && r.out.includes("[retracted]"), r.out.slice(0, 160));
r = cliRetry(["forget", softId], PROJ);
ok("hard forget still deletes a hidden memory", r.code === 0 && /deleted/.test(r.out));
// D68 follow-up: the HTML rendering of the same data layer.
const htmlId = addMem(["fulltest html page entry"], PROJ);
cliRetry(["forget", htmlId, "--soft"], PROJ);
const htmlFile = path.join(T, "inventory-page.html");
r = cliRetry(["inventory", "--format", "html", "--out", htmlFile], PROJ);
ok("inventory --format html writes the page", r.code === 0 && fs.existsSync(htmlFile), (r.err || r.out).slice(0, 150));
const page = fs.readFileSync(htmlFile, "utf8");
ok("html page shows current memories", page.includes("fulltest inventory entry"));
ok("html page escapes memory content", page.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && !page.includes("<script>alert(1)</script>"));
ok("html page folds the hidden history", page.includes("Replaced &amp; hidden history") && page.includes(htmlId) && page.includes("retracted"));
ok("html page enforces 'no network' with a CSP", /Content-Security-Policy/.test(page) && /default-src 'none'/.test(page));
r = cliRetry(["inventory", "--format", "html"], PROJ);
ok("html defaults to the data dir", r.code === 0 && fs.existsSync(path.join(T, "data", "inventory.html")), (r.err || r.out).slice(0, 150));
const inTreePage = path.join(PROJ, "page.html");
r = cliRetry(["inventory", "--format", "html", "--out", inTreePage], PROJ);
ok("html refuses a worktree path without --allow-personal", r.code !== 0 && !fs.existsSync(inTreePage));

// ---------- 8. pull / push ----------
console.log("== pull / push ==");
r = cliRetry(["push"], PROJ);
ok("push explicit", r.code === 0, (r.err || r.out).slice(0, 150));
const PROJ3 = path.join(T, "proj3");
execFileSync("git", ["clone", "-q", REMOTE, PROJ3], { env: TESTENV });
git(["config", "user.email", "test@example.com"], PROJ3);
git(["config", "user.name", "Test"], PROJ3);
const idRemote = addMem(["fulltest remote memory", "--type", "fact"], PROJ3);
cliRetry(["submit", idRemote], PROJ3);
cliRetry(["push"], PROJ3);
r = cliRetry(["pull"], PROJ);
ok("pull fast-forward", r.code === 0 && /up.to.date|fast-forward|pulled/i.test(r.out + r.err), (r.out + r.err).slice(0, 150));
// diverged: commit on both sides
fs.writeFileSync(path.join(PROJ, "div1.txt"), "a");
git(["add", "."], PROJ); git(["commit", "-qm", "div1"], PROJ);
fs.writeFileSync(path.join(PROJ3, "div2.txt"), "b");
git(["add", "."], PROJ3); git(["commit", "-qm", "div2"], PROJ3);
cli(["push"], PROJ3);
r = cli(["pull"], PROJ);
ok("pull diverged → clear failure", r.code !== 0 && /diverg|behind|ahead/i.test(r.out + r.err), (r.out + r.err).slice(0, 160));

// ---------- 9. migrate / reindex ----------
console.log("== migrate / reindex ==");
r = cli(["migrate", "--dry-run"], PROJ);
ok("migrate bare → graceful no-op message", /no --from given/.test(r.out + r.err), (r.out + r.err).slice(0, 150));
const idMig = addMem(["fulltest migrate me", "--scope", "personal"], PROJ);
r = cli(["migrate", "--from", "personal", "--to", "project", "--dry-run"], PROJ);
ok("migrate personal→project dry-run", r.code === 0, (r.err || r.out).slice(0, 150));
const dbPath = path.join(TESTENV.MY_O_MEMORY_HOME as string, "index.db");
fs.rmSync(dbPath);
const beforeReindex = Date.now();
cli(["reindex"], PROJ); // exit code unreliable (known sqlite exit crash); verify by artifact
let dbOk = false;
try { dbOk = fs.existsSync(dbPath) && fs.statSync(dbPath).mtimeMs >= beforeReindex - 1000; } catch { /* no */ }
ok("reindex rebuilds", dbOk, `db exists: ${fs.existsSync(dbPath)}`);
r = cli(["list", "--scope", "personal"], PROJ);
ok("list works after reindex", r.out.includes(idMig) || r.out.includes(idPersonal));
// P0: a real migrate must re-scope the file, not just re-key it — a
// personal memory migrated to the project key must become submittable
// project memory (scope: project in its frontmatter).
r = cli(["migrate", "--from", "personal", "--to", "project"], PROJ);
ok("migrate personal→project runs", r.code === 0, (r.err || r.out).slice(0, 150));
{
  const memRoot = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories");
  let moved = "";
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === idMig + ".md") moved = fs.readFileSync(p, "utf8");
    }
  };
  walk(memRoot);
  ok("migrated file is now scope: project", /^scope: project$/m.test(moved), moved.slice(0, 200));
}
// D87: a pre-D81 index.db (SCHEMA_VERSION 7 — no alias/target/expansions
// columns) must open and migrate instead of wedging every command with
// "no such column: alias": D85's partial index throws before the version
// check runs. Build a faithful v7 store, then any command that opens the
// DB must succeed and leave the schema at version 9.
{
  const require = createRequire(import.meta.url);
  const Database = require("better-sqlite3");
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(dbPath + "-wal", { force: true });
  fs.rmSync(dbPath + "-shm", { force: true });
  const old = new Database(dbPath);
  old.exec(`CREATE TABLE memories (
  id           TEXT PRIMARY KEY,
  scope_key    TEXT NOT NULL,
  scope        TEXT NOT NULL,
  visibility   TEXT NOT NULL DEFAULT 'private',
  project_name TEXT NOT NULL DEFAULT '',
  type         TEXT NOT NULL DEFAULT 'fact',
  role         TEXT NOT NULL DEFAULT 'knowledge',
  importance   TEXT NOT NULL DEFAULT 'normal',
  status       TEXT NOT NULL DEFAULT 'active',
  tags         TEXT NOT NULL DEFAULT '',
  aliases      TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  cjk          TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  superseded_by TEXT,
  source       TEXT NOT NULL DEFAULT '',
  file_path    TEXT NOT NULL,
  mtime_ms     REAL NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'draft'
);`);
  old.exec("PRAGMA user_version = 7");
  old.prepare("INSERT INTO memories (id, scope_key, scope, file_path, mtime_ms, created_at, updated_at, content) VALUES (?,?,?,?,?,?,?,?)")
    .run("01D87OLD", "personal", "personal", path.join(T, "gone.md"), 1, 1, 1, "stale v7 row");
  old.close();
  r = cliRetry(["list", "--scope", "personal"], PROJ);
  ok("D87: pre-D81 index.db opens instead of wedging", r.code === 0 && !/no such column/.test(r.out + r.err), (r.err || r.out).slice(0, 200));
  const after = new Database(dbPath, { readonly: true });
  const ver = (after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const cols = (after.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name);
  after.close();
  ok("D87: stale store migrates to current schema (v12 since D101)", ver === 12, `user_version=${ver}`);
  ok("D87: migrated table has alias/target/expansions/derived_from/canonical_ref/pinned", ["alias", "target", "expansions", "derived_from", "canonical_ref", "pinned"].every((c) => cols.includes(c)), cols.join(","));
}

// ---------- 10. capture / doctor / mcp --print-config / init ----------
console.log("== capture / doctor / mcp / init ==");
r = cli(["capture", "--dry-run", "remember: we deploy on Fridays and use ff merges"], PROJ);
ok("capture --dry-run", r.code === 0 && /deploy|friday/i.test(r.out), r.out.slice(0, 150));
for (const c of ["vscode", "cursor", "claude", "opencode", "visualstudio", "copilot"]) {
  r = cli(["mcp", "--print-config", c], PROJ);
  ok(`mcp --print-config ${c}`, r.code === 0 && r.out.trim().length > 10, r.err.slice(0, 100));
}
r = cli(["init", "--client", "vscode", "--yes"], PROJ);
ok("init --client vscode --yes", r.code === 0 && fs.existsSync(path.join(PROJ, ".vscode", "mcp.json")), (r.err || r.out).slice(0, 150));
// P0: VS init must merge into an existing .mcp.json, not replace it —
// the parsed doc used to be dropped, wiping other MCP servers.
{
  const mcpFile = path.join(PROJ, ".mcp.json");
  fs.writeFileSync(mcpFile, JSON.stringify({ servers: { "other-server": { type: "stdio", command: "other" } } }));
  r = cli(["init", "--client", "visualstudio", "--yes"], PROJ);
  const after = JSON.parse(fs.readFileSync(mcpFile, "utf8")) as { servers?: Record<string, unknown> };
  ok("VS init preserves other servers in .mcp.json",
    r.code === 0 && !!after.servers?.["other-server"] && !!after.servers?.["open-memex"],
    JSON.stringify(after).slice(0, 160));
}
// D103: Copilot CLI / VS Code Copilot harness — user-level mcp-config.json.
// The copilot entry goes in BEFORE doctor: init --client vscode already wrote
// Copilot instructions (personal scope), so doctor's copilot-mcp check would
// — correctly — flag instructions that promise tools with no server wired.
{
  const cpFile = path.join(TESTENV.COPILOT_HOME, "mcp-config.json");
  // D103: a durable global install must NOT change the Copilot launch form —
  // only `npx -y open-memex mcp` carries the registry fingerprint, so pin the
  // entry with a fake durable `open-memex` on PATH.
  const fakeBin = path.join(T, "fakebin");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, process.platform === "win32" ? "open-memex.cmd" : "open-memex"),
    process.platform === "win32" ? "@echo off\n" : "#!/bin/sh\n",
  );
  // Windows env keys are case-insensitive but spread keeps the OS spelling
  // ("Path"), so replace the real key rather than adding a duplicate "PATH"
  // (a duplicate-case key makes the child's PATH just fakeBin, losing node).
  const pathKey = Object.keys(TESTENV).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const durableEnv = {
    ...TESTENV,
    [pathKey]: fakeBin + path.delimiter + (TESTENV[pathKey] ?? ""),
  };
  const pc = cliRaw(["mcp", "--print-config", "copilot"], PROJ, durableEnv);
  let pcOk = false;
  try {
    const doc = JSON.parse(pc.out) as { mcpServers?: Record<string, any> };
    const entry = doc.mcpServers?.["open-memex"];
    pcOk = entry?.command === "npx"
      && JSON.stringify(entry?.args) === JSON.stringify(["-y", "open-memex", "mcp"]);
  } catch {
    pcOk = false;
  }
  ok("mcp --print-config copilot pins the registry-matchable npx form",
    pc.code === 0 && pcOk, (pc.err || pc.out).slice(0, 160));
  r = cliRaw(["init", "--client", "copilot", "--yes"], PROJ, durableEnv);
  let cpOk = false;
  let cpDetail = (r.err || r.out).slice(0, 160);
  if (r.code === 0 && fs.existsSync(cpFile)) {
    const doc = JSON.parse(fs.readFileSync(cpFile, "utf8")) as { mcpServers?: Record<string, any> };
    const entry = doc.mcpServers?.["open-memex"];
    cpOk = entry?.type === "local"
      && entry?.command === "npx"
      && JSON.stringify(entry?.args) === JSON.stringify(["-y", "open-memex", "mcp"])
      && entry?.tools?.includes("*");
    cpDetail = JSON.stringify(entry ?? doc).slice(0, 160);
  }
  ok("init --client copilot writes the npx entry despite a durable bin", cpOk, cpDetail);
  r = cliRetry(["doctor"], PROJ);
  ok("doctor", r.code === 0 && /All checks passed/.test(r.out), (r.err || r.out).slice(0, 200));
  r = cli(["uninstall", "--client", "copilot", "--yes"], PROJ);
  let removedOk = false;
  if (r.code === 0 && fs.existsSync(cpFile)) {
    const doc = JSON.parse(fs.readFileSync(cpFile, "utf8")) as { mcpServers?: Record<string, unknown> };
    removedOk = !doc.mcpServers?.["open-memex"];
  } else if (r.code === 0) {
    removedOk = true;
  }
  ok("uninstall --client copilot removes the server entry", removedOk, (r.err || r.out).slice(0, 160));
  // Issue #110's silent failure: instructions tell the agent to call memory_*
  // tools while no Copilot MCP entry exists. doctor must name it, not pass.
  const cpInstr = path.join(TESTENV.COPILOT_HOME, "copilot-instructions.md");
  fs.mkdirSync(TESTENV.COPILOT_HOME, { recursive: true });
  fs.writeFileSync(cpInstr, "<!-- open-memex -->\n# OpenMemex memory\n");
  r = cliRetry(["doctor"], PROJ);
  ok("doctor flags Copilot instructions with no MCP entry",
    r.code !== 0 && /copilot-mcp: Copilot instructions/.test(r.out), (r.err || r.out).slice(0, 300));
  fs.rmSync(cpInstr, { force: true });
}

// ---------- 11. MCP: all 11 tools + session-start instructions ----------
console.log("== MCP tools ==");
{
  const child = spawn("node", ["--experimental-strip-types", MCP_TS], {
    cwd: PROJ, env: TESTENV, stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let id = 0;
  const pending = new Map<number, (v: any) => void>();
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
      } catch { /* ignore */ }
    }
  });
  const req = (method: string, params: any) => new Promise<any>((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); resolve({ __timeout: true }); } }, 30000);
  });
  const call = async (tool: string, args: any) => {
    const resp = await req("tools/call", { name: tool, arguments: args });
    const text = (resp.result?.content || []).map((c: any) => c.text || "").join("\n");
    return { resp, text };
  };

  const init = await req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const instructions: string = init.result?.instructions || "";
  ok("MCP initialize returns instructions", instructions.length > 200, instructions.slice(0, 100));
  ok("instructions mention sync/memory_status", /memory_status|sync/i.test(instructions));
  await req("notifications/initialized", {});
  const tools = await req("tools/list", {});
  const names: string[] = (tools.result?.tools || []).map((t: any) => t.name);
  const expected = ["memory_add","memory_forget","memory_list","memory_pr_status","memory_promote","memory_propose","memory_resolve","memory_search","memory_status","memory_submit","memory_supersede"];
  ok("11 MCP tools listed", expected.every((n) => names.includes(n)), names.join(","));
  // Annotation honesty: destructiveHint must match what the tool can do.
  // false = purely additive; anything that rewrites/moves/deletes in place
  // (or can, in its worst mode) must be true so clients confirm first.
  const ann: Record<string, any> = Object.fromEntries((tools.result?.tools || []).map((t: any) => [t.name, t.annotations || {}]));
  const destructive = ["memory_forget","memory_promote","memory_pr_status","memory_resolve","memory_submit","memory_supersede","memory_workingstate"];
  const additive = ["memory_add","memory_propose","memory_useful"];
  const readonly = ["memory_list","memory_search","memory_status","memory_recall"];
  ok("destructive tools annotated destructiveHint:true", destructive.every((n) => ann[n]?.destructiveHint === true), JSON.stringify(ann));
  ok("additive tools annotated destructiveHint:false", additive.every((n) => ann[n]?.destructiveHint === false), JSON.stringify(ann));
  ok("read-only tools annotated readOnlyHint:true", readonly.every((n) => ann[n]?.readOnlyHint === true), JSON.stringify(ann));

  let m = await call("memory_add", { content: "mcptest fact via MCP", type: "fact" });
  const mid = (m.text.match(/([A-Z0-9]{26})/) || [])[1] || "";
  ok("memory_add", !!mid, m.text.slice(0, 120));
  m = await call("memory_search", { query: "mcptest fact" });
  ok("memory_search", m.text.includes(mid), m.text.slice(0, 120));
  m = await call("memory_list", { limit: 5 });
  ok("memory_list", m.text.includes(mid) || /fact/.test(m.text), m.text.slice(0, 120));
  m = await call("memory_status", {});
  ok("memory_status", /project|outbox|sync/i.test(m.text), m.text.slice(0, 120));
  m = await call("memory_supersede", { id: mid, content: "mcptest fact via MCP v2" });
  const mid2 = (m.text.match(/with ([A-Z0-9]{26})/) || [])[1] || "";
  ok("memory_supersede", !!mid2 && mid2 !== mid, m.text.slice(0, 120));
  // propose → submit → promote via MCP
  const pid = ((await call("memory_add", { content: "mcptest proposal", scope: "personal" })).text.match(/([A-Z0-9]{26})/) || [])[1] || "";
  m = await call("memory_propose", { ids: [pid] });
  const pdraft = (m.text.match(/→\s*([A-Z0-9]{26})/) || m.text.match(/([A-Z0-9]{26})/) || [])[1] || "";
  ok("memory_propose", !!pdraft && pdraft !== pid, m.text.slice(0, 120));
  m = await call("memory_submit", { ids: [pdraft] });
  ok("memory_submit", !/error/i.test(m.text) || /commit|submit/i.test(m.text), m.text.slice(0, 120));
  m = await call("memory_promote", { id: pdraft, note: "mcptest approve" });
  ok("memory_promote", !/__timeout/.test(JSON.stringify(m.resp)), m.text.slice(0, 120));
  m = await call("memory_resolve", {});
  ok("memory_resolve (list)", !/__timeout/.test(JSON.stringify(m.resp)), m.text.slice(0, 120));
  m = await call("memory_pr_status", {});
  ok("memory_pr_status (report)", !/__timeout/.test(JSON.stringify(m.resp)), m.text.slice(0, 120));
  m = await call("memory_forget", { id: mid2 });
  ok("memory_forget", /delet|forget/i.test(m.text), m.text.slice(0, 120));
  child.kill();
}

// ---------- 12. D64: P1 review-flow honesty fixes ----------
console.log("== D64: p1 fixes (propose visibility / supersede published / status door / plugin sync / status cap / doctor v1 / uninstall jsonc) ==");
{
  r = cli(["where"], PROJ);
  const pkey = (/project:\s*(\S+)/.exec(r.out) || [])[1] ?? "";

  // propose: the project copy must not inherit visibility: private, or
  // export would silently drop it from every team bundle.
  const seedId = addMem(["zzq p1 visible fact for the team", "--scope", "personal"], PROJ);
  const copyId = proposeMem(seedId, PROJ);
  const copyFile = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories", pkey, `${copyId}.md`);
  const copyText = fs.existsSync(copyFile) ? fs.readFileSync(copyFile, "utf8") : "";
  ok("propose copy is internal, not private", /visibility: internal/.test(copyText), copyText.slice(0, 160));

  // supersede a published memory: the replacement must re-enter review
  // at "proposed" (promotable), not land as a stranded repo draft.
  const did = addMem(["zzq p1 publish flow fact"], PROJ);
  cli(["submit", did], PROJ);
  cli(["promote", did], PROJ);
  r = cli(["promote", did], PROJ);
  const pubFile = path.join(PROJ, ".ai", "open-memex", `${did}.md`);
  ok("setup: promoted to published", r.code === 0 && /review_state: published/.test(fs.readFileSync(pubFile, "utf8")), (r.err || r.out).slice(0, 150));
  r = cli(["supersede", did, "zzq p1 publish flow fact v2"], PROJ);
  const nid = grabArrowId(r.out);
  const newFile = nid ? path.join(PROJ, ".ai", "open-memex", `${nid}.md`) : "";
  const newText = newFile && fs.existsSync(newFile) ? fs.readFileSync(newFile, "utf8") : "";
  ok("supersede of published → proposed (not stranded draft)", /review_state: proposed/.test(newText), (r.out + newText).slice(0, 200));
  r = cli(["promote", nid], PROJ);
  ok("promote advances the replacement", r.code === 0 && /approved/.test(r.out + (fs.existsSync(newFile) ? fs.readFileSync(newFile, "utf8") : "")), (r.err || r.out).slice(0, 150));

  // status: retracted cannot silently return to active.
  const sid = addMem(["zzq p1 retract flow fact"], PROJ);
  r = cli(["status", sid, "retracted"], PROJ);
  ok("status → retracted", r.code === 0, (r.err || r.out).slice(0, 120));
  r = cli(["status", sid, "active"], PROJ);
  ok("retracted → active is refused", r.code !== 0 && /retracted/.test(r.err), (r.out + r.err).slice(0, 160));

  // plugin host: per-call sync — wipe the (rebuildable) index and the
  // opencode tools must still see memories written by other processes.
  const marker = `zzqp1sync${Date.now()}`;
  const pmid = addMem([`${marker} plugin freshness fact`, "--scope", "personal"], PROJ);
  fs.rmSync(path.join(TESTENV.MY_O_MEMORY_HOME as string, "index.db"), { force: true });
  fs.rmSync(path.join(TESTENV.MY_O_MEMORY_HOME as string, "index.db-wal"), { force: true });
  fs.rmSync(path.join(TESTENV.MY_O_MEMORY_HOME as string, "index.db-shm"), { force: true });
  const probe = path.join(T, "p1-plugin-probe.ts");
  fs.writeFileSync(probe, [
    // file:// URLs, not raw paths — Windows rejects drive-letter specifiers.
    `import { makeTools } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "tools", "memory.ts")).href)};`,
    `import { PERSONAL_SCOPE } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "scope.ts")).href)};`,
    `import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "config.ts")).href)};`,
    `const tools = makeTools(() => PERSONAL_SCOPE, loadConfig());`,
    `const r = await tools.memory_search.execute({ query: ${JSON.stringify(marker)} });`,
    `console.log(r.output);`,
  ].join("\n"));
  let probeOut = "";
  try {
    probeOut = execFileSync("node", ["--experimental-strip-types", probe], { cwd: PROJ, env: TESTENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e: any) { probeOut = (e.stdout ?? "") + (e.stderr ?? ""); }
  ok("plugin tools sync before answering (index rebuilt)", probeOut.includes(pmid) || probeOut.includes(marker), probeOut.slice(0, 200));

  // sync-status: long sections are capped with an "and N more" line.
  const outboxDir = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories", pkey);
  const template = fs.readFileSync(copyFile, "utf8");
  for (let i = 0; i < 21; i++) {
    const cid = `01P1CAP${String(i).padStart(19, "0")}`;
    fs.writeFileSync(path.join(outboxDir, `${cid}.md`), template.replace(copyId, cid).replace("zzq p1 visible fact for the team", `zzq cap filler ${i}`));
  }
  cli(["reindex"], PROJ);
  r = cli(["sync-status"], PROJ);
  // CLI shows the full list (the 20-line cap applies to agent tool
  // results, whose "… and N more" line points back here).
  const fillerShown = (r.out.match(/zzq cap filler/g) ?? []).length;
  ok("sync-status shows the full list", fillerShown === 21 && !/… and \d+ more/.test(r.out), `shown=${fillerShown}`);
  // ...and the agent-facing render (what memory_status returns) caps per section
  // and names the CLI, so a hidden entry is still reachable.
  const capProbe = path.join(T, "p1-cap-probe.ts");
  fs.writeFileSync(capProbe, [
    `import { getSyncStatus, formatSyncStatus } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "submit.ts")).href)};`,
    `console.log(formatSyncStatus(getSyncStatus()));`,
  ].join("\n"));
  let capOut = "";
  try {
    capOut = execFileSync("node", ["--experimental-strip-types", capProbe], { cwd: PROJ, env: TESTENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e: any) { capOut = (e.stdout ?? "") + (e.stderr ?? ""); }
  const outboxSection = (capOut.split("outbox (appdata")[1] ?? "").split("repo .ai/open-memex")[0];
  const capEntries = (outboxSection.match(/\[(draft|proposed|approved|published|rejected)\]/g) ?? []).length;
  const capFiller = (outboxSection.match(/zzq cap filler/g) ?? []).length;
  ok(
    "agent-facing sync-status caps and points at the CLI",
    capEntries === 20 && capFiller < 21 && /… and \d+ more \(full list: open-memex sync-status\)/.test(outboxSection),
    `entries=${capEntries} fillers=${capFiller} ${outboxSection.slice(0, 200)}`,
  );
  for (let i = 0; i < 21; i++) fs.rmSync(path.join(outboxDir, `01P1CAP${String(i).padStart(19, "0")}.md`), { force: true });

  // doctor: v1 memories left under memories/user/ must be flagged.
  const userDir = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories", "user");
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, "legacy-one.md"), "---\nid: legacy\n---\nold personal note\n");
  r = cliRetry(["doctor"], PROJ);
  ok("doctor flags invisible v1 user memories", /v1 personal memories/.test(r.out), r.out.slice(0, 200));
  fs.rmSync(userDir, { recursive: true, force: true });
  cli(["reindex"], PROJ);

  // uninstall: a .jsonc-only global opencode config must be found.
  const home2 = path.join(T, "home-opencode");
  const ocDir = path.join(home2, ".config", "opencode");
  fs.mkdirSync(ocDir, { recursive: true });
  const jsoncFile = path.join(ocDir, "opencode.jsonc");
  fs.writeFileSync(jsoncFile, JSON.stringify({ plugin: ["file:///plugins/open-memex/src/index.ts"] }, null, 2));
  // USERPROFILE too: os.homedir() ignores HOME on Windows.
  r = cliRaw(["uninstall", "--client", "opencode", "--global", "--yes"], PROJ, { ...TESTENV, HOME: home2, USERPROFILE: home2 });
  const afterText = fs.readFileSync(jsoncFile, "utf8");
  ok("uninstall finds and cleans .jsonc global config", r.code === 0 && !/open-memex/.test(afterText), (r.out + r.err).slice(0, 160) + " || " + afterText.slice(0, 120));
}

// ---------- 12. D70: the visibility fixes from the 3-C review ----------
// Last section on purpose: nothing here may perturb the flows above it.
// It writes only into a scratch project and into appdata fixtures (no
// commits in PROJ, no extra CLI spawns beyond a handful) so the suite stays
// order-independent and cheap — the shared PROJ git state is never dirtied.
console.log("== D70: honest counts, stable numbers, one guard ==");
{
  const fixture = (dir: string, id: string, body: string, scopeKey: string) => {
    const now = new Date().toISOString();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${id}.md`),
      `---
id: ${id}
schema_version: 2
scope_key: ${scopeKey}
scope: project
visibility: internal
project_name: d70
type: fact
role: knowledge
importance: normal
status: active
tags: []
source: cli
created_at: "${now}"
updated_at: "${now}"
supersedes: null
superseded_by: null
review_state: draft
proposed_by: null
approved_by: null
derived_from: null
review_note: null
review_history: []
---

${body}
`,
      "utf8",
    );
  };

  // The guard must not fail open: a --out whose parent directory does not
  // exist used to skip the worktree check (git -C on a missing dir throws)
  // and then die with a raw ENOENT. Outside a worktree the missing directory
  // is the only problem left, so it gets its own message.
  const missingDir = path.join(T, "no-such-dir", "report.json");
  r = cliRetry(["inventory", "--out", missingDir], PROJ);
  ok(
    "inventory explains a missing parent directory",
    r.code !== 0 && /does not exist/.test(r.err) && !r.err.includes("ENOENT"),
    (r.err || r.out).slice(0, 160),
  );
  // ...and inside a worktree the personal-content refusal wins over it.
  const missingInTree = path.join(PROJ, "no-such-dir", "report.json");
  r = cliRetry(["inventory", "--out", missingInTree], PROJ);
  ok(
    "worktree refusal wins over a missing directory",
    r.code !== 0 && /git working tree/.test(r.err) && !fs.existsSync(missingInTree),
    (r.err || r.out).slice(0, 160),
  );

  // `open-memex list` is the surface a sceptical user runs first: it must
  // not look complete when it isn't. Fixtures go straight into the outbox
  // (appdata, never the repo), so this needs no commits and no cleanup in git.
  const d70Key = (/project:\s*(\S+)/.exec(cli(["where"], PROJ).out) || [])[1] ?? "";
  const outboxDir = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories", d70Key);
  const fillerIds: string[] = [];
  for (let i = 0; i < 22; i++) {
    const cid = `01P1D70${String(i).padStart(19, "0")}`;
    fillerIds.push(cid);
    fixture(outboxDir, cid, `fulltest d70 filler ${i} padding text`, d70Key);
  }
  cli(["reindex"], PROJ);
  r = cliRetry(["list", "--limit", "5"], PROJ);
  ok("cli list discloses truncation", /… and \d+ more not shown/.test(r.out), r.out.slice(-160));
  ok(
    "cli list renders the structured inventory line",
    /^\d+\. \[[a-z]+\] id=\S+ created=\S+ source=/m.test(r.out),
    r.out.slice(0, 200),
  );
  // Numbering runs across the whole listing, so a number names one entry.
  r = cliRetry(["list", "--scope", "both", "--limit", "5"], PROJ);
  const nums = [...r.out.matchAll(/^(\d+)\. \[/gm)].map((m) => Number(m[1]));
  ok(
    "numbers are unique and ascending across scopes",
    nums.length > 2 && new Set(nums).size === nums.length && nums[0] === 1 && nums.every((n, i) => i === 0 || n === nums[i - 1]! + 1),
    JSON.stringify(nums),
  );
  // The text report numbers the same way.
  r = cliRetry(["inventory", "--scope", "project"], PROJ);
  const textNums = [...r.out.matchAll(/^(\d+)\. \[/gm)].map((m) => Number(m[1]));
  ok(
    "inventory text numbers continuously too",
    textNums.length > 2 && new Set(textNums).size === textNums.length && textNums.every((n, i) => i === 0 || n === textNums[i - 1]! + 1),
    JSON.stringify(textNums.slice(0, 8)),
  );
  for (const id of fillerIds) fs.rmSync(path.join(outboxDir, `${id}.md`), { force: true });
  cli(["reindex"], PROJ);

  // A retraction of an in-repo memory is a local working-tree edit until it
  // is committed - "hidden" must not read as "gone for the team". Runs in its
  // own project so PROJ's git state stays clean for the sections above.
  const d70Proj = mkproj("d70-proj");
  const repoHideId = addMem(["fulltest d70 repo retraction"], d70Proj);
  cliRetry(["submit", repoHideId], d70Proj);
  r = cliRetry(["forget", repoHideId, "--soft"], d70Proj);
  ok(
    "soft hide of a repo memory warns about the commit",
    /commit and push/i.test(r.out) && /team still sees it/i.test(r.out),
    r.out.slice(0, 200),
  );
  r = cliRetry(["forget", repoHideId], d70Proj);
  ok("hard forget of a hidden repo memory still deletes", r.code === 0 && /deleted/i.test(r.out), (r.err || r.out).slice(0, 120));

  // An empty scope must still appear: "this project has nothing" is an answer.
  const emptyProj = mkproj("empty-proj");
  r = cliRetry(["inventory", "--scope", "project"], emptyProj);
  ok(
    "inventory shows an empty scope as 0",
    /Project:.*\(0\)/.test(r.out) && /nothing remembered/i.test(r.out),
    r.out.slice(0, 200),
  );

  // ---------- D77-L2: reuse counters + useful ----------
  // Counters are SQLite-local telemetry (memory_usage table), never written
  // into frontmatter. Exposure counts retrieved_count from search/list/
  // CLI reads; useful only via `useful`/memory_useful, supersede, or a
  // human promote to approved.
  console.log("== usage counters (D77-L2) ==");
  const d77Proj = mkproj("d77-proj");
  const uId = addMem(["fulltest D77 useful-signal memory"], d77Proj);
  ok("D77 probe memory added", !!uId);

  // No exposure yet: never searched/listed (add alone is not a retrieval).
  r = cliRetry(["useful", uId], d77Proj);
  ok(
    "cli useful marks self (unreviewed project draft) with 0 retrieved",
    /useful \(self\) /.test(r.out) && /retrieved: 0/.test(r.out) && /useful_self: 1/.test(r.out),
    r.out.slice(0, 200),
  );

  // The retrieval surfaces count exposures; the audit view does not.
  cliRetry(["search", "useful-signal memory"], d77Proj);
  cliRetry(["list"], d77Proj);
  r = cliRetry(["list", "--include", "all"], d77Proj);
  r = cliRetry(["useful", uId], d77Proj);
  ok(
    "search + list recorded exposures, audit view did not",
    /retrieved: 2/.test(r.out) && /useful_self: 2/.test(r.out) && /reuse_rate: 1\.00/.test(r.out),
    r.out.slice(0, 220),
  );

  // Unknown id fails the batch.
  r = cliRetry(["useful", "01MISSING000000000000000000"], d77Proj);
  ok("cli useful reports not found", /not found/.test(r.out + r.err), (r.out + r.err).slice(0, 120));

  // Behavioral: supersede records a useful tick on the OLD memory.
  const oldId = addMem(["fulltest D77 supersede-then-count target"], d77Proj);
  r = cliRetry(["supersede", oldId, "fulltest D77 supersede target replaced"], d77Proj);
  ok("supersede works (setup)", !!grabArrowId(r.out), r.out.slice(0, 120));
  r = cliRetry(["useful", oldId], d77Proj);
  // supersede already ticked useful_self on the old memory; the probe adds
  // one explicit tick, so the printed counter reads 2.
  ok(
    "supersede counted as useful on the old memory (D77)",
    /useful_self: 2/.test(r.out),
    r.out.slice(0, 200),
  );

  // Behavioral: human approve at review records useful_team (no memory_useful call).
  // Approved is reachable only through the review ladder: personal → propose
  // (outbox draft) → submit (repo, proposed) → promote (approved).
  const tId = addMem(["fulltest D77 review-approved memory", "--scope", "personal"], d77Proj);
  const proposed = proposeMem(tId, d77Proj);
  const submitted = cliRetry(["submit", proposed], d77Proj);
  ok("approved-path submit works (setup)", submitted.code === 0, (submitted.err || submitted.out).slice(0, 150));
  r = cliRetry(["promote", proposed], d77Proj);
  ok("promote to approved works (setup)", /\bapproved\b/.test(r.out), r.out.slice(0, 160));
  r = cliRetry(["useful", proposed], d77Proj);
  // promote itself already ticked useful_team; the useful probe below adds
  // one explicit tick on top, so the printed counter reads 2.
  ok(
    "promote → approved counted useful_team (D77)",
    /useful_team: 2/.test(r.out) && /useful \(team\)/.test(r.out) && /useful_self: 0/.test(r.out),
    r.out.slice(0, 220),
  );

  // Behavioral: --local-approve is a human approval too. It writes the copy
  // straight to approved, bypassing promoteMemory, so the tick must be
  // recorded by the propose path itself (submit preserves the state).
  const localSrc = addMem(["fulltest D77 local-approve memory", "--scope", "personal"], d77Proj);
  const localCopy = grabArrowId(cliRetry(["propose", localSrc, "--to", "project", "--local-approve"], d77Proj).out);
  ok("local-approve propose works (setup)", !!localCopy);
  r = cliRetry(["useful", localCopy], d77Proj);
  // 1 tick from the local approval + 1 from this probe = 2.
  ok(
    "local-approve recorded useful_team (D77)",
    /useful \(team\)/.test(r.out) && /useful_team: 2/.test(r.out),
    r.out.slice(0, 220),
  );

  // Behavioral: supersede must not drop the tick when the index row is
  // missing (schema rebuild pending / stale index). The file is the source
  // of truth, so findMemoryFile's scan fallback still finds it.
  const staleId = addMem(["fulltest D77 stale-index supersede target"], d77Proj);
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    conn.prepare("DELETE FROM memories WHERE id = ?").run(staleId);
    conn.close();
  }
  r = cliRetry(["supersede", staleId, "fulltest D77 stale-index replacement"], d77Proj);
  ok("supersede works with no index row (setup)", r.code === 0, (r.err || r.out).slice(0, 160));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath, { readonly: true });
    try {
      const row = conn
        .prepare("SELECT useful_self FROM memory_usage WHERE id = ?")
        .get(staleId) as { useful_self: number } | undefined;
      ok(
        "supersede recorded useful even without the index row (D77)",
        !!row && row.useful_self === 1,
        JSON.stringify(row),
      );
    } finally {
      conn.close();
    }
  }

  // Hard forget prunes the telemetry row (no phantom counters). This must be
  // asserted against memory_usage directly: a `useful` probe after forget
  // fails on the missing memories row whether or not the usage row survived.
  const deadId = addMem(["fulltest D77 to-be-forgotten memory"], d77Proj);
  cliRetry(["useful", deadId], d77Proj);
  const usageRows = (id: string): number => {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath, { readonly: true });
    try {
      const row = conn.prepare("SELECT COUNT(*) AS n FROM memory_usage WHERE id = ?").get(id) as { n: number };
      return row.n;
    } finally {
      conn.close();
    }
  };
  ok("seed: useful row exists before forget", usageRows(deadId) === 1);
  cliRetry(["forget", deadId], d77Proj);
  ok("forget pruned the usage row (D77-L2)", usageRows(deadId) === 0, `rows=${usageRows(deadId)}`);

  // Counters survive a forced schema rebuild. `cli reindex` alone only runs
  // syncScope and never invokes rebuildIndexSchema, so it cannot prove the
  // promise — force an older user_version (the D87 fixture's trick) and let
  // the next command's db() open rebuild the index, then inspect the table
  // directly. memory_usage sits outside the rebuilt tables by design.
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    conn.exec("PRAGMA user_version = 9"); // stale only vs the current v12 (D101)
    conn.close();
    cliRetry(["list"], d77Proj); // opens db() -> rebuildIndexSchema -> syncScope
    const after = new D(dbPath, { readonly: true });
    try {
      const ver = (after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      const mem = after.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get(uId) as { n: number };
      const usage = after
        .prepare("SELECT retrieved_count, useful_self, useful_team FROM memory_usage WHERE id = ?")
        .get(uId) as { retrieved_count: number; useful_self: number; useful_team: number } | undefined;
      ok("forced schema rebuild happened (v9 -> v12)", ver === 12, `user_version=${ver}`);
      ok("rebuild re-synced memories from Markdown", mem.n === 1, `memories=${mem.n}`);
      ok(
        "counters survive the schema rebuild (D77-L2)",
        !!usage && usage.retrieved_count >= 2 && usage.useful_self === 2 && usage.useful_team === 0,
        JSON.stringify(usage),
      );
    } finally {
      after.close();
    }
  }

  // ---------- D77-L3: reuse report on the status surface ----------
  // memory_status / `sync-status` gains per-scope rates, top reused, and
  // zombies (retrieved, never confirmed useful).
  console.log("== reuse report (D77-L3) ==");
  const zombieId = addMem(["fulltest D77 zombie memory never confirmed"], d77Proj);
  cliRetry(["search", "zombie memory never confirmed"], d77Proj);
  r = cliRetry(["sync-status"], d77Proj);
  ok("sync-status shows the reuse report (D77-L3)", /Reuse \(D77/.test(r.out), r.out.slice(0, 260));
  // Scope every membership assertion to the reuse section: sync-status also
  // lists the ids in its queue sections, so a bare `out.includes(id)` would
  // pass even if the report itself dropped or mis-listed the entry.
  const reuseBlock = r.out.slice(r.out.indexOf("Reuse (D77"));
  ok(
    "report shows per-scope rates with the self/team split (D77)",
    /this project: retrieved \d+, useful \d+ \(self \d+, team \d+\) — \d+% over \d+ memor/.test(reuseBlock),
    reuseBlock.slice(0, 300),
  );
  ok(
    "report lists the most-reused memory in the top list",
    /top reused: [1-9]/.test(reuseBlock) && reuseBlock.includes(uId),
    reuseBlock.slice(0, 420),
  );
  ok(
    "report lists the zombie in the zombie list and counts it",
    /zombies \(retrieved, never confirmed useful\): [1-9]/.test(reuseBlock) &&
      reuseBlock.includes(zombieId),
    reuseBlock.slice(-360),
  );
  ok(
    "historical reuse is lifecycle-labelled (superseded), not presented as current",
    reuseBlock.includes(oldId) && /\[superseded\]/.test(reuseBlock),
    reuseBlock.slice(0, 500),
  );
  ok(
    "report is local-only framed",
    /local counters, never leave this machine/.test(reuseBlock),
  );

  // JSON: no absolute local paths, and the format id records the change.
  r = cliRetry(["inventory", "--format", "json"], PROJ);
  const invJson2 = JSON.parse(r.out.slice(r.out.indexOf("{")));
  ok(
    "inventory json is /2 and carries no absolute file paths",
    invJson2.format === "open-memex-inventory/2" &&
      !JSON.stringify(invJson2).includes(TESTENV.MY_O_MEMORY_HOME as string) &&
      !/"file":/.test(JSON.stringify(invJson2)),
    `${invJson2.format} ${JSON.stringify(invJson2).slice(0, 120)}`,
  );
  ok(
    "inventory json counts hidden without the entries",
    invJson2.hidden !== undefined && !("hiddenEntries" in invJson2),
  );

  // ---------- D91: graph (§20 deterministic half) ----------
  // graph build / neighbours / path / lint / outline on a scratch project:
  // shared tags → one medium edge, a supersedes pair, an orphan, and the
  // write-path refresh (a later add lands in the graph with no rebuild).
  console.log("== graph (D91) ==");
  const graphProj = mkproj("graphproj");
  const gTagA = addMem(["graph D91 deploy checklist runs on Fridays", "--tag", "deploy,ci"], graphProj);
  const gTagB = addMem(["graph D91 ci gates every deploy", "--tag", "deploy,ci"], graphProj);
  const gOrphan = addMem(["graph D91 unrelated editor parser note", "--tag", "editor"], graphProj);
  ok("graph fixture: three project memories", gTagA && gTagB && gOrphan);

  r = cli(["graph", "build"], graphProj);
  ok("graph build reports nodes/edges", /graph built for project__.*: 3 memories/.test(r.out) && /1 edges/.test(r.out), r.out.slice(0, 200));

  r = cli(["graph", "neighbours", gTagB], graphProj);
  ok(
    "shared-tag edge shows with provenance and confidence",
    r.out.includes(gTagA) && /relates-to INFERRED\/medium \(shared-tag:ci,deploy\)/.test(r.out),
    r.out.slice(0, 300),
  );

  r = cli(["graph", "neighbours", gOrphan], graphProj);
  ok(
    "orphan explains itself with the lint pointer",
    r.code === 0 && /currently an orphan/.test(r.out) && /graph lint/.test(r.out),
    (r.out + r.err).slice(0, 200),
  );
  // D63-style honesty for an unknown node.
  r = cli(["graph", "neighbours", "01AAAAAAAAAAAAAAAAAAAAAAAA"], graphProj);
  ok("neighbours fails on an invented id", r.code !== 0 && /no memory with id/.test(r.out + r.err), (r.out + r.err).slice(0, 150));

  // Supersede one — the chain becomes an EXTRACTED edge via the write path.
  // One attempt; a missing match fails the subsequent assertions with a
  // clear message instead of quietly superseding the fixture five times.
  const gSup = cli(["supersede", gTagA, "graph D91 deploy checklist runs on Thursdays now"], graphProj);
  const gNewA = (gSup.out.match(/superseded [A-Z0-9]{26} → ([A-Z0-9]{26})/) ?? [])[1] ?? "";
  ok("supersede of the shared-tag memory returns the new id", gNewA.length === 26, gSup.out.slice(0, 200));
  r = cli(["graph", "neighbours", gNewA, "--depth", "1"], graphProj);
  ok(
    "supersede auto-refreshed the graph: chain edge EXTRACTED/high",
    r.out.includes(gTagA) && /supersedes EXTRACTED\/high/.test(r.out),
    r.out.slice(0, 300),
  );

  r = cli(["graph", "lint"], graphProj);
  ok("lint reports the orphan and nothing dangling", /\borphans 1\b/.test(r.out) && /dangling 0\b/.test(r.out), r.out.slice(0, 300));
  ok("lint states the reports-only posture", /nothing is auto-resolved/.test(r.out));

  r = cli(["graph", "lint", "--json"], graphProj);
  ok(
    "lint --json emits structured findings",
    /"findings"/.test(r.out) && new RegExp(`"id": "${gOrphan}"`).test(r.out),
    r.out.slice(0, 200),
  );

  r = cli(["graph", "outline"], graphProj);
  ok("outline prints topics with the cap disclosure", /deploy|ci/.test(r.out), r.out.slice(0, 300));

  // Path: two hops through a live body mention added after the last build
  // (write-path refresh must keep the graph current without `graph build`).
  const gTail = addMem([`graph D91 follow up [[${gOrphan}]] when parser lands`, "--tag", "followup"], graphProj);
  r = cli(["graph", "path", gOrphan, gTail], graphProj);
  ok(
    "path builds the hop chain from a wiki-link edge",
    r.out.includes(gOrphan) && r.out.includes(gTail) && /relates-to EXTRACTED\/high/.test(r.out),
    r.out.slice(0, 300),
  );

  // Unknown scope id on both sides still escapes clearly.
  r = cli(["graph", "path", gTagB, "01BBBBBBBBBBBBBBBBBBBBBBBB"], graphProj);
  ok("path fails on a missing endpoint", r.code !== 0 && /no memory with id/.test(r.out + r.err));
}

// ---------- D101: zones v1 (observation-only) ----------
console.log("== D101 zones v1 (observation-only) ==");
{
  const zonesProj = mkproj("zonesproj");
  const zHot = addMem(["zones deploy runbook: rollback reverts the merge commit", "--tag", "deploy"], zonesProj);
  const zWarm = addMem(["zones deploy dashboard shows who deployed what", "--tag", "deploy"], zonesProj);
  const zPin = addMem(["zones oncall rotation is weekly, handoff on Mondays", "--tag", "oncall"], zonesProj);
  const zCold = addMem(["zones legacy deploy script from the old Jenkins host", "--tag", "deploy"], zonesProj);
  ok("zones seeds have ids", [zHot, zWarm, zPin, zCold].every((id) => id.length > 0));

  // Cold: the CLI always stamps now, so backdate the file by hand, then
  // reindex — the index picks up the 2025 dates and the zone follows.
  const memRoot = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories");
  let coldFile = "";
  const walkCold = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkCold(p);
      else if (e.name === zCold + ".md") coldFile = p;
    }
  };
  walkCold(memRoot);
  ok("cold seed file found", coldFile.length > 0);
  const coldRaw = fs.readFileSync(coldFile, "utf8");
  // Quoted: an unquoted YAML timestamp parses as a Date, and timeToMs
  // falls back to now for non-string input — the backdate would silently
  // vanish. (The add path quotes timestamps for exactly this reason.)
  fs.writeFileSync(
    coldFile,
    coldRaw
      .replace(/^created_at: .*$/m, 'created_at: "2025-01-01T00:00:00Z"')
      .replace(/^updated_at: .*$/m, 'updated_at: "2025-01-01T00:00:00Z"'),
    "utf8",
  );
  r = cli(["reindex"], zonesProj);
  ok("reindex picks up the backdated file", r.code === 0, (r.err || r.out).slice(0, 200));
  // The file backdate alone does NOT move the index: upsertFromFile
  // treats created_at as immutable (creation is a fact, not a field to
  // rewrite), so a re-sync keeps the original created_at and the memory
  // stays Warm. Set the row directly, D87-fixture style — the file
  // already says 2025, so file and index agree afterwards.
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    conn.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?").run(1735689600000, 1735689600000, zCold);
    conn.close();
  }

  // Earn Hot via explicit useful marks (project total ≥ 2).
  cli(["useful", zHot], zonesProj);
  cli(["useful", zHot], zonesProj);
  // Pin: durable human intent, written to the file itself.
  r = cli(["zones", "pin", zPin], zonesProj);
  ok("zones pin reports the pin", r.code === 0 && /pinned — Hot resident/.test(r.out), r.out.slice(0, 200));
  const pinRaw = fs.readFileSync(coldFile.replace(zCold + ".md", zPin + ".md"), "utf8");
  ok("pin lands in frontmatter (survives rebuilds)", /^pinned: true$/m.test(pinRaw));

  r = cli(["zones"], zonesProj);
  ok("zones report shows the distribution",
    /Hot 2 \(pinned 1\) · Warm 1 · Cold 1/.test(r.out), r.out.slice(0, 400));
  ok("zones report marks the staged set NOT injected",
    /computed — NOT injected, observation only/.test(r.out));
  const stagedSection = (r.out.split("staged working set")[1] ?? "").split("review queue")[0] ?? "";
  ok("staged set holds the Warm memory, not the Hot one",
    stagedSection.includes(zWarm) && !stagedSection.includes(zHot), stagedSection.slice(0, 300));
  ok("zones report shows the histogram and the staging recall",
    /useful-interval histogram/.test(r.out) && /staging recall@5/.test(r.out));
  const proposalsSection = (r.out.split("consolidation proposals")[1] ?? "").split("detail:")[0] ?? "";
  ok("zones report proposes the Hot memory for consolidation",
    proposalsSection.includes(zHot));
  ok("zones report shows the review queue", /review queue/.test(r.out));

  // Pin survives a forced schema rebuild (the Q5 decision: frontmatter,
  // not index-only) — same trick as the D87 fixture.
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    conn.exec("PRAGMA user_version = 9");
    conn.close();
    r = cli(["zones"], zonesProj);
    ok("pin survives a forced schema rebuild", /Hot 2 \(pinned 1\)/.test(r.out), r.out.slice(0, 300));
  }

  // Re-promotion: a Cold memory marked useful returns to Warm.
  cli(["useful", zCold], zonesProj);
  r = cli(["zones"], zonesProj);
  ok("Cold memory marked useful returns to Warm",
    /Hot 2 \(pinned 1\) · Warm 2 · Cold 0/.test(r.out), r.out.slice(0, 400));

  // Consolidation confirm: the proposal leaves the list once confirmed.
  r = cli(["zones", "confirm", zHot], zonesProj);
  ok("zones confirm asserts the verified bar",
    r.code === 0 && /verified bar/.test(r.out) && new RegExp(`confirm ${zHot} — short-term → long-term`).test(r.out),
    r.out.slice(0, 300));
  r = cli(["zones"], zonesProj);
  const proposalsTail = (r.out.split("consolidation proposals")[1] ?? "");
  ok("confirmed memory leaves the proposals", !proposalsTail.includes(zHot), proposalsTail.slice(0, 200));

  // Unpin: back to evidence-earned residence.
  r = cli(["zones", "unpin", zPin], zonesProj);
  ok("zones unpin reports the unpin", r.code === 0 && /unpinned — back to evidence-earned/.test(r.out), r.out.slice(0, 200));
  r = cli(["zones"], zonesProj);
  ok("unpinned memory leaves Hot", /Hot 1 \(pinned 0\) · Warm 3 · Cold 0/.test(r.out), r.out.slice(0, 400));

  // Unknown ids fail that id without touching the rest.
  r = cli(["zones", "pin", "01NOPE00000000000000000000"], zonesProj);
  ok("zones pin fails on an unknown id", r.code !== 0);
  r = cli(["zones", "confirm", "01NOPE00000000000000000000"], zonesProj);
  ok("zones confirm refuses an unknown id", r.code !== 0);

  // sync-status carries the zones block too.
  r = cli(["sync-status"], zonesProj);
  ok("sync-status shows the zones block", /Zones \(D101/.test(r.out) && /computed — NOT injected/.test(r.out));
}

// ---------- D102: LLM half, second slice ----------
console.log("== D102 LLM half, second slice: candidates + semantic column + review ==");
{
  const semProj = mkproj("semproj");
  const sA = addMem(["Use the staging queue for every deploy."], semProj);
  const sB = addMem(["Never route deploys through the staging queue."], semProj);
  const sC = addMem(["Deploy is ci-gated: the pipeline must pass before any production push."], semProj);
  const sD = addMem(["Deploy is ci-gated: the pipeline must pass before any production push to staging."], semProj);
  const sE = addMem(["The office plants need watering on Fridays."], semProj);
  ok("semantic seeds have ids", [sA, sB, sC, sD, sE].every((id) => id.length === 26));

  // canonical_ref is not a CLI add flag — set it on the files directly
  // (injection-check pattern) and reindex.
  const memRoot = path.join(TESTENV.MY_O_MEMORY_HOME as string, "memories");
  const findFile = (id: string): string => {
    let found = "";
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === id + ".md") found = p;
      }
    };
    walk(memRoot);
    return found;
  };
  for (const id of [sA, sB]) {
    const f = findFile(id);
    ok(`canonical_ref seed file found for ${id}`, f.length > 0);
    const raw = fs.readFileSync(f, "utf8");
    ok(`seed file for ${id} has a type line to attach to`, /^type: .*$/m.test(raw));
    fs.writeFileSync(f, raw.replace(/^type: .*$/m, "$&\ncanonical_ref: docs/design/pingpilot.md"), "utf8");
  }
  r = cli(["reindex"], semProj);
  ok("reindex picks up the canonical_ref frontmatter", r.code === 0, (r.err || r.out).slice(0, 200));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const refRow = conn.prepare("SELECT canonical_ref FROM memories WHERE id = ?").get(sA) as { canonical_ref: string } | undefined;
    ok("index row carries canonical_ref", refRow?.canonical_ref === "docs/design/pingpilot.md", `canonical_ref=${refRow?.canonical_ref}`);
    conn.close();
  }

  // Schema migration (D102): stores built before this slice have
  // graph_edges without `semantic` and a queue without `review_reason`.
  // Simulate the old shape by dropping both columns, then run a graph
  // command and check the migration re-adds them.
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const cols = (t: string) => (conn.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    ok("migration pre-check: new columns exist on a fresh store", cols("graph_edges").includes("semantic") && cols("graph_verdict_queue").includes("review_reason"));
    if (cols("graph_edges").includes("semantic")) conn.exec(`ALTER TABLE graph_edges DROP COLUMN semantic`);
    if (cols("graph_verdict_queue").includes("review_reason")) conn.exec(`ALTER TABLE graph_verdict_queue DROP COLUMN review_reason`);
    ok("migration pre-check: columns dropped", !cols("graph_edges").includes("semantic") && !cols("graph_verdict_queue").includes("review_reason"));
    conn.close();
  }
  r = cli(["graph", "build"], semProj);
  ok("migration: a graph command re-adds both columns", r.code === 0 && /5 memories, 0 edges/.test(r.out), (r.err || r.out).slice(0, 200));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const cols = (t: string) => (conn.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    ok("migration post-check: semantic + review_reason exist", cols("graph_edges").includes("semantic") && cols("graph_verdict_queue").includes("review_reason"));
    conn.close();
  }

  // Candidate generation: the canonical-ref pair first, the overlap
  // pair second, the orphan nowhere; cap recorded in the report.
  r = cli(["graph", "semantic"], semProj);
  ok("semantic lists the canonical-ref pair first, overlap second",
    r.code === 0 && r.out.includes(sA) && r.out.includes(sB) && r.out.includes(sC) && r.out.includes(sD) &&
      !r.out.includes(sE) && /canonical-ref:docs\/design\/pingpilot\.md/.test(r.out) && /overlap:0\.85/.test(r.out) &&
      /2 of 2 pairs \(cap 20\)/.test(r.out),
    r.out.slice(0, 400));
  ok("semantic ranks canonical-ref before overlap",
    r.out.indexOf(sA) < r.out.indexOf(sC), r.out.slice(0, 300));
  r = cli(["graph", "semantic", "--limit", "1", "--json"], semProj);
  const semJson = JSON.parse(r.out) as { shown: number; total: number; overflow: number; cap: number; candidates: Array<{ reason: string }> };
  ok("semantic --limit caps the run and records the overflow",
    semJson.shown === 1 && semJson.total === 2 && semJson.overflow === 1 && semJson.cap === 1 &&
      semJson.candidates[0]!.reason === "canonical-ref",
    r.out.slice(0, 200));

  // Stage the A→B verdict through the existing ingress, then review it.
  r = cli(["graph", "verdict", "--from", sA, "--to", sB, "--type", "supports",
    "--span-from", "Use the staging queue for every deploy",
    "--span-to", "Never route deploys through the staging queue",
    "--relation", "\"Use the staging queue for every deploy\" supports \"Never route deploys through the staging queue\" because the first states the rule the second applies."], semProj);
  const qid = (r.out.match(/verdict staged: ([A-Z0-9]{26})/) ?? [])[1] ?? "";
  ok("verdict stages the candidate pair", qid.length === 26, r.out.slice(0, 200));
  r = cli(["graph", "verdicts"], semProj);
  ok("verdicts lists the staged verdict as pending", r.out.includes(qid) && /pending/.test(r.out), r.out.slice(0, 200));

  // Under review, the pair leaves the candidate pool.
  r = cli(["graph", "semantic"], semProj);
  ok("a pair under review is no longer a candidate",
    /1 of 1 pairs/.test(r.out) && !r.out.includes(sA) && r.out.includes(sC), r.out.slice(0, 300));

  // Accept: the edge enters the graph as INFERRED/high, semantic = 1.
  r = cli(["graph", "review", "--accept", qid], semProj);
  ok("review --accept writes the edge at high", r.code === 0 && /accepted:/.test(r.out) && /\/high-->/.test(r.out), r.out.slice(0, 200));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const edge = conn.prepare("SELECT semantic, confidence FROM graph_edges WHERE from_id = ? AND to_id = ? AND edge_type = 'supports'").get(sA, sB) as { semantic: number; confidence: string } | undefined;
    ok("accepted edge is stored semantic with high confidence", edge?.semantic === 1 && edge?.confidence === "high", JSON.stringify(edge));
    const q = conn.prepare("SELECT status FROM graph_verdict_queue WHERE id = ?").get(qid) as { status: string } | undefined;
    ok("queue row is accepted", q?.status === "accepted", `status=${q?.status}`);
    conn.close();
  }
  r = cli(["graph", "neighbours", sA], semProj);
  ok("neighbours shows the accepted semantic edge",
    r.out.includes(sB) && /supports INFERRED\/high \(verdict:/.test(r.out), r.out.slice(0, 300));

  // Preservation (§8): a rebuild keeps the accepted edge.
  r = cli(["graph", "build"], semProj);
  ok("rebuild keeps the semantic edge", /1 edges/.test(r.out), r.out.slice(0, 200));
  r = cli(["graph", "neighbours", sA], semProj);
  ok("neighbours still shows the edge after rebuild",
    r.out.includes(sB) && /supports INFERRED\/high/.test(r.out), r.out.slice(0, 300));

  // Idempotent accept: no second edge, honest refusal.
  r = cli(["graph", "review", "--accept", qid], semProj);
  ok("accepting twice refuses as already accepted", r.code !== 0 && /already accepted/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
  r = cli(["graph", "neighbours", sA], semProj);
  ok("no duplicate edge after the second accept",
    (r.out.match(/supports INFERRED\/high/g) ?? []).length === 1, r.out.slice(0, 300));

  // Decline: drop with the reason, counted; the queue empties.
  r = cli(["graph", "verdict", "--from", sC, "--to", sD, "--type", "supports",
    "--span-from", "Deploy is ci-gated",
    "--span-to", "before any production push",
    "--relation", "\"Deploy is ci-gated\" supports \"before any production push\" because the first states the gate the second applies."], semProj);
  const qid2 = (r.out.match(/verdict staged: ([A-Z0-9]{26})/) ?? [])[1] ?? "";
  ok("second verdict stages", qid2.length === 26, r.out.slice(0, 200));
  r = cli(["graph", "review", "--decline", qid2, "--reason", "spans too weak to judge"], semProj);
  ok("review --decline drops with the reason", r.code === 0 && /declined:/.test(r.out) && /spans too weak to judge/.test(r.out), r.out.slice(0, 200));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const q = conn.prepare("SELECT status, review_reason FROM graph_verdict_queue WHERE id = ?").get(qid2) as { status: string; review_reason: string } | undefined;
    ok("decline is recorded with its reason", q?.status === "declined" && q?.review_reason === "spans too weak to judge", JSON.stringify(q));
    const edge = conn.prepare("SELECT COUNT(*) AS n FROM graph_edges WHERE from_id = ? AND to_id = ? AND edge_type = 'supports'").get(sC, sD) as { n: number };
    ok("a declined verdict writes no edge", edge.n === 0, `n=${edge.n}`);
    conn.close();
  }
  r = cli(["graph", "verdicts"], semProj);
  ok("verdicts is empty after the decline", /no staged verdicts/.test(r.out), r.out.slice(0, 200));
  r = cli(["graph", "neighbours", sC], semProj);
  ok("no semantic edge for the declined pair", !/supports INFERRED\/high/.test(r.out), r.out.slice(0, 300));

  // Review usage errors are honest failures.
  r = cli(["graph", "review"], semProj);
  ok("review with no flags fails with usage", r.code !== 0 && /usage: open-memex graph review/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
  r = cli(["graph", "review", "--decline", "01NOPE00000000000000000000"], semProj);
  ok("review of an unknown id fails", r.code !== 0 && /no staged verdict/.test(r.out + r.err), (r.out + r.err).slice(0, 200));

  // Preservation drop rule (§8): superseding an endpoint drops its edges.
  const sup = cli(["supersede", sB, "Never route deploys through the staging queue — use the canary lane instead."], semProj);
  ok("supersede of the edge endpoint returns a new id", /superseded/.test(sup.out), sup.out.slice(0, 200));
  r = cli(["graph", "build"], semProj);
  ok("rebuild after the supersede runs", r.code === 0, (r.err || r.out).slice(0, 200));
  {
    const D = createRequire(import.meta.url)("better-sqlite3");
    const conn = new D(dbPath);
    const n = conn.prepare("SELECT COUNT(*) AS n FROM graph_edges WHERE semantic = 1").get() as { n: number };
    ok("no semantic edge survives a superseded endpoint", n.n === 0, `n=${n.n}`);
    conn.close();
  }
  r = cli(["graph", "neighbours", sA], semProj);
  ok("neighbours no longer shows the dropped edge", !/supports INFERRED\/high/.test(r.out), r.out.slice(0, 300));

  // After the supersede, the old pair is gone — but the new memory B'
  // inherited B's canonical_ref, so A–B' is a fresh, undecided rank-1
  // pair. The old ids are all out of the pool.
  r = cli(["graph", "semantic"], semProj);
  ok("semantic proposes only the fresh A–B' pair after the supersede",
    /1 of 1 pairs/.test(r.out) && r.out.includes(sA) && !r.out.includes(sB) &&
      !r.out.includes(sC) && !r.out.includes(sD) && /canonical-ref:docs\/design\/pingpilot\.md/.test(r.out),
    r.out.slice(0, 300));
}

// ---------- 13. D104: memoryDir change / hard-coded dir / unsubmit ----------
console.log("== D104: memoryDir + unsubmit ==");
{
  const HOME111 = path.join(T, "home111");
  const DATA111 = path.join(T, "data111");
  fs.mkdirSync(HOME111, { recursive: true });
  const ENV111: NodeJS.ProcessEnv = { ...process.env, HOME: HOME111, OPEN_MEMEX_HOME: DATA111 };
  const cli111 = (args: string[], cwd: string) => cliRaw(args, cwd, ENV111);
  const git111 = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: ENV111, stdio: "ignore" });
  const addMem111 = (args: string[], cwd: string): string => {
    for (let i = 0; i < 5; i++) {
      const id = grabId(cli111(["add", ...args], cwd).out);
      if (id) return id;
    }
    return "";
  };
  const scopeKeyOf = (): string => {
    const memDir = path.join(DATA111, "memories");
    return fs.existsSync(memDir) ? (fs.readdirSync(memDir).find((d) => d.startsWith("project__")) ?? "") : "";
  };
  const PROJ111 = mkproj("proj111");
  const REPO111 = path.join(PROJ111, ".ai", "open-memex");
  const SHARE111 = path.join(PROJ111, ".ai", "share-memory");

  // (a) memoryDir change → move hint, no reindex; the syncScope removal
  // loop must not drop rows whose files were moved to the new dir.
  const a1 = addMem111(["d103 fact one", "--type", "fact"], PROJ111);
  const a2 = addMem111(["d103 fact two", "--type", "fact"], PROJ111);
  ok("setup: two memories added", !!a1 && !!a2, `${a1} ${a2}`);
  r = cli111(["submit", a1, a2], PROJ111);
  ok("setup: submit moves both to the repo dir", r.code === 0 && fs.existsSync(path.join(REPO111, `${a1}.md`)) && fs.existsSync(path.join(REPO111, `${a2}.md`)), (r.out + r.err).slice(0, 200));

  // (a) Case A: config set before the move → move instructions, no reindex.
  r = cli111(["config", "set", "memoryDir", ".ai/share-memory"], PROJ111);
  ok("config set before the move prints the move hint, not a reindex",
    /git mv \.ai\/open-memex \.ai\/share-memory/.test(r.out) && /then run: open-memex reindex/.test(r.out) && !/reindexed project scope/.test(r.out),
    r.out.slice(0, 300));
  r = cli111(["sync-status"], PROJ111);
  ok("sync-status heading uses the configured dir and keeps the rows",
    /repo \.ai\/share-memory: 2 \(2 proposed\)/.test(r.out), r.out.slice(0, 300));
  git111(["mv", ".ai/open-memex", ".ai/share-memory"], PROJ111);
  r = cli111(["sync-status"], PROJ111);
  ok("sync-status after git mv, no reindex: repo still 2, none removed",
    /repo \.ai\/share-memory: 2 \(2 proposed\)/.test(r.out) && /~2 -0 \(scanned 2\)/.test(r.out),
    r.out.slice(0, 400));

  // (b) inventory HTML classifies repo memories under the configured dir.
  {
    const html = path.join(T, "inv111.html");
    r = cli111(["inventory", "--format", "html", "--out", html], PROJ111);
    const text = fs.existsSync(html) ? fs.readFileSync(html, "utf8") : "";
    ok("inventory html says repo memories are in the repo (custom dir)", r.code === 0 && /file is in the repo/.test(text), text.slice(0, 200));
  }

  // (a) stale hint: a parseable repo file the index does not hold for
  // this scope (foreign scope_key) is reported, not silently dropped.
  {
    const foreign = [
      "---", "id: 01FOREIGN11100000000000001", "scope: project",
      "scope_key: project__other__abcdefabcdef", "visibility: internal",
      "type: fact", "status: active",
      "created_at: 2026-01-01T00:00:00Z", "updated_at: 2026-01-01T00:00:00Z",
      "review_state: proposed", "---", "", "foreign scope fact", "",
    ].join("\n");
    fs.writeFileSync(path.join(SHARE111, "01FOREIGN11100000000000001.md"), foreign);
    r = cli111(["sync-status"], PROJ111);
    ok("sync-status hints at a stale index for an unindexed repo file",
      /note: 1 repo file\(s\) in \.ai\/share-memory\/ are not in the index/.test(r.out) && /open-memex reindex/.test(r.out),
      r.out.slice(0, 400));
    fs.rmSync(path.join(SHARE111, "01FOREIGN11100000000000001.md"));
  }

  // (a) Unchanged value → plain set confirmation, no hint, no reindex.
  r = cli111(["config", "set", "memoryDir", ".ai/share-memory"], PROJ111);
  ok("config set with an unchanged value stays quiet",
    !/move them with/.test(r.out) && !/reindexed project scope/.test(r.out), r.out.slice(0, 300));

  // (a) Case B: old dir already gone, new dir has files → auto-reindex.
  // A separate HOME: memoryDir is a global config, and PROJ111 already
  // set it to .ai/share-memory — Case B needs the default first.
  const HOME111B = path.join(T, "home111b");
  const DATA111B = path.join(T, "data111b");
  fs.mkdirSync(HOME111B, { recursive: true });
  const ENV111B: NodeJS.ProcessEnv = { ...process.env, HOME: HOME111B, OPEN_MEMEX_HOME: DATA111B };
  const cli111b = (args: string[], cwd: string) => cliRaw(args, cwd, ENV111B);
  const git111b = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: ENV111B, stdio: "ignore" });
  const addMem111b = (args: string[], cwd: string): string => {
    for (let i = 0; i < 5; i++) {
      const id = grabId(cli111b(["add", ...args], cwd).out);
      if (id) return id;
    }
    return "";
  };
  const PROJ111B = mkproj("proj111b");
  const b1 = addMem111b(["d103 case b fact", "--type", "fact"], PROJ111B);
  ok("setup: case B memory added", !!b1, b1);
  r = cli111b(["submit", b1], PROJ111B);
  ok("setup: case B submit lands in the default dir", r.code === 0 && fs.existsSync(path.join(PROJ111B, ".ai", "open-memex", `${b1}.md`)), (r.out + r.err).slice(0, 200));
  git111b(["mv", ".ai/open-memex", ".ai/share-memory"], PROJ111B);
  r = cli111b(["config", "set", "memoryDir", ".ai/share-memory"], PROJ111B);
  ok("config set after the move auto-reindexes the project scope",
    /reindexed project scope: \+\d+ ~\d+ -0 \(scanned 1\)/.test(r.out), r.out.slice(0, 300));
  r = cli111b(["sync-status"], PROJ111B);
  ok("case B sync-status shows the moved memory", /repo \.ai\/share-memory: 1 \(1 proposed\)/.test(r.out), r.out.slice(0, 300));

  // (b) MCP retract/delete notes name the configured dir.
  const a3 = addMem111(["d103 mcp note fact", "--type", "fact"], PROJ111);
  cli111(["submit", a3], PROJ111);
  {
    const child = spawn("node", ["--experimental-strip-types", MCP_TS], {
      cwd: PROJ111, env: ENV111, stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let id = 0;
    const pending = new Map<number, (v: any) => void>();
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
        } catch { /* ignore */ }
      }
    });
    const req = (method: string, params: any) => new Promise<any>((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
      setTimeout(() => { if (pending.has(i)) { pending.delete(i); resolve({ __timeout: true }); } }, 30000);
    });
    const call = async (tool: string, args: any) => {
      const resp = await req("tools/call", { name: tool, arguments: args });
      const text = (resp.result?.content || []).map((c: any) => c.text || "").join("\n");
      return { resp, text };
    };
    await req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    await req("notifications/initialized", {});
    let m = await call("memory_forget", { id: a3, soft: true });
    ok("MCP retract note names the configured memoryDir",
      /\(\.ai\/share-memory\/\)/.test(m.text) && !/\.ai\/open-memex/.test(m.text), m.text.slice(0, 200));
    m = await call("memory_forget", { id: a3, soft: false });
    ok("MCP delete note names the configured memoryDir",
      /\(\.ai\/share-memory\/\)/.test(m.text) && !/\.ai\/open-memex/.test(m.text), m.text.slice(0, 200));
    child.kill();
  }

  // (c) unsubmit happy path: committed repo copy → committed-copy note.
  r = cli111(["unsubmit", a1], PROJ111);
  ok("unsubmit of a committed memory succeeds with the committed note",
    r.code === 0 && new RegExp(`unsubmitted ${a1} →`).test(r.out) && /\[proposed\]/.test(r.out) && /the team still has the committed copy/.test(r.out),
    (r.out + r.err).slice(0, 300));
  const pkey111 = scopeKeyOf();
  const outbox111 = path.join(DATA111, "memories", pkey111);
  ok("unsubmit moved the file back to the outbox",
    fs.existsSync(path.join(outbox111, `${a1}.md`)) && !fs.existsSync(path.join(SHARE111, `${a1}.md`)),
    `${outbox111}/${a1}.md`);
  const a1Text = fs.readFileSync(path.join(outbox111, `${a1}.md`), "utf8");
  ok("unsubmit leaves review_state proposed", /review_state: proposed/.test(a1Text), a1Text.slice(0, 200));
  r = cli111(["sync-status"], PROJ111);
  ok("sync-status after unsubmit: outbox 1, repo 1",
    /outbox \(appdata, pending sync\): 1/.test(r.out) && /repo \.ai\/share-memory: 1 \(1 proposed\)/.test(r.out),
    r.out.slice(0, 400));
  r = cli111(["audit"], PROJ111);
  ok("audit shows no broken chain after unsubmit", /broken supersede chains: 0/.test(r.out), r.out.slice(0, 300));

  // (c) refusals: unknown id, already in outbox.
  r = cli111(["unsubmit", "01ZZZZZZZZZZZZZZZZZZZZZZZZ"], PROJ111);
  ok("unsubmit of an unknown id refuses", r.code !== 0 && /no memory with id/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
  r = cli111(["unsubmit", a1], PROJ111);
  ok("unsubmit of an outbox memory refuses", r.code !== 0 && /already in the outbox/.test(r.out + r.err), (r.out + r.err).slice(0, 200));

  // (c) refusal: repo file missing from disk (deleted, no sync in between).
  fs.rmSync(path.join(SHARE111, `${a2}.md`));
  r = cli111(["unsubmit", a2], PROJ111);
  ok("unsubmit with a missing repo file refuses and names reindex",
    r.code !== 0 && /has no file in the repo dir/.test(r.out + r.err) && /open-memex reindex/.test(r.out + r.err),
    (r.out + r.err).slice(0, 300));
  git111(["checkout", "--", `.ai/share-memory/${a2}.md`], PROJ111);
  r = cli111(["reindex"], PROJ111);
  ok("setup: git checkout restores the repo file", r.code === 0 && fs.existsSync(path.join(SHARE111, `${a2}.md`)), (r.out + r.err).slice(0, 200));

  // (c) refusal: a same-name file already sits in the outbox.
  fs.copyFileSync(path.join(SHARE111, `${a2}.md`), path.join(outbox111, `${a2}.md`));
  r = cli111(["unsubmit", a2], PROJ111);
  ok("unsubmit with an outbox collision refuses",
    r.code !== 0 && /the outbox already has .*\.md/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
  fs.rmSync(path.join(outbox111, `${a2}.md`));
  r = cli111(["unsubmit", a2], PROJ111);
  ok("unsubmit of the second memory succeeds with the committed note",
    r.code === 0 && /the team still has the committed copy/.test(r.out), (r.out + r.err).slice(0, 200));

  // (c) untracked repo copy → plain success, no committed note.
  const a4 = addMem111(["d103 untracked fact", "--type", "fact"], PROJ111);
  fs.renameSync(path.join(outbox111, `${a4}.md`), path.join(SHARE111, `${a4}.md`));
  cli111(["reindex"], PROJ111);
  r = cli111(["unsubmit", a4], PROJ111);
  ok("unsubmit of an untracked repo copy is plain success, no note",
    r.code === 0 && new RegExp(`unsubmitted ${a4} →`).test(r.out) && !/committed copy/.test(r.out),
    (r.out + r.err).slice(0, 300));

  // (c) supersede chain survives unsubmit: supersede a submitted memory,
  // unsubmit the replacement, audit still shows 0 broken chains.
  const c1 = addMem111(["d103 chain fact v1", "--type", "fact"], PROJ111);
  cli111(["submit", c1], PROJ111);
  r = cli111(["supersede", c1, "d103 chain fact v2"], PROJ111);
  const c2 = grabArrowId(r.out);
  ok("setup: supersede of a submitted memory returns a new id", !!c2 && c2 !== c1, r.out.slice(0, 200));
  r = cli111(["unsubmit", c2], PROJ111);
  ok("unsubmit of the supersede replacement succeeds", r.code === 0 && new RegExp(`unsubmitted ${c2} →`).test(r.out), (r.out + r.err).slice(0, 200));
  r = cli111(["audit"], PROJ111);
  ok("audit shows no broken chain after unsubmitting the replacement", /broken supersede chains: 0/.test(r.out), r.out.slice(0, 300));

  // (c) CLI retract note names the configured dir.
  const a5 = addMem111(["d103 retract note fact", "--type", "fact"], PROJ111);
  cli111(["submit", a5], PROJ111);
  r = cli111(["forget", a5, "--soft"], PROJ111);
  ok("CLI retract note names the configured memoryDir",
    /\(\.ai\/share-memory\/\)/.test(r.out) && !/\.ai\/open-memex/.test(r.out), (r.out + r.err).slice(0, 200));

  // (c) help/usage.
  r = cli111(["unsubmit", "--help"], PROJ111);
  ok("unsubmit --help shows usage", /Move one submitted memory back from the repo/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
  r = cli111(["unsubmit"], PROJ111);
  ok("bare unsubmit fails with usage", r.code !== 0 && /open-memex unsubmit <id>/.test(r.out + r.err), (r.out + r.err).slice(0, 200));
}

// ---------- 14. D105: auto-capture pool core (slice 1) ----------
console.log("== D105: auto-capture pool core (slice 1) ==");
{
  const poolProj = mkproj("poolproj");
  const poolScope = "project__pooltest__0123456789ab";
  // Store-level checks run in a child process importing src/ directly
  // (the checkpoint is not wired to any host event in slice 1, and
  // there is no CLI verb for staging yet — slice 2/3 add those).
  const child = path.join(T, "pool-child.mjs");
  fs.writeFileSync(child, `
import { stageTurnCheckpoint } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "checkpoint.ts")).href)};
import { listPending, getCandidate, markAccepted, markDeclined, markMerged, undoToPending, poolDistribution, capturePoolDbPath, closePoolDb } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "pool.ts")).href)};
const out = {};
out.baseline = poolDistribution();
const turn = {
  userText: "We decided the pooltestzebra rollout goes through the batch review first.",
  toolCalls: [{ id: "tc1", name: "bash", args: { command: "git commit -m 'feat: pool'" }, success: true }],
  gitDiffStat: " src/cli.ts | 4 ++--\\n 1 file changed, 2 insertions(+), 2 deletions(-)",
};
out.first = stageTurnCheckpoint({ sessionId: "s-pool-1", scope: ${JSON.stringify(poolScope)}, turnNo: 1, turn, redactPatterns: [] });
out.second = stageTurnCheckpoint({ sessionId: "s-pool-1", scope: ${JSON.stringify(poolScope)}, turnNo: 1, turn, redactPatterns: [] });
out.pending = listPending({ scope: ${JSON.stringify(poolScope)} }).map((c) => ({
  id: c.id, source: c.source, triageClass: c.triageClass, proposedRoute: c.proposedRoute,
  evidence: c.evidence, status: c.status, text: c.text,
}));
const [a, b, c] = out.pending;
out.transitions = {
  decline: markDeclined(a.id),
  declineAgain: markDeclined(a.id),
  accept: markAccepted(b.id),
  merge: markMerged(c.id, "01TARGETMEMORYID0000000000"),
  mergedInto: getCandidate(c.id)?.mergedInto,
  undoDeclined: undoToPending(a.id),
  undoAccepted: undoToPending(b.id),
  undoMerged: undoToPending(c.id),
  undoPending: undoToPending(a.id),
  afterUndo: [a, b, c].map((x) => { const g = getCandidate(x.id); return g.status + ":" + String(g.mergedInto); }),
};
// Redaction at staging: a secret in a decision sentence is masked
// before it ever lands in the pool.
out.redacted = stageTurnCheckpoint({
  sessionId: "s-pool-1", scope: ${JSON.stringify(poolScope)}, turnNo: 2,
  turn: { userText: "We decided the staging key sk-1234567890abcdefghij1234567890 stays in the vault." },
  redactPatterns: [],
});
out.redactedText = listPending({ scope: ${JSON.stringify(poolScope)} })
  .map((x) => x.text).find((t) => t.includes("staging key")) ?? "";
out.dist = poolDistribution();
out.poolPath = capturePoolDbPath();
closePoolDb();
console.log(JSON.stringify(out));
`, "utf8");
  const childEnv = { ...TESTENV };
  delete childEnv.OPEN_MEMEX_HOME;
  const childOut = execFileSync("node", ["--experimental-strip-types", child], {
    cwd: poolProj, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const P = JSON.parse(childOut.trim().split("\n").pop() as string);

  ok("pool checkpoint stages decision + tool-call + diff candidates",
    P.first.stagedIds.length === 3 &&
      P.first.stagedByClass[1] === 1 && P.first.stagedByClass[3] === 2,
    JSON.stringify(P.first));
  ok("re-staging the same turn is idempotent (exact-duplicate skip)",
    P.second.stagedIds.length === 0 && P.second.skippedDuplicates === 3,
    JSON.stringify(P.second));
  ok("pending rows carry source/class/route/evidence",
    P.pending.some((c: any) => c.source === "decision-sentence" && c.triageClass === 1 && c.proposedRoute === "agents-md" && c.evidence.kind === "turn") &&
      P.pending.some((c: any) => c.source === "tool-call" && c.evidence.ref === "tc1") &&
      P.pending.some((c: any) => c.source === "git-diff" && c.triageClass === 3),
    JSON.stringify(P.pending));
  ok("status transitions apply once, re-apply is a no-op",
    P.transitions.decline === true && P.transitions.declineAgain === false &&
      P.transitions.accept === true && P.transitions.merge === true &&
      P.transitions.mergedInto === "01TARGETMEMORYID0000000000",
    JSON.stringify(P.transitions));
  ok("undo flips decided rows back to pending and clears merged_into",
    P.transitions.undoDeclined && P.transitions.undoAccepted && P.transitions.undoMerged &&
      P.transitions.undoPending === false &&
      P.transitions.afterUndo.every((s: string) => s === "pending:null"),
    JSON.stringify(P.transitions));
  ok("candidate text is redacted before staging",
    P.redacted.stagedIds.length === 1 &&
      !P.redactedText.includes("sk-1234567890abcdefghij1234567890") &&
      P.redactedText.includes("sk-1"),
    P.redactedText);
  const scopeCount = (d: any) =>
    (d.pendingByScope.find((s: any) => s.scope === poolScope)?.pending ?? 0) as number;
  ok("distribution counts pending per scope (delta over baseline)",
    scopeCount(P.dist) - scopeCount(P.baseline) === 4,
    JSON.stringify(P.dist.pendingByScope));
  ok("pool database lives at the data root, outside memories/",
    P.poolPath === path.join(TESTENV.MY_O_MEMORY_HOME as string, "capture-pool.db") &&
      fs.existsSync(P.poolPath),
    P.poolPath);

  // Candidates are not memories: invisible to search.
  r = cli(["search", "pooltestzebra"], poolProj);
  ok("staged candidate is not searchable",
    !r.out.includes("pooltestzebra rollout"), r.out.slice(0, 300));

  // sync-status pool block (§9 observation surface).
  r = cli(["sync-status"], poolProj);
  ok("sync-status shows the pool block with scope counts",
    /Auto-capture pool \(D105\/D107 — staged, NOT saved/.test(r.out) &&
      new RegExp(`${poolScope}: 4`).test(r.out) &&
      /last checkpoint:/.test(r.out) &&
      /oldest pending:/.test(r.out),
    r.out.slice(-600));

  // Pool survives an index rebuild: delete index.db, reindex from
  // Markdown, pool rows are untouched (separate database, D77 pattern).
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(path.join(TESTENV.MY_O_MEMORY_HOME as string, `index.db${suffix}`), { force: true });
  }
  r = cli(["reindex"], poolProj);
  ok("reindex after index deletion succeeds", r.code === 0, (r.err || r.out).slice(0, 200));
  r = cli(["sync-status"], poolProj);
  ok("pool pending rows survive the index rebuild",
    new RegExp(`${poolScope}: 4`).test(r.out), r.out.slice(-600));
}

// ---------- 15. D106: auto-capture trigger wiring (slice 2) ----------
console.log("== D106 auto-capture trigger wiring (slice 2) ==");
{
  const wireProj = mkproj("wireproj");
  // End-to-end through the accumulator + checkpoint path the adapters
  // call, in a child process importing src/ directly (no live host).
  const child = path.join(T, "wire-child.mjs");
  fs.writeFileSync(child, `
import { CaptureTracker } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "turn-accumulator.ts")).href)};
import { bootstrapPlugin, checkpointCompletedTurn, surfacePendingLedgerOnce } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "plugin-core.ts")).href)};
import { listPending, poolDistribution, closePoolDb } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "pool.ts")).href)};
import { collectPendingLedger } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "pending-ledger.ts")).href)};
const out = {};
const state = bootstrapPlugin(process.cwd());
out.scope = state.scope.key;
out.baseline = poolDistribution().pendingTotal;
const tracker = new CaptureTracker();
const feed = (type, data) => tracker.feedV2Event({ type, data: { sessionID: "ses-wire", ...data } });
feed("session.inbox.enqueued", { item: { type: "user", payload: { text: "We decided the wirezebra rollout ships behind a flag." } } });
feed("session.tool.input.started", { id: "wc1", name: "bash" });
feed("session.tool.called", { id: "wc1", input: { command: "git commit -m 'feat: wire'" } });
feed("session.tool.success", { id: "wc1" });
feed("session.text.ended", { text: "Committed. From now on flags gate every rollout." });
checkpointCompletedTurn(state, feed("session.execution.succeeded", {}));
out.afterOn = poolDistribution().pendingTotal;
out.pending = listPending({ scope: state.scope.key }).map((c) => ({ source: c.source, text: c.text }));
out.ledger = collectPendingLedger();
const pushed = [];
out.ledgerPushed = surfacePendingLedgerOnce("ses-wire", state, (b) => pushed.push(b));
out.ledgerBlock = pushed[0] ?? "";
out.ledgerSecondPush = surfacePendingLedgerOnce("ses-wire", state, (b) => pushed.push(b));
// Opt-out: same path, autoCapture off — no staging, no ledger line.
state.cfg.autoCapture = false;
const tracker2 = new CaptureTracker();
tracker2.feedV2Event({ type: "session.inbox.enqueued", data: { sessionID: "ses-off", item: { type: "user", payload: { text: "We decided the offzebra rollout is cancelled." } } } });
checkpointCompletedTurn(state, tracker2.feedV2Event({ type: "session.execution.succeeded", data: { sessionID: "ses-off" } }));
out.afterOff = poolDistribution().pendingTotal;
out.ledgerOffPushed = surfacePendingLedgerOnce("ses-off", state, (b) => pushed.push(b));
closePoolDb();
console.log(JSON.stringify(out));
`, "utf8");
  const childEnv = { ...TESTENV };
  delete childEnv.OPEN_MEMEX_HOME;
  const childOut = execFileSync("node", ["--experimental-strip-types", child], {
    cwd: wireProj, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const W = JSON.parse(childOut.trim().split("\n").pop() as string);

  ok("v2 event sequence stages candidates through accumulator + checkpoint",
    W.afterOn > W.baseline &&
      W.pending.some((c: any) => c.source === "decision-sentence" && c.text.includes("wirezebra")) &&
      W.pending.some((c: any) => c.source === "tool-call"),
    JSON.stringify(W.pending));
  ok("pending ledger announces staged candidates, count-only",
    typeof W.ledger === "string" &&
      /capture candidates? to review/.test(W.ledger) &&
      !W.ledger.includes("wirezebra"),
    W.ledger ?? "null");
  ok("ledger surfaces once per session in the wake pass",
    W.ledgerPushed === true && W.ledgerBlock.includes("[OPEN-MEMEX PENDING]") &&
      W.ledgerSecondPush === false,
    W.ledgerBlock.slice(0, 200));
  ok("autoCapture off: no staging, no ledger line",
    W.afterOff === W.afterOn && W.ledgerOffPushed === false,
    `${W.baseline} -> ${W.afterOn} -> ${W.afterOff}`);
  // Staged through the wiring path, still not a memory (A5).
  r = cli(["search", "wirezebra"], wireProj);
  ok("wiring-staged candidate is not searchable",
    !r.out.includes("wirezebra rollout"), r.out.slice(0, 300));
}


// ---------- 16. D107: capture review + organizer-lite (slice 3) ----------
console.log("== D107: capture review + organizer-lite (slice 3) ==");
{
  const reviewProj = mkproj("reviewproj");
  // An already-saved memory the pool must merge into (exact hash),
  // plus a near-duplicate target for the similar annotation.
  r = cli(["add", "The reviewzebra deploy window is Thursday only, never Friday."], reviewProj);
  ok("seed memory saved for exact-hash merge", r.code === 0, (r.err || r.out).slice(0, 200));

  const child = path.join(T, "review-child.mjs");
  fs.writeFileSync(child, `
import { bootstrapPlugin } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "plugin-core.ts")).href)};
import { stageCandidates, closePoolDb } from ${JSON.stringify(pathToFileURL(path.join(REPO, "src", "capture", "pool.ts")).href)};
const state = bootstrapPlugin(process.cwd());
const scope = state.scope.key;
const mk = (sessionId, turnNo, source, text, triageClass, proposedRoute) => ({
  sessionId, scope, turnNo, source, text,
  evidence: { kind: "turn", ref: String(turnNo) }, proposedRoute, triageClass,
});
const staged = stageCandidates([
  mk("s-rev-1", 1, "decision-sentence", "We decided the reviewzebra rollout goes through batch review.", 1, "agents-md"),
  mk("s-rev-2", 1, "decision-sentence", "We decided the reviewzebra rollout goes through batch review.", 1, "agents-md"),
  mk("s-rev-1", 2, "decision-sentence", "The reviewzebra deploy window is Thursday only, never Friday.", 1, "project"),
  mk("s-rev-1", 3, "decision-sentence", "The reviewzebra deploy window is Thursday only, never on Friday.", 3, "project"),
  mk("s-rev-1", 4, "tool-call", "Turn with 3 tool call(s), no decision recorded.", 2, "discard"),
  mk("s-rev-1", 5, "tool-call", "Turn with 5 tool call(s), no decision recorded.", 2, "discard"),
]);
console.log(JSON.stringify({ scope, stagedIds: staged.stagedIds }));
closePoolDb();
`, "utf8");
  const childEnv = { ...TESTENV };
  delete childEnv.OPEN_MEMEX_HOME;
  const childOut = execFileSync("node", ["--experimental-strip-types", child], {
    cwd: reviewProj, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const R = JSON.parse(childOut.trim().split("\n").pop() as string);
  ok("six review candidates staged", R.stagedIds.length === 6, JSON.stringify(R));

  // Listing runs organizer-lite: exact-text fold + exact-hash merge;
  // the near-duplicate stays pending with a similar annotation.
  r = cli(["capture-review", "--scope", R.scope], reviewProj);
  ok("review listing folds exact text and merges exact hash",
    /organizer-lite: folded 1 exact-text duplicate/.test(r.out) &&
      /merged 1 into already-saved memories/.test(r.out),
    r.out.slice(0, 600));
  ok("near-duplicate shown as similar, not auto-merged",
    /similar to \S+ \(0\.\d+\)/.test(r.out) && /never on Friday/.test(r.out),
    r.out.slice(0, 800));
  r = cli(["capture-review", "organize"], reviewProj);
  ok("organizer-lite is idempotent",
    /folded 0 exact-text duplicate/.test(r.out) && /merged 0 into/.test(r.out), r.out);

  // Bulk decline class 2: dry-run first, then real.
  r = cli(["capture-review", "decline", "--all", "--class", "2", "--scope", R.scope, "--dry-run"], reviewProj);
  ok("bulk decline dry-run touches nothing",
    /dry-run: decline would touch 2/.test(r.out), r.out);
  r = cli(["capture-review", "decline", "--all", "--class", "2", "--scope", R.scope], reviewProj);
  ok("bulk decline class 2 declines both audit rows",
    /decline: 2 candidate\(s\) — declined 2/.test(r.out), r.out);

  // Accept the surviving decision candidate by id prefix; it becomes
  // a searchable memory. Undo removes it and re-pends the candidate.
  const decisionId = R.stagedIds[0] as string;
  r = cli(["capture-review", "accept", decisionId.slice(0, 14)], reviewProj);
  ok("accept by prefix saves a memory",
    r.out.includes(`accepted ${decisionId} -> memory`), r.out);
  r = cli(["search", "reviewzebra rollout"], reviewProj);
  ok("accepted candidate is searchable", /reviewzebra\] \[rollout/.test(r.out), r.out.slice(0, 300));
  r = cli(["capture-review", "undo", decisionId.slice(0, 14)], reviewProj);
  ok("undo accept re-pends the candidate", /pending again/.test(r.out), r.out);
  r = cli(["search", "reviewzebra rollout"], reviewProj);
  ok("undo accept removes the saved memory",
    !/reviewzebra\] \[rollout\] goes/.test(r.out), r.out.slice(0, 300));

  // Bulk accept the rest of the scope (decision + near-duplicate).
  r = cli(["capture-review", "accept", "--all", "--scope", R.scope], reviewProj);
  ok("bulk accept saves the remaining pending candidates",
    /accept: 2 candidate\(s\) — saved 2/.test(r.out), r.out);
  r = cli(["capture-review", "--scope", R.scope], reviewProj);
  ok("pool drained for the scope after bulk accept",
    /No pending capture candidates/.test(r.out), r.out);
}

console.log("\n================ SUMMARY ================");
console.log(`pass: ${pass}, fail: ${fail}`);
if (failures.length) { console.log("failed tests:"); for (const f of failures) console.log("  - " + f); }
process.exit(fail ? 1 : 0);
