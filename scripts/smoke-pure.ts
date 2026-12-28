// Quick smoke test — runs the pure-logic modules (no bun:sqlite dependency).
// Usage:  node --experimental-strip-types scripts\smoke-pure.ts
import { parse, serialize, ulid, normalizeFrontmatter, msToRfc3339, timeToMs, parseRawFrontmatter, normalizeAliases, type Frontmatter } from "../src/store/markdown.ts";
import { planConversion, isV2File, migrateV2 } from "../src/store/v2migrate.ts";
import { redact, findSecret } from "../src/redact.ts";
import { detectKeywords, scanKeywords } from "../src/capture/keywords.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { resolveProjectScope, resolveCwdScope, pickScopeRoot, PERSONAL_SCOPE } from "../src/scope.ts";
import { cjkIndexText, cjkQueryExpr, hasCjk } from "../src/retrieve/cjk.ts";
import { toFtsQuery } from "../src/retrieve/query.ts";
import { expansionVariantsForDoc, MAX_AUTO_VARIANTS } from "../src/retrieve/synonyms.ts";
import { BM25_WEIGHTS, DEFAULT_EXPANSIONS_WEIGHT } from "../src/retrieve/weights.ts";
import {
  applyFeedbackRanking,
  FEEDBACK_MIN_RETRIEVED,
  DEFAULT_FEEDBACK_BAND_RATIO,
} from "../src/retrieve/feedback.ts";
import { formatReuseReport } from "../src/reuse-report.ts";
import { formatCaptureDigest } from "../src/capture/digest.ts";
import { suggestThresholds, formatThresholdSuggestions } from "../src/curate-thresholds.ts";
import { selectZombieReviewQueue, formatZombieReviewQueue } from "../src/zombie-review.ts";
import { memexCaptureCommandTarget } from "../src/init.ts";
import {
  planAliasExpansions,
  rewriteQueryOnce,
  mergeRounds,
  type AliasEntry,
} from "../src/retrieve/alias-memory.ts";
import { contentHash, similarity, NEAR_DUP_THRESHOLD } from "../src/store/lifecycle.ts";
import {
  MIN_NODE_VERSION,
  nativeDriverFloorMessage,
  nodeSupportsNativeDriver,
  parseNodeVersion,
} from "../src/runtime-floor.ts";
import {
  TURN_ECHO_THRESHOLD,
  TURN_ECHO_WINDOW_MS,
  isTurnEcho,
  freshCaptures,
  formatHandoffBlock,
  formatCaptureDropBlock,
} from "../src/capture/handoff.ts";
import { LENGTH_NUDGE_CHARS, lengthNudge } from "../src/capture/length.ts";
import { userMcpConfigPath, mergeServerEntry, detectInstalledClients, mergePluginEntry, mergeV2PluginEntry, removeV2PluginEntry, opencodeGlobalConfigPath, printManualEntryHint, parseJsonConfig, removeServerEntry, removePluginEntry, removeInstructionsSection, LEGACY_PACKAGE_NAME, shouldInstallSkill, copilotHome, copilotMcpConfigPath, copilotInstructionsPath, normalizeClient, skillTargetDir, resolveCopilotMcpCommand } from "../src/init.ts";
import { z } from "zod";
import { memoryAddArgs } from "../src/tools/ops.ts";
import { dataRootPath, homeOverride } from "../src/paths.ts";
import { configFilePath, loadConfig, stripJsonComments, SETTABLE_KEYS } from "../src/config.ts";
import { extractEdges, sharedTagConfidence } from "../src/graph/extract.ts";
import {
  checkAdmissibility,
  looksLikeEdgeVerdict,
  type SemanticVerdict,
} from "../src/graph/admissibility.ts";
import { renderOutline } from "../src/graph/outline.ts";
import { graphNeighbours, shortestPath } from "../src/graph/queries.ts";
import { lintGraph } from "../src/graph/lint.ts";
import { formatCurationAction, normalizeTitle, planCuration, splitCandidate, inferType, inferTags, formatBatchSummary } from "../src/curate.ts";
import { rerankCrossLingual, DEFAULT_RERANK_MIN_COSINE } from "../src/retrieve/rerank.ts";
import { selectProfileItems } from "../src/retrieve/profile-select.ts";
import {
  computeZone,
  applyHotBudget,
  usefulIntervalHistogram,
  buildReviewQueue,
  consolidationCandidates,
  ZONE_PARAMS,
  reuseRateFor,
  estimateTokens,
  type ZoneInput,
} from "../src/zones/policy.ts";
import { formatZoneReport, type ZoneReportData } from "../src/zones/report.ts";
import { findSemanticCandidates, candidatePairKey, CANDIDATE_CAP_DEFAULT } from "../src/graph/candidates.ts";
import type { GraphNode, GraphEdge } from "../src/graph/extract.ts";
import { extractCandidates, CAPTURE_PARAMS } from "../src/capture/rules.ts";
import { formatPoolReport, pendingAgeLabel, EMPTY_POOL_DISTRIBUTION } from "../src/capture/pool-report.ts";
import { CaptureTracker } from "../src/capture/turn-accumulator.ts";
import { formatPendingLedger, scopeLabel } from "../src/capture/pending-ledger.ts";

console.log("== jsonc parsing + config invariants (P0) ==");
{
  // The pre-fix regex stripper ate "src/**/secrets" as a block comment,
  // silently disabling the user's redact rule.
  const doc = JSON.parse(stripJsonComments(`{
    // a line comment with a "quote
    "redactPatterns": ["src/**/secrets", "a /* not a comment */ b"],
    /* a real block comment */
    "memoryDir": ".ai/open-memex",
  }`)) as { redactPatterns: string[] };
  ok("redact pattern with ** survives comment stripping",
    doc.redactPatterns[0] === "src/**/secrets" && doc.redactPatterns[1] === "a /* not a comment */ b",
    JSON.stringify(doc.redactPatterns));
}
{
  // loadConfig must enforce the memoryDir invariant on hand-edited files.
  const saved = process.env.OPEN_MEMEX_CONFIG;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "om-cfg-"));
  const file = path.join(dir, "c.jsonc");
  fs.writeFileSync(file, JSON.stringify({ memoryDir: "../../shared" }));
  const errs: unknown[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => errs.push(a);
  try {
    process.env.OPEN_MEMEX_CONFIG = file;
    ok("escaping memoryDir falls back to default", loadConfig().memoryDir === ".ai/open-memex");
  } finally {
    console.error = origErr;
    if (saved === undefined) delete process.env.OPEN_MEMEX_CONFIG;
    else process.env.OPEN_MEMEX_CONFIG = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let fails = 0;
function ok(name: string, cond: boolean, info?: unknown) {
  if (cond) console.log(`  ok  ${name}`);
  else {
    console.log(`  FAIL ${name}`, info ?? "");
    fails++;
  }
}

console.log("== ulid ==");
const a = ulid();
const b = ulid();
ok("length is 26", a.length === 26);
ok("two calls differ", a !== b);
// NOTE: same-ms monotonicity is NOT guaranteed — the 16-char suffix is
// random by design (timestamp prefix still gives rough ordering).
ok("time prefix is 10 chars", a.slice(0, 10).length === 10);

console.log("== markdown round-trip (v2) ==");
const fm: Frontmatter = {
  id: a,
  schema_version: 2,
  scope_key: "project__test__abcdef123456",
  scope: "project",
  visibility: "internal",
  project_name: "test",
  type: "fact",
  role: "knowledge",
  importance: "normal",
  status: "active",
  tags: ["hello", "world"],
  source: "test",
  created_at: msToRfc3339(1000),
  updated_at: msToRfc3339(2000),
  supersedes: null,
  superseded_by: null,
};
const body = "hello\n\nworld";
const raw = serialize(fm, body);
ok("has frontmatter fence", raw.startsWith("---\n"));
const parsed = parse(raw);
ok("parses", parsed !== null);
ok("id survives", parsed?.fm.id === a);
ok("tags survive", JSON.stringify(parsed?.fm.tags) === '["hello","world"]');
ok("body survives", parsed?.body.trim() === body);

console.log("== capture aliases (D61) ==");
ok("normalize trims/dedupes/caps at 4",
  JSON.stringify(normalizeAliases(["  Time Off ", "time off", "", "节假日", "vacation", "PTO", "leave"])) === '["Time Off","节假日","vacation","PTO"]');
ok("normalize of undefined is empty", JSON.stringify(normalizeAliases(undefined)) === "[]");
const fmA: Frontmatter = { ...fm, id: ulid(), aliases: ["time off", "节假日", "vacation days"] };
const parsedA = parse(serialize(fmA, "body text"));
ok("aliases survive round-trip",
  JSON.stringify(parsedA?.fm.aliases) === '["time off","节假日","vacation days"]');
ok("no aliases -> field omitted from file",
  !/^aliases:/m.test(serialize(fm, "x")));
ok("empty aliases array -> field omitted",
  !/^aliases:/m.test(serialize({ ...fm, aliases: [] }, "x")));
ok("parse caps hand-edited aliases at 4",
  (normalizeFrontmatter({ id: "x", aliases: ["1", "2", "3", "4", "5"] } as never).aliases ?? []).length === 4);

console.log("== canonical_ref (D37/D39) ==");
{
  const fmR: Frontmatter = { ...fm, id: ulid(), type: "reference", canonical_ref: "docs/design/pingpilot.md" };
  const parsedR = parse(serialize(fmR, "PingPilot design summary"));
  ok("canonical_ref survives round-trip",
    parsedR?.fm.canonical_ref === "docs/design/pingpilot.md" && parsedR?.fm.type === "reference");
  ok("no canonical_ref -> field omitted from file",
    !/^canonical_ref:/m.test(serialize(fm, "x")));
  ok("blank canonical_ref is dropped on parse",
    normalizeFrontmatter({ id: "x", canonical_ref: "   " } as never).canonical_ref === undefined);
}
{
  // D61 review: the tool schema must never reject a sloppy alias list —
  // normalization decides, not validation (bad aliases are noise).
  const shape = z.object(memoryAddArgs);
  const sloppy = shape.safeParse({ content: "x", aliases: ["a", "", "b", "c", "d", "e"] });
  ok("tool schema accepts >4 / blank aliases (normalize drops them)", sloppy.success);
}

console.log("== redact ==");
const r1 = redact("api key is <private>sk-supersecretkey</private> ok", DEFAULT_CONFIG.redactPatterns);
ok("private stripped", !r1.content.includes("sk-supersecretkey"));
ok("no secret after strip", !r1.hadSecret);

const r2 = redact("sk-1234567890abcdefghij1234", DEFAULT_CONFIG.redactPatterns);
ok("bare secret detected", r2.hadSecret === true);

const r3 = redact("ghp_" + "a".repeat(36), DEFAULT_CONFIG.redactPatterns);
ok("github PAT detected", r3.hadSecret === true);

console.log("== redact hardening ==");
import {
  BUILTIN_SECRET_PATTERNS,
  findBuiltinSecret,
  findHighEntropySecret,
  stripPrivate,
} from "../src/redact.ts";

// Every builtin pattern fires on a realistic sample, reported by id.
const builtinSamples: Array<[string, string]> = [
  ["openai-key", "key=sk-1234567890abcdefghij1234"],
  ["github-oauth-token", "tok=gho_12345678901234567890123456789012"],
  ["github-fine-grained-pat", "tok=github_pat_1234567890123456789012345678901234567890"],
  ["aws-access-key-id", "id=AKIA1234567890ABCDEF"],
  ["slack-token", "tok=xoxb-123456789012-abcdefghij"],
  ["google-api-key", "k=AIza12345678901234567890123456789012"],
  ["npm-token", "t=npm_12345678901234567890123456789012"],
  ["gitlab-pat", "t=glpat-12345678901234567890ab"],
  ["stripe-webhook-secret", "s=whsec_12345678901234567890"],
  ["private-key-block", "-----BEGIN RSA PRIVATE KEY-----\nQUJD\n-----END RSA PRIVATE KEY-----"],
  ["private-key-truncated", "-----BEGIN RSA PRIVATE KEY-----"],
  ["generic-secret-assignment", 'password = "hunter2hunter2hunter2"'],
];
for (const [id, sample] of builtinSamples) {
  const r = redact(`note: ${sample} end`, []);
  ok(`builtin ${id} detected`, r.hadSecret === true && r.matchedPattern === id, r.matchedPattern);
}
// All builtin regexes compile.
ok(
  "all builtins compile",
  BUILTIN_SECRET_PATTERNS.every((p) => {
    try {
      new RegExp(p.source, p.flags ?? "");
      return true;
    } catch {
      return false;
    }
  }),
);
// Non-secrets pass.
const benign = [
  "remember that the meeting is at 3pm tomorrow",
  "the api endpoint is https://api.example.com/v1/users/list",
  "commit = a3f5c81234abcd1234abcd1234abcd1234abcd12",
  "version = 1.2.3-alpha.4",
  "note = aaaaaaaaaaaaaaaaaaaaaaaa",
  "token: abc",
  // sk- inside ordinary words must not trip the openai-key pattern
  // (regression: these were refused as "openai-key" before the boundary guard).
  "the task-management-system-workflow-2024 document is here",
  "disk-encryption-key-management-system-v2 rollout notes",
  "risk-assessment-score-2024-10 update",
];
for (const b of benign) {
  const r = redact(b, []);
  ok(`benign passes: ${b.slice(0, 40)}`, r.hadSecret === false, r.matchedPattern);
}
// High-entropy heuristic.
const entropic = findHighEntropySecret('deploy_key = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW2xY4zA6bC8dE0"');
ok("high-entropy assignment caught", entropic === "high-entropy-secret:deploy_key", entropic);
ok("low-entropy passes", findHighEntropySecret('note = "aaaaaaaaaaaaaaaaaaaaaaaa"') === null);
ok("hex digest passes", findHighEntropySecret("commit = a3f5c81234abcd1234abcd1234abcd1234abcd12") === null);
// <private> handling.
ok(
  "unclosed private redacts to end",
  stripPrivate("hello <private>my secret") === "hello [REDACTED]",
);
ok(
  "closed private still stripped",
  stripPrivate("a <private>x</private> b") === "a [REDACTED] b",
);
const r4 = redact("token is <private>sk-1234567890abcdefghij1234</private> ok", []);
ok("wrapped secret does not trigger", r4.hadSecret === false);
// User patterns still work, reported verbatim.
const r5 = redact("foo CUSTOM123 bar", ["CUSTOM\\d+"]);
ok("user pattern detected", r5.hadSecret === true && r5.matchedPattern === "CUSTOM\\d+", r5.matchedPattern);

console.log("== redact masking (D14) ==");
// Secrets are masked in place (first 4 chars kept, rest → x), never refused.
const m1 = redact("deploy uses key=sk-1234567890abcdefghij1234 in prod", []);
ok("mask: detected", m1.hadSecret === true && m1.matchedPattern === "openai-key", m1.matchedPattern);
ok("mask: prefix kept", m1.content.includes("sk-1"), m1.content);
ok("mask: rest x'd", m1.content.includes("sk-1xxxxxxxxxxxxxxxxxxxxx"), m1.content);
ok("mask: full secret gone", !m1.content.includes("1234567890abcdefghij"));
ok("mask: surrounding text kept", m1.content.startsWith("deploy uses key=") && m1.content.includes(" in prod"));
// User patterns mask too.
ok("mask: user pattern", redact("foo CUSTOM123 bar", ["CUSTOM\\d+"]).content.includes("CUSTxxxxx"));
// High-entropy: value masked, name kept.
const r6 = redact('deploy_key = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW2xY4zA6bC8dE0"', []);
ok("mask: entropy value masked", r6.content.includes("aB3dxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"), r6.content);
ok("mask: entropy name kept", r6.content.includes("deploy_key ="));
// URLs are never masked, even when another secret is present in the same text.
const r7 = redact("see https://api.example.com/v1/users/list and key=sk-1234567890abcdefghij1234", []);
ok("mask: mixed url+secret detected", r7.hadSecret === true, r7.matchedPattern);
ok("mask: url intact", r7.content.includes("https://api.example.com/v1/users/list"), r7.content);
ok("mask: second secret also masked", !r7.content.includes("sk-1234567890"), r7.content);
// Bare high-entropy URL: the scheme colon must not turn the URL into a secret.
const r8 = redact("see https://aB3dEfGhIjKlMnOpQrStUvWx0123456789abcdef for details", []);
ok("mask: bare url untouched", r8.hadSecret === false && r8.content.includes("https://aB3dEfGhIjKlMnOpQrStUvWx0123456789abcdef"), r8.content);
// Private key: the WHOLE block is masked, body must not survive in readable form.
const pemBody = "MIIEpAIBAAKCAQEA7bXprGBcW2l5K3R8vN0mQw0F3xY2vBn5T6uI7oP8a9S0dF1gH";
const r9 = redact(`note: server key\n-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----\nafter`, []);
ok("mask: pem detected", r9.hadSecret === true && r9.matchedPattern === "private-key-block", r9.matchedPattern);
ok("mask: pem body gone", !r9.content.includes(pemBody), r9.content);
ok("mask: pem surrounding kept", r9.content.includes("note: server key") && r9.content.includes("after"));
// Truncated key (no END marker): masked to end of text.
const r10 = redact(`note\n-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\ntrailing prose`, []);
ok("mask: truncated pem detected", r10.hadSecret === true, r10.matchedPattern);
ok("mask: truncated pem body gone", !r10.content.includes(pemBody) && !r10.content.includes("trailing prose"), r10.content);
// Name-including patterns mask the value only; the name stays readable (D14).
const r11 = redact('api_key = "supersecretvalue123456"', []);
ok("mask: generic name kept", r11.content.includes("api_key ="), r11.content);
ok("mask: generic value masked", !r11.content.includes("supersecretvalue123456") && r11.content.includes("supexxxxxxxxxxxxxxxx"), r11.content);
const r12 = redact('aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCY1234567890"', []);
ok("mask: aws name kept", r12.content.includes("aws_secret_access_key ="), r12.content);
ok("mask: aws value masked", !r12.content.includes("wJalrXUtnFEMI"), r12.content);

console.log("== keywords ==");
const hits1 = detectKeywords("remember that this repo uses Bun, not Node", DEFAULT_CONFIG);
ok("basic remember matched", hits1.length === 1);
ok("body captured", hits1[0]?.content === "this repo uses Bun, not Node");

const hits2 = detectKeywords("TIL: sqlite bm25 returns lower=better", DEFAULT_CONFIG);
ok("TIL matched", hits2.length === 1);

const hits3 = detectKeywords("hello world", DEFAULT_CONFIG);
ok("no false positive", hits3.length === 0);

const hits4 = detectKeywords("Please note that FTS5 needs prefix matches", DEFAULT_CONFIG);
ok("please-note matched", hits4.length === 1);

console.log("== keywords: capture gaps (D65) ==");
// "帮我记…" is the most natural Chinese phrasing and used to match nothing.
// Routes personal, mirroring 替我记 (the 我-rule), unlike 帮我们记 (project).
const g1 = detectKeywords("帮我记住：这个项目用 pnpm", DEFAULT_CONFIG);
ok("帮我记住 matched", g1.length === 1, JSON.stringify(g1));
ok("帮我记住 → personal", g1[0]?.personal === true);
ok("帮我记住 body clean", g1[0]?.content === "这个项目用 pnpm", g1[0]?.content);
// A leading 请 defeated every 记住-led pattern ("请记住我…", "请记住：…").
const g2 = detectKeywords("请记住我不喜欢周五发布", DEFAULT_CONFIG);
ok("请记住我 matched personal", g2.length === 1 && g2[0]?.personal === true, JSON.stringify(g2));
const g3 = detectKeywords("请记住：周五不发布", DEFAULT_CONFIG);
ok("请记住 matched project", g3.length === 1 && g3[0]?.personal === false, JSON.stringify(g3));
// English: "remember to …" captured a stray leading "to" in the body.
const g4 = detectKeywords("Remember to run the tests before merging", DEFAULT_CONFIG);
ok("remember-to body has no stray 'to'", g4.length === 1 && g4[0]?.content === "run the tests before merging", g4[0]?.content);
// …but the optional "to" must not eat a word that merely starts with it.
const g5 = detectKeywords("remember Toronto is where the office is", DEFAULT_CONFIG);
ok("remember Toronto… body intact", g5.length === 1 && g5[0]?.content === "Toronto is where the office is", g5[0]?.content);
// 帮我们记 still routes project (the 们-rule survives the new 帮我记 pattern).
const g6 = detectKeywords("帮我们记住：周五不发布", DEFAULT_CONFIG);
ok("帮我们记住 → project", g6.length === 1 && g6[0]?.personal === false, JSON.stringify(g6));

console.log("== keywords: review follow-ups (D66) ==");
// The new 帮我记 pattern initially shipped without the (?:请)? its siblings
// got in D65 — 请帮我记住 fell through again.
const f1 = detectKeywords("请帮我记住：这个项目用 pnpm", DEFAULT_CONFIG);
ok("请帮我记住 → personal", f1.length === 1 && f1[0]?.personal === true && f1[0]?.content === "这个项目用 pnpm", JSON.stringify(f1));
// 帮我记录一下 used to capture mid-word garbage ("录一下：…"). The verb
// phrase now includes 记录/记录一下 and must end at a separator boundary.
const f2 = detectKeywords("帮我记录一下：周五不发布", DEFAULT_CONFIG);
ok("帮我记录一下 body clean", f2.length === 1 && f2[0]?.content === "周五不发布", JSON.stringify(f2));
const f3 = detectKeywords("替我记录一下：护照在抽屉里", DEFAULT_CONFIG);
ok("替我记录一下 body clean", f3.length === 1 && f3[0]?.content === "护照在抽屉里", JSON.stringify(f3));
// The boundary guard: 帮我记得… is not a capture form and must not fire.
const f4 = detectKeywords("帮我记得带伞", DEFAULT_CONFIG);
ok("帮我记得 → no capture", f4.length === 0, JSON.stringify(f4));
// English personal phrasing on par with "remember for me".
const f5 = detectKeywords("Help me remember: the wifi is on the fridge note", DEFAULT_CONFIG);
ok("help me remember → personal", f5.length === 1 && f5[0]?.personal === true, JSON.stringify(f5));

console.log("== keywords: separator-less verb phrases (D67) ==");
// D66's boundary guard was one notch too strict: it demanded a separator even
// after a COMPLETE verb phrase, so the most natural form - "帮我记一下这个配置",
// with the noun straight after 记一下 - stopped matching. The boundary now
// guards the bare verb only (记 must be followed by 住/录/一下 or a separator),
// so 记得/记着 still cannot produce mid-word garbage.
const v1 = detectKeywords("帮我记一下这个配置", DEFAULT_CONFIG);
ok("帮我记一下这个配置 (no separator)", v1.length === 1 && v1[0]?.personal === true && v1[0]?.content === "这个配置", JSON.stringify(g1));
const v2 = detectKeywords("帮我记住这个配置", DEFAULT_CONFIG);
ok("帮我记住这个配置 (no separator)", v2.length === 1 && v2[0]?.content === "这个配置", JSON.stringify(g2));
const v3 = detectKeywords("替我记一下我住在杭州", DEFAULT_CONFIG);
ok("替我记一下我住在杭州 (no separator)", v3.length === 1 && v3[0]?.personal === true && v3[0]?.content === "我住在杭州", JSON.stringify(g3));
const v4 = detectKeywords("帮我们记一下这个约定", DEFAULT_CONFIG);
ok("帮我们记一下这个约定 → project", v4.length === 1 && v4[0]?.personal === false && v4[0]?.content === "这个约定", JSON.stringify(g4));
const v5 = detectKeywords("替我记着这个流程", DEFAULT_CONFIG);
ok("替我记着… → no capture (verb continuation)", v5.length === 0, JSON.stringify(v5));
const v6 = detectKeywords("帮我们记得每周同步", DEFAULT_CONFIG);
ok("帮我们记得… → no capture (verb continuation)", v6.length === 0, JSON.stringify(v6));
const v7 = detectKeywords("帮我记：这个项目用 pnpm", DEFAULT_CONFIG);
ok("帮我记：… (bare verb + separator)", v7.length === 1 && v7[0]?.content === "这个项目用 pnpm", JSON.stringify(v7));

console.log("== keywords: narration is not a trigger (D67) ==");
// 记得… / remind me… stay out on purpose (D67): they are imperatives aimed at
// the agent, and a false trigger writes memory nobody reviewed. The two forms
// already in the list follow the same rule - an explicit separator (or "that")
// marks a statement to the store.
const n1 = detectKeywords("别忘了带伞", DEFAULT_CONFIG);
ok("别忘了带伞 (narration) → no capture", n1.length === 0, JSON.stringify(n1));
const n2 = detectKeywords("别忘了：周五不发布", DEFAULT_CONFIG);
ok("别忘了：… (instruction) → project", n2.length === 1 && n2[0]?.personal === false && n2[0]?.content === "周五不发布", JSON.stringify(n2));
const n3 = detectKeywords("别忘了,每次发布前更新 changelog", DEFAULT_CONFIG);
ok("别忘了,… (ascii comma) → project", n3.length === 1 && n3[0]?.content === "每次发布前更新 changelog", JSON.stringify(n3));
const n4 = detectKeywords("Don't forget the wifi password", DEFAULT_CONFIG);
ok("don't forget <bare> (narration) → no capture", n4.length === 0, JSON.stringify(n4));
const n5 = detectKeywords("Don't forget that the wifi password is on the fridge", DEFAULT_CONFIG);
ok("don't forget that … → project", n5.length === 1 && n5[0]?.content === "the wifi password is on the fridge", JSON.stringify(n5));
const n6 = detectKeywords("don't forget: the wifi password", DEFAULT_CONFIG);
ok("don't forget: … → project", n6.length === 1 && n6[0]?.content === "the wifi password", JSON.stringify(n6));
// The 'note' family is unaffected - it was never the ambiguous form.
const n7 = detectKeywords("note the API is v2", DEFAULT_CONFIG);
ok("note <bare> still captures", n7.length === 1 && n7[0]?.content === "the API is v2", JSON.stringify(n7));
const n8 = detectKeywords("记得每次都要跑迁移脚本", DEFAULT_CONFIG);
ok("记得… → no capture", n8.length === 0, JSON.stringify(n8));
const n9 = detectKeywords("remind me to lock the door", DEFAULT_CONFIG);
ok("remind me to… → no capture", n9.length === 0, JSON.stringify(n9));

console.log("== keywords: the length floor reports instead of swallowing (D67) ==");
// D67 keeps the >=3-char floor (a trigger that yields 这个 is a match on the
// trigger, not a memory) but a rejection is no longer silent.
const d1 = scanKeywords("记住：这个", DEFAULT_CONFIG);
ok("短 body 不捕获", d1.hits.length === 0, JSON.stringify(d1));
ok("短 body 有说明 (too-short)", d1.dropped.length === 1 && d1.dropped[0]?.reason === "too-short" && d1.dropped[0]?.content === "这个", JSON.stringify(d1.dropped));
const d2 = scanKeywords("记住：这个配置", DEFAULT_CONFIG);
ok(">=3 字的照常捕获", d2.hits.length === 1 && d2.dropped.length === 0, JSON.stringify(d2));
// A rejected personal match must not leak into the project scope: "记住我：OK"
// must not be re-captured by the generic 记住 as "我：OK".
const d3 = scanKeywords("记住我：OK", DEFAULT_CONFIG);
ok("短 personal 不落到 project", d3.hits.length === 0 && d3.dropped.some((x) => x.reason === "too-short" && x.content === "OK"), JSON.stringify(d3));

console.log("== scope ==");
const s = resolveProjectScope(process.cwd());
ok("kind=project", s.kind === "project");
ok("key starts with project__", s.key.startsWith("project__"));
ok("hash length 12", /__[a-f0-9]{12}$/.test(s.key));
console.log("     scope.key =", s.key);
console.log("     personal.key =", PERSONAL_SCOPE.key);
ok("personal scope key", PERSONAL_SCOPE.key === "personal");
ok("personal scope kind", PERSONAL_SCOPE.kind === "personal");

console.log("== scope (cwd-only legacy) ==");
const cwdOnly = resolveCwdScope(process.cwd());
ok("cwd scope kind=project", cwdOnly.kind === "project");
ok("cwd scope key format", /^project__[^_]+.*__[a-f0-9]{12}$/.test(cwdOnly.key));
// Deterministic: same input -> same key
const cwdOnly2 = resolveCwdScope(process.cwd());
ok("cwd scope deterministic", cwdOnly.key === cwdOnly2.key);
// In a repo with a git remote, cwd-only scope must differ from git-origin scope.
// (This repo does have an origin after `git push`.)
console.log("     cwd.key   =", cwdOnly.key);

console.log("== scope (pickScopeRoot, D71) ==");
// OpenCode v1 reports the filesystem root as `worktree` for non-git folders;
// seeding a scope on it merges every non-git folder on the drive into one
// shared `project__workspace__…` bucket. A real worktree still wins.
const fsRoot = path.parse(process.cwd()).root;
ok("real worktree wins", pickScopeRoot(process.cwd(), "/elsewhere/opened") === process.cwd());
ok("fs-root worktree yields to directory", pickScopeRoot(fsRoot, process.cwd()) === process.cwd());
ok("missing worktree uses directory", pickScopeRoot(null, process.cwd()) === process.cwd());
ok("nothing but fs root: last resort", pickScopeRoot(fsRoot, null) === fsRoot);
ok("no candidates falls back to cwd", pickScopeRoot(null, null) === process.cwd());

console.log("== cjk ==");
ok("detects han", hasCjk("中文记忆"));
ok("detects mixed", hasCjk("open中文"));
ok("no cjk in latin", !hasCjk("hello world 123"));
ok(
  "index bigrams",
  cjkIndexText("中文记忆") === "中 文 记 忆 中文 文记 记忆",
  cjkIndexText("中文记忆"),
);
ok("index single char", cjkIndexText("猫") === "猫", cjkIndexText("猫"));
ok(
  "index skips latin",
  cjkIndexText("open中文") === "中 文 中文",
  cjkIndexText("open中文"),
);
ok("index empty", cjkIndexText("hello") === "");
ok(
  "query bigrams",
  cjkQueryExpr("中文记忆") === '"中文" OR "文记" OR "记忆"',
  cjkQueryExpr("中文记忆"),
);
ok("query single char", cjkQueryExpr("猫") === '"猫"', cjkQueryExpr("猫"));
ok("query no cjk", cjkQueryExpr("hello") === "");

console.log("== query construction ==");
const fq1 = toFtsQuery("how do we configure the SSO login");
ok(
  "stopwords dropped",
  !fq1.includes('"how"*') && !fq1.includes('"we"*') && !fq1.includes('"do"*'),
  fq1,
);
ok(
  "content terms kept",
  fq1.includes('"configure"*') && fq1.includes('"sso"*') && fq1.includes('"login"*'),
  fq1,
);
const fq2 = toFtsQuery("中文记忆怎么检索");
ok(
  "question bigrams dropped",
  fq2.includes('"检索"') && !fq2.includes('"怎么"'),
  fq2,
);
ok(
  "filter never empties",
  toFtsQuery("what is it") !== "" && toFtsQuery("怎么") !== "",
  `${toFtsQuery("what is it")} / ${toFtsQuery("怎么")}`,
);
ok(
  "tokens deduped",
  toFtsQuery("deploy deploy deploy") === '"deploy"*',
  toFtsQuery("deploy deploy deploy"),
);
const fq5 = toFtsQuery("auth 登录 sso 检索");
ok(
  "mixed query keeps both sides",
  fq5.includes('"auth"*') && fq5.includes("{cjk}:"),
  fq5,
);

console.log("== v2 times ==");
ok("epoch 0 → rfc3339", msToRfc3339(0) === "1970-01-01T00:00:00Z", msToRfc3339(0));
ok("rfc3339 round-trip", timeToMs(msToRfc3339(1758854400000)) === 1758854400000);
ok("timeToMs accepts epoch", timeToMs(1000) === 1000);
ok("timeToMs accepts rfc3339", timeToMs("2026-09-26T12:00:00Z") === Date.parse("2026-09-26T12:00:00Z"));

console.log("== v1 → v2 normalize ==");
const v1raw = {
  id: "01TESTV1",
  scope_key: "user",
  scope_kind: "user",
  project_name: "user",
  type: "instruction",
  priority: 9,
  tags: ["x"],
  source: "test",
  created_at: 1758854400000,
  updated_at: 1758854400000,
} as Record<string, unknown>;
const nfm = normalizeFrontmatter(v1raw);
ok("scope user→personal", nfm.scope === "personal", nfm.scope);
ok("scope_key user→personal", nfm.scope_key === "personal", nfm.scope_key);
ok("visibility private", nfm.visibility === "private", nfm.visibility);
ok("type instruction→knowledge", nfm.type === "knowledge", nfm.type);
ok("role →instruction", nfm.role === "instruction", nfm.role);
ok("priority 9→high", nfm.importance === "high", nfm.importance);
ok("epoch→rfc3339", nfm.created_at === "2025-09-26T02:40:00Z", nfm.created_at);
ok("status active", nfm.status === "active");
ok("schema_version 2", nfm.schema_version === 2);

const v1raw2 = {
  id: "01TESTV2",
  scope_key: "project__x__abcdef123456",
  scope_kind: "project",
  project_name: "x",
  type: "error-solution",
  priority: 2,
  tags: [],
  created_at: 1000,
  updated_at: 1000,
} as Record<string, unknown>;
const nfm2 = normalizeFrontmatter(v1raw2);
ok("project scope kept", nfm2.scope === "project");
ok("project visibility internal", nfm2.visibility === "internal");
ok("priority 2→low", nfm2.importance === "low");
ok("role default knowledge", nfm2.role === "knowledge");

console.log("== v1 → v2 planConversion ==");
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "v2mig-"));
const memRoot = path.join(tmpRoot, "memories");
fs.mkdirSync(path.join(memRoot, "user"), { recursive: true });
const v1file = `---\nid: 01PLANTEST\nscope_key: user\nscope_kind: user\nproject_name: user\ntype: note\npriority: 5\ntags: []\nsource: test\ncreated_at: 1758854400000\nupdated_at: 1758854400000\n---\n\n记得买菜\n`;
const v1path = path.join(memRoot, "user", "01PLANTEST.md");
fs.writeFileSync(v1path, v1file, "utf8");
ok("v1 not v2 file", !isV2File(v1file));
const plan = planConversion(v1path, memRoot);
ok("plan exists", plan !== null);
ok("plan moves to personal/", plan?.toPath === path.join(memRoot, "personal", "01PLANTEST.md"), plan?.toPath);
ok("plan notes unknown type", plan?.changes.some((c) => c.includes('"note" → knowledge')) ?? false, plan?.changes);
ok("plan notes scope rename", plan?.changes.some((c) => c.includes("personal")) ?? false);
ok("plan fm scope personal", plan?.fm.scope === "personal");
const v2raw = serialize(plan!.fm, plan!.body);
ok("v2 marker detected", isV2File(v2raw));
ok("already-v2 → null plan", planConversion(v1path, memRoot) !== null); // file still v1 on disk
fs.writeFileSync(v1path, v2raw, "utf8");
const plan2 = planConversion(v1path, memRoot);
ok("v2 on disk → null plan", plan2 === null);
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log("== migrateV2 dry-run previews legacy files (issue #7) ==");
// legacy dir sits next to the new root (sibling), as on a real v1 upgrade
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "v2hotfix-"));
const newRoot = path.join(tmpHome, "open-memex");
const legacyRoot = path.join(tmpHome, "my-o-memory");
const legacyMem = path.join(legacyRoot, "memories", "user");
fs.mkdirSync(legacyMem, { recursive: true });
const v1legacy = `---\nid: 01HOTFIX1\nscope_key: user\nscope_kind: user\nproject_name: user\ntype: fact\npriority: 1\ncreated_at: 1758854400000\nupdated_at: 1758854400000\n---\n\nlegacy content\n`;
fs.writeFileSync(path.join(legacyMem, "01HOTFIX1.md"), v1legacy, "utf8");
process.env.MY_O_MEMORY_HOME = newRoot;

