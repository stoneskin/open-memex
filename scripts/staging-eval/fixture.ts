/**
 * Staging-eval fixture (D101, zones §10).
 *
 * 22 project-scope memories + 12 queries with gold ids. Written BEFORE
 * running the eval — the fixture is the test, not tuned to the results.
 * Every gold id is a Warm-zone memory: the eval measures whether the
 * working-set staging (BM25 against the task, Warm pool only) puts the
 * right memory in the staged top 5.
 *
 * Deliberate traps (the §10 acceptance rows):
 * - mem-s02 is Hot (useful 3) and matches the rollback query — it must
 *   NOT be staged (staging draws from Warm only; Hot is already in Hot).
 * - mem-s13 is Cold (written 2025-01-01, never useful) and matches the
 *   postgres queries — it must NOT be staged, and must count as a
 *   skipped Cold match.
 * - mem-s12 is pinned — Hot by human intent, never staged.
 * - mem-s07 is a zombie (retrieved 6×, never useful) and Warm — it CAN
 *   stage (zombies are demotion candidates, not exiles).
 * - mem-s18 is Hot by reuse_rate (0.5 with retrieved 10).
 */

export interface StagingFixtureMemory {
  id: string;
  type: string;
  tags: string[];
  body: string;
  /** D77-L2 telemetry to seed before the eval runs. */
  usage?: { retrieved: number; usefulSelf?: number; usefulTeam?: number };
  /** Override created/updated time (ISO) — old dates make Cold memories. */
  createdAt?: string;
  updatedAt?: string;
  /** Human pin (frontmatter `pinned`). */
  pinned?: boolean;
}

export interface StagingFixtureQuery {
  query: string;
  gold: string[];
  note: string;
}

