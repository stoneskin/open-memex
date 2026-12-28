# AGENTS.md

Local-first memory plugin for opencode. See `README.md` (English) and `README.zh-CN.md` (Chinese)
for user-facing docs; `docs/V2-DESIGN.md` §18 for the roadmap. This file lists only the non-obvious things an agent needs to work in this repo.

## Runtime model — read before touching anything

Three entry points execute the same TypeScript source. **Development is build-free**;
the published npm package ships pre-compiled JS (`npm run build` → `dist/`,
via `prepublishOnly` — Node refuses `--experimental-strip-types` for files under
`node_modules`, so a global install cannot run `src/` directly):

- **opencode host** loads `src/index.ts` under embedded **Bun**. SQLite here is `bun:sqlite` (built-in).
- **CLI** (`src/cli.ts`) and smoke tests run under **Node 22+** with `--experimental-strip-types`. SQLite here is `better-sqlite3` (native module).
- **MCP server** (`src/mcp.ts`, stdio) runs under **Node 22+** with `--experimental-strip-types`. It exposes the same fourteen memory tools to any MCP client (VS Code Copilot, Cursor, Claude Code). **stdout is the protocol channel — never log to stdout in `mcp.ts`; diagnostics go to stderr.**

`src/store/db.ts` picks the backend at runtime by sniffing `globalThis.Bun`. Both backends share the same surface (`new Database(path)`, `.exec`, `.prepare().run/all/get`, `.close`). Any DB code you write must stay on that common subset — do not import `better-sqlite3` or `bun:sqlite` directly outside `db.ts`. The Node driver is pinned to the `better-sqlite3` 13 N-API line (D72): the pre-13 `node::ObjectWrap` build aborts intermittently on Node 24.19+ when a prepared statement is finalized by GC.