const dry = migrateV2({ dryRun: true });
ok("dry-run scans the legacy file", dry.scanned === 1 && dry.plans.length === 1, `scanned=${dry.scanned}`);
ok("dry-run yields a conversion plan", dry.plans.length === 1 && dry.plans[0].toPath.startsWith(newRoot), dry.plans[0]?.toPath);
ok("dry-run reports legacy backup target", typeof dry.legacyBackup === "string" && dry.legacyBackup.includes("backup-"), dry.legacyBackup);
ok("dry-run moves nothing", fs.existsSync(path.join(legacyMem, "01HOTFIX1.md")) && !fs.existsSync(path.join(newRoot, "memories", "personal", "01HOTFIX1.md")));
ok("dry-run does not rename legacy dir", fs.existsSync(legacyRoot) && !fs.existsSync(dry.legacyBackup!));

const real = migrateV2({ dryRun: false });
ok("real run converts", real.converted === 1, `converted=${real.converted}`);
ok("real run writes v2 file to new root", fs.existsSync(path.join(newRoot, "memories", "personal", "01HOTFIX1.md")));
ok("real run backs up legacy dir", !fs.existsSync(legacyRoot) && fs.existsSync(real.legacyBackup!));
const backContent = fs.readFileSync(path.join(newRoot, "memories", "personal", "01HOTFIX1.md"), "utf8");
ok("converted file has schema_version 2", backContent.includes("schema_version: 2"));

// backup rename failure → actionable Error, exit-1-worthy, no raw stack
// (same process/root: paths() is cached per process)
const legacyRoot2 = path.join(tmpHome, "my-o-memory");
const legacyMem2 = path.join(legacyRoot2, "memories", "user");
fs.mkdirSync(legacyMem2, { recursive: true });
fs.writeFileSync(path.join(legacyMem2, "01HOTFIX2.md"), v1legacy, "utf8");
// block the rename: pre-create today's dated backup as a non-empty dir
const blocked = path.join(tmpHome, "my-o-memory.backup-" + new Date().toISOString().slice(0, 10));
fs.mkdirSync(blocked, { recursive: true });
fs.writeFileSync(path.join(blocked, "sentinel"), "x", "utf8");
let boom: unknown = null;
try {
  migrateV2({ dryRun: false });
} catch (e) {
  boom = e;
}
ok("backup failure throws", boom instanceof Error, String(boom));
ok("backup failure message is actionable", boom instanceof Error && boom.message.includes("could not back up") && boom.message.includes("Your memories are safe"), boom instanceof Error ? boom.message.slice(0, 60) : "");
ok("failed backup keeps moved files safe in new root", fs.existsSync(path.join(newRoot, "memories", "user", "01HOTFIX2.md")));
ok("failed backup leaves legacy dir for retry", fs.existsSync(legacyRoot2));
delete process.env.MY_O_MEMORY_HOME;
fs.rmSync(tmpHome, { recursive: true, force: true });

console.log("== env var names (D62) ==");
{
  const saved = {
    n: process.env.OPEN_MEMEX_HOME,
    l: process.env.MY_O_MEMORY_HOME,
    nc: process.env.OPEN_MEMEX_CONFIG,
    lc: process.env.MY_O_MEMORY_CONFIG,
  };
  const restore = () => {
    const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    set("OPEN_MEMEX_HOME", saved.n);
    set("MY_O_MEMORY_HOME", saved.l);
    set("OPEN_MEMEX_CONFIG", saved.nc);
    set("MY_O_MEMORY_CONFIG", saved.lc);
  };
  try {
    delete process.env.OPEN_MEMEX_HOME;
    delete process.env.MY_O_MEMORY_HOME;
    ok("no override -> homeOverride null", homeOverride() === null);
    process.env.MY_O_MEMORY_HOME = "/tmp/legacy-home";
    ok("legacy fallback honored", dataRootPath().endsWith("legacy-home") && homeOverride()?.via === "MY_O_MEMORY_HOME");
    process.env.OPEN_MEMEX_HOME = "/tmp/new-home";
    ok("new name wins over legacy", dataRootPath().endsWith("new-home") && homeOverride()?.via === "OPEN_MEMEX_HOME");
    process.env.MY_O_MEMORY_CONFIG = "/tmp/legacy.jsonc";
    ok("config legacy fallback", configFilePath().endsWith("legacy.jsonc"));
    process.env.OPEN_MEMEX_CONFIG = "/tmp/new.jsonc";
    ok("config new name wins", configFilePath().endsWith("new.jsonc"));
  } finally {
    restore();
  }
}

console.log("== runtime floor (native driver, D74) ==");
// better-sqlite3 13 is built against Node-API 10, which Node gained in 22.14.0.
// Below that floor `require` succeeds and `new Database()` segfaults the
// process with no diagnostic, so the version gate is the only thing standing
// between an old Node and a silent crash. The 22.12.0 / 22.23.3 boundary is
// the measured one (win32-x64, WiseLibs/better-sqlite3#1514).
ok("floor is 22.14.0", MIN_NODE_VERSION === "22.14.0");
ok("22.12.0 is below the floor (segfaults)", !nodeSupportsNativeDriver("22.12.0"));
ok("22.13.9 is below the floor", !nodeSupportsNativeDriver("22.13.9"));
ok("22.14.0 is exactly the floor", nodeSupportsNativeDriver("22.14.0"));
ok("22.14.1 is above", nodeSupportsNativeDriver("22.14.1"));
ok("22.23.3 is above (measured working)", nodeSupportsNativeDriver("22.23.3"));
ok("24.20.0 is above (measured working)", nodeSupportsNativeDriver("24.20.0"));
ok("25.x is above", nodeSupportsNativeDriver("25.3.0"));
ok("20.x is below (Node-API 10 never landed on 20)", !nodeSupportsNativeDriver("20.19.6"));
ok("v-prefix tolerated", nodeSupportsNativeDriver("v22.14.0"));
ok("prerelease suffix tolerated", nodeSupportsNativeDriver("23.1.0-nightly20260101"));
ok("garbage is below, not a crash", !nodeSupportsNativeDriver("not-a-version"));
ok("parses major/minor/patch", JSON.stringify(parseNodeVersion("22.14.3")) === '{"major":22,"minor":14,"patch":3}');
const floorMsg = nativeDriverFloorMessage("22.12.0");
ok("message names the floor", floorMsg.includes("22.14.0"));
ok("message names the running version", floorMsg.includes("22.12.0"));
ok("message offers a fix (upgrade or downgrade)", /Upgrade Node/.test(floorMsg) && /better-sqlite3@\^12/.test(floorMsg));
ok("message explains the segfault", /segfaults/.test(floorMsg));