export const MEMORIES: StagingFixtureMemory[] = [
  // ---- deploy & CI ----
  { id: "mem-s01", type: "decision", tags: ["deploy", "ci"], body: "Deploy to production only from the release branch. Merging to main triggers staging; the release branch is cut from main every Thursday and production deploys only from release/*." },
  { id: "mem-s02", type: "howto", tags: ["deploy", "rollback"], body: "To roll back a production deploy: revert the merge commit on the release branch, push, and the pipeline redeploys the previous artifact. Do not redeploy old artifacts manually from the Actions UI.", usage: { retrieved: 8, usefulSelf: 3 } },
  { id: "mem-s03", type: "fact", tags: ["ci"], body: "CI runs lint, typecheck, unit tests, and the smoke suite on every PR. The full e2e suite runs only on the release branch to save minutes." },
  { id: "mem-s04", type: "fact", tags: ["deploy"], body: "The deploy dashboard is at deploys.internal.example.com. It shows who deployed what and when, but rollbacks must still go through the release branch revert flow." },
  { id: "mem-s25", type: "howto", tags: ["deploy", "rollback"], body: "Rollback runbook: the oncall posts the rollback window in the deploy channel first, then reverts, then watches the deploy dashboard until the previous artifact is live again." },

  // ---- testing ----
  { id: "mem-s06", type: "preference", tags: ["testing"], body: "Prefer table-driven tests over copy-pasted cases. One test function, a slice of inputs and expected outputs — much easier to extend than five near-identical test blocks." },
  { id: "mem-s07", type: "gotcha", tags: ["testing", "flaky"], body: "The checkout flow test is flaky on CI because it depends on wall-clock timing. It was quarantined with t.Parallel disabled and a retry wrapper; do not unquarantine without fixing the clock dependency.", usage: { retrieved: 6 } },
  { id: "mem-s08", type: "decision", tags: ["testing", "coverage"], body: "Coverage gate is 80% on new code, measured by the CI coverage job. Legacy modules are exempt until they are touched — then the touched lines must be covered." },

  // ---- postgres ----
  { id: "mem-s10", type: "decision", tags: ["postgres", "index"], body: "Added a partial index on orders(status) WHERE status = 'pending' after the pending-orders query started sequential-scanning 40M rows. Query time went from 9s to 40ms." },
  { id: "mem-s11", type: "gotcha", tags: ["postgres", "migrations"], body: "Postgres migrations must be backward compatible: never drop a column in the same release that stops writing to it. Expand first, migrate, then contract in the next release." },
  { id: "mem-s12", type: "fact", tags: ["postgres", "pool"], body: "Postgres connection pool is sized at 20 per app instance; the pooler queues beyond that instead of opening more connections. Raising it past 20 starves the database, not the app.", pinned: true },
  { id: "mem-s13", type: "fact", tags: ["postgres", "vacuum"], body: "Postgres autovacuum tuning for the events table: the default scale factor lets dead tuples pile up between vacuums, so the table was set to autovacuum_vacuum_scale_factor 0.01.", createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z" },

  // ---- sqlite ----
  { id: "mem-s14", type: "howto", tags: ["sqlite"], body: "SQLite 'database is locked' under concurrent writers: enable WAL mode and set a busy timeout (PRAGMA busy_timeout=5000). Readers never block writers in WAL." },
  { id: "mem-s15", type: "fact", tags: ["sqlite", "backup"], body: "SQLite backups use the online backup API, never a file copy — copying a live database file can capture a torn page. The backup job runs hourly and keeps 24 copies." },

  // ---- API design ----
  { id: "mem-s17", type: "decision", tags: ["api", "rest"], body: "Public API uses cursor pagination (opaque cursor param), never offset/limit. Offset breaks when rows are inserted concurrently; the cursor is the last seen id." },
  { id: "mem-s18", type: "lesson", tags: ["api", "versioning"], body: "Lesson from the v2 migration: versioning the whole API at once was a mistake. Additive changes ship unversioned; only breaking changes get a new version prefix.", usage: { retrieved: 10, usefulSelf: 3, usefulTeam: 2 } },
  { id: "mem-s19", type: "decision", tags: ["api", "ratelimit"], body: "API rate limiting returns 429 with a Retry-After header in seconds. Clients must back off exponentially; retrying immediately gets the client banned for an hour." },
  { id: "mem-s20", type: "fact", tags: ["api", "idempotency"], body: "POST endpoints that create resources require an Idempotency-Key header. Retries with the same key return the original response instead of creating a duplicate." },

  // ---- security ----
  { id: "mem-s21", type: "constraint", tags: ["security", "secrets"], body: "Never commit secrets. The pre-commit hook runs gitleaks; if a secret lands in history it must be rotated immediately — rewriting history does not unexpose it." },
  { id: "mem-s22", type: "howto", tags: ["security", "jwt"], body: "JWT access tokens live 15 minutes; refresh tokens rotate on every use and are bound to the device fingerprint. A reused refresh token invalidates the whole token family." },

  // ---- editor & tools ----
  { id: "mem-s23", type: "preference", tags: ["editor", "vscode"], body: "VS Code: format on save with the workspace prettier config, never the global one. The workspace config lives in .vscode/settings.json and wins over user settings." },
  { id: "mem-s24", type: "fact", tags: ["node"], body: "The repo pins Node 22.14.0 in .nvmrc. CI and the Dockerfile both use it; running 20.x locally causes the better-sqlite3 native binding to fail to load." },
];

export const QUERIES: StagingFixtureQuery[] = [
  { query: "deploy production release branch Thursday", gold: ["mem-s01"], note: "deploy branch rule" },
  { query: "how to roll back a production deploy", gold: ["mem-s25"], note: "rollback runbook (Hot mem-s02 must NOT stage)" },
  { query: "CI lint typecheck unit tests every PR", gold: ["mem-s03"], note: "CI gates" },
  { query: "table-driven tests copy-pasted cases", gold: ["mem-s06"], note: "testing preference" },
  { query: "flaky checkout test wall-clock timing quarantine", gold: ["mem-s07"], note: "zombie still stages (Warm)" },
  { query: "postgres partial index pending orders sequential scan", gold: ["mem-s10"], note: "Cold mem-s13 must NOT stage" },
  { query: "postgres migration backward compatible drop column", gold: ["mem-s11"], note: "migration rule" },
  { query: "SQLite database is locked WAL busy timeout", gold: ["mem-s14"], note: "sqlite locking" },
  { query: "cursor pagination opaque cursor offset limit", gold: ["mem-s17"], note: "pagination decision" },
  { query: "API rate limit 429 Retry-After backoff", gold: ["mem-s19"], note: "rate limiting" },
  { query: "never commit secrets gitleaks rotate history", gold: ["mem-s21"], note: "secrets constraint" },
  { query: "VS Code format on save prettier workspace config", gold: ["mem-s23"], note: "editor preference" },
];