D74 — the Node floor is **22.14**, not 22.6. `better-sqlite3` 13 is compiled against Node-API 10, which Node gained in 22.14.0; below that floor `require()` succeeds and `new Database()` segfaults the process with no diagnostic (measured: Node 22.12.0 dies with `0xC0000005` on win32-x64, Node 22.23.3 / 24.20.0 are fine; upstream WiseLibs/better-sqlite3#1514). The gate lives in `src/runtime-floor.ts` (pure, unit-tested) and is enforced in `loadDatabase` (`src/store/db.ts`) so every entry point fails with an actionable message instead of a silent crash; `doctor` reports the floor plus a live driver probe run in a child process (a segfault cannot be caught in-process, so the probe must be spawned, and it must resolve the driver from this package's directory, not the caller's cwd). `engines.node` is `>=22.14.0`. Never lower it back to the `--experimental-strip-types` floor of 22.6 — that number is a different constraint and predates the driver bump.

Tool logic is host-agnostic and lives in `src/tools/ops.ts` (plain functions + shared zod arg shapes + `TOOL_DESCRIPTIONS`). `src/tools/memory.ts` (opencode) and `src/mcp.ts` are thin adapters — when adding or changing a tool, change `ops.ts` once and both hosts pick it up.

**Plugin code must not runtime-import a host SDK package** (D58, extended by D60): `@opencode-ai/plugin` (v1) and `@opencode/plugin` (v2) are devDependencies, and neither host resolves them for plugins loaded from a global npm install — the import fails and the host silently skips the plugin (no error, no tools). Type-only imports are fine. `src/tools/memory.ts` carries a local stand-in for the v1 SDK's `tool()` (a runtime identity), and `src/opencode-v2.ts` duck-types the v2 context, for exactly this reason. The plugin entry is a dual export (`{ id, setup, server }`, D60): v1 ≥1.18.29 calls `server`, opencode 2 calls `setup`; both adapt `src/plugin-core.ts`.

Consequences:
- Imports **must** use explicit `.ts` extensions (`allowImportingTsExtensions: true`, `moduleResolution: "Bundler"`).
- No transpile / bundle output. Do not add one; opencode loads the `.ts` file directly.
- Adding a native dep means it must work under both Bun's N-API compat and Node.

## Commands

```
npm install                                          # once
npm run typecheck                                    # tsc --noEmit — the only lint/type gate
npm run cli -- where | list | search "q" | add ... | forget <id> | reindex
npm run cli -- useful <id...>                            # D77-L2: explicit useful signal + cumulative counters
npm run cli -- <command> --help                          # per-command help (AI assistants discover flags this way)
npm run cli -- sync-status                                  # last sync time/kind + outbox drafts + repo review states + uncommitted files + D77 reuse report + zones distribution (D101) + auto-capture pool distribution + last-checkpoint health (D105/D107)
npm run cli -- capture-review [accept|decline|undo <id...>|organize] [--all --scope <key> --class 1|2|3 --source S] [--dry-run] [--json]   # D107 batch review of the auto-capture pool: grouped listing (organizer-lite runs on open), bulk/per-item accept (saves Warm) / decline (pool-only) / undo; CLI only
npm run cli -- capture-digest [--dry-run] [--retention-days N] [--out <file>] [--json]   # D109 slice 4 daily organizer: dedupe + expiry (30d default; expired rows kept, undoable, never auto-saved) + digest file at data root; schedule via cron/Task Scheduler, no resident process
npm run cli -- auto-draft add [--scope project|personal] "text" | list [--json]   # D61 auto-draft (D109): stage a checkpoint draft in the pool (source auto-draft) for human confirm via capture-review; never saved directly
npm run cli -- zombies [--min N] [--json]                        # D92 zombie review queue (D109): marking only — never demote/evict/delete automatically
npm run cli -- curate thresholds [--json]                        # threshold-learning suggestions from curation_feedback (D109): report only, thresholds never change automatically
npm run cli -- zones [--query "..."]                        # zones v1 (observation-only, D101): zone distribution per scope, useful-interval histogram, staging recall@5, review queue, consolidation proposals — computed, NOT injected; `zones pin|unpin|confirm <id...>` for the human decisions
npm run cli -- inventory [--format text|json|html] [--scope both]  # what is remembered, in the open (D68); personal-bearing output refused inside a git worktree without --allow-personal
npm run cli -- audit [--scope project|personal|both]            # memory health: near-dup pairs, stale actives, broken chains, personal-in-repo, expired working-state notes (read-only)
npm run cli -- wstate [--clear]                                 # show/clear the session working-state note (D89 §3.6; the file it prints is editable directly)
npm run cli -- graph build | outline | neighbours <id> | path <a> <b> | lint   # D91 structural graph (project scope only; no --scope)
npm run cli -- graph verdict --from <id> --to <id> --type supports|contradicts --span-from "..." --span-to "..." --relation "..." [--resolution unresolved|superseded-by] [--model-confidence <value>] [--json]   # D97: stage one semantic-edge verdict after the admissibility check (llm-half §4); --resolution defaults to unresolved, superseded-by is always dropped, never staged
npm run cli -- graph verdicts [--json]   # D97: list staged verdicts awaiting human review
npm run cli -- graph semantic [--limit N] [--json]   # D102: propose candidate pairs for semantic edges (llm-half §4): rank 1 shared canonical_ref / rare tag, rank 2 overlap ≥ 0.8, cap 20 per run (config graphSemanticCap); lists only, nothing staged
npm run cli -- graph review --accept <id> | --decline <id> [--reason "..."] [--json]   # D102: human review of one staged verdict (llm-half §8): accept re-checks admissibility on fresh nodes, then writes the edge INFERRED/high/semantic=1; decline drops it with the reason; both idempotent
npm run cli -- pull                                          # fetch + fast-forward only (explicit; diverged = clean failure, never force-merge)
npm run cli -- push                                          # push current branch to remote (explicit only; open-memex never auto-pushes)
npm run cli -- export [--scope project|personal|both] [--all] [-o <file>]  # portable .tar.gz bundle (markdown + manifest); private excluded unless --all
npm run cli -- import <bundle.tar.gz> [--dry-run]               # restore: personal → personal dir, project → outbox re-keyed; conflicts reported, never overwritten
npm run cli -- distill-agents [--type t1,t2] [-o <file>]         # propose an AGENTS.md snippet from project memories (assist only; you merge by hand)
npm run cli -- submit <id...> [--branch <name>] [--base <branch>] [--accept-batch|--decline-batch]  # lint + auto tier + one batch decision, then drafts → .ai/open-memex/ (current branch + local commit; never auto-branches)
npm run cli -- unsubmit <id>                                          # D104: move one submitted memory back from the repo dir to the local outbox (review_state unchanged; committed-copy note when the team already has it)
npm run cli -- curate undo <id> | --batch <batch-id> | stats   # reverse one auto action / a whole accepted batch / show feedback counters
npm run cli -- propose <id...> --to project [--local-approve]  # copy personal → project outbox (batch OK)
npm run cli -- promote <id> [--reject] [--resubmit] [--note "..."]        # proposed → approved → published (audit trail appended)
npm run cli -- pr-status [--apply]                          # map branch PR's GitHub state onto review_state (report; apply = local only)
npm run cli -- resolve [id-or-path]                          # list / 3-way-merge conflicted memories
npm run mcp                                          # start the stdio MCP server
node --experimental-strip-types scripts\smoke-pure.ts   # runs pure-logic checks (no sqlite)
node --experimental-strip-types scripts\smoke-mcp.ts    # MCP handshake + tool round-trip (temp dirs, no real data)
node --experimental-strip-types scripts\bench-semantic.ts --arms bm25   # D96 gate bench, lexical arm only
node --experimental-strip-types scripts\bench-semantic.ts --cache-dir <dir>  # adds the model arms (needs `npm i --no-save @huggingface/transformers`)
```

After `npm i -g open-memex` (or `npm link` from source), the `open-memex` bin is on
PATH: `open-memex mcp` starts the MCP server, `open-memex mcp --print-config <client>`
prints a client config snippet (client: vscode|cursor|claude|opencode|visualstudio|copilot),
`open-memex init [--client vscode|cursor|opencode|visualstudio|copilot] [--instructions personal|project] [--global] [--force] [--yes]`
one-command project setup (editor MCP config + Copilot memory instructions;
no --client → auto-detects installed editors and wires them all, user-level
where supported — init once, every editor, every project (D46);
instructions default to user-level ~/.copilot/copilot-instructions.md so the repo
stays clean for teammates without open-memex — D22; `--global` writes the MCP
server entry to the editor's user-level config instead (VS Code / Cursor; D45)
or the opencode native plugin entry into ~/.config/opencode/opencode.json (D46);
copilot wiring is user-level by design (~/.copilot/mcp-config.json or
$COPILOT_HOME, the file Copilot CLI and VS Code's Copilot harness both read;
the entry always launches `npx -y open-memex mcp` — only that form carries the
registry fingerprint, a bare bin cannot match a Registry-only org allowlist;
--global changes nothing there — D103);
resolves the server command
at init time — npx fallback when no durable bin is on PATH, D17),
`open-memex config` prints the effective config, `open-memex capture --dry-run "text"`
previews keyword capture without writing, `open-memex doctor` runs health checks
(node version, config, scope resolution, storage writability, SQLite locking,
opencode plugin entries for both host generations (target exists + no
host-SDK runtime imports, D59/D60),
VS Code MCP enablement, the Copilot CLI MCP entry (including an org registry
policy block probed with `copilot mcp list` when the bin is on PATH, D103),
MCP handshake).
`open-memex init` with no --client auto-detects and wires every installed editor
(`--yes` skips, scripts never prompt); `open-memex config set <key> <value>` edits settings after install.
`npm install -g` prints a pointer to `open-memex init` via a postinstall script
(print-only — postinstall must never prompt, it runs in CI/Docker; D50).
Note: npm swallows lifecycle-script stdout (background run unless
`--foreground-scripts`), so the postinstall pointer is best-effort only —
every CLI entry point also prints a one-line stderr nudge until init has run
or been declined (F28; stderr keeps the MCP stdio protocol intact).
Bare `open-memex` on a machine where init never completed offers to run it on a
TTY (usage as before when non-interactive); init/uninstall maintain a
`.init.json` first-run marker at the data root so the offer is asked once (D50);
init ends with a one-line next-step hint (`open-memex add` + ask the agent to
recall it) so a first-time user sees what "it works" looks like (D51).
init also installs the bundled `open-memex` Agent Skill (skills/open-memex/SKILL.md,
teaches skill-aware agents the CLI: save/search/scope rules/outbox flow) into each
wired editor's user-level skills dir — ~/.copilot/skills/ (VS Code and Copilot CLI),
~/.cursor/skills/ (Cursor), ~/.config/opencode/skills/ (opencode, per-project MCP
mode only — with the native plugin the skill is skipped and any previously installed
one is removed, D55); Visual Studio
has no skills concept and is skipped. Copy, not symlink (Windows needs no
Developer Mode); existing skill kept unless --force (D54).
`open-memex uninstall [--client vscode|cursor|opencode|visualstudio|copilot] [--global] [--yes]`
reverses init — removes the MCP server entry / opencode plugin line / Copilot
instructions section / Agent Skill directory; memory data never touched (D48); no --client → auto-detect
with an interactive confirm, explicit --client never prompts; `--yes` only skips
that confirm; `--global` limits cleanup to user-level. Empty/whitespace-only
config files parse as `{}` and are safely populated (D49); non-JSON (JSONC)
files are left untouched with a printed manual snippet (D47). init/uninstall also sweep
pre-rename `my-o-memory` plugin entries and MCP server keys wherever they touch a
config, and `open-memex doctor` reports any remaining pre-rename leftovers (F30).
The published `open-memex` bin points at `dist/cli.js` (compiled at publish time).
From a source checkout, `npm run cli` / `npm run mcp` still run `src/` directly
with type-stripping — no build step needed for development.

There is **no `npm test`** and no CI. Verification loop is: `npm run typecheck` + `smoke-pure.ts` + (if touching sqlite) `npm run cli -- reindex` against a scratch `OPEN_MEMEX_HOME`.

To load the plugin in opencode locally, `~/.config/opencode/opencode.jsonc` must have:
```
"plugin": ["file:///c:/github/open-memex/src/index.ts"]
```
Restart opencode after any change — the plugin is not hot-reloaded.

## Data lives outside the repo

Storage root:
- Windows: `%APPDATA%\open-memex\`
- Linux/macOS: `$XDG_DATA_HOME/open-memex/` (fallback `~/.local/share/open-memex/`)
- Override with `OPEN_MEMEX_HOME` (use this for tests to avoid clobbering real data). The pre-rename `MY_O_MEMORY_HOME` is still honored as a fallback (D62).

Layout: `memories/<scope_key>/<id>.md` (YAML frontmatter + body) + `index.db` (SQLite FTS5).

**Markdown files are the source of truth; `index.db` is rebuildable.** `syncScope()` (in `src/store/sync.ts`) reconciles the two by mtime on plugin load and before every CLI read. When adding new frontmatter fields, update `Frontmatter` in `src/store/markdown.ts`, the `memories` table in `src/store/db.ts`, and `upsertFromFile` in `src/store/sync.ts` together, and bump the reindex path.

D77-L2 counters are the one deliberate exception: `memory_usage` (in `index.db`, owned by `src/store/usage.ts`) holds `retrieved_count` / `useful_self` / `useful_team` keyed by memory id, is created with `CREATE TABLE IF NOT EXISTS` outside the versioned schema, and is NOT dropped by `rebuildIndexSchema` — accumulated telemetry has no Markdown source to rebuild from. They never go into frontmatter and never leave the machine. Only `memory_useful` (explicit), a human approve at review, and a supersede raise the useful side; passive retrieval (search/list, opt-in via `record: true`) raises only `retrieved_count` — never "fix" this by counting exposure as useful. D101 (zones §4 counting rule): first-turn injection does NOT record exposure at all — the old behavior recorded every injected id, which inflated the very counters the zone policy reads (a Hot member injected every session manufactured the retrieved_count keeping it Hot). Only an explicit `memory_search` call, tool use, or human use counts. D77-L3's report (`loadReuseReport` in usage.ts, pure rendering in `src/reuse-report.ts`) rides `memory_status` / `cli sync-status`: per-scope rates with the useful split shown separately (self vs team, per D77), top reused, zombies (retrieved, never useful; retracted/archived excluded from both lists), and a lifecycle tag on superseded/deprecated entries so historical reuse never reads as current guidance.

## Scope keys

- `personal` scope key is literal `"personal"` (v1 called this `user`; renamed in v2, design §19).
- `project` scope key: `project__<sanitized-name>__<12-hex-sha256>`, seeded from normalized git origin URL, else lowercased cwd. See `src/scope.ts`. Same repo across machines → same key (intentional; enables future git-commit of memories).
- The root a host adapter seeds on matters: OpenCode v1 reports the **filesystem root** as `worktree` for non-git folders, so the v1 adapter goes through `pickScopeRoot` (src/scope.ts) — `worktree` only when it is a real directory below the filesystem root, else the opened `directory` (D71). Seeding on a filesystem root merges every non-git folder on a drive into one `project__workspace__…` bucket.
- `org`, `team`, `public` are reserved — the schema rejects writes. See `docs/SCOPES.md`.
- The scope key **changes** when a repo gains/loses a git origin. `src/index.ts` logs a one-shot warning on load if it finds files under the legacy cwd-only key (`resolveCwdScope`). Use `cli scopes` to enumerate all scope dirs and `cli migrate --from <old>` to reconcile — see `src/store/migrate.ts`. No auto-migration; two unrelated repos at the same cwd would silently merge.
- Read-only callers must use `memoriesDirPath` (in `src/paths.ts`), never `memoriesDirFor`. The latter `mkdir -p`s the directory as a side effect and will pollute storage with empty scope dirs.

## Capture / write path invariants

Every write path (tool, keyword hook, CLI `add`) must:
1. Call `redact(content, cfg.redactPatterns)`. Built-in provider patterns live in `src/redact.ts` (always on); config `redactPatterns` is for user extras only.
2. If `hadSecret` → the matched secret is **masked in place** (first 4 characters kept, the rest replaced with `x`) and the write proceeds; never save the unmasked original. `<private>…</private>` spans are stripped to `[REDACTED]` instead (design D14).
3. Check `findDuplicates` (design §3.4): identical content is idempotent (return existing id); near-duplicates (similarity ≥ 0.8) warn but save — suggest `supersede` when the new content replaces the old.
4. `writeMemoryFile` first, then `readMemoryFile` + `upsertFromFile` to keep FTS in sync.
5. Deletion reports honestly (D63): only ENOENT counts as "deleted"; any other unlink failure keeps the index row and returns failure — the file is the source of truth and would otherwise resurrect the memory on next sync.
6. **Length nudge (D94): hint, never refusal.** Content over 500 characters still saves normally; append `lengthNudge()` (`src/capture/length.ts`) to the result — tool path via `addMemory`, CLI via `add`. Never reject or truncate a save for length; the only hard cap is keyword capture's `MAX_CAPTURE_CHARS` (2000, D67), unchanged, and an over-cap keyword drop surfaces to the agent in the D73 hand-off note (`formatCaptureDropBlock`) so it can re-save a shortened version. The keywords debug log stays.

Capture-time aliases (D61): `memory_add`/`supersede` may carry up to 4
`aliases` (alternate phrasings) into frontmatter; they index in their own FTS
column. Always on since 2026-10-07 (Stone: init no longer asks) —
`cfg.captureAliases` still gates them for backward compatibility with
installs that set it manually, but new installs never see the question. Always pass them through
`normalizeAliases`; the keyword-capture path (no agent in the loop) never
invents aliases. Checkpoint-proposal guidance (propose, never auto-draft) is
copy, not mechanism: keep the rubric wording in sync across the skill, the
AGENTS.md hygiene footer, the MCP handshake, and the tool descriptions.

**Wake convention (D94) — documentation-only, no new surface.** The
session-start ritual is written in README (en + zh), the bundled Agent
Skill, and the MCP `SERVER_INSTRUCTIONS`; those three must keep saying the
same thing, and an agent that reads only one still has to behave. The
ritual: read the injected `[OPEN-MEMEX]` block (the working-state note and
the compiled graph outline ride it); if the block is empty or insufficient,
one `memory_search` with the task's keywords; never ask the user to
re-explain what memory may already hold. The no-block fallback ("no
`[OPEN-MEMEX]` block at all → `memory_list` scope personal first", D98) is
plugin-path-only — it lives in the skill and the READMEs, not in
`SERVER_INSTRUCTIONS`, because an MCP client has no injection step to fail
and its search-first rule already covers a thin brief. `memory_recall` (D109, 14th tool) is the one-call form of the ritual
(working-state + pending count + query hits/recent, evidence ids);
the ritual text still stands on its own for clients without it.

## Lifecycle invariants (design §3.3)

- Statuses: `active → superseded | deprecated | retracted | archived`. Retrieval excludes `retracted`/`archived`, ranks `active` above `deprecated`.
- Never hand-write `status: superseded` or half a chain. Use the `supersede` code path (`src/store/lifecycle.ts`): the old record keeps its file, flips to `superseded`, and both sides get `supersedes`/`superseded_by`. Only `active` memories can be superseded.
- Superseding a memory that had entered review (proposed/approved/published/rejected) starts the replacement at `review_state: proposed` so `promote` can advance it (D64). Never reset it to `draft` — a draft in the repo dir is stranded (submit only moves outbox files).
- `setStatus` refuses `retracted → active` (D64): retracted content must not silently return to recall. Save a new memory instead.
- **Visibility surfaces share one contract (D70).** `memory_list`, `cli list` and `inventory` render the same `formatInventoryLine`; numbering is a running counter across every section of one listing (never per scope), and a cut list discloses how many entries it dropped. Any *correction* that touches an in-repo memory (`memory_forget`, `soft=true`, `forget --soft`) must say the change is local until committed and pushed — use `isInRepoMemoryFile` (`src/paths.ts`). Report output paths go through `inventoryWriteRefusal` (`src/cli.ts`), which fails closed on an unresolvable directory.
- **Every memory-file write goes through `atomicWriteTextSync`** (markdown.ts; tmp + rename). The create path, supersede flips, review transitions, submit landings, migrate/v2migrate rewrites — no direct `fs.writeFileSync` on a memory file. A torn read mid-rewrite parses as a deletion and drops the memory from the index.
- Chain integrity is self-healing: on read, a missing counterpart is auto-completed with a warning; a dangling pointer warns but is never fabricated. Don't "fix" chains by editing frontmatter directly — let the read path do it.
- Frontmatter is `schema_version: 2`. The SQLite index schema is versioned separately and rebuilds automatically on version change — never hand-edit `index.db`.

**Pre-submit curation (D78/D93/D95) — two tiers, every action undoable.** `submit` reports graph lint (report-only, never blocks), then applies the **auto tier**: exact duplicates (`contentHash`-identical normalized body) merge into the oldest free active canonical via the supersede chain, empty/whitespace-only bodies archive, a ragged first non-empty line is whitespace-normalized, and a HIGH-confidence type/tag inference auto-applies **only** when `source: keyword` (the hook never chose a type or tag, so nothing explicit is overwritten; tags are additive and capped at 3). The **batch tier** — semantic merges (near-dup ≥ 0.9 with a ≥0.6 length ratio; 0.8–0.9 stays report-only because one flipped word lands there), splits of an overlong body with two unrelated paragraphs (MIN_SPLIT_BODY_CHARS 320, each half ≥ 100, overlap < 0.25, code fences excluded), and any uncertain type/tag inference — is ONE screen: no decision flag means submit throws `BatchDecisionRequired` **before the first write**; `--accept-batch` applies all, `--decline-batch` changes nothing (never per-item gates). Planner is pure (`src/curate.ts`), writes go through `src/store/curate.ts` using `atomicWriteTextSync`/`setStatus` and append a `curation:` receipt (with its `signal` and, for a batch, the `batch <id>` token) to `review_history`; `open-memex curate undo <id>` reverses the latest action on one memory, `curate undo --batch <id>` replays the exact markers of one accepted batch, `open-memex status <id> active` restores an archived empty. Never choose a chain-managed record as canonical, never merge into a non-active record, and never submit a non-active record — curated-out files stay in the outbox as history, not as proposed memories. A split keeps both halves: the original keeps the first part, a new memory gets the second with `derived_from` set, and that new id rides the same submit. Curation failure is reported and skipped, never fatal to the human's submit; a failed batch is rolled back as a unit, and a failure before the local commit rolls applied curation back. The printed `gh pr create` command's title/count/ids come from the actual submitted set, and its body carries the lint counts, the auto-action counts and the batch decision (shell-safe, no nested quotes). `curation_feedback` (in `index.db`, `CREATE TABLE IF NOT EXISTS` like D77's counters, never dropped by a rebuild) records accepted / declined / undone per signal; it is observational only — **no threshold learns from it yet**. Keep the CLI, MCP `memory_submit` output, READMEs, and the fixture (`scripts/curate-eval.ts`) saying the same thing.

Keyword capture fires from `chat.message` on the user's message parts (`UserMessage`). Patterns live in `src/capture/keywords.ts` / config `keywordPatterns`; regex group 1 is the memory body. Scope routing: personal patterns (`cfg.keywordPersonalPatterns`) force the personal scope — the rule is 我 → personal (记住我/替我记/帮我记/我觉得/我喜欢/remember for me/help me remember), 我们 → current scope (我们认为/我们决定/帮我们记住); personal patterns run first and claim their line so a generic trigger can't double-fire (a rejected personal match keeps the claim — see D67).

D73 — one user statement, one memory. The hook and the agent are two writers for one turn, and only the hook knows the sentence is stored. Both hooks therefore take the session id (`chat.message` on v1, `prompt` on v2), `captureFromText` records each capture in `PluginState.captures`, and the system/context hook pushes the hand-off note (`captureHandoff` → `formatHandoffBlock`, `src/capture/handoff.ts`) once per capture. `memory_add` additionally refuses a write overlapping a `source: keyword`/`user` memory created in the same scope within `TURN_ECHO_WINDOW_MS` (`findTurnEcho`, threshold `TURN_ECHO_THRESHOLD` = 0.28) and returns the stored id plus the supersede route. Keep the note, the refusal text, `TOOL_DESCRIPTIONS.memory_add`, the skill, and this paragraph saying the same thing — an agent that reads only one of them still has to behave. Never lower `TURN_ECHO_THRESHOLD` to catch more: the measured reason it is high is that an agent's gloss (0.211) and a genuinely new fact from the same sentence (0.214) are lexically indistinguishable.

D67 rules for any new pattern: a trigger must be a **statement to the store**, not narration — 记得… / `remind me to…` are deliberately out, and the ambiguous forms require an explicit marker (`别忘了：…`, `don't forget: …`, `don't forget that …`). The 帮/替/我们 family takes the full verb phrase (`记` + optional `住|录`, never followed by a verb continuation) + optional `一下`; the separator boundary applies to the **bare** verb only, so `帮我记一下这个配置` captures while `帮我记得带伞` cannot produce mid-word garbage. Bodies under `MIN_CAPTURE_CHARS` (3) are rejected as fragments — never lower the floor silently; `scanKeywords` returns the drop so `capture --dry-run` and the debug log can report it.

Context injection happens exactly once per session, guarded by an in-memory
`Set<sessionID>` in `src/plugin-core.ts` (`injectOnce`; v1:
`experimental.chat.system.transform`, v2: the `context` session hook in
`src/opencode-v2.ts`). It is not persisted — restarting opencode re-injects
on the next first turn. D98: the mark lands only after a successful push;
a failure retries on the next model call (v2 only — v1 retry reachability is unverified), up to 3 attempts, and every
attempt is recorded persistently (`injection_attempts`, read by `doctor`
and `sync-status`) — a single transient first-turn failure used to lose
the block for the whole session with no retry and no visible trace (#92).

**Working-state note (D89, §3.6) — scratch, not memory.** One ephemeral
per-project note at `<data root>/working-state/<scope_key>.md` (src/working-state.ts);
`memory_workingstate` (12th tool, both hosts) reads/writes/clears it, the
session-start block (`surfaceWorkingStateOnce`) surfaces it next to the
injection, `audit` reports expired notes, `cli wstate` is the human surface.
It never enters `memories/` or the index — keep it that way: anything worth
keeping routes through the checkpoint-proposal flow. opencode has no Stop
hook today, so the write path is instruction + tool; the tool description,
the surfaced block, the MCP handshake, `init` instructions and the skill must
keep saying the same thing.

**Auto-capture pool (D105/D106, spec `docs/design/auto-capture.md`) — staged, never saved.**
One `pending_candidates` table in `capture-pool.db` at the data root (beside
`working-state/`, outside every scope tree; `src/capture/{pool,rules,checkpoint}.ts`).
Candidates are not memories until a human accepts them: never searched, never
D77-counted, and no auto-save of any class in v1 (observation first, §9 — the
class-1 flip needs its own gate); the only injection is the count-only
pending-ledger line at session start (D106 — counts and distribution, never
candidate text). The pool DB is separate from `index.db` so a rebuild cannot
drop pending rows. Slice 2 wired the trigger on the A1-measured shapes
(v2: `session.execution.succeeded` ends a turn — there is no v2
`session.idle`; v1: `session.idle` + tool hooks) plus the ledger
announcement. Slice 3 (D107, after the 9-day observation: 1114 pending,
class 1 at 51%) added the `capture-review` CLI (grouped listing, bulk
accept/decline by scope/class/source, per-item accept/decline/undo by id
prefix — CLI only), organizer-lite dedupe (exact-text fold
keeping evidence pointers + exact-hash merge into saved memories;
semantic similarity is shown as "similar to <id>", never auto-merged —
bitter-lesson downgrade-to-proposal), and tightened Layer A rules
(class 1 = user voice + error-fix pairs only; assistant sentences class
3 under narrower patterns; repo-affecting tool calls aggregate to one
class-3 candidate per turn; class-2 audit rows off by default). Accept
saves Warm through the normal write path and records
`accepted_memory_id` so undo can delete the saved memory; decline is
pool-only. Every checkpoint records `last_checkpoint_at_ms` in the pool
DB; sync-status shows it as the trigger-health line. Slice 4 (D109) shipped the daily organizer (`capture-digest`: dedupe +
30-day expiry flipping rows to `expired` — kept and undoable, never
auto-saved — + digest file), the `/memex-capture` opencode command
(bundled `commands/memex-capture.md`, init installs/uninstall removes),
and D61 auto-draft staging (`auto-draft add`, source `auto-draft`,
human confirm in review). `cfg.autoCapture` (default on)
gates subscription, staging, and the ledger line. Rules are pure and
fixture-pinned; a pattern that fires wrongly is fixed in the rule, never
with a model call.

**Knowledge graph (D91, §20 deterministic half) — derived, never a source.** `src/store/graph.ts`
owns `graph_edges`/`graph_meta` (created `IF NOT EXISTS` outside the versioned
schema, like D77's counters — the graph is rebuildable and disposable). Pure
logic lives in `src/graph/{extract,outline,queries,lint}.ts`; do not move DB calls
into them. Edge rules: `supersedes` (from the index's `superseded_by`),
`derived-from` (from the `derived_from` column — added in index v10),
body-mention (`[[ULID]]` EXTRACTED / bare ULID INFERRED), shared-tag at the
fixed ladder 1→low / 2→medium / ≥3→high with per-node/per-set caps. NEVER
lower a confidence or widen the caps without a measurement — the caps exist so
one universal tag cannot build an O(n²) edge set. The compiled outline joins
components **only by medium+ edges** (universal-tag collapse guard; fixture in
`smoke-pure.ts`) and is injected once at session start (`graphOutline`,
`graphOutlineLines`; exposure counts as D77 `retrieved`, never useful).
Every mutating path must call `refreshGraphQuiet` after the write — if you add
one (new tool, CLI verb, keyword-capture pattern, review transition), add the
refresh in the same change. The graph covers the cwd's **project** scope only (no `--scope`, personal
never graphs) and the interface is **CLI only** — the MCP surface stays at
fourteen tools. `graph lint` reports only (orphans / dangling / stale); an edge
endpoint that exists in *another* scope is a legitimate foreign link (a propose
copy's `derived_from`), so lint skips it — pass `loadAllMemoryIds()` as the
foreign set, never "fix" it by dropping the edge. The LLM half (semantic
insights, missing-page alerts) is still open in §18 and must propose new memories
through the normal flow, not write them.

## Design constraints — read the frozen design first

`docs/V2-DESIGN.md` is the frozen protocol v0.2 (decisions settled through D96 — log in `docs/design/decisions.md`; open questions tracked at the end of the doc). Per its §12:
AGENTS.md answers "how should AI work here"; the design doc answers "why is it
built this way" (principles, iron rules, the append-only decision log in `docs/design/decisions.md`, currently D1–D105). Before changing
architecture, scope semantics, lifecycle, or the protocol surface (frontmatter
schema, MCP tools, CLI contract), read the relevant design section — the decision
log records what was already considered and rejected.

Still hard: no cloud, no silent sync (explicit pull only), Markdown is the source
of truth, `personal` scope never leaves the machine. Embeddings are an *optional
capability* per the design — do not add them (or LLM-driven extraction, or a
knowledge graph) without updating the design doc first. **D96 is the shape that shipped, and it is
narrow on purpose:** BM25 retrieves, embeddings may only *rerank* EN<->ZH (cross-script) hits, inside
one review tier, inside a contiguous run, above `DEFAULT_RERANK_MIN_COSINE`; `crossLingualRerank` is
default off; the runtime (`@huggingface/transformers`) is deliberately not a dependency, so a missing
package must degrade to BM25, never fail a search; vectors live in `embedding_vectors` (keyed by
`(model, sha256(text))`, never in frontmatter, never dropped by a rebuild). Do not turn this into a
retriever, a default, or a general RRF/hybrid layer without a new gate - RRF scores better on the
fixture and is still out of scope, because reordering same-language hits is a different decision (see
D96 and `docs/retrieval-ablation-study.md` §4.7). `docs/V2-DESIGN.md` §18 tracks the
build roadmap; the design doc tracks the *why*.

## Branch workflow

`dev/<topic>` → PR → `main` (alpha versions published with
`npm publish --tag alpha`, npm `latest` moves only on stable releases).
The `V2` integration branch was retired 2026-09-29 — its job (isolating the
breaking v1→v2 transition) shipped with 0.3.0. Full rules: `CONTRIBUTING.md`.

## Style notes

- `strict: true`, `verbatimModuleSyntax: false`. Prefer `import type` for types anyway.
- Log prefix is `[open-memex]`. Gate verbose logs behind `cfg.logLevel === "debug"`.
- Windows is a first-class target (this workspace is Windows). Use `node:path` and never hardcode `/`.
- **Docs ship with code.** Every code change updates the docs it affects in the same commit:
  new/changed tools → `README.md` + `README.zh-CN.md` tool tables + MCP section (keep both
  languages in sync); behavior changes → both READMEs
  and the frozen design (append a `D<n>` decision entry to `docs/design/decisions.md`, never rewrite history);
  new commands → README CLI sections + this file's Commands. A change without its docs
  is not done. Anything deferred as "later" goes into the near-term backlog in
  `docs/V2-DESIGN.md` §18 the same day — unwritten later means never.
- **Design-doc status lines stay current.** The per-entry `*Status*` lines in `docs/design/decisions.md`, the §18 phase statuses and the Open Questions statuses in `docs/V2-DESIGN.md` are updated in the same PR that changes the implementation status — a feature shipping without its status line is not done. Status vocabulary: 已实现 / 部分实现 / 未实现 / 已废弃 / 待核实.
- **Measurement before mechanism.** A retrieval change lands its fixture +
  baseline number in a commit with no retrieval change at all, so the delta is
  unambiguous. `scripts/retrieval-eval.ts` is the gate: no retrieval PR merges
  without before/after recall@k + MRR on the checked-in fixture.
- **Version bumps ship with features.** `package.json` + `package-lock.json` carry the
  in-development version. A new alpha line starts with a minor bump after the
  previous minor shipped (`0.3.0` → `0.4.0-alpha.1`); while that minor is still
  unreleased, further features AND fixes on the same line only bump the alpha
  suffix (`0.8.0-alpha.2` → `-alpha.3`) — never jump to the next minor before
  the current one is released.
  The bump goes in the same commit as the feature, never as an afterthought.
  The version number serves the publish: no publish, no mandatory bump. But once a
  version has been pushed to the remote (shared), later changes must bump — two
  different code states must never share one version number.