console.log("== lifecycle pure: contentHash / similarity ==");
ok("hash deterministic + whitespace-insensitive", contentHash("hello   world\n") === contentHash("hello world"));
ok("hash differs on content", contentHash("hello world") !== contentHash("hello mars"));
ok("hash is sha256 hex", /^[0-9a-f]{64}$/.test(contentHash("x")));
ok("similarity identical latin = 1", similarity("apple banana", "apple banana") === 1);
ok("similarity identical CJK = 1", similarity("北京烤鸭好吃", "北京烤鸭好吃") === 1);
ok("similarity disjoint ≈ 0", similarity("apple banana", "car train") < 0.2);
const near = similarity(
  "the meeting notes from tuesday about deployment",
  "meeting notes from tuesday about deployment",
);
ok(`similarity near-dup ${near.toFixed(2)} >= ${NEAR_DUP_THRESHOLD}`, near >= NEAR_DUP_THRESHOLD);
ok("similarity empty → 0", similarity("", "anything") === 0);

console.log("== handoff (turn echo, D73) ==");
// One "remember ..." sentence produced three memories on 2026-10-04: the
// hook's verbatim capture plus two agent paraphrases. The hook capture is
// what the store already holds; the guard must refuse a re-save of it and
// must NOT eat a genuinely new fact the same sentence carried.
const HOOK_CAPTURE =
  "this folder is for my spark tank ideas for ipipeline.  I have ideas for AI Agents and shared memory/knowledge accross agents and employees.";
const reworded = [
  `User's iPipeline spark-tank themes: AI Agents, and shared memory/knowledge across agents and across employees.`,
  `This folder (C:\\temp\\AI_Inovation) is the user's "spark tank" for iPipeline ideas`,
  "Planned work in this folder: AI Agents plus shared memory/knowledge across agents and employees",
];
const newFacts = [
  "Deploy smoke tests live in tests/smoke/deploy.spec.ts and need a staging token",
  "The staging cluster runs 3 nodes in us-east-1",
  "Never deploy on Fridays after 15:00 UTC",
];
for (const r of reworded) {
  const s = similarity(HOOK_CAPTURE, r);
  ok(`refuses a re-save (${s.toFixed(2)} >= ${TURN_ECHO_THRESHOLD})`, isTurnEcho(s));
}
for (const f of newFacts) {
  const s = similarity(HOOK_CAPTURE, f);
  ok(`keeps a new fact (${s.toFixed(2)} < ${TURN_ECHO_THRESHOLD})`, !isTurnEcho(s));
}
ok("threshold is inclusive", isTurnEcho(TURN_ECHO_THRESHOLD));
ok("below threshold passes", !isTurnEcho(TURN_ECHO_THRESHOLD - 0.001));

const now = 1_700_000_000_000;
const rec = { id: "01ABC", scopeKey: "project__demo__0123456789ab", content: HOOK_CAPTURE, at: now };
ok("fresh inside window", freshCaptures([rec], now + 1000).length === 1);
ok("stale past window", freshCaptures([rec], now + TURN_ECHO_WINDOW_MS + 1).length === 0);
ok("no records → no block", formatHandoffBlock([]) === "");
const block = formatHandoffBlock([rec]);
ok("block names the id", block.includes("01ABC"));
ok("block shows the stored text", block.includes("spark tank"));
ok("block says do not re-add", block.includes("Do not call memory_add"));
ok("block points at supersede", block.includes("memory_supersede"));
ok(
  "block collapses whitespace",
  !formatHandoffBlock([{ ...rec, content: "a\n\n  b" }]).includes("\n\n"),
);
ok("window is 10 minutes", TURN_ECHO_WINDOW_MS === 10 * 60 * 1000);

console.log("== capture length nudge (D94) ==");
// Threshold logic is pure and inclusive-boundary: 500 chars = no hint, 501 = hint.
ok("threshold is 500", LENGTH_NUDGE_CHARS === 500);
ok("empty body → no nudge", lengthNudge("") === null);
ok("at threshold → no nudge", lengthNudge("a".repeat(500)) === null);
ok("one over threshold → nudge", lengthNudge("a".repeat(501)) !== null);
const nudge = lengthNudge("a".repeat(1234))!;
ok("nudge reports the length", nudge.includes("1234"));
ok("nudge says the save happened", nudge.includes("saved fine"));
ok("nudge is a hint, not a refusal", !nudge.includes("Not saved") && nudge.includes("saved fine"));

console.log("== over-cap drop hand-off note (D94) ==");
ok("no drops → no block", formatCaptureDropBlock([]) === "");
const drop = { content: "a".repeat(2500), at: now };
const dropBlock = formatCaptureDropBlock([drop]);
ok("drop block reports the cap", dropBlock.includes("2000"));
ok("drop block reports the length", dropBlock.includes("2500"));
ok("drop block previews the content", dropBlock.includes("aaaa"));
ok("drop block points at memory_add", dropBlock.includes("memory_add"));
ok("drop block never truncates into a memory claim", dropBlock.includes("never truncated"));
ok("multiple drops listed", formatCaptureDropBlock([drop, { ...drop, content: "b".repeat(2100) }]).split("\n- ").length === 3);

console.log("== init --global: userMcpConfigPath / mergeServerEntry ==");
// D45: user-level MCP config locations, per platform (platform param is injectable).
ok("vscode win32", userMcpConfigPath("vscode", "win32").endsWith(path.join("Code", "User", "mcp.json")));
ok("vscode darwin", userMcpConfigPath("vscode", "darwin").includes(path.join("Library", "Application Support", "Code", "User", "mcp.json")));
ok("vscode linux", userMcpConfigPath("vscode", "linux").endsWith(path.join(".config", "Code", "User", "mcp.json")));
ok("cursor is ~/.cursor/mcp.json on every platform",
  (["win32", "darwin", "linux"] as const).every((p) =>
    userMcpConfigPath("cursor", p).endsWith(path.join(".cursor", "mcp.json"))));
// mergeServerEntry: pure merge semantics.
const doc1: Record<string, unknown> = {};
ok("merge into empty doc adds", mergeServerEntry(doc1, "servers", { command: "x" }, false) === "added");
ok("entry landed under section", (doc1["servers"] as Record<string, unknown>)["open-memex"] !== undefined);
ok("existing entry kept without force", mergeServerEntry(doc1, "servers", { command: "y" }, false) === "kept");
ok("kept entry untouched", ((doc1["servers"] as Record<string, unknown>)["open-memex"] as Record<string, unknown>)["command"] === "x");
ok("force overwrites", mergeServerEntry(doc1, "servers", { command: "y" }, true) === "added");
ok("forced entry applied", ((doc1["servers"] as Record<string, unknown>)["open-memex"] as Record<string, unknown>)["command"] === "y");
const doc2: Record<string, unknown> = { servers: { other: { command: "z" } } };
ok("merge preserves sibling entries", mergeServerEntry(doc2, "servers", { command: "x" }, false) === "added"
  && (doc2["servers"] as Record<string, unknown>)["other"] !== undefined);

console.log("== init D46: auto-detect + opencode global plugin ==");
// opencodeGlobalConfigPath: user-level location, XDG-aware.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "memex-smoke-"));
ok("opencode global config under ~/.config/opencode",
  opencodeGlobalConfigPath(fakeHome).endsWith(path.join(".config", "opencode", "opencode.json")));
ok("opencode global config honors XDG_CONFIG_HOME", (() => {
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(fakeHome, "xdg");
  try {
    return opencodeGlobalConfigPath(fakeHome).startsWith(path.join(fakeHome, "xdg"));
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
})());
// mergePluginEntry: pure merge semantics.
const pdoc: Record<string, unknown> = {};
ok("plugin merge creates array", mergePluginEntry(pdoc, "file:///x", false) === "added"
  && JSON.stringify(pdoc["plugin"]) === JSON.stringify(["file:///x"]));
ok("plugin merge dup kept", mergePluginEntry(pdoc, "file:///x", false) === "kept");
ok("plugin merge force on dup adds nothing twice", mergePluginEntry(pdoc, "file:///x", true) === "added"
  && (pdoc["plugin"] as unknown[]).length === 1);
const pdoc2: Record<string, unknown> = { plugin: ["file:///other"], theme: "dark" };
ok("plugin merge preserves siblings", mergePluginEntry(pdoc2, "file:///x", false) === "added"
  && (pdoc2["plugin"] as unknown[]).length === 2 && pdoc2["theme"] === "dark");
// printManualEntryHint: the invalid-JSON bail-out must show the exact snippet to add by hand.
const hintLines: string[] = [];
const origErr = console.error;
console.error = (msg?: unknown) => { hintLines.push(String(msg)); };
printManualEntryHint("servers", { type: "stdio", command: "open-memex", args: ["mcp"] });
console.error = origErr;
const hintText = hintLines.join("\n");
ok("manual hint names the section", hintText.includes('"servers"'));
ok("manual hint contains the entry", hintText.includes('"open-memex"') && hintText.includes("stdio"));
// parseJsonConfig: empty/whitespace-only files are empty docs (safe to populate);
// genuinely unparseable content (JSONC comments) or non-objects yield null.
ok("empty file → {}", JSON.stringify(parseJsonConfig("")) === "{}");
ok("whitespace-only file → {}", JSON.stringify(parseJsonConfig("  \n\t ")) === "{}");
ok("valid JSON parses", (parseJsonConfig('{"servers":{}}') as Record<string, unknown>)["servers"] !== undefined);
ok("JSONC comments → null", parseJsonConfig('{\n  // a comment\n}') === null);
ok("trailing garbage → null", parseJsonConfig('{} trailing') === null);
ok("array → null", parseJsonConfig("[1,2]") === null);
ok("scalar → null", parseJsonConfig("42") === null);
// removeServerEntry: pure removal semantics.
const rdoc: Record<string, unknown> = { servers: { "open-memex": { command: "x" }, other: { command: "y" } }, untouched: 1 };
ok("remove deletes the entry", removeServerEntry(rdoc, "servers") === "removed"
  && !("open-memex" in (rdoc["servers"] as Record<string, unknown>))
  && "other" in (rdoc["servers"] as Record<string, unknown>));
ok("remove absent when entry already gone", removeServerEntry(rdoc, "servers") === "absent"
  && "servers" in rdoc); // sibling kept, section kept
const rdoc2: Record<string, unknown> = { servers: { "open-memex": { command: "x" } } };
ok("remove prunes empty section", removeServerEntry(rdoc2, "servers") === "removed" && !("servers" in rdoc2));
ok("remove absent when no entry", removeServerEntry({ servers: {} }, "servers") === "absent");
ok("remove absent when no section", removeServerEntry({}, "servers") === "absent");
// F30: pre-rename leftovers are swept by key.
const ldoc: Record<string, unknown> = { servers: { "my-o-memory": { command: "x" }, "open-memex": { command: "y" } } };
ok("remove drops legacy my-o-memory key, keeps open-memex", removeServerEntry(ldoc, "servers", LEGACY_PACKAGE_NAME) === "removed"
  && !("my-o-memory" in (ldoc["servers"] as Record<string, unknown>))
  && "open-memex" in (ldoc["servers"] as Record<string, unknown>));
ok("legacy package name is my-o-memory", LEGACY_PACKAGE_NAME === "my-o-memory");
// removePluginEntry: removes any open-memex URL, prunes empty array.
const rpdoc: Record<string, unknown> = { plugin: ["file:///x/open-memex/src/index.ts", "other-plugin"], theme: "dark" };
ok("plugin remove by substring", removePluginEntry(rpdoc, "open-memex") === "removed"
  && JSON.stringify(rpdoc["plugin"]) === JSON.stringify(["other-plugin"]));
const rpdoc3: Record<string, unknown> = { plugin: ["file:///open-memex/y"] };
ok("plugin remove prunes empty array", removePluginEntry(rpdoc3, "open-memex") === "removed" && !("plugin" in rpdoc3));
ok("plugin remove absent", removePluginEntry({ plugin: ["other"] }, "open-memex") === "absent");
// F30: the rename left the OLD plugin loading next to the new one — init must drop it.
const lpdoc: Record<string, unknown> = { plugin: ["file:///g/my-o-memory/src/index.ts", "file:///g/open-memex/src/index.ts"] };
ok("plugin remove drops legacy my-o-memory entry", removePluginEntry(lpdoc, LEGACY_PACKAGE_NAME) === "removed"
  && JSON.stringify(lpdoc["plugin"]) === JSON.stringify(["file:///g/open-memex/src/index.ts"]));
// D60: the OpenCode 2 `plugins` array (directory strings and {package} objects).
const vdoc: Record<string, unknown> = {};
ok("v2 merge creates array", mergeV2PluginEntry(vdoc, "/x/open-memex/src", false) === "added"
  && JSON.stringify(vdoc["plugins"]) === JSON.stringify(["/x/open-memex/src"]));
ok("v2 merge dup kept", mergeV2PluginEntry(vdoc, "/x/open-memex/src", false) === "kept");
const vdoc2: Record<string, unknown> = { plugins: [{ package: "other-plugin", options: {} }, "/old/open-memex/src"] };
ok("v2 merge kept with existing open-memex entry (no force)", mergeV2PluginEntry(vdoc2, "/new/open-memex/src", false) === "kept"
  && (vdoc2["plugins"] as unknown[]).length === 2);
ok("v2 merge force replaces stale open-memex dir, keeps others", mergeV2PluginEntry(vdoc2, "/new/open-memex/src", true) === "added"
  && (vdoc2["plugins"] as unknown[]).length === 2
  && JSON.stringify(vdoc2["plugins"]) === JSON.stringify([{ package: "other-plugin", options: {} }, "/new/open-memex/src"]));
ok("v2 remove drops string + object entries", removeV2PluginEntry(vdoc2, "open-memex") === "removed"
  && JSON.stringify(vdoc2["plugins"]) === JSON.stringify([{ package: "other-plugin", options: {} }]));
ok("v2 remove absent", removeV2PluginEntry(vdoc2, "open-memex") === "absent");
const vdoc3: Record<string, unknown> = { plugins: ["/x/open-memex/src"] };
ok("v2 remove prunes empty array", removeV2PluginEntry(vdoc3, "open-memex") === "removed" && !("plugins" in vdoc3));
// D60: the plugin entrypoint default-exports both host generations.
const entryModule = (await import("../src/index.ts")) as { default: { id?: unknown; setup?: unknown; server?: unknown } };
ok("entry default export has id/setup/server", entryModule.default.id === "open-memex"
  && typeof entryModule.default.setup === "function"
  && typeof entryModule.default.server === "function");
// removeInstructionsSection: cuts MARKER..end, "" when nothing remains.
ok("instructions remove keeps prior content",
  removeInstructionsSection("# mine\n\n<!-- open-memex -->\n# OpenMemex memory\n") === "# mine\n");
ok("instructions remove returns empty when wholesale",
  removeInstructionsSection("<!-- open-memex -->\n# OpenMemex memory\n") === "");
ok("instructions remove no-op without marker",
  removeInstructionsSection("# mine\n") === "# mine\n");
// detectInstalledClients with a fully fake env.
const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "memex-bin-"));
fs.writeFileSync(path.join(binDir, "code"), "#!/bin/sh\n");
const detHome = fs.mkdtempSync(path.join(os.tmpdir(), "memex-home-"));
fs.mkdirSync(path.join(detHome, ".cursor"), { recursive: true });
fs.mkdirSync(path.join(detHome, ".config", "opencode"), { recursive: true });
const detRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memex-root-"));
const detEnv = { pathEnv: binDir, home: detHome, platform: "linux" as const, root: detRoot, xdgConfigHome: path.join(detHome, ".config") };
const det = detectInstalledClients(detEnv);
ok("detects vscode via PATH", det.includes("vscode"));
ok("detects cursor via ~/.cursor", det.includes("cursor"));
ok("detects opencode via config dir", det.includes("opencode"));
ok("no visualstudio without .sln", !det.includes("visualstudio"));
// D103: GitHub Copilot CLI / VS Code Copilot harness — bin on PATH or ~/.copilot.
ok("no copilot without bin or ~/.copilot", !det.includes("copilot"));
const cpDetHome = fs.mkdtempSync(path.join(os.tmpdir(), "memex-copilot-"));
fs.mkdirSync(copilotHome(cpDetHome, ""), { recursive: true });
ok("detects copilot via ~/.copilot", detectInstalledClients({ pathEnv: "", home: cpDetHome, platform: "linux", root: cpDetHome, xdgConfigHome: path.join(cpDetHome, ".config"), copilotHomeEnv: "" }).includes("copilot"));
const cpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "memex-copilotbin-"));
fs.writeFileSync(path.join(cpBinDir, "copilot"), "#!/bin/sh\n");
const cpNoHome = fs.mkdtempSync(path.join(os.tmpdir(), "memex-copilotnohome-"));
ok("detects copilot via bin on PATH", detectInstalledClients({ pathEnv: cpBinDir, home: cpNoHome, platform: "linux", root: cpNoHome, xdgConfigHome: path.join(cpNoHome, ".config"), copilotHomeEnv: "" }).includes("copilot"));
ok("copilot $COPILOT_HOME wins over ~/.copilot", copilotHome("/h", "/custom") === "/custom"
  && copilotMcpConfigPath("/h", "/custom") === path.join("/custom", "mcp-config.json")
  && copilotInstructionsPath("/h", "/custom") === path.join("/custom", "copilot-instructions.md"));
ok("copilot defaults to ~/.copilot", copilotMcpConfigPath("/h", "") === path.join("/h", ".copilot", "mcp-config.json"));
ok("copilot launch form is always the registry-matchable npx form",
  resolveCopilotMcpCommand().command === "npx"
  && JSON.stringify(resolveCopilotMcpCommand().args) === JSON.stringify(["-y", "open-memex", "mcp"]));
ok("copilot client aliases normalize", normalizeClient("copilot-cli") === "copilot"
  && normalizeClient("GitHub-Copilot") === "copilot"
  && normalizeClient("visual-studio") === "visualstudio");
ok("copilot skill target is the shared ~/.copilot skills dir",
  skillTargetDir("copilot", { home: "/h", copilotHomeEnv: "" }) === path.join("/h", ".copilot", "skills", "open-memex"));
fs.writeFileSync(path.join(detRoot, "app.sln"), "");
ok("visualstudio detected with .sln", detectInstalledClients(detEnv).includes("visualstudio"));
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "memex-empty-"));
const detEmpty = detectInstalledClients({ pathEnv: "", home: emptyHome, platform: "linux", root: emptyHome, xdgConfigHome: path.join(emptyHome, ".config") });
ok("empty env detects nothing", detEmpty.length === 0);
const winBin = fs.mkdtempSync(path.join(os.tmpdir(), "memex-winbin-"));
fs.writeFileSync(path.join(winBin, "code.cmd"), "@echo off\n");
ok("win32 detects vscode via code.cmd",
  detectInstalledClients({ pathEnv: winBin, home: emptyHome, platform: "win32", root: emptyHome, xdgConfigHome: path.join(emptyHome, ".config") }).includes("vscode"));
for (const d of [fakeHome, binDir, detHome, detRoot, emptyHome, winBin, cpDetHome, cpBinDir, cpNoHome]) fs.rmSync(d, { recursive: true, force: true });
// D55: opencode's native plugin supersedes the skill — init must not install it there.
ok("opencode+global skips skill", shouldInstallSkill("opencode", true) === false);
ok("opencode per-project keeps skill fallback", shouldInstallSkill("opencode", false) === true);
ok("vscode keeps skill", shouldInstallSkill("vscode", true) === true);
ok("cursor keeps skill", shouldInstallSkill("cursor", false) === true);

// D68: display helpers — age tokens, structured lines, truncation notes.
{
  const { ageToken, formatInventoryLine, truncationNote } = await import("../src/retrieve/display.ts");
  const now = Date.UTC(2026, 9, 3, 12, 0, 0);
  ok("ageToken now", ageToken(now - 30_000, now) === "now");
  ok("ageToken days", ageToken(now - 3 * 86_400_000, now) === "3d");
  ok("ageToken old falls back to a date", /^\d{4}-\d{2}-\d{2}$/.test(ageToken(now - 90 * 86_400_000, now)));
  const line = formatInventoryLine(2, {
    id: "01K6AB", type: "fact", snippet: "likes  concise diffs", source: "user",
    created_at: now - 3 * 86_400_000, updated_at: now - 3 * 86_400_000,
    status: "active", review_state: "draft", scope_key: "personal",
  }, "personal", now);
  ok("inventory line is structured", line === "3. [fact] id=01K6AB created=3d source=user — likes concise diffs", line);
  const proj = formatInventoryLine(0, {
    id: "01K6CD", type: "decision", snippet: "ship on fridays", source: "keyword",
    created_at: now - 2 * 86_400_000, updated_at: now - 3_600_000,
    status: "active", review_state: "draft", scope_key: "project__x",
  }, "personal", now);
  ok("inventory line shows project state + late update", proj.includes("[draft]") && proj.includes("updated=1h"), proj);
  ok("truncation note speaks only when cut", truncationNote(20, 54)?.includes("34 more") === true && truncationNote(20, 20) === null);
}

