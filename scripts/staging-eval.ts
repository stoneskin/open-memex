/**
 * Staging eval (D101, zones §10): offline recall@5 of the working-set
 * staging on a synthetic fixture.
 *
 * Usage: node --experimental-strip-types scripts/staging-eval.ts
 *
 * Seeds a scratch OPEN_MEMEX_HOME with the fixture memories (one project
 * scope, so the measured staging is the project working set), runs each
 * fixture query through stageWorkingSet(), and reports recall@5 plus a
 * per-query miss table. Also checks the §10 staging invariants on the
 * same store: Hot residents never stage, Cold never stages directly,
 * and a Cold memory marked useful returns to Warm.
 *
 * The fixture (scripts/staging-eval/fixture.ts) was written BEFORE the
 * first run. Do not tune the fixture to the results — a miss is a
 * finding, not a bug in the fixture.
 *
 * The measurement is written to the REAL data root's staging-eval.json
 * (best-effort) so `sync-status` can report the last measured recall@5.
 * The flip bar is recall@5 ≥ 0.7 (§10) — v1 only measures and reports
 * it; it does not flip injection. Exits non-zero when the bar is missed
 * or an invariant fails, so the gap is visible, not silent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The real data root — captured BEFORE the scratch override below, so
// the measurement lands where sync-status reads it. Read it through the
// NON-CACHING accessor: paths() caches on first call, and the first
// paths() call must see the scratch home, not the real one (a
// paths().root call here used to poison the cache and leak all three
// eval runs into the real store — fixture memories + cumulative D77
// counters; cleaned 2026-12-08).
import { dataRootPath, paths } from "../src/paths.ts";
const REAL_ROOT = dataRootPath();

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "staging-eval-"));
const PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "staging-eval-proj-"));
process.env.OPEN_MEMEX_HOME = HOME;
// Fail fast if the harness is not hermetic: every paths() call after
// this line must resolve inside the scratch home.
if (paths().root !== path.resolve(HOME)) {
  throw new Error(`staging-eval is not hermetic: paths().root=${paths().root} != ${HOME}`);
}
// The project scope's in-repo scan follows the cwd: run from a scratch
// dir with no repo, so no real in-repo memories leak into the fixture.
process.chdir(PROJECT_DIR);

import { MEMORIES, QUERIES } from "./staging-eval/fixture.ts";
import { serialize, normalizeFrontmatter } from "../src/store/markdown.ts";
import { syncScope } from "../src/store/sync.ts";
import { recordRetrieved, recordUseful } from "../src/store/usage.ts";
import { memoriesDirPath } from "../src/paths.ts";
import {
  loadZoneInputs,
  stageWorkingSet,
  writeStagingEval,
} from "../src/zones/store.ts";
import { computeZone, ZONE_PARAMS } from "../src/zones/policy.ts";

const SCOPE = "project__stagingeval__0123456789ab";
const K = 5;
const FLIP_BAR = 0.7;

let fails = 0;
function check(label: string, cond: boolean, detail = ""): void {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
}

// --- seed ---
const dir = memoriesDirPath(SCOPE);
fs.mkdirSync(dir, { recursive: true });
for (const m of MEMORIES) {
  const fm = normalizeFrontmatter({
    id: m.id,
    scope: "project",
    scope_key: SCOPE,
    type: m.type,
    tags: m.tags,
    source: "staging-eval fixture",
    ...(m.createdAt ? { created_at: m.createdAt } : {}),
    ...(m.updatedAt ? { updated_at: m.updatedAt } : {}),
    ...(m.pinned ? { pinned: true } : {}),
  });
  fs.writeFileSync(path.join(dir, `${m.id}.md`), serialize(fm, m.body), "utf8");
}
const stats = syncScope(SCOPE);
for (const m of MEMORIES) {
  if (!m.usage) continue;
  for (let i = 0; i < m.usage.retrieved; i++) recordRetrieved([m.id]);
  for (let i = 0; i < (m.usage.usefulSelf ?? 0); i++) recordUseful(m.id, "self", "tool");
  for (let i = 0; i < (m.usage.usefulTeam ?? 0); i++) recordUseful(m.id, "team", "tool");
}
console.log(`seeded ${MEMORIES.length} memories (indexed: ${stats.added})\n`);

// --- zone sanity on the seeded store ---
const rows = loadZoneInputs([SCOPE]);
const results = new Map(rows.map((r) => [r.id, computeZone(r, ZONE_PARAMS)]));
const zoneOf = (id: string) => results.get(id)?.zone;
check("Hot resident by useful (mem-s02)", zoneOf("mem-s02") === "hot", `zone=${zoneOf("mem-s02")}`);
check("pinned memory is Hot (mem-s12)", zoneOf("mem-s12") === "hot", `zone=${zoneOf("mem-s12")}`);
check("Hot by reuse_rate (mem-s18)", zoneOf("mem-s18") === "hot", `zone=${zoneOf("mem-s18")}`);
check("old never-useful memory is Cold (mem-s13)", zoneOf("mem-s13") === "cold", `zone=${zoneOf("mem-s13")}`);
check("zombie stays Warm (mem-s07)", zoneOf("mem-s07") === "warm", `zone=${zoneOf("mem-s07")}`);

// --- run ---
let hits = 0;
let coldSkippedTotal = 0;
const misses: string[] = [];
for (const q of QUERIES) {
  const { staged, coldMatchesSkipped } = stageWorkingSet(SCOPE, rows, results, { query: q.query });
  coldSkippedTotal += coldMatchesSkipped;
  const top5 = staged.slice(0, K).map((s) => s.id);
  const found = q.gold.some((g) => top5.includes(g));
  if (found) hits++;
  else misses.push(`  MISS  query="${q.query}" gold=${q.gold.join(",")} staged=[${top5.join(",")}] [${q.note}]`);
  // Invariants per query: no Hot resident and no Cold memory in the staged set.
  for (const s of staged) {
    const z = zoneOf(s.id);
    if (z !== "warm") {
      check(`staged set holds only Warm (query "${q.query}", ${s.id} is ${z})`, false);
    }
  }
}
const recallAt5 = hits / QUERIES.length;

console.log(`\n==== staging-eval: working-set recall@5 ====`);
console.log(`corpus : ${MEMORIES.length} memories (project scope)`);
console.log(`queries: ${QUERIES.length}`);
console.log(`recall@5 ${recallAt5.toFixed(3)} (${hits}/${QUERIES.length}) — flip bar ≥ ${FLIP_BAR.toFixed(3)} (v1 measures only, no flip)`);
console.log(`Cold matches skipped across queries: ${coldSkippedTotal}`);
if (misses.length > 0) {
  console.log(`\nmisses (${misses.length}):`);
  for (const m of misses) console.log(m);
}

check("recall@5 meets the flip bar (≥ 0.700)", recallAt5 >= FLIP_BAR, `recall@5=${recallAt5.toFixed(3)}`);
check("at least one Cold match was skipped (Cold never stages)", coldSkippedTotal >= 1, `skipped=${coldSkippedTotal}`);

// --- Cold → Warm on a useful mark (§10 re-promotion) ---
recordUseful("mem-s13", "self", "tool");
const after = loadZoneInputs([SCOPE]).find((r) => r.id === "mem-s13")!;
check(
  "Cold memory marked useful returns to Warm (mem-s13)",
  computeZone(after, ZONE_PARAMS).zone === "warm",
  `zone=${computeZone(after, ZONE_PARAMS).zone}`,
);

// --- record the measurement where sync-status reads it ---
writeStagingEval(
  {
    recallAt5,
    queries: QUERIES.length,
    measuredAt: new Date().toISOString(),
    flipBar: FLIP_BAR,
  },
  REAL_ROOT,
);
console.log(`\nmeasurement written to ${path.join(REAL_ROOT, "staging-eval.json")}`);

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