console.log("== D80 index-time expansion ==");
{
  // EN term expands to its group siblings, minus what's already in the text.
  const v1 = expansionVariantsForDoc("Deploy to production only from the release branch.");
  ok("ship expands from deploy", v1.includes("ship"), v1.join(","));
  ok("no dupes of present terms", !v1.includes("deploy") && !v1.includes("release"), v1.join(","));
  ok("function words are not keywords", !v1.includes("to") && !v1.includes("the"), v1.join(","));
  // ZH substring expands both directions: doc has 数据库 → database indexed.
  const v2 = expansionVariantsForDoc("数据库备份每天凌晨两点执行，全量保留三十天。");
  ok("database indexed from 数据库", v2.includes("database"), v2.join(","));
  ok("backup indexed from 备份", v2.includes("backup"), v2.join(","));
  ok("retention indexed from 保留", v2.includes("retention"), v2.join(","));
  // EN doc gets ZH variants: staging → 预发布环境.
  const v3 = expansionVariantsForDoc("The staging environment wipes itself every night at midnight.");
  ok("预发布环境 indexed from staging", v3.includes("预发布环境"), v3.join(","));
  ok("wipes inflects to wipe group", v3.includes("清空"), v3.join(","));
  // Multi-word Latin phrase: regression test.
  const v4 = expansionVariantsForDoc("上线前必须跑完全量回归测试。");
  ok("regression test indexed from 回归测试", v4.includes("regression test"), v4.join(","));
  // Cap bounds index growth.
  const v5 = expansionVariantsForDoc("test deploy bug cache queue api docker config log mock review commit merge branch");
  ok("variant cap respected", v5.length <= MAX_AUTO_VARIANTS, String(v5.length));
  // Empty / no-match input.
  ok("no curated terms → no variants", expansionVariantsForDoc("hello world").length === 0);
}

console.log("== D81 alias-memory query-time expansion ==");
{
  const entries: AliasEntry[] = [
    { id: "a1", scope_key: "personal", alias: "香蕉计划", target: "支付系统重构项目" },
    { id: "a2", scope_key: "personal", alias: "小宝贝", target: "AI agent" },
  ];
  // alias → target.
  const r1 = rewriteQueryOnce("香蕉计划进展如何", entries);
  ok("alias rewrites to target", r1 === "支付系统重构项目进展如何", String(r1));
  // target → alias (bidirectional).
  const r2 = rewriteQueryOnce("支付系统重构项目什么时候评审", entries);
  ok("target rewrites to alias", r2 === "香蕉计划什么时候评审", String(r2));
  // Latin token match (whole token, not substring).
  const r3 = rewriteQueryOnce("ask 小宝贝 for help", entries);
  ok("latin alias rewrites", r3 === "ask AI agent for help", String(r3));
  ok("latin substring does not match", rewriteQueryOnce("association meeting", [{ id: "x", scope_key: "p", alias: "sso", target: "单点登录" }]) === null);
  // No match → null.
  ok("no alias term → null", rewriteQueryOnce("今天天气不错", entries) === null);
  // Depth < 3: at most two expansion rounds.
  const chained: AliasEntry[] = [
    { id: "c1", scope_key: "p", alias: "alpha", target: "beta" },
    { id: "c2", scope_key: "p", alias: "beta", target: "gamma" },
    { id: "c3", scope_key: "p", alias: "gamma", target: "delta" },
  ];
  const plan = planAliasExpansions("alpha status", chained);
  ok("depth capped below 3", plan.length === 2, JSON.stringify(plan));
  // Cycle-safe: alpha↔beta oscillates back to the seen query and stops.
  const cyclic: AliasEntry[] = [
    { id: "x1", scope_key: "p", alias: "alpha", target: "beta" },
    { id: "x2", scope_key: "p", alias: "beta", target: "alpha" },
  ];
  ok("cycle stops", planAliasExpansions("alpha status", cyclic).length <= 1);

  // Normalized-max merge: an alias-side champion (n=1.0) outranks a mediocre
  // literal match (n=0.4) — no down-weighting for being from a later round.
  const merged = mergeRounds([
    [{ id: "lit-best", score: 10 }, { id: "lit-mid", score: 4 }],
    [{ id: "alias-best", score: 5 }, { id: "lit-best", score: 2 }],
  ]);
  const order = merged.map((m) => m.doc.id);
  ok("alias champion ties literal champion", merged[0].score === 1 && merged[1].score === 1, JSON.stringify(merged.map((m) => [m.doc.id, m.score]))),
  ok("multi-round doc wins ties", order[0] === "lit-best", order.join(","));
  ok("alias-only doc keeps full weight", order[1] === "alias-best", order.join(","));
  ok("mediocre literal ranks last", order[2] === "lit-mid", order.join(","));
  // Single round degrades to plain ordering.
  const single = mergeRounds([[{ id: "a", score: 3 }, { id: "b", score: 9 }]]);
  ok("single round orders by score", single[0].doc.id === "b" && single[0].score === 1, JSON.stringify(single.map((m) => [m.doc.id, m.score])));
}

console.log("== D83 expansions BM25 weight + matchedVia ==");
{
  // The weight vector must stay in memories_fts declaration order:
  // [content, tags, aliases, expansions, type, cjk]. A mis-ordered vector
  // silently down-weights the wrong column, so pin the shape.
  ok("BM25_WEIGHTS has one entry per fts column", BM25_WEIGHTS.length === 6, JSON.stringify(BM25_WEIGHTS));
  ok("expansions is index 3", BM25_WEIGHTS[3] === DEFAULT_EXPANSIONS_WEIGHT, JSON.stringify(BM25_WEIGHTS));
  // D83: expansions sits strictly below aliases, so a body match outranks an
  // expansion-only match by construction instead of by tiebreak.
  ok("expansions weighted below aliases", BM25_WEIGHTS[3] < BM25_WEIGHTS[2], `${BM25_WEIGHTS[3]} vs ${BM25_WEIGHTS[2]}`);
  ok("expansions keeps non-zero weight (D80 rescue slice must survive)",
    BM25_WEIGHTS[3] > 0, String(BM25_WEIGHTS[3]));
  ok("body stays the strongest column", BM25_WEIGHTS[0] >= BM25_WEIGHTS[3], JSON.stringify(BM25_WEIGHTS));
}

console.log("== D79 feedback ranking (reuse signal) ==");
{
  const hits = [
    { id: "fresh", score: 20 },
    { id: "zombie", score: 18 },
    { id: "proven", score: 17 },
    { id: "far", score: 5 },
  ];
  const usage = new Map([
    ["fresh", { retrieved: 1, useful: 0 }], // too few samples — must not move
    ["proven", { retrieved: 6, useful: 3 }], // rate 0.5
    ["zombie", { retrieved: 9, useful: 0 }], // enough samples, no useful
  ]);
  const r = applyFeedbackRanking(hits, usage);
  const order = r.ordered.map((h) => h.id).join(",");
  ok("fresh memory keeps its BM25 place (min sample guard)", order.startsWith("fresh"), order);
  // proven starts BELOW zombie on BM25; this assertion fails if the reorder
  // is a no-op (the old fixture already had proven above zombie).
  ok(
    "proven swaps above the higher-BM25 retrieved-only hit",
    order === "fresh,proven,zombie,far",
    `${hits.map((h) => h.id).join(",")} -> ${order}`,
  );
  ok("large score gap is not crossed", r.ordered[3]!.id === "far", order);
  ok("ineligible vs eligible is reported", r.info.get("fresh")!.eligible === false && r.info.get("proven")!.eligible === true);
  ok("reuse rate may exceed 1.0 (signal, not probability)", (() => {
    const x = applyFeedbackRanking(
      [{ id: "a", score: 10 }, { id: "b", score: 9 }],
      new Map([["b", { retrieved: 2, useful: 4 }]]),
    );
    return x.info.get("b")!.rate === 2 && x.ordered[0]!.id === "a"; // 2 < min retrieved
  })());
  ok("min sample is 3 and band is 0.75", FEEDBACK_MIN_RETRIEVED === 3 && DEFAULT_FEEDBACK_BAND_RATIO === 0.75);
  ok("empty usage map changes nothing", (() => {
    const x = applyFeedbackRanking(hits, new Map());
    return x.ordered.map((h) => h.id).join(",") === hits.map((h) => h.id).join(",");
  })());
}

console.log("== D89 working-state note (§3.6) ==");
{
  const {
    workingStatePath,
    writeWorkingState,
    readWorkingState,
    clearWorkingState,
    workingStateBlock,
  } = await import("../src/working-state.ts");
  const savedHome = process.env.OPEN_MEMEX_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "om-wstate-"));
  process.env.OPEN_MEMEX_HOME = home;
  const KEY = "project__wstatetest__abcdef123456";
  const ttlCfg = { ...DEFAULT_CONFIG, workingStateTtlDays: 7 };
  try {
    // Read on a store that was never touched: no polluting directory.
    ok("missing note → null", readWorkingState(KEY, 7) === null);
    ok("read never creates the dir", !fs.existsSync(path.join(home, "working-state")));
    // Write: redact applies (a pasted command secret is masked).
    const w = writeWorkingState(
      KEY,
      "resume deploy; saw key=sk-1234567890abcdefghij1234 in logs",
      7,
      DEFAULT_CONFIG.redactPatterns,
    );
    // NOTE: paths() caches the data root per process, and an earlier section
    // in this file may already have pinned it to its own temp home. Assert
    // the shape (…/working-state/<key>.md), not the absolute prefix.
    ok(
      "write landed under a working-state dir",
      w.filePath.includes(path.join("working-state", `${KEY}.md`)),
      w.filePath,
    );
    ok("secret masked", w.hadSecret && !fs.readFileSync(w.filePath, "utf8").includes("1234567890abcdefghij"));
    const note = readWorkingState(KEY, 7);
    ok("note reads back", note !== null && note.content.includes("resume deploy"));
    ok("ttl stamped from config", note?.ttlDays === 7);
    ok("fresh note not expired", note?.expired === false && note?.ageDays === 0);
    // Frontmatter edit override: the user's per-note ttl survives.
    const raw = fs.readFileSync(w.filePath, "utf8").replace("ttl_days: 7", "ttl_days: 3");
    fs.writeFileSync(w.filePath, raw, "utf8");
    const note2 = readWorkingState(KEY, 7);
    ok("per-note ttl override honored", note2?.ttlDays === 3);
    // Expiry: backdate updated_at past the ttl.
    const stale = fs.readFileSync(w.filePath, "utf8").replace(
      /^updated_at: .*$/m,
      `updated_at: ${new Date(Date.now() - 9 * 86_400_000).toISOString()}`,
    );
    fs.writeFileSync(w.filePath, stale, "utf8");
    const note3 = readWorkingState(KEY, 7);
    ok("aged note expired", note3?.expired === true && note3?.ttlDays === 3 && note3?.ageDays === 9, JSON.stringify(note3));
    // Expired notes never surface; a fresh one does, with the right framing.
    ok("expired note does not surface", workingStateBlock(KEY, "proj", ttlCfg) === null);
    writeWorkingState(KEY, "resume deploy; run smoke tests", 7, []);
    const block = workingStateBlock(KEY, "proj", ttlCfg);
    ok("fresh note surfaces", block !== null && block.includes("resume deploy"), String(block).slice(0, 40));
    ok("block frames it as scratch", block?.includes("not durable knowledge") === true);
    ok("block carries the wrap-up rule", block?.includes("memory_workingstate") === true);
    ok("disabled config never surfaces", workingStateBlock(KEY, "proj", { ...ttlCfg, workingStateEnabled: false }) === null);
    // Clear is honest: gone once, then reports gone.
    ok("clear deletes", clearWorkingState(KEY) === true);
    ok("clear on missing stays true", clearWorkingState(KEY) === true);
    ok("note gone", readWorkingState(KEY, 7) === null);
  } finally {
    if (savedHome === undefined) delete process.env.OPEN_MEMEX_HOME;
    else process.env.OPEN_MEMEX_HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log("== D77-L3 reuse report formatting ==")
{
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    scopeKey: "project__p__x",
    scopeLabel: "this project",
    type: "fact",
    reviewState: "draft",
    status: "active",
    retrieved: 3,
    useful: 1,
    usefulSelf: 1,
    usefulTeam: 0,
    snippet: `snippet ${id}`,
    ...extra,
  });
  const empty = formatReuseReport({
    scopes: [
      { label: "this project", scopeKey: "project__p__x", tracked: 0, retrieved: 0, useful: 0, usefulSelf: 0, usefulTeam: 0, rate: null },
      { label: "personal", scopeKey: "personal", tracked: 0, retrieved: 0, useful: 0, usefulSelf: 0, usefulTeam: 0, rate: null },
    ],
    top: [],
    topTotal: 0,
    zombies: [],
    zombieTotal: 0,
    tracked: 0,
  });
  ok("header always present", empty[0]?.startsWith("Reuse (D77") === true);
  ok("empty state explains how counters fill", empty.some((l) => l.includes("no data yet")));
  ok("empty state omits empty scope rows", !empty.some((l) => l.includes("retrieved 0")));

  const report = {
    scopes: [
      { label: "this project", scopeKey: "project__p__x", tracked: 2, retrieved: 10, useful: 4, usefulSelf: 3, usefulTeam: 1, rate: 0.4 },
      { label: "personal", scopeKey: "personal", tracked: 1, retrieved: 5, useful: 0, usefulSelf: 0, usefulTeam: 0, rate: 0 },
    ],
    top: [entry("01TOP", { useful: 4, usefulSelf: 2, usefulTeam: 2 })],
    topTotal: 1,
    zombies: [entry("01Z1", { retrieved: 9, useful: 0, usefulSelf: 0, usefulTeam: 0, status: "superseded" }), entry("01Z2", { retrieved: 2, useful: 0, usefulSelf: 0, usefulTeam: 0 })],
    zombieTotal: 2,
    tracked: 3,
  };
  const lines = formatReuseReport(report, { entryCap: 1 });
  ok(
    "scope rate rendered as percent with the self/team split (D77)",
    lines.some((l) => l.includes("this project: retrieved 10, useful 4 (self 3, team 1) — 40%")),
  );
  ok("personal scope rendered", lines.some((l) => l.includes("personal: retrieved 5, useful 0 (self 0, team 0) — 0%")));
  ok(
    "top reused renders the split, not just the total",
    lines.some((l) => l.includes("01TOP") && l.includes("(self 2, team 2)")),
  );
  ok("cross-scope entries carry a scope tag", lines.some((l) => l.includes("[this project/fact]")));
  ok("non-active entries are lifecycle-tagged (superseded)", lines.some((l) => l.includes("01Z1") && l.includes("[superseded]")));
  ok("active entries carry no lifecycle tag", !lines.some((l) => l.includes("01TOP") && l.includes("[active]")));
  ok("zombie list rendered", lines.some((l) => l.includes("01Z1")));
  ok("capped list discloses the cut", lines.some((l) => l.includes("… and 1 more")));
  ok(
    "zombie count is the true total, not the shown slice",
    lines.some((l) => l.includes("never confirmed useful): 2")),
  );
}

console.log("== D91 graph: extract / outline / queries / lint ==");
{
  // Deterministic twenty-six-char Crockford ids (no I, L, O, U) so test
  // bodies can embed real id mentions.
  const ID_A = "01AAAAAAAAAAAAAAAAAAAAAAAA";
  const ID_B = "01BBBBBBBBBBBBBBBBBBBBBBBB";
  const ID_C = "01CCCCCCCCCCCCCCCCCCCCCCCC";
  const ID_D = "01DDDDDDDDDDDDDDDDDDDDDDDD";
  const ID_E = "01EEEEEEEEEEEEEEEEEEEEEEEE";
  const node = (over: Partial<Parameters<typeof extractEdges>[0][number]> & { id: string }) => ({
    status: "active",
    type: "fact",
    tags: [] as string[],
    body: "",
    supersedes: null,
    derived_from: null,
    ...over,
  });

  ok("confidence ladder: 1→low, 2→medium, ≥3→high (fixed by D91)",
    sharedTagConfidence(1) === "low" && sharedTagConfidence(2) === "medium" && sharedTagConfidence(3) === "high" && sharedTagConfidence(9) === "high");

  {
    const edges = extractEdges([
      node({ id: ID_B, supersedes: ID_A }),
      node({ id: ID_A }),
      node({ id: ID_C, derived_from: ID_A }),
    ]);
    ok("supersedes edge new→old EXTRACTED/high",
      edges.some((e) => e.from === ID_B && e.to === ID_A && e.type === "supersedes" && e.provenance === "EXTRACTED" && e.confidence === "high"));
    ok("derived-from edge EXTRACTED/high",
      edges.some((e) => e.from === ID_C && e.to === ID_A && e.type === "derived-from" && e.provenance === "EXTRACTED"));
  }

  {
    // D100: "deploy" is carried by four memories here, so it stays on the
    // plain ladder (one shared tag → low) — the discriminative promotion
    // applies only at counts of 2–3.
    const edges = extractEdges([
      node({ id: ID_A, body: `see [[${ID_B}]] for the checklist` }),
      node({ id: ID_B, tags: ["deploy", "ci"] }),
      node({ id: ID_C, tags: ["deploy", "ci"] }),
      node({ id: ID_D, tags: ["deploy"] }),
      node({ id: ID_E, tags: ["deploy"] }),
    ]);
    ok("[[wiki-link]] mention is EXTRACTED/high relates-to",
      edges.some((e) => e.from === ID_A && e.to === ID_B && e.provenance === "EXTRACTED" && e.confidence === "high" && e.via === "wiki-link"));
    ok("two shared tags → INFERRED/medium, canonical pair order",
      edges.some((e) => e.from === ID_B && e.to === ID_C && e.provenance === "INFERRED" && e.confidence === "medium" && e.via === "shared-tag:ci,deploy"));
    ok("one shared tag → INFERRED/low",
      edges.some((e) => ((e.from === ID_B && e.to === ID_D) || (e.from === ID_C && e.to === ID_D)) && e.provenance === "INFERRED" && e.confidence === "low"));
  }

  {
    // D100 (issue #99): a single shared tag joins a topic when it is
    // discriminative — carried by at most 3 active memories. The
    // work-machine case was a ticket tag on exactly two memories
    // (SHRTEC-14741) producing 0 topics.
    const pair = [
      node({ id: ID_A, tags: ["SHRTEC-14741"], body: "QA audit.log is readable", snippet: "QA audit.log is readable" }),
      node({ id: ID_B, tags: ["SHRTEC-14741"], body: "NYL daily SSO report", snippet: "NYL daily SSO report" }),
    ];
    const pairEdges = extractEdges(pair);
    ok("one shared tag on exactly 2 memories → INFERRED/medium (D100)",
      pairEdges.some((e) => e.type === "relates-to" && e.provenance === "INFERRED" && e.confidence === "medium" && e.via === "shared-tag:SHRTEC-14741"),
      JSON.stringify(pairEdges));
    const pairOutline = renderOutline(pair, pairEdges, { maxLines: 10 });
    ok("discriminative pair forms one topic named by the tag",
      pairOutline.topics.length === 1 && pairOutline.topics[0]!.name === "SHRTEC-14741" && pairOutline.topics[0]!.size === 2 && pairOutline.outsideCount === 0,
      JSON.stringify(pairOutline.lines));

    // Three memories on one tag (count 3): every pair is medium, one
    // topic of three — the ordinary ticket shape (pair plus one more).
    const trio = [
      node({ id: ID_A, tags: ["ticket-9"], body: "first note", snippet: "first note" }),
      node({ id: ID_B, tags: ["ticket-9"], body: "second note", snippet: "second note" }),
      node({ id: ID_C, tags: ["ticket-9"], body: "third note", snippet: "third note" }),
    ];
    const trioEdges = extractEdges(trio);
    ok("one shared tag on 3 memories → every pair medium (D100)",
      trioEdges.filter((e) => e.type === "relates-to").every((e) => e.confidence === "medium") &&
        trioEdges.filter((e) => e.type === "relates-to").length === 3,
      JSON.stringify(trioEdges));
    const trioOutline = renderOutline(trio, trioEdges, { maxLines: 10 });
    ok("trio forms one topic of three",
      trioOutline.topics.length === 1 && trioOutline.topics[0]!.size === 3,
      JSON.stringify(trioOutline.lines));

    // The `keyword` tag is provenance, not subject matter: two memories
    // sharing only it get no edge at all (D100).
    const kwOnly = extractEdges([
      node({ id: ID_A, tags: ["keyword"], body: "first capture" }),
      node({ id: ID_B, tags: ["keyword"], body: "second capture" }),
    ]);
    ok("memories sharing only the keyword tag get no edge (D100)",
      kwOnly.length === 0, JSON.stringify(kwOnly));

    // And it never names a topic: a pair sharing a rare tag plus the
    // legacy keyword tag is named by the rare tag.
    const kwLegacy = [
      node({ id: ID_A, tags: ["keyword", "alpha"], body: "alpha one", snippet: "alpha one" }),
      node({ id: ID_B, tags: ["keyword", "alpha"], body: "alpha two", snippet: "alpha two" }),
    ];
    const kwLegacyOutline = renderOutline(kwLegacy, extractEdges(kwLegacy), { maxLines: 10 });
    ok("topic is named by the rare tag, not keyword (D100)",
      kwLegacyOutline.topics.length === 1 && kwLegacyOutline.topics[0]!.name === "alpha",
      JSON.stringify(kwLegacyOutline.lines));
  }

  {
    // A bare ULID in prose is an INFERRED edge (D91/§20.3): the writer
    // typed an id but did not mark it as a link, so it is never presented
    // as evidence the source stated a relationship.
    const edges = extractEdges([
      node({ id: ID_A, body: `follow up ${ID_B} when parser lands` }),
      node({ id: ID_B }),
    ]);
    ok("bare ULID mention is INFERRED/high relates-to",
      edges.some((e) => e.from === ID_A && e.to === ID_B && e.type === "relates-to" && e.provenance === "INFERRED" && e.confidence === "high" && e.via === "body-mention"),
      JSON.stringify(edges));
  }

  {
    // Exhaustive collapse: an EXTRACTED body-mention wins the pair over
    // the INFERRED shared-tag edge.
    const edges = extractEdges([
      node({ id: ID_A, body: `as in [[${ID_B}]], deploy first`, tags: ["deploy", "ci", "ops"] }),
      node({ id: ID_B, tags: ["deploy", "ci", "ops"] }),
    ]);
    const rel = edges.filter((e) => e.type === "relates-to");
    ok("one relates-to per pair, EXTRACTED wins",
      rel.length === 1 && rel[0]!.from === ID_A && rel[0]!.to === ID_B && rel[0]!.provenance === "EXTRACTED",
      JSON.stringify(rel));
  }

  {
    const edges = extractEdges([
      node({ id: ID_A, body: `self ${ID_A} ignore` }),
      node({ id: ID_B, status: "superseded", empty: undefined } as never),
    ]);
    ok("self-mention not extracted", !edges.some((e) => e.type === "relates-to" && e.from === ID_A));
    ok("superseded memory contributes no tag inference", edges.every((e) => e.provenance !== "INFERRED"));
  }

  {
    // Crockford excludes L (as well as I/O/U): a 26-char all-caps word
    // containing L is a word, not an id — it must never become EXTRACTED
    // evidence. Regression for the [0-9A-HJ-NP-TV-Z] class bug.
    const edges = extractEdges([
      node({ id: ID_A, body: "FLATBATTERYWELLSXXQZABCDEF flagged" }),
      node({ id: ID_B }),
    ]);
    ok(
      "L-containing 26-char word is not a body mention",
      !edges.some((e) => e.type === "relates-to" && e.from === ID_A),
      JSON.stringify(edges),
    );
  }

  {
    // Determinism: the same build twice must agree byte for byte.
    const input = [
      node({ id: ID_A, tags: ["a", "b"], body: `ref ${ID_B}` }),
      node({ id: ID_B, tags: ["a", "b"] }),
      node({ id: ID_C, tags: ["b"] }),
    ];
    ok("two builds over the same data sort identically",
      JSON.stringify(extractEdges(input)) === JSON.stringify(extractEdges([...input].reverse())));
  }

  console.log("  == outline: no universal-tag collapse ==");
  {
    // Five active memories all tagged "legacy" (a universal tag — every
    // pair shares exactly ONE tag, so every inferred pair edge is low);
    // plus two real topics via extra tags. Result: the store must NOT
    // fuse into one "legacy (5)" topic.
    const outlineNodes = [
      node({ id: ID_A, tags: ["legacy", "deploy", "ci"], body: "deploy is ci-gated", snippet: "deploy is ci-gated" }),
      node({ id: ID_B, tags: ["legacy", "deploy", "ci"], body: "deploy is manual", snippet: "deploy is manual" }),
      node({ id: ID_C, tags: ["legacy", "editor", "parser"], body: "editor parsing", snippet: "editor parsing" }),
      node({ id: ID_D, tags: ["legacy", "editor", "parser"], body: "parser rewrite", snippet: "parser rewrite" }),
      // Legacy-only: one shared tag is the low band, which never joins topics.
      node({ id: ID_E, tags: ["legacy"], body: `shared ${ID_B}` }),
    ];
    const outlineEdges = extractEdges(outlineNodes);
    ok("universal-tag pairs stay in the low band",
      outlineEdges
        .filter((e) => e.type === "relates-to" && e.via === "shared-tag:legacy")
        .every((e) => e.confidence === "low"),
      JSON.stringify(outlineEdges.filter((e) => e.provenance === "INFERRED").map((e) => e.via)));
    const r = renderOutline(outlineNodes, outlineEdges, { maxLines: 10 });
    ok("two distinct topics survive the universal tag",
      r.topics.length === 2 && r.topics.every((t) => t.name !== "legacy"),
      JSON.stringify(r.topics.map((t) => t.name)));
    ok("no topic spans five memories (the store did not fuse)",
      r.topics.every((t) => t.size === 2), r.lines.join("\n"));
    ok("legacy-only memory is outside every topic and disclosed",
      r.outsideCount === 1 && r.lines.some((l) => l.includes("1 memory not in any topic")),
      r.lines.join("\n"));
    ok("topic lines carry truncated one-liners", r.lines.some((l) => l.includes("deploy is manual")));
    ok("outline is capped in units of memory-not-topic disclosure",
      r.exposureIds.length > 0 && r.exposureIds.every((id) => r.topics.some((t) => t.snippetIds.includes(id))));
  }

  console.log("  == outline: cap and disclosure ==");
  {
    const nodes: ReturnType<typeof node>[] = [];
    const edges: Parameters<typeof renderOutline>[1] = [];
    for (let i = 0; i < 4; i++) {
      const a = `${i}AAAAAAA${ID_A.slice(8)}`;
      const b = `${i}BBBBBBB${ID_B.slice(8)}`;
      nodes.push(node({ id: a, tags: [`t${i}`], body: "" }));
      nodes.push(node({ id: b, tags: [`t${i}`], body: "" }));
      edges.push({ from: a, to: b, type: "relates-to", provenance: "INFERRED", confidence: "medium", via: `shared-tag:t${i}` });
    }
    const r = renderOutline(nodes, edges, { maxLines: 2 });
    ok("cap respected", r.lines.length === 3); // 2 topics + the cut disclosure
    ok("cut disclosed", r.lines.some((l) => l.includes("2 more topics not shown")));
  }

  console.log("  == queries ==");
  {
    const nodeIds = [ID_A, ID_B, ID_C, ID_D];
    const edges: Parameters<typeof graphNeighbours>[1] = [
      { from: ID_A, to: ID_B, type: "relates-to", provenance: "EXTRACTED", confidence: "high", via: "body-mention" },
      { from: ID_B, to: ID_C, type: "relates-to", provenance: "INFERRED", confidence: "medium", via: "shared-tag:deploy" },
      { from: ID_C, to: ID_E as never, type: "relates-to", provenance: "EXTRACTED", confidence: "high", via: "body-mention" },
    ];
    const nb = graphNeighbours(ID_A, edges, nodeIds, { maxDepth: 1 });
    ok("depth-1 neighbour traversal", nb.length === 1 && nb[0]!.id === ID_B && nb[0]!.via.provenance === "EXTRACTED");
    const nb2 = graphNeighbours(ID_A, edges, nodeIds, { maxDepth: 2 });
    ok("depth-2 reaches two hops", nb2.length === 2 && nb2[1]!.id === ID_C && nb2[1]!.via.provenance === "INFERRED");
    const p = shortestPath(ID_A, ID_C, edges, nodeIds);
    ok("shortest path found through the chain with edge receipts",
      p.found && p.hops.length === 2 && p.hops[0]!.from === ID_A && p.hops[1]!.to === ID_C,
      JSON.stringify(p));
    const miss = shortestPath(ID_A, "01ZZZZZZZZZZZZZZZZZZZZZZZZ", edges, nodeIds);
    ok("path to a node outside the set fails cleanly", !miss.found && miss.hops.length === 0);
    const dangling = graphNeighbours(ID_A, edges, nodeIds, { maxDepth: 3 });
    ok("traversal never crosses into a missing node", !dangling.some((h) => h.id === ID_E));
  }

  console.log("  == lint ==");
  {
    const nodeIds: Parameters<typeof lintGraph>[0] = [
      node({ id: ID_A, body: "deploy checklist: build, sign, upload" }),
      node({ id: ID_B, status: "superseded", body: "deploy checklist: build, sign, upload" }),
      node({ id: ID_C }),
    ];
    const edges: Parameters<typeof lintGraph>[1] = [
      { from: ID_C, to: "01FFFFFFFFFFFFFFFFFFFFFFFF", type: "relates-to", provenance: "EXTRACTED", confidence: "high", via: "body-mention" },
    ];
    const f = lintGraph(nodeIds, edges);
    ok("orphan reported for the active, unlinked memory", f.some((x) => x.kind === "orphan" && x.id === ID_A));
    ok("dangling edge reported with the missing id", f.some((x) => x.kind === "dangling-edge" && x.other === "01FFFFFFFFFFFFFFFFFFFFFFFF"));
    ok("stale detected: active near-duplicate of superseded", f.some((x) => x.kind === "stale" && x.id === ID_A && x.other === ID_B));

    const chainEdges: Parameters<typeof lintGraph>[1] = [
      { from: ID_A, to: ID_B, type: "supersedes", provenance: "EXTRACTED", confidence: "high", via: "frontmatter" },
    ];
    const cf = lintGraph(nodeIds, chainEdges);
    ok("D78: an intentional supersede-chain duplicate is not stale",
      !cf.some((x) => x.kind === "stale" && x.id === ID_A && x.other === ID_B));
  }
}

console.log("== LLM half: semantic-edge fixture + deterministic baseline ==");
{
  // Locked, human-labeled fixture (§7, spec docs/design/llm-half.md):
  // 20 memory pairs, each labeled supports / contradicts / neither with
  // the deciding spans quoted verbatim. The deterministic half cannot see
  // any of these pairs — that blindness IS the baseline, measured below
  // rather than asserted: these pairs are the work the LLM half exists
  // to do. CI never measures model precision on this fixture (no client
  // in v1): the admissibility check's logic is tested with canned
  // verdicts once the check lands; model precision is an external
  // observation with labels hidden from the judge (recall floor 0.5, §7).
  const sid = (n: number) => `01${String(n).padStart(24, "0")}`;
  const snode = (id: string, body: string) => ({
    id,
    status: "active",
    type: "fact",
    tags: [] as string[],
    body,
    supersedes: null,
    derived_from: null,
  });
  type Label = "supports" | "contradicts" | "neither";
  const pairs: Array<{
    a: ReturnType<typeof snode>;
    b: ReturnType<typeof snode>;
    label: Label;
    spanA: string;
    spanB: string;
  }> = [
    // supports (7) — A gives a reason, evidence, or precedent for B.
    { a: snode(sid(1), "Deploy is ci-gated: the pipeline must pass before any production push."), b: snode(sid(2), "Tuesday's release was blocked because CI was red."), label: "supports", spanA: "ci-gated", spanB: "blocked because CI was red" },
    { a: snode(sid(3), "The outline joins topics only by medium+ edges; low-band pairs never fuse topics."), b: snode(sid(4), "The legacy-only memory stayed outside every topic in the outline."), label: "supports", spanA: "low-band pairs never fuse topics", spanB: "stayed outside every topic" },
    { a: snode(sid(5), "Smoke tests run with --experimental-strip-types; development has no build step."), b: snode(sid(6), "CI runs smoke-pure.ts directly under Node 22 with no compile."), label: "supports", spanA: "no build step", spanB: "directly under Node 22 with no compile" },
    { a: snode(sid(7), "Personal scope never leaves the machine: no sync, no share."), b: snode(sid(8), "The share-server design keeps personal memories local-only."), label: "supports", spanA: "never leaves the machine", spanB: "keeps personal memories local-only" },
    { a: snode(sid(9), "A supersede keeps the old file and flips its status; chains are never hand-edited."), b: snode(sid(10), "The audit completed a dangling supersede pointer on read instead of editing frontmatter."), label: "supports", spanA: "never hand-edited", spanB: "instead of editing frontmatter" },
    { a: snode(sid(11), "Embeddings are opt-in only: BM25 retrieves, rerank is cross-lingual only."), b: snode(sid(12), "The rerank gate measured cross-lingual R@1 from 0% to 33.3% with the same-language slice untouched."), label: "supports", spanA: "rerank is cross-lingual only", spanB: "cross-lingual R@1 from 0% to 33.3%" },
    { a: snode(sid(13), "Keep the retry budget at 3 attempts; a fourth attempt never recovered a deploy last quarter."), b: snode(sid(14), "The retry budget was set to 3 after the October incident review."), label: "supports", spanA: "retry budget at 3 attempts", spanB: "retry budget was set to 3" },
    // contradicts (6) — A asserts the opposite of B.
    // C1 is the low-overlap pair the spec requires: "Use X" vs "Never use X"
    // shares almost no wording, so a lexical-overlap candidate generator
    // (threshold 0.8) misses it — the candidate order must rank
    // canonical_ref / rare-tag pairs first (§4).
    { a: snode(sid(15), "Use the staging queue for every deploy."), b: snode(sid(16), "Never route deploys through the staging queue."), label: "contradicts", spanA: "Use the staging queue for every deploy", spanB: "Never route deploys through the staging queue" },
    { a: snode(sid(17), "The graph covers the project scope only; personal scope never graphs."), b: snode(sid(18), "Personal memories should appear in the graph outline."), label: "contradicts", spanA: "personal scope never graphs", spanB: "Personal memories should appear in the graph outline" },
    { a: snode(sid(19), "Init asks once; the answer gates all three pieces."), b: snode(sid(20), "Each piece asks separately at init."), label: "contradicts", spanA: "Init asks once", spanB: "Each piece asks separately at init" },
    { a: snode(sid(21), "A declined concept is not re-proposed until a new citing memory arrives."), b: snode(sid(22), "Re-propose declined concepts on every lint run."), label: "contradicts", spanA: "not re-proposed until a new citing memory arrives", spanB: "Re-propose declined concepts on every lint run" },
    { a: snode(sid(23), "Stale pages are never auto-deleted."), b: snode(sid(24), "Delete stale pages automatically on rebuild."), label: "contradicts", spanA: "never auto-deleted", spanB: "Delete stale pages automatically" },
    { a: snode(sid(25), "The plugin adds no model client in v1."), b: snode(sid(26), "The plugin should call the model directly for semantic edges."), label: "contradicts", spanA: "adds no model client in v1", spanB: "call the model directly" },
    // neither (7) — related or not, but neither supports nor contradicts.
    { a: snode(sid(27), "The retry budget is 3 attempts."), b: snode(sid(28), "The deploy checklist has five steps."), label: "neither", spanA: "retry budget is 3 attempts", spanB: "deploy checklist has five steps" },
    { a: snode(sid(29), "Outline topics join on medium+ edges."), b: snode(sid(30), "The smoke suite runs under Node 22."), label: "neither", spanA: "topics join on medium+ edges", spanB: "runs under Node 22" },
    { a: snode(sid(31), "We ship alphas with npm publish --tag alpha."), b: snode(sid(32), "The MCP server runs over stdio."), label: "neither", spanA: "npm publish --tag alpha", spanB: "runs over stdio" },
    { a: snode(sid(33), "Capture length nudge is a hint, never a refusal."), b: snode(sid(34), "Keyword capture fires on chat.message."), label: "neither", spanA: "a hint, never a refusal", spanB: "fires on chat.message" },
    { a: snode(sid(35), "The D77 counters live in index.db, never in frontmatter."), b: snode(sid(36), "The reuse report shows zombies per scope."), label: "neither", spanA: "never in frontmatter", spanB: "shows zombies per scope" },
    { a: snode(sid(37), "A page without sources is invalid."), b: snode(sid(38), "The wiki directory is excluded from export unless --all."), label: "neither", spanA: "without sources is invalid", spanB: "excluded from export unless --all" },
    { a: snode(sid(39), "The agent loop holds the model; the plugin holds no client."), b: snode(sid(40), "The judge model is gemini-3-flash-preview."), label: "neither", spanA: "the plugin holds no client", spanB: "judge model is gemini-3-flash-preview" },
  ];

  const allNodes = pairs.flatMap((p) => [p.a, p.b]);
  ok("fixture: 20 pairs, 7 supports / 6 contradicts / 7 neither",
    pairs.length === 20 &&
      pairs.filter((p) => p.label === "supports").length === 7 &&
      pairs.filter((p) => p.label === "contradicts").length === 6 &&
      pairs.filter((p) => p.label === "neither").length === 7);
  ok("fixture: 40 distinct node ids",
    new Set(allNodes.map((n) => n.id)).size === 40);
  ok("fixture: every deciding span resolves verbatim in its own body",
    pairs.every((p) => p.a.body.includes(p.spanA) && p.b.body.includes(p.spanB)));
  ok("fixture: every body is non-empty",
    allNodes.every((n) => n.body.length > 0));

  // Baseline: the deterministic half's answer on these pairs is no edge.
  // extractEdges has no lexical similarity — only supersede chains,
  // derived-from, body mentions, and shared tags — and the fixture nodes
  // carry none of those between any pair, so the baseline is zero edges.
  const baseEdges = extractEdges(allNodes);
  ok("baseline: deterministic half sees no edge between any labeled pair",
    pairs.every((p) =>
      !baseEdges.some((e) =>
        (e.from === p.a.id && e.to === p.b.id) || (e.from === p.b.id && e.to === p.a.id))),
    JSON.stringify(baseEdges));
  ok("baseline: zero edges over the whole fixture corpus",
    baseEdges.length === 0, JSON.stringify(baseEdges));

  // The C1 pair is the reason candidate order matters: its token overlap
  // sits far below the 0.8 lexical threshold, so overlap-first ranking
  // would never surface it.
  const tokens = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const c1 = pairs.find((p) => p.label === "contradicts")!;
  const ta = tokens(c1.a.body);
  const tb = tokens(c1.b.body);
  const inter = [...ta].filter((t) => tb.has(t)).length;
  const union = new Set([...ta, ...tb]).size;
  ok("fixture: low-overlap contradiction pair sits below the 0.8 threshold",
    inter / union < 0.8, `jaccard=${(inter / union).toFixed(2)}`);
}

console.log("  == LLM half: admissibility check + verdict ingress (canned verdicts) ==");
{
  // §7a: CI tests the check's logic with canned verdicts — endpoints,
  // span resolution, drop rules. Model precision is an external
  // observation (labels hidden from the judge), never measured here.
  // The fixture pairs above are re-declared here in miniature so this
  // block reads standalone: same ids, bodies, and deciding spans.
  const sid = (n: number) => `01${String(n).padStart(24, "0")}`;
  const snode = (id: string, body: string, over: Record<string, unknown> = {}) => ({
    id,
    status: "active",
    type: "fact",
    tags: [] as string[],
    body,
    supersedes: null,
    derived_from: null,
    ...over,
  });
  const rel = (label: "supports" | "contradicts", spanA: string, spanB: string) =>
    label === "supports"
      ? `"${spanA}" supports "${spanB}" because the first states the rule the second applies.`
      : `"${spanA}" contradicts "${spanB}": the first says "${spanA}", the second says "${spanB}".`;
  const verdictFor = (
    a: ReturnType<typeof snode>,
    b: ReturnType<typeof snode>,
    label: "supports" | "contradicts",
    spanA: string,
    spanB: string,
  ): SemanticVerdict => ({
    from: a.id,
    to: b.id,
    type: label,
    spanFrom: spanA,
    spanTo: spanB,
    relation: rel(label, spanA, spanB),
  });

  const cases: Array<{
    a: ReturnType<typeof snode>;
    b: ReturnType<typeof snode>;
    label: "supports" | "contradicts";
    spanA: string;
    spanB: string;
  }> = [
    { a: snode(sid(1), "Deploy is ci-gated: the pipeline must pass before any production push."), b: snode(sid(2), "Tuesday's release was blocked because CI was red."), label: "supports", spanA: "ci-gated", spanB: "blocked because CI was red" },
    { a: snode(sid(5), "Smoke tests run with --experimental-strip-types; development has no build step."), b: snode(sid(6), "CI runs smoke-pure.ts directly under Node 22 with no compile."), label: "supports", spanA: "no build step", spanB: "directly under Node 22 with no compile" },
    { a: snode(sid(15), "Use the staging queue for every deploy."), b: snode(sid(16), "Never route deploys through the staging queue."), label: "contradicts", spanA: "Use the staging queue for every deploy", spanB: "Never route deploys through the staging queue" },
    { a: snode(sid(25), "The plugin adds no model client in v1."), b: snode(sid(26), "The plugin should call the model directly for semantic edges."), label: "contradicts", spanA: "adds no model client in v1", spanB: "call the model directly" },
  ];
  const allNodes = cases.flatMap((c) => [c.a, c.b]);
  const results = cases.map((c) =>
    checkAdmissibility(verdictFor(c.a, c.b, c.label, c.spanA, c.spanB), allNodes),
  );
  ok("check: well-formed canned verdicts (supports + contradicts) are admissible",
    results.every((r) => r.admissible), JSON.stringify(results.map((r) => r.reason)));
  ok("check: model-generated edges cap at medium even with a confident model verdict",
    results.every((r) => r.cappedConfidence === "medium") &&
      checkAdmissibility(
        { ...verdictFor(cases[0]!.a, cases[0]!.b, "supports", cases[0]!.spanA, cases[0]!.spanB), modelConfidence: "0.95" },
        allNodes,
      ).cappedConfidence === "medium");

  // Drop rules, one per spec rule.
  const v0 = verdictFor(cases[0]!.a, cases[0]!.b, "supports", cases[0]!.spanA, cases[0]!.spanB);
  ok("check: retracted endpoint is dropped, not warned",
    !checkAdmissibility(v0, [{ ...cases[0]!.a, status: "retracted" }, cases[0]!.b]).admissible);
  ok("check: archived endpoint is dropped",
    !checkAdmissibility(v0, [cases[0]!.a, { ...cases[0]!.b, status: "archived" }]).admissible);
  ok("check: unknown endpoint is dropped",
    !checkAdmissibility({ ...v0, to: sid(99) }, allNodes).admissible);
  ok("check: paraphrased span (not verbatim) is dropped",
    !checkAdmissibility({ ...v0, spanFrom: "ci gated" }, allNodes).admissible);
  ok("check: empty span is dropped",
    !checkAdmissibility({ ...v0, spanFrom: "  " }, allNodes).admissible);
  ok("check: two-sentence relation is dropped",
    !checkAdmissibility({ ...v0, relation: `${rel("supports", cases[0]!.spanA, cases[0]!.spanB)} It really is.` }, allNodes).admissible);
  ok("check: relation that does not quote both spans is dropped",
    !checkAdmissibility({ ...v0, relation: "The first supports the second because the rule explains it." }, allNodes).admissible);
  ok("check: self-edge is dropped",
    !checkAdmissibility({ ...v0, to: v0.from }, allNodes).admissible);
  ok("check: unknown edge type is dropped",
    !checkAdmissibility({ ...v0, type: "relates-to" as SemanticVerdict["type"] }, allNodes).admissible);
  const vc = verdictFor(cases[2]!.a, cases[2]!.b, "contradicts", cases[2]!.spanA, cases[2]!.spanB);
  ok("check: contradicts with resolution superseded-by is dropped as redundant",
    !checkAdmissibility({ ...vc, resolution: "superseded-by" }, allNodes).admissible);
  ok("check: contradicts across a supersede chain is dropped as redundant",
    !checkAdmissibility(vc, [
      { ...cases[2]!.a, supersedes: cases[2]!.b.id },
      cases[2]!.b,
    ]).admissible);
  // Review round 2: a two-hop chain is redundant too (the spec says
  // "chain", not "direct link").
  const chA = snode(sid(41), "Use the staging queue for every deploy.");
  const chB = snode(sid(42), "Use the staging queue only for canary deploys.");
  const chC = snode(sid(43), "Never route deploys through the staging queue.");
  ok("check: contradicts across a two-hop supersede chain is dropped as redundant",
    !checkAdmissibility(
      { from: chA.id, to: chC.id, type: "contradicts", spanFrom: "Use the staging queue for every deploy", spanTo: "Never route deploys through the staging queue", relation: rel("contradicts", "Use the staging queue for every deploy", "Never route deploys through the staging queue") },
      [{ ...chA, supersedes: chB.id }, { ...chB, supersedes: chC.id }, chC],
    ).admissible);
  // Review round 2: identical spans must be quoted twice.
  const idA = snode(sid(44), "The rule is ci-gated.");
  const idB = snode(sid(45), "The block is ci-gated too.");
  ok("check: identical spans quoted once only name one side",
    !checkAdmissibility(
      { from: idA.id, to: idB.id, type: "supports", spanFrom: "ci-gated", spanTo: "ci-gated", relation: `"ci-gated" supports the block.` },
      [idA, idB],
    ).admissible);
  ok("check: identical spans quoted twice are admissible",
    checkAdmissibility(
      { from: idA.id, to: idB.id, type: "supports", spanFrom: "ci-gated", spanTo: "ci-gated", relation: `"ci-gated" supports "ci-gated" because the same rule is cited on both sides.` },
      [idA, idB],
    ).admissible);
  ok("check: unknown resolution value is dropped",
    !checkAdmissibility({ ...vc, resolution: "resolved" as SemanticVerdict["resolution"] }, allNodes).admissible);
  ok("check: resolution is ignored for supports (rule 4 is contradicts-only)",
    checkAdmissibility({ ...v0, resolution: "superseded-by" }, allNodes).admissible);

  // Review round 1: Chinese terminators, span-final terminators, and
  // substring spans.
  const zhA = snode(sid(31), "部署走 ci-gated：流水线通过后才能推生产。");
  const zhB = snode(sid(32), "周二的发布被拦下了，因为 CI 红了。");
  const zhV: SemanticVerdict = {
    from: zhA.id, to: zhB.id, type: "supports",
    spanFrom: "ci-gated", spanTo: "因为 CI 红了",
    relation: `"ci-gated" 支持 "因为 CI 红了" 因为前者是后者遵循的规则。`,
  };
  ok("check: a Chinese relation ending with 。 is one sentence",
    checkAdmissibility(zhV, [zhA, zhB]).admissible);
  ok("check: a Chinese two-sentence relation is dropped",
    !checkAdmissibility({ ...zhV, relation: `"ci-gated" 支持 "因为 CI 红了" 因为前者是后者遵循的规则。再补一句。` }, [zhA, zhB]).admissible);
  ok("check: a terminator at the end of a span still ends the sentence",
    checkAdmissibility(
      { ...v0, spanTo: "blocked because CI was red.", relation: `"ci-gated" supports "blocked because CI was red."` },
      allNodes,
    ).admissible);
  const subA = snode(sid(33), "Deploy is CI was red today, holding the release.");
  const subB = snode(sid(34), "Blocked: CI was red. Retry after the pipeline goes green.");
  const subV: SemanticVerdict = {
    from: subA.id, to: subB.id, type: "supports",
    spanFrom: "CI was red", spanTo: "CI was red.",
    relation: `"CI was red" supports "CI was red." because the first states the rule the second applies.`,
  };
  ok("check: a span that is a substring of the other does not corrupt the count",
    checkAdmissibility(subV, [subA, subB]).admissible);
  ok("check: the substring-span verdict still drops on a second sentence",
    !checkAdmissibility(
      { ...subV, relation: `"CI was red" supports "CI was red." because the first states the rule. It really is.` },
      [subA, subB],
    ).admissible);

  // The memory_add / memory_propose refusal detector (§4): only the full
  // structured shape matches — prose about support never does.
  ok("refusal: a JSON body carrying the full verdict shape is an edge verdict",
    looksLikeEdgeVerdict(JSON.stringify(v0)));
  ok("refusal: prose mentioning support is not an edge verdict",
    !looksLikeEdgeVerdict("Deploy is ci-gated, which supports blocking the release when CI is red."));
  ok("refusal: partial JSON (missing spans) is not an edge verdict",
    !looksLikeEdgeVerdict(JSON.stringify({ from: v0.from, to: v0.to, type: "supports" })));
  ok("refusal: a non-verdict edge type in JSON is not an edge verdict",
    !looksLikeEdgeVerdict(JSON.stringify({ ...v0, type: "relates-to" })));
}

console.log("  == LLM half, second slice: candidate generation (pure) ==");
{
  // §4: deterministic candidates, ranked (canonical-ref / rare-tag
  // first, lexical overlap second), capped per run. No model, no DB —
  // the caller passes the stored edges and the queue pairs to exclude.
  const cid = (n: number) => `02${String(n).padStart(24, "0")}`;
  const cnode = (id: string, body: string, over: Partial<GraphNode> = {}): GraphNode => ({
    id,
    status: "active",
    type: "fact",
    tags: [],
    body,
    supersedes: null,
    derived_from: null,
    ...over,
  });
  const noEdge: GraphEdge[] = [];
  const none = new Set<string>();

  // §7's no-shared-wording contradiction pair: "Use X" vs "Never use X"
  // shares no wording (overlap ≈ 0.27), so overlap alone misses it —
  // the shared canonical_ref is what proposes it, rank first.
  const refA = cnode(cid(1), "Use the staging queue for every deploy.", { canonicalRef: "docs/design/pingpilot.md" });
  const refB = cnode(cid(2), "Never route deploys through the staging queue.", { canonicalRef: "docs/design/pingpilot.md" });
  const refR = findSemanticCandidates([refA, refB], noEdge, none, CANDIDATE_CAP_DEFAULT);
  ok("candidates: a no-shared-wording pair sharing a canonical_ref is proposed first",
    refR.total === 1 && refR.candidates[0]!.reason === "canonical-ref" &&
      refR.candidates[0]!.detail === "canonical-ref:docs/design/pingpilot.md",
    JSON.stringify(refR));

  // A shared rare tag (carried by ≤ 3 active memories) proposes rank 1.
  const tagA = cnode(cid(3), "The oncall runbook lives in the team wiki.", { tags: ["SHRTEC-14741"] });
  const tagB = cnode(cid(4), "PagerDuty routes the midnight page to whoever is on call.", { tags: ["SHRTEC-14741"] });
  const tagR = findSemanticCandidates([tagA, tagB], noEdge, none, CANDIDATE_CAP_DEFAULT);
  ok("candidates: a pair sharing a rare tag is proposed first",
    tagR.total === 1 && tagR.candidates[0]!.reason === "rare-tag" &&
      tagR.candidates[0]!.detail === "rare-tag:SHRTEC-14741",
    JSON.stringify(tagR));

  // A common tag (4+ memories) is shared vocabulary, not a rare link.
  const commonBodies = [
    "The office wifi password rotates on the first Monday.",
    "Lunch orders go through the team channel by eleven.",
    "Parking validation lives at the front desk drawer.",
    "The printer on floor two needs toner every month.",
  ];
  const common = commonBodies.map((body, i) =>
    cnode(cid(5 + i), body, { tags: ["deploy"] }));
  ok("candidates: a tag on 4+ memories proposes nothing by itself",
    findSemanticCandidates(common, noEdge, none, CANDIDATE_CAP_DEFAULT).total === 0);

  // The `keyword` provenance tag never links memories (D100).
  const kwA = cnode(cid(9), "First keyword capture about the office wifi.", { tags: ["keyword"] });
  const kwB = cnode(cid(10), "Second keyword capture about the lunch menu.", { tags: ["keyword"] });
  ok("candidates: a shared keyword tag proposes nothing",
    findSemanticCandidates([kwA, kwB], noEdge, none, CANDIDATE_CAP_DEFAULT).total === 0);

  // High lexical overlap (≥ 0.8) proposes rank 2.
  const ovA = cnode(cid(11), "Deploy is ci-gated: the pipeline must pass before any production push.");
  const ovB = cnode(cid(12), "Deploy is ci-gated: the pipeline must pass before any production push to staging.");
  const ovR = findSemanticCandidates([ovA, ovB], noEdge, none, CANDIDATE_CAP_DEFAULT);
  ok("candidates: a high-overlap pair is proposed second",
    ovR.total === 1 && ovR.candidates[0]!.reason === "overlap" &&
      (ovR.candidates[0]!.overlap ?? 0) >= 0.8,
    JSON.stringify(ovR));
  // Rank 1 wins when a pair qualifies for both.
  const bothR = findSemanticCandidates(
    [cnode(ovA.id, ovA.body, { canonicalRef: "docs/design/pingpilot.md" }), cnode(ovB.id, ovB.body, { canonicalRef: "docs/design/pingpilot.md" })],
    noEdge, none, CANDIDATE_CAP_DEFAULT,
  );
  ok("candidates: a pair qualifying for both ranks reports the rank-1 reason",
    bothR.total === 1 && bothR.candidates[0]!.reason === "canonical-ref");

  // A pair already sharing an edge needs no proposal.
  const edgeR = findSemanticCandidates(
    [ovA, ovB],
    [{ from: ovA.id, to: ovB.id, type: "relates-to", provenance: "INFERRED", confidence: "low", via: "shared-tag:deploy" }],
    none, CANDIDATE_CAP_DEFAULT,
  );
  ok("candidates: a pair already sharing an edge is excluded", edgeR.total === 0);

  // A pair on one supersede chain is already linked — no proposal.
  const chA = cnode(cid(13), "Deploy is ci-gated: the pipeline must pass before any production push.", { supersedes: cid(14) });
  const chB = cnode(cid(14), "Deploy is ci-gated: the pipeline must pass before any production push to staging.");
  ok("candidates: a pair on one supersede chain is excluded",
    findSemanticCandidates([chA, chB], noEdge, none, CANDIDATE_CAP_DEFAULT).total === 0);

  // Only active memories are candidates (the check requires active endpoints).
  const dead = cnode(cid(15), "Use the staging queue for every deploy.", { status: "superseded", canonicalRef: "docs/design/pingpilot.md" });
  ok("candidates: a non-active endpoint is excluded",
    findSemanticCandidates([dead, refB], noEdge, none, CANDIDATE_CAP_DEFAULT).total === 0);

  // Pending or declined queue rows exclude the pair (under review, or
  // already refused by a human — re-proposing would nag).
  ok("candidates: a pair under review is excluded",
    findSemanticCandidates([refA, refB], noEdge, new Set([candidatePairKey(refA.id, refB.id)]), CANDIDATE_CAP_DEFAULT).total === 0);

  // The cap: 8 nodes sharing one canonical_ref make 28 pairs; the
  // default cap shows 20, the rest wait for the next run, in id order.
  const capNodes = Array.from({ length: 8 }, (_, i) =>
    cnode(cid(20 + i), `Cap corpus memory ${i} with its own unrelated body text here.`, { canonicalRef: "docs/design/cap.md" }));
  const capR = findSemanticCandidates(capNodes, noEdge, none, CANDIDATE_CAP_DEFAULT);
  ok("candidates: the default cap shows 20 of 28, overflow waits",
    capR.total === 28 && capR.shown === 20 && capR.overflow === 8 && capR.cap === 20,
    JSON.stringify({ total: capR.total, shown: capR.shown, overflow: capR.overflow }));
  ok("candidates: ranking is deterministic (smallest pair first)",
    capR.candidates[0]!.from === cid(20) && capR.candidates[0]!.to === cid(21));
  const cap5 = findSemanticCandidates(capNodes, noEdge, none, 5);
  ok("candidates: an explicit smaller cap is honored",
    cap5.shown === 5 && cap5.overflow === 23);

  // Rank order across classes: the canonical-ref pair lists first.
  const mixed = findSemanticCandidates([ovB, refB, ovA, refA], noEdge, none, CANDIDATE_CAP_DEFAULT);
  ok("candidates: rank-1 pairs list before rank-2 pairs",
    mixed.total === 2 && mixed.candidates[0]!.reason === "canonical-ref" &&
      mixed.candidates[1]!.reason === "overlap",
    JSON.stringify(mixed.candidates.map((c) => c.reason)));

  // Nothing qualifies: two unrelated memories, no shared ref/tag/overlap.
  ok("candidates: unrelated memories produce no candidates",
    findSemanticCandidates([kwA, tagA], noEdge, none, CANDIDATE_CAP_DEFAULT).total === 0);
}

console.log("  == D78 curation (deterministic tier) ==");
{
  const rec = (
    id: string,
    body: string,
    createdAt: string,
    extra: Partial<{ status: string; supersedes: string | null; supersededBy: string | null }> = {},
  ) => ({
    id,
    body,
    createdAt,
    status: extra.status ?? "active",
    supersedes: extra.supersedes ?? null,
    supersededBy: extra.supersededBy ?? null,
  });

  const dup = "deploy window is Thursday 14:00 UTC";
  const titleBody = "  deploy   checklist  \n\nsecond line stays";
  const nearA = "release notes deploy window opens thursday morning after standup sync";
  const nearB = "release notes deploy window opens friday morning after standup sync";
  const plan = planCuration([
    rec("01D78DUPB0000000000000000", dup, "2026-01-01T00:00:02Z"),
    rec("01D78DUPA0000000000000000", dup, "2026-01-01T00:00:01Z"),
    rec("01D78EMPTY000000000000000", "   \n\t\n", "2026-01-01T00:00:03Z"),
    rec("01D78TITLE000000000000000", titleBody, "2026-01-01T00:00:04Z"),
    rec("01D78NEARA000000000000000", nearA, "2026-01-01T00:00:05Z"),
    rec("01D78NEARB000000000000000", nearB, "2026-01-01T00:00:06Z"),
    rec("01D78CHAINB000000000000000", dup, "2026-01-01T00:00:00Z", {
      supersedes: "01D78CHAINC000000000000000",
    }),
  ]);
  const action = (kind: string, id: string) => plan.actions.find((a) => a.kind === kind && a.id === id);
  ok("oldest duplicate survives; newer merges into it",
    action("merge-duplicate", "01D78DUPB0000000000000000")?.canonicalId === "01D78DUPA0000000000000000");
  ok("already-chained duplicate is skipped, not merged",
    !action("merge-duplicate", "01D78CHAINB000000000000000") &&
      plan.skipped.some((s) => s.id === "01D78CHAINB000000000000000"));
  ok("empty fragment is archived deterministically",
    action("archive-empty", "01D78EMPTY000000000000000") !== undefined);
  const title = action("normalize-title", "01D78TITLE000000000000000");
  ok("first-line title whitespace normalized, body otherwise preserved",
    title?.before === "  deploy   checklist  " && title.after === "deploy checklist");
  const normalized = normalizeTitle(titleBody);
  ok("title rewrite preserves line count and the second line",
    normalized !== null && normalized.body.split("\n").length === titleBody.split("\n").length &&
      normalized.body.endsWith("second line stays"));
  ok("near duplicates are reported, never auto-applied",
    plan.nearDuplicates.length === 1 && plan.actions.every((a) => a.kind !== "merge-duplicate" ||
      !["01D78NEARA000000000000000", "01D78NEARB000000000000000"].includes(a.id)));
  ok("action order is archive -> merge -> title",
    plan.actions.map((a) => a.kind).join(",") ===
      "archive-empty,merge-duplicate,normalize-title");
  const receipts = plan.actions.map(formatCurationAction).join("\n");
  ok("every receipt names its undo path",
    receipts.includes("undo: open-memex curate undo 01D78DUPB0000000000000000") &&
      receipts.includes("undo: open-memex status 01D78EMPTY000000000000000 active") &&
      receipts.includes("undo: open-memex curate undo 01D78TITLE000000000000000"));
}

console.log("== D95 curation (batch tier) ==");
{
  const rec = (
    id: string,
    body: string,
    createdAt: string,
    extra: Partial<{
      status: string;
      supersedes: string | null;
      supersededBy: string | null;
      type: string;
      tags: string[];
      source: string;
    }> = {},
  ) => ({
    id,
    body,
    createdAt,
    status: extra.status ?? "active",
    supersedes: extra.supersedes ?? null,
    supersededBy: extra.supersededBy ?? null,
    type: extra.type ?? "fact",
    tags: extra.tags ?? [],
    source: extra.source ?? "cli",
  });

  const sameA = "deploy window opens Thursday at nine";
  const sameB = "deploy window opens thursday at nine"; // same tokens, different hash
  const ambiguousA = "release notes deploy window opens thursday morning after standup";
  const ambiguousB = "release notes deploy window opens friday morning after standup";

  ok("type inference: explicit TODO marker is high confidence",
    inferType("TODO: rotate the signing key")?.type === "todo" &&
      inferType("TODO: rotate the signing key")?.confidence === "high");
  ok("type inference: 'we decided' is high confidence",
    inferType("We decided the cut moves to friday")?.type === "decision");
  ok("type inference: no signal keeps the current type",
    inferType("the deploy window opens thursday") === null);
  ok("tag inference: hashtags are additive and capped",
    JSON.stringify(inferTags("rotate the key #release #ops", [])) === '{"tags":["release","ops"],"signal":"tag:release"}');
  ok("tag inference: existing tags are never duplicated",
    inferTags("#release", ["Release"]) === null);

  const splitBody =
    "deployment runbook keep the release train on thursday morning after standup and record the rollback owner in the shared channel before the cut, then verify the smoke checks and announce the all clear to the on call rotation\n\n" +
    "espresso grinder cleaning schedule backflush the group head every friday and descale the boiler monthly with the citric solution from the cabinet, then rinse the reservoir twice and dry the burrs before the next coffee service";
  const split = splitCandidate(splitBody);
  ok("split candidate: two unrelated paragraphs",
    split !== null && split.firstPart.startsWith("deployment runbook") &&
      split.secondPart.startsWith("espresso grinder") && split.overlap < 0.25);
  ok("split candidate: one paragraph is not split",
    splitCandidate("a single paragraph about one topic that is long enough to look overlong but is really one thought repeated for length and padding only") === null);

  const plan = planCuration([
    rec("01D95SAMEB0000000000000000", sameB, "2026-01-01T00:00:02Z"),
    rec("01D95SAMEA0000000000000000", sameA, "2026-01-01T00:00:01Z"),
    rec("01D95AMBA00000000000000000", ambiguousA, "2026-01-01T00:00:03Z"),
    rec("01D95AMBB00000000000000000", ambiguousB, "2026-01-01T00:00:04Z"),
    rec("01D95SPLIT0000000000000000", splitBody, "2026-01-01T00:00:05Z"),
    rec("01D95AUTO00000000000000000", "TODO: rotate the deploy key #release", "2026-01-01T00:00:06Z", { source: "keyword" }),
    rec("01D95BATCH0000000000000000", "We decided the cut moves to friday #release", "2026-01-01T00:00:07Z"),
    rec("01D95EXPLICIT00000000000000", "We decided the cut moves to friday", "2026-01-01T00:00:08Z", { type: "decision" }),
  ]);
  const proposal = (kind: string, id: string) => plan.proposals.find((p) => p.kind === kind && p.id === id);
  const action = (kind: string, id: string) => plan.actions.find((a) => a.kind === kind && a.id === id);

  ok("semantic merge: oldest free record is canonical",
    proposal("semantic-merge", "01D95SAMEB0000000000000000")?.canonicalId === "01D95SAMEA0000000000000000");
  ok("semantic merge: a 0.8-0.9 pair stays report-only",
    plan.nearDuplicates.some((p) => p.a === "01D95AMBA00000000000000000" && p.b === "01D95AMBB00000000000000000") &&
      !proposal("semantic-merge", "01D95AMBB00000000000000000"));
  ok("split proposal carries both halves",
    proposal("split", "01D95SPLIT0000000000000000")?.secondPart?.startsWith("espresso grinder") === true);
  ok("high-confidence keyword capture infers type and tags automatically",
    action("infer-type", "01D95AUTO00000000000000000")?.toType === "todo" &&
      action("infer-tags", "01D95AUTO00000000000000000")?.addedTags?.includes("release"));
  ok("a tool save goes to batch, never a silent type change",
    proposal("infer-type", "01D95BATCH0000000000000000")?.toType === "decision" &&
      !action("infer-type", "01D95BATCH0000000000000000"));
  ok("an explicit non-default type is never touched",
    !proposal("infer-type", "01D95EXPLICIT00000000000000") &&
      !action("infer-type", "01D95EXPLICIT00000000000000"));
  ok("batch proposals are never in the auto tier",
    plan.proposals.every((p) => p.kind !== "semantic-merge" || !plan.actions.some((a) => a.id === p.id)));
  {
    // A proposal's body is the exact text it was validated against; the title
    // tier must not rewrite it out from under the decision.
    const raggedSplit = planCuration([
      rec("01D95RAGGED0000000000000000", `  ${splitBody}`, "2026-01-01T00:00:01Z"),
    ]);
    ok("a split candidate keeps its body untouched by the title tier",
      raggedSplit.proposals.some((p) => p.kind === "split") &&
        !raggedSplit.actions.some((a) => a.kind === "normalize-title"));
  }
  const summary = formatBatchSummary(plan, { ids: ["A", "B"] });
  ok("one summary screen names the accept/decline/undo paths",
    summary.includes("--accept-batch") && summary.includes("--decline-batch") &&
      summary.includes(`curate undo --batch ${plan.batchId}`));

  const reordered = planCuration([
    rec("01D95EXPLICIT00000000000000", "We decided the cut moves to friday", "2026-01-01T00:00:08Z", { type: "decision" }),
    rec("01D95BATCH0000000000000000", "We decided the cut moves to friday #release", "2026-01-01T00:00:07Z"),
    rec("01D95AUTO00000000000000000", "TODO: rotate the deploy key #release", "2026-01-01T00:00:06Z", { source: "keyword" }),
    rec("01D95SPLIT0000000000000000", splitBody, "2026-01-01T00:00:05Z"),
    rec("01D95AMBB00000000000000000", ambiguousB, "2026-01-01T00:00:04Z"),
    rec("01D95AMBA00000000000000000", ambiguousA, "2026-01-01T00:00:03Z"),
    rec("01D95SAMEB0000000000000000", sameB, "2026-01-01T00:00:02Z"),
    rec("01D95SAMEA0000000000000000", sameA, "2026-01-01T00:00:01Z"),
  ]);
  ok("batch id and order are stable across input order",
    reordered.batchId === plan.batchId &&
      reordered.proposals.map((p) => `${p.kind}:${p.id}`).join(",") ===
        plan.proposals.map((p) => `${p.kind}:${p.id}`).join(","));
}

console.log("== D96 cross-lingual rerank (pure) ==");
{
  // A same-language hit is ABSENT from the cosine map: that absence, not a
  // low score, is what marks it as a barrier. BM25 order must survive.
  const hits = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  const cosines = new Map([
    ["b", 0.41],
    ["c", 0.62],
  ]);
  const r = rerankCrossLingual(hits, cosines);
  ok("a contiguous eligible run reorders by cosine, same-language hits keep their slot",
    r.ordered.map((h) => h.id).join(",") === "a,c,b,d,e");
  ok("promotions report the move size", r.promotions.length === 1 && r.promotions[0]!.id === "c" && r.promotions[0]!.promoted === 1);

  // A cross-lingual hit below the floor is "too little signal": exact slot kept.
  const low = rerankCrossLingual(hits, new Map([["b", 0.05], ["c", 0.62]]));
  ok("a below-floor cross-lingual hit is a barrier and does not move",
    low.ordered.map((h) => h.id).join(",") === "a,b,c,d,e" && low.promotions.length === 0);

  // Ties are stable — no reordering without a signal gap.
  const tie = rerankCrossLingual(hits, new Map([["b", 0.5], ["c", 0.5]]));
  ok("equal cosines keep their BM25 order", tie.ordered.map((h) => h.id).join(",") === "a,b,c,d,e");

  // Empty map = nothing is cross-script; the rerank is a no-op.
  ok("an empty candidate map changes nothing", rerankCrossLingual(hits, new Map()).ordered.map((h) => h.id).join(",") === "a,b,c,d,e");
  ok("the shipped floor is the one the gate measured", DEFAULT_RERANK_MIN_COSINE === 0.2);
  ok("the rerank is opt-in by default", DEFAULT_CONFIG.crossLingualRerank === false);
  ok("the default model is the measured multilingual one",
    DEFAULT_CONFIG.embeddingModel === "Xenova/paraphrase-multilingual-MiniLM-L12-v2");
  // The model id becomes a directory under the model cache; it must not escape it.
  const modelId = SETTABLE_KEYS.embeddingModel!;
  const rejects = (v: string): boolean => {
    try {
      modelId(v);
      return false;
    } catch {
      return true;
    }
  };
  ok("model id rejects path traversal and nested paths",
    rejects("../evil") && rejects("..") && rejects("a/b/c") && rejects("C:/x") && rejects(""));
  ok("model id accepts a Hugging Face id",
    modelId("Xenova/all-MiniLM-L6-v2") === "Xenova/all-MiniLM-L6-v2" &&
      modelId("paraphrase-multilingual-MiniLM-L12-v2") === "paraphrase-multilingual-MiniLM-L12-v2");
}

console.log("== D98 profile selection: preferences first (issue #92 part 2) ==");
{
  const pref = (id: string) => ({ id, type: "preference" });
  const fact = (id: string) => ({ id, type: "fact" });
  // The #92 case, production shape: `all` is list({limit: 5}), so the
  // oldest preference is absent from it and arrives only via the
  // preferences list — it must survive the cap, and the newest fact
  // drops out.
  const all = [fact("f5"), fact("f4"), fact("f3"), fact("f2"), fact("f1")];
  const out = selectProfileItems([pref("p1")], all, 5);
  ok("oldest preference survives the cap", out[0]!.id === "p1" && out.length === 5, out.map((m) => m.id).join(","));
  ok("newest-first order kept inside each group", out.map((m) => m.id).join(",") === "p1,f5,f4,f3,f2", out.map((m) => m.id).join(","));
  ok("preference already in the all-list is not duplicated", (() => {
    const o = selectProfileItems([pref("p1")], [pref("p1"), fact("f1")], 5);
    return o.length === 2 && o[0]!.id === "p1";
  })());
  ok("preferences beyond the cap fill it alone", selectProfileItems([pref("a"), pref("b"), pref("c")], [fact("f1")], 2).length === 2);
  ok("empty inputs stay empty", selectProfileItems([], [], 5).length === 0);
}

console.log("== D101 zones v1 (observation-only): policy (§10 acceptance) ==");
{
  const NOW = Date.now();
  const DAY = 86_400_000;
  const base = (over: Partial<ZoneInput> = {}): ZoneInput => ({
    id: "m1",
    scopeKey: "project__x__0123456789ab",
    scopeKind: "project",
    status: "active",
    pinned: false,
    retrievedCount: 0,
    usefulSelf: 0,
    usefulTeam: 0,
    lastUsefulAt: "",
    createdAtMs: NOW - 10 * DAY,
    contentChars: 400,
    durability: "short",
    ...over,
  });
  const zone = (m: ZoneInput) => computeZone(m, ZONE_PARAMS, NOW).zone;

  // Assignment: pinned → Hot resident; useful thresholds per scope.
  ok("pinned → Hot resident", zone(base({ pinned: true })) === "hot");
  ok("personal useful_self ≥ 2 → Hot",
    zone(base({ scopeKind: "personal", scopeKey: "personal", usefulSelf: 2 })) === "hot");
  ok("personal useful_self 1 stays Warm",
    zone(base({ scopeKind: "personal", scopeKey: "personal", usefulSelf: 1 })) === "warm");
  ok("project useful total ≥ 2 → Hot",
    zone(base({ usefulSelf: 1, usefulTeam: 1 })) === "hot");
  ok("project useful_team ≥ 2 alone → Hot",
    zone(base({ usefulTeam: 2 })) === "hot");
  ok("reuse_rate ≥ 0.5 with retrieved ≥ 5 → Hot",
    zone(base({ retrievedCount: 10, usefulSelf: 3, usefulTeam: 2 })) === "hot");
  // The rate rule's retrieved-min is the live discriminator: rate 0.5
  // with retrieved 2 and total 1 stays Warm (the total rule at 2 would
  // also promote a useful-2 memory, so the rate rule only binds above it).
  ok("reuse_rate 0.5 but retrieved < 5 and total < 2 stays Warm",
    zone(base({ retrievedCount: 2, usefulSelf: 1, lastUsefulAt: new Date(NOW - DAY).toISOString() })) === "warm");

  // Decay: no useful within the window → Cold; boundary is strict (> 180d).
  ok("never useful, written 200d ago → Cold",
    zone(base({ createdAtMs: NOW - 200 * DAY })) === "cold");
  ok("never useful, written 180d ago stays Warm",
    zone(base({ createdAtMs: NOW - 180 * DAY })) === "warm");
  ok("last useful 181d ago → Cold",
    zone(base({
      usefulSelf: 1,
      lastUsefulAt: new Date(NOW - 181 * DAY).toISOString(),
      createdAtMs: NOW - 400 * DAY,
    })) === "cold");
  ok("recently useful → Warm",
    zone(base({ usefulSelf: 1, lastUsefulAt: new Date(NOW - 2 * DAY).toISOString() })) === "warm");

  // No silence clock for residents: a Hot memory unmarked for a year stays Hot.
  ok("no silence clock — Hot resident unmarked 400d stays Hot",
    zone(base({
      usefulSelf: 3,
      lastUsefulAt: new Date(NOW - 400 * DAY).toISOString(),
      createdAtMs: NOW - 500 * DAY,
    })) === "hot");

  // Zombies: retrieved ≥ 5, useful == 0 → flagged, Warm (demotion candidate, not exile).
  const zombie = base({ retrievedCount: 6 });
  ok("zombie flagged (retrieved 6, useful 0)",
    computeZone(zombie, ZONE_PARAMS, NOW).zombie === true && zone(zombie) === "warm");
  ok("retrieved 4, useful 0 is not a zombie",
    computeZone(base({ retrievedCount: 4 }), ZONE_PARAMS, NOW).zombie === false);

  // Lifecycle caps: superseded/deprecated leave Hot immediately; retracted/archived never resident.
  ok("superseded resident leaves Hot",
    zone(base({ status: "superseded", usefulSelf: 3, lastUsefulAt: new Date(NOW - DAY).toISOString() })) === "warm");
  ok("deprecated caps at Warm even with useful 3",
    zone(base({ status: "deprecated", usefulSelf: 3, lastUsefulAt: new Date(NOW - DAY).toISOString() })) === "warm");
  ok("retracted → Cold even when pinned",
    zone(base({ status: "retracted", pinned: true })) === "cold");
  ok("archived → Cold",
    zone(base({ status: "archived" })) === "cold");

  // Re-promotion inputs: a Cold memory with a fresh useful mark recomputes Warm.
  const coldThenUseful = base({
    createdAtMs: NOW - 200 * DAY,
    usefulSelf: 1,
    lastUsefulAt: new Date(NOW - DAY).toISOString(),
  });
  ok("Cold memory marked useful returns to Warm", zone(coldThenUseful) === "warm");

  // reuse_rate helper: null when never retrieved, ratio otherwise (can exceed 1.0, D77).
  ok("reuse_rate null when never retrieved", reuseRateFor(base()) === null);
  ok("reuse_rate is useful/retrieved", reuseRateFor(base({ retrievedCount: 4, usefulSelf: 3 })) === 0.75);

  // Eviction: pins never evicted; unpinned residents first, lowest-signal
  // first; working set trims last. Budget 500 tokens.
  const resident = (id: string, useful: number, pinned = false, tokens = 120) => ({
    id, pinned, useful, reuseRate: useful > 0 ? 0.5 : 0, updatedAtMs: NOW, tokens,
  });
  const staged = (id: string, relevance: number | null, tokens = 120) => ({ id, relevance, tokens });
  // 3 residents + 2 staged at 120 tokens = 600 > 500: evict the
  // lowest-signal unpinned resident (r1, useful 0) → 480, within budget.
  const over = applyHotBudget(
    [resident("r1", 0), resident("r2", 5), resident("r3", 0, true)],
    [staged("s1", 1.0), staged("s2", 5.0)],
    ZONE_PARAMS,
  );
  ok("eviction keeps pins and highest-signal residents",
    over.keptResidents.map((r) => r.id).join(",") === "r2,r3" &&
    over.evictedResidents.map((r) => r.id).join(",") === "r1" &&
    over.keptStaged.length === 2 && over.overBudget === false,
    `kept=${over.keptResidents.map((r) => r.id)} evicted=${over.evictedResidents.map((r) => r.id)}`);
  // All residents pinned: nothing can evict, so the working set trims
  // last — lowest task-relevance first (BM25: higher score = worse rank).
  // 4 pinned × 100 + 2 staged × 100 = 600 > 500: trim s2 (9.0) → 500.
  const tight = applyHotBudget(
    [resident("r1", 1, true, 100), resident("r2", 2, true, 100), resident("r3", 3, true, 100), resident("r4", 4, true, 100)],
    [staged("s1", 1.0, 100), staged("s2", 9.0, 100)],
    ZONE_PARAMS,
  );
  ok("working set trims last, lowest relevance first",
    tight.evictedResidents.length === 0 &&
    tight.trimmedStaged.map((s) => s.id).join(",") === "s2" &&
    tight.keptStaged.map((s) => s.id).join(",") === "s1" &&
    tight.overBudget === false,
    `evicted=${tight.evictedResidents.map((r) => r.id)} trimmed=${tight.trimmedStaged.map((s) => s.id)}`);
  ok("token estimate is chars/4, minimum 1",
    estimateTokens(400) === 100 && estimateTokens(0) === 1 && estimateTokens(3) === 1);

  // Histogram: buckets + p80 calibration readout.
  const hist = usefulIntervalHistogram([
    { daysToLastUseful: 3 }, { daysToLastUseful: 5 }, { daysToLastUseful: 20 },
    { daysToLastUseful: 100 }, { daysToLastUseful: 400 },
  ]);
  ok("histogram buckets land on the right edges",
    hist.buckets.join(",") === "2,1,0,1,0,1" && hist.n === 5,
    `buckets=${hist.buckets.join(",")}`);
  ok("histogram p80 is the 80th percentile", hist.p80Days === 100, `p80=${hist.p80Days}`);
  ok("empty histogram reports no p80",
    usefulIntervalHistogram([]).p80Days === null && usefulIntervalHistogram([]).n === 0);

  // Review queue: rotted entries surface, nothing is deleted (inputs untouched).
  const queueInputs: ZoneInput[] = [
    base({ id: "old-sup", status: "superseded", createdAtMs: NOW - 300 * DAY }),
  ];
  const queue = buildReviewQueue(
    {
      agedNonActive: [{ id: "old-sup", scopeKey: "project__x__0123456789ab", status: "superseded", ageDays: 300 }],
      auditStale: [{ id: "stale-1", scopeKey: "project__x__0123456789ab", ageDays: 120 }],
      auditDuplicatePairs: [{ a: "dup-a", b: "dup-b", scopeKey: "project__x__0123456789ab", score: 0.9 }],
      lintStale: [{ id: "lint-1", scopeKey: "project__x__0123456789ab", other: "old-1" }],
    },
    () => "warm",
  );
  ok("review queue surfaces all four rotted sources",
    queue.length === 4 && queue.every((e) => e.zone === "warm"),
    queue.map((e) => e.id).join(","));
  ok("review queue mutates nothing (report-only)",
    queueInputs[0]!.status === "superseded");

  // Consolidation: reuse numbers propose, never promote (durability untouched).
  const cand = consolidationCandidates([
    base({ id: "c1", usefulSelf: 2, lastUsefulAt: new Date(NOW - DAY).toISOString() }),
    base({ id: "c2", usefulSelf: 1, lastUsefulAt: new Date(NOW - DAY).toISOString() }),
    base({ id: "c3", usefulSelf: 3, durability: "long" }),
    base({ id: "c4", usefulSelf: 3, status: "superseded" }),
  ]);
  ok("consolidation proposes only short-term actives clearing reuse numbers",
    cand.map((c) => c.id).join(",") === "c1" &&
    cand[0]!.verifiedBar.generalises === false,
    cand.map((c) => c.id).join(","));

  // Report rendering: distribution + the NOT-injected marker + histogram.
  const report: ZoneReportData = {
    scopes: [
      { label: "this project", scopeKey: "project__x__0123456789ab", hot: 1, hotPinned: 1, warm: 2, cold: 1, total: 4 },
      { label: "personal", scopeKey: "personal", hot: 0, hotPinned: 0, warm: 1, cold: 0, total: 1 },
    ],
    hotResidents: [{ id: "m1", scopeKey: "project__x__0123456789ab", reason: "pinned by a human", pinned: true }],
    histogram: { buckets: [1, 0, 0, 0, 0, 0], n: 1, p80Days: 3 },
    decayWindowDays: 180,
    stagingEval: { recallAt5: 0.833, queries: 12, measuredAt: "2026-12-07T00:00:00Z", flipBar: 0.7 },
    staged: [{ id: "m2", via: "standing-signal", tokens: 100, snippet: "warm memory" }],
    stagedScopeLabel: "this project",
    coldMatchesSkipped: 1,
    reviewQueue: [{ id: "old-sup", scopeKey: "project__x__0123456789ab", zone: "warm", reason: "superseded and aged 300d" }],
    reviewQueueTotal: 1,
    proposals: [{ id: "c1", scopeKey: "project__x__0123456789ab", evidence: "useful_self=2", verifiedBar: { generalises: false, verified: false, meantToShare: false } }],
    proposalsTotal: 1,
    evictedResidents: [],
    trimmedStaged: [],
  };
  const rendered = formatZoneReport(report).join("\n");
  ok("report shows the distribution per scope",
    rendered.includes("this project: Hot 1 (pinned 1) · Warm 2 · Cold 1 — 4 memories"));
  ok("report marks the staged set NOT injected",
    rendered.includes("computed — NOT injected, observation only"));
  ok("report shows the staging recall and the Cold skip",
    rendered.includes("staging recall@5: 0.833") && rendered.includes("1 Cold memory matched"));
  ok("report shows the review queue and the consolidation proposal",
    rendered.includes("review queue") && rendered.includes("consolidation proposals"));
  // Summary mode (sync-status): the count, no snippets, no "and N more".
  const summary = formatZoneReport(report, { stagedDetail: false }).join("\n");
  ok("summary staged set shows the count only",
    summary.includes("staged working set (this project, computed — NOT injected, observation only): 1") &&
      !summary.includes("warm memory") &&
      !/… and \d+ more/.test(summary));
}

console.log("== D105 auto-capture Layer A rules (slice 1) ==");
{
  const ctx = { scope: "project__demo__abc123abc123", turnNo: 3 };
  const kinds = (r: ReturnType<typeof extractCandidates>) =>
    r.candidates.map((c) => `${c.source}/c${c.triageClass}/${c.proposedRoute}`);

  // Decision sentence (user) → class 1, AGENTS.md route.
  let r = extractCandidates(
    { userText: "We decided to use SQLite for the pool. Let's move on." },
    ctx,
  );
  ok("decision sentence stages class 1 -> agents-md",
    kinds(r).includes("decision-sentence/c1/agents-md"), JSON.stringify(kinds(r)));

  // Chinese decision + rule.
  r = extractCandidates({ userText: "定下来：以后都走 PR，不直接推 main。" }, ctx);
  ok("Chinese decision stages class 1",
    r.candidates.some((c) => c.source === "decision-sentence" && c.triageClass === 1),
    JSON.stringify(kinds(r)));

  // Question decides nothing; bare 以后 / don't worry must not fire.
  r = extractCandidates({ userText: "Should we switch to Postgres? 以后再说吧。Don't worry about it." }, ctx);
  ok("question + 以后再说 + don't worry stage no class 1",
    !r.candidates.some((c) => c.triageClass === 1), JSON.stringify(kinds(r)));

  // Correction + preference are user-voice only.
  r = extractCandidates({ userText: "That's wrong, the port is 8080 not 8000. I prefer tabs over spaces." }, ctx);
  ok("correction stages class 1 -> scope default",
    kinds(r).includes("decision-sentence/c1/project"), JSON.stringify(kinds(r)));
  ok("preference stages class 1 -> personal",
    kinds(r).includes("decision-sentence/c1/personal"), JSON.stringify(kinds(r)));
  r = extractCandidates({ assistantText: "That's wrong of me; I prefer the other approach here." }, ctx);
  ok("assistant correction/preference narration stages nothing",
    r.candidates.length === 0, JSON.stringify(kinds(r)));

  // Gotcha from assistant text → class 3 agents-md (D107: class 1
  // is the user's voice only).
  r = extractCandidates(
    { assistantText: "Turns out the driver segfaults below Node 22.14 with no diagnostic." },
    ctx,
  );
  ok("gotcha stages class 3 -> agents-md",
    kinds(r).includes("decision-sentence/c3/agents-md"), JSON.stringify(kinds(r)));

  // Substantive user statement, no decision → class 3 ask (default bucket).
  r = extractCandidates(
    { userText: "The staging environment mirrors production data every night at 2am and the refresh takes about forty minutes to finish, so morning test runs against staging should wait until the refresh completes." },
    ctx,
  );
  ok("substantive user statement stages class 3 user-text",
    kinds(r).join() === "user-text/c3/project", JSON.stringify(kinds(r)));

  // Short prompt / pure question → nothing stages (D107: class-2
  // audit rows are off by default).
  r = extractCandidates({ userText: "why is the build slow?" }, ctx);
  ok("question turn stages nothing (class-2 audit off)",
    r.candidates.length === 0, JSON.stringify(kinds(r)));

  // Repo-affecting tool calls → class 1; chatter stages nothing alone.
  r = extractCandidates(
    {
      toolCalls: [
        { id: "t1", name: "bash", args: { command: "git commit -m 'feat: pool'" }, success: true },
        { id: "t2", name: "read", args: { filePath: "src/cli.ts" }, success: true },
        { id: "t3", name: "bash", args: { command: "npm install zod" }, success: true },
      ],
    },
    ctx,
  );
  ok("git commit + npm install aggregate into one class-3 tool-call (D107)",
    r.candidates.length === 1 &&
      r.candidates[0].source === "tool-call" && r.candidates[0].triageClass === 3 &&
      /git commit/.test(r.candidates[0].text) && /npm install/.test(r.candidates[0].text),
    JSON.stringify(r.candidates));

  // Config-file write → aggregated class 3 (D107).
  r = extractCandidates(
    { toolCalls: [{ name: "edit", args: { filePath: "package.json" }, success: true }] },
    ctx,
  );
  ok("config write stages class 3",
    kinds(r).join() === "tool-call/c3/project", JSON.stringify(kinds(r)));

  // Error + fix pair → class 1; error alone → nothing durable.
  r = extractCandidates(
    {
      toolCalls: [
        { id: "t1", name: "bash", args: { command: "npm run build" }, success: false, error: "tsc: type error" },
        { id: "t2", name: "bash", args: { command: "npm run build" }, success: true },
      ],
    },
    ctx,
  );
  ok("error+fix pair stages class 1 with fix evidence",
    r.candidates.length === 1 && r.candidates[0].triageClass === 1 &&
      r.candidates[0].evidence.ref === "t2",
    JSON.stringify(r.candidates));
  r = extractCandidates(
    { toolCalls: [{ name: "bash", args: { command: "npm run build" }, success: false, error: "boom" }] },
    ctx,
  );
  ok("error alone stages nothing",
    r.candidates.length === 0, JSON.stringify(kinds(r)));

  // Git diff stat: class 3, config touch included (D107).
  r = extractCandidates(
    { gitDiffStat: " src/cli.ts | 10 ++++----\n 1 file changed, 6 insertions(+), 4 deletions(-)" },
    ctx,
  );
  ok("plain diff stages class 3 git-diff",
    kinds(r).join() === "git-diff/c3/project", JSON.stringify(kinds(r)));
  r = extractCandidates(
    { gitDiffStat: " package.json | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)" },
    ctx,
  );
  ok("config diff stages class 3 git-diff",
    kinds(r).join() === "git-diff/c3/project", JSON.stringify(kinds(r)));

  // Personal scope default route; per-turn cap keeps class 1 first.
  r = extractCandidates(
    { gitDiffStat: " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)" },
    { scope: "personal", turnNo: 1 },
  );
  ok("personal scope defaults route to personal",
    kinds(r).join() === "git-diff/c3/personal", JSON.stringify(kinds(r)));
  const many = Array.from({ length: 30 }, (_, i) => `We decided option ${i} is the way forward here.`).join(" ");
  r = extractCandidates({ userText: many }, ctx);
  ok("per-turn cap holds and overflow is counted",
    r.candidates.length === CAPTURE_PARAMS.maxCandidatesPerTurn && r.droppedByCap === 30 - CAPTURE_PARAMS.maxCandidatesPerTurn,
    `${r.candidates.length}/${r.droppedByCap}`);

  // Pool report formatting (pure).
  const empty = formatPoolReport({ ...EMPTY_POOL_DISTRIBUTION }).join("\n");
  ok("empty pool report says nothing staged, nothing auto-saved",
    /no candidates staged yet/.test(empty) && /NOT saved/.test(empty), empty);
  const dist = formatPoolReport(
    {
      exists: true,
      pendingTotal: 5,
      pendingByScope: [
        { scope: "project__demo__abc123abc123", pending: 3 },
        { scope: "personal", pending: 2 },
      ],
      pendingByClass: { 1: 2, 2: 1, 3: 2 },
      statusMix: { pending: 5, accepted: 1, declined: 1, merged: 0, expired: 0 },
      oldestPendingAtMs: 1_000_000,
      lastCheckpointAtMs: 1_000_000,
    },
    1_000_000 + 3 * 86_400_000,
  ).join("\n");
  ok("pool report shows per-scope/class counts, status mix, oldest age",
    /pending: 5 \(project__demo__abc123abc123: 3, personal: 2\)/.test(dist) &&
      /class 1: 2, class 2: 1, class 3: 2/.test(dist) &&
      /oldest pending: 3d/.test(dist) && /last checkpoint:/.test(dist),
    dist);
  ok("pending age label: today / Nd / none",
    pendingAgeLabel(1000, 2000) === "today" &&
      pendingAgeLabel(0, 2 * 86_400_000) === "2d" &&
      pendingAgeLabel(null, 0) === "none");
}

console.log("== D106 auto-capture trigger wiring (slice 2) ==");
{
  // Synthetic v2 sequence (A1 shapes): user text, tool call joined by
  // call id across three events, a failed call, assistant text, then
  // the turn-end signal.
  const tracker = new CaptureTracker();
  const feed = (type: string, data: Record<string, unknown>) =>
    tracker.feedV2Event({ type, data: { sessionID: "ses-1", ...data } });
  ok("no checkpoint before turn end",
    feed("session.inbox.enqueued", {
      item: { type: "user", payload: { text: "We decided to use SQLite for the pool." } },
    }) === null &&
    feed("session.tool.input.started", { id: "call-1", name: "bash" }) === null &&
    feed("session.tool.called", { id: "call-1", input: { command: "git commit -m x" } }) === null &&
    feed("session.tool.success", { id: "call-1" }) === null &&
    feed("session.tool.input.started", { id: "call-2", name: "bash" }) === null &&
    feed("session.tool.called", { id: "call-2", input: { command: "npm test" } }) === null &&
    feed("session.tool.failed", { id: "call-2", error: { message: "boom" } }) === null &&
    feed("session.text.ended", { text: "Done. From now on commits go through PRs." }) === null);
  const done = feed("session.execution.succeeded", {});
  ok("execution.succeeded completes the turn with joined tool calls",
    done !== null && done.turnNo === 1 && done.failed === false &&
      done.turn.userText === "We decided to use SQLite for the pool." &&
      done.turn.assistantText === "Done. From now on commits go through PRs." &&
      done.turn.toolCalls?.length === 2 &&
      done.turn.toolCalls[0].name === "bash" &&
      (done.turn.toolCalls[0].args as { command: string }).command === "git commit -m x" &&
      done.turn.toolCalls[0].success === true &&
      done.turn.toolCalls[1].success === false &&
      done.turn.toolCalls[1].error === "boom",
    JSON.stringify(done));
  // The assembled turn feeds the slice-1 rules unchanged.
  const staged = extractCandidates(done!.turn, { scope: "project__demo__abc123abc123", turnNo: 1 });
  ok("accumulated turn stages decision + repo-affecting candidates",
    staged.candidates.some((c) => c.source === "decision-sentence" && c.triageClass === 1) &&
      staged.candidates.some((c) => c.source === "tool-call" && c.evidence.ref === "call-1"),
    JSON.stringify(staged.candidates.map((c) => c.source)));

  // Multi-turn isolation + empty turn + failed turn + deleted session.
  feed("session.inbox.enqueued", { item: { type: "user", payload: { text: "second turn" } } });
  const done2 = feed("session.execution.succeeded", {});
  ok("second turn is isolated and numbered",
    done2?.turnNo === 2 && done2.turn.userText === "second turn" &&
      done2.turn.toolCalls === undefined,
    JSON.stringify(done2));
  ok("empty turn checkpoints nothing but advances the counter",
    feed("session.execution.succeeded", {}) === null &&
      feed("session.inbox.enqueued", { item: { type: "user", payload: { text: "third" } } }) === null &&
      tracker.feedV2Event({ type: "session.execution.failed", data: { sessionID: "ses-1" } })?.turnNo === 4);
  const failedTurn = tracker.feedV2Event({
    type: "session.inbox.enqueued",
    data: { sessionID: "ses-2", item: { type: "user", payload: { text: "keep me" } } },
  });
  ok("failed turn still completes for staging",
    failedTurn === null &&
      tracker.feedV2Event({ type: "session.execution.failed", data: { sessionID: "ses-2" } })?.failed === true);
  tracker.feedV2Event({
    type: "session.inbox.enqueued",
    data: { sessionID: "ses-3", item: { type: "user", payload: { text: "erase me" } } },
  });
  tracker.feedV2Event({ type: "session.deleted", data: { sessionID: "ses-3" } });
  ok("deleted session drops its in-flight turn",
    tracker.feedV2Event({ type: "session.execution.succeeded", data: { sessionID: "ses-3" } }) === null);

  // v1 shapes: chat.message text, tool.execute.after, assistant text
  // parts resolved by message role, idle ends the turn.
  const v1 = new CaptureTracker();
  v1.v1UserText("s1", "定下来：以后都走 PR。");
  v1.v1MessageRole("s1", "m-user", "user");
  v1.v1TextPart("s1", "p-user", "m-user", "定下来：以后都走 PR。");
  v1.v1MessageRole("s1", "m-asst", "assistant");
  v1.v1TextPart("s1", "p-asst", "m-asst", "Agreed, always via PR.");
  v1.v1ToolAfter("s1", "c1", "bash", { command: "git push" });
  v1.v1ToolOutcome("s1", "c2", "bash", "permission denied");
  const v1Done = v1.v1Idle("s1");
  ok("v1 idle completes the turn; user parts are not assistant text",
    v1Done !== null && v1Done.turnNo === 1 &&
      v1Done.turn.userText === "定下来：以后都走 PR。" &&
      v1Done.turn.assistantText === "Agreed, always via PR." &&
      v1Done.turn.toolCalls?.length === 2 &&
      v1Done.turn.toolCalls[0].success === true &&
      v1Done.turn.toolCalls[1].success === false &&
      v1Done.turn.toolCalls[1].error === "permission denied",
    JSON.stringify(v1Done));

  // Pending ledger rendering (spec §7/A11): one line, both queues,
  // count-only; silence at zero; expiry escalation near retention.
  const now = 100 * 86_400_000;
  const poolDist = {
    exists: true,
    pendingTotal: 5,
    pendingByScope: [
      { scope: "project__demo__abc123abc123", pending: 3 },
      { scope: "personal", pending: 2 },
    ],
    pendingByClass: { 1: 2, 2: 1, 3: 2 },
    statusMix: { pending: 5, accepted: 0, declined: 0, merged: 0, expired: 2 },
    oldestPendingAtMs: now - 3 * 86_400_000,
    lastCheckpointAtMs: now,
  };
  const line = formatPendingLedger(
    poolDist,
    [{ scope: "project__other__def456def456", drafts: 2 }],
    now,
  );
  ok("ledger line unifies candidates + drafts with distribution and age",
    line === "Pending: 5 capture candidates to review (demo 3, personal 2; oldest 3d) · " +
      "2 outbox drafts to submit (other 2) — run open-memex capture-review to review candidates, or say 'sync memory' for drafts.",
    line ?? "null");
  ok("ledger is silent at zero pending",
    formatPendingLedger({ ...EMPTY_POOL_DISTRIBUTION }, [], now) === null);
  ok("ledger shows only the non-zero half",
    formatPendingLedger({ ...EMPTY_POOL_DISTRIBUTION }, [{ scope: "project__demo__abc123abc123", drafts: 1 }], now) ===
      "Pending: 1 outbox draft to submit (demo 1) — run open-memex capture-review to review candidates, or say 'sync memory' for drafts.");
  const expiring = formatPendingLedger(
    { ...poolDist, oldestPendingAtMs: now - 27 * 86_400_000 },
    [],
    now,
  );
  ok("ledger escalates near the retention limit",
    !!expiring && /oldest 27d; oldest expires soon/.test(expiring), expiring ?? "null");
  ok("scope labels: personal / project name / raw fallback",
    scopeLabel("personal") === "personal" &&
      scopeLabel("project__my-repo__abc123abc123") === "my-repo" &&
      scopeLabel("weird") === "weird");
}

console.log("== D107 auto-capture rule tightening (slice 3) ==");
{
  const ctx = { scope: "project__demo__abc123abc123", turnNo: 1 };
  const byClass = (r: ReturnType<typeof extractCandidates>) => {
    const counts = { 1: 0, 2: 0, 3: 0 };
    for (const c of r.candidates) counts[c.triageClass]++;
    return counts;
  };

  // Assistant narration with bare always/never/switch-to stages
  // nothing now (the observation flood source).
  let r = extractCandidates(
    { assistantText: "Always run the tests first. Never push directly. We should switch to the new API and adopt it everywhere. This must not be skipped." },
    ctx,
  );
  ok("assistant always/never/switch narration stages nothing",
    r.candidates.length === 0, JSON.stringify(r.candidates));

  // Assistant explicit decision marker stages class 3, capped per turn.
  r = extractCandidates(
    { assistantText: "From now on deploys go through the pipeline. Decided: the pool is global. Going forward reviews are batched. Settled on SQLite for storage." },
    ctx,
  );
  ok("assistant decision markers stage class 3, capped at 3",
    r.candidates.length === CAPTURE_PARAMS.maxAssistantSentencesPerTurn &&
      r.candidates.every((c) => c.triageClass === 3),
    JSON.stringify(r.candidates.map((c) => c.text)));

  // A busy mixed turn: user decision (c1) + error-fix (c1) +
  // aggregated repo changes (c3) + assistant gotcha (c3). No class 2.
  r = extractCandidates(
    {
      userText: "定下来：以后都走 PR。",
      assistantText: "Turns out the resident server held the old plugin.",
      toolCalls: [
        { id: "a", name: "bash", args: { command: "npm run build" }, success: false, error: "tsc error" },
        { id: "b", name: "bash", args: { command: "npm run build" }, success: true },
        { id: "c", name: "bash", args: { command: "git commit -m x" }, success: true },
        { id: "d", name: "bash", args: { command: "git push" }, success: true },
        { id: "e", name: "edit", args: { filePath: "package.json" }, success: true },
        { id: "f", name: "read", args: { filePath: "src/cli.ts" }, success: true },
      ],
    },
    ctx,
  );
  const counts = byClass(r);
  ok("mixed turn class distribution: c1=2 (user+error-fix), c2=0, c3=2",
    counts[1] === 2 && counts[2] === 0 && counts[3] === 2,
    JSON.stringify(r.candidates.map((c) => `${c.source}/c${c.triageClass}`)));

  // Class-2 audit row returns only when the param is on.
  r = extractCandidates(
    { userText: "why is the build slow?" },
    ctx,
    { ...CAPTURE_PARAMS, stageClass2Audit: true },
  );
  ok("class-2 audit row stages when stageClass2Audit is on",
    r.candidates.length === 1 && r.candidates[0].triageClass === 2,
    JSON.stringify(r.candidates));
}


// ---- D109: digest / threshold suggestions / zombie queue / command path ----
{
  const digest = formatCaptureDigest(
    {
      exists: true,
      pendingTotal: 3,
      pendingByScope: [{ scope: "personal", pending: 3 }],
      pendingByClass: { 1: 1, 2: 0, 3: 2 },
      statusMix: { pending: 3, accepted: 8, declined: 2, merged: 1, expired: 4 },
      oldestPendingAtMs: Date.now() - 2 * 86_400_000,
      lastCheckpointAtMs: null,
    },
    { folded: 1, mergedIntoMemory: 1, expired: 4, retentionDays: 30, dryRun: false },
  );
  ok("digest reports rates, expiry trace, never-saved warning",
    digest.includes("accept rate: 80.0% (8/10)") &&
      digest.includes("expired 4") &&
      digest.includes("NOT saved memories") &&
      digest.includes("undoable"),
    digest);
  const dry = formatCaptureDigest(
    { exists: false, pendingTotal: 0, pendingByScope: [], pendingByClass: { 1: 0, 2: 0, 3: 0 },
      statusMix: { pending: 0, accepted: 0, declined: 0, merged: 0, expired: 0 },
      oldestPendingAtMs: null, lastCheckpointAtMs: null },
    { folded: 0, mergedIntoMemory: 0, expired: 0, retentionDays: 30, dryRun: true },
  );
  ok("digest dry-run + no-decisions rate is honest n/a",
    dry.includes("dry-run") && dry.includes("n/a (no decisions yet)"), dry);

  const sugg = suggestThresholds([
    { kind: "merge", signal: "merge:semantic", accepted: 19, declined: 1, undone: 0 },
    { kind: "split", signal: "split:overlong", accepted: 2, declined: 8, undone: 2 },
    { kind: "type", signal: "type:decision", accepted: 3, declined: 0, undone: 0 },
    { kind: "tags", signal: "tags:inferred", accepted: 7, declined: 3, undone: 1 },
  ]);
  ok("threshold suggestions: promote / tighten / insufficient / keep",
    sugg[0].suggestion === "consider-promoting" &&
      sugg[1].suggestion === "consider-tightening" &&
      sugg[2].suggestion === "insufficient-data" &&
      sugg[3].suggestion === "keep",
    JSON.stringify(sugg));
  ok("threshold report says report-only",
    formatThresholdSuggestions(sugg).includes("no threshold changes automatically"));
  ok("threshold empty state",
    formatThresholdSuggestions([]).includes("nothing to learn from"));

  const entry = (id: string, retrieved: number, useful: number, status = "active") => ({
    id, scopeKey: "personal", scopeLabel: "personal", type: "fact",
    reviewState: "draft", status, retrieved, useful,
    usefulSelf: useful, usefulTeam: 0, snippet: id,
  });
  const queue = selectZombieReviewQueue([
    entry("z1", 9, 0), entry("z2", 5, 0), entry("low", 4, 0),
    entry("used", 20, 1), entry("gone", 30, 0, "archived"),
  ]);
  ok("zombie queue: active + retrieved>=5 + never useful, sorted",
    queue.map((e) => e.id).join(",") === "z1,z2", JSON.stringify(queue.map((e) => e.id)));
  ok("zombie queue marking-only wording",
    formatZombieReviewQueue(queue).includes("nothing was demoted, evicted, or deleted"));
  ok("zombie queue empty state",
    formatZombieReviewQueue([]).includes("none marked"));

  ok("memex-capture command target is opencode command dir",
    memexCaptureCommandTarget({ home: "/home/u", xdgConfigHome: "/home/u/.config" })
      .endsWith("opencode/command/memex-capture.md") ||
    memexCaptureCommandTarget({ home: "/home/u", xdgConfigHome: "/home/u/.config" })
      .endsWith("opencode\\command\\memex-capture.md"),
    memexCaptureCommandTarget({ home: "/home/u", xdgConfigHome: "/home/u/.config" }));
}

console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
