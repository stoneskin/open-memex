# Auto-capture design

Status: **Approved 2026-12-13; slices 1–3 of 4 built** (slice 1 pool core:
§8 store, §4–§6 rules, staging checkpoint, sync-status distribution, A1 probe
script — D105, 0.15.0-alpha.1; slice 2 trigger wiring + session-start
pending-ledger announcement on the A1-measured event shapes — D106,
0.15.0-alpha.3; slice 3 expanded after the 9-day observation — batch
review CLI, organizer-lite dedupe, Layer A rule tightening — D107,
0.15.0-alpha.4). Slice 4 built in D109 (0.15.0-alpha.6): daily organizer (`capture-digest` expiry + digest) and the `/memex-capture` command. Revised 2026-11-26 per thinktank review (standard tier, $0.13, verdict REVISE). Revised again 2026-12-13 per Stone's direction: staging moves to a **global pending pool** visible from any project, session-start notification replaces same-project wake, and a daily cron organizes the pool (§2.8, §7, §8). The capture side (rules, triage, exits) is unchanged.
Date: 2026-11-26. Author: Muse.
Parent: V2-DESIGN §18 item (7). Companion spec: `docs/design/three-tier-zones.md`
(PR #85, merged 2026-11-26).
Related: D67 keyword capture · D73 hand-off note · D78 curate+submit (D93/D95) ·
D89 working state (D90) · D94 `wake` ritual · `distill-agents` CLI.

## §1 Why

Sessions produce durable knowledge — decisions, corrections, gotchas, repo changes —
that evaporates unless the user remembers to save it. Today open-memex only captures
what the user explicitly saves, plus D67 keyword hits from user text. Everything the
agent did, and everything the user decided mid-session, is lost when the process exits.

ai-memory solves this by capturing everything. open-memex will not: capture-everything
pollutes the index, and a polluted index taxes every future retrieval. Auto-capture
under the restraint philosophy means: **stage candidates deterministically, save
nothing without a human accept.**

This spec answers the five open questions from §18 (2026-10-19) before any code is
written. Question 1 was checked first, against primary sources, because the whole
design depends on it — and its answer changes question 5.

## §2 Principles

1. **Restraint.** Rather over-ask than over-save. A declined candidate costs one
   keypress in a batch review; a wrongly saved memory costs every future retrieval.
2. **Deterministic first, zero LLM in the capture path.** What happened is computed
   by rules. What it means is supplied by the agent already in the loop, or by the
   human at confirm time. No new model calls, no new auth, no new cost.
3. **Staging is durable on disk, in one global pool.** The plugin dies with the
   opencode process. Any candidate held only in memory is lost on quit — which is
   the most common way a session ends. Idle checkpoints write synchronously to a
   single global pending pool (§8), not to per-scope staging tables: the user
   rotates across many projects and may not reopen the originating project for
   weeks, so pending state must be visible from whichever project opens next.
4. **No auto-save in v1.** Observe first (zones §8 precedent): compute, stage,
   report. The flip to auto-save of the clearly-valuable class needs its own gate.
5. **Confirmation is batched, never per-item, never per-turn, and notification is
   non-blocking.** Pending state is announced once at session start as a count
   (§7); it never interrupts focused work, never expands unprompted, and ignoring
   it costs nothing until expiry approaches.
6. **Zones govern where saved items land.** An accepted candidate enters Warm, like
   any new memory (zones §3). Hot is earned by D77 evidence, never granted at
   capture time.
7. **Every action undoable** (D78). Accept and decline are both reversible. A
   declined candidate leaves zero trace in the *memory index* and in the D77
   retrieval counters — but its pool row is retained for the undo window
   (§8), so 'zero trace' never means the row itself disappears.
8. **No privacy isolation between one user's projects** (Stone, 2026-12-13).
   All scopes belong to the same user on the same machine, so pending candidates
   from every project share one pool with a scope label; there is no per-scope
   staging separation to maintain. Routing (§6) still decides where an
   *accepted* item lands — it just no longer governs where a *pending* item
   waits. Side benefit: the pool lives at the global data root, so a project
   memory directory that is later shared or committed never contains pending
   personal candidates.
9. **The pool dedupes against memory, not just against itself** (Stone,
   2026-12-13, from use). Auto-capture is not the only door: keyword capture
   (D67), checkpoint proposals, and explicit saves already record content
   today, and they are all faster than a candidate waiting for batch review.
   So by review time, similar content has often already been recorded through
   another door. The pool must detect that and merge the candidate away
   automatically (§7 organizer, §8) instead of asking the human to review a
   duplicate of something memory already holds. "Already recorded" includes
   outbox drafts: a candidate duplicating a draft waiting for submit is just
   as recorded as one duplicating a published memory.

## §3 Q1 — End-session trigger: what opencode actually exposes

Checked 2026-11-26 against primary sources: the official plugin docs
(opencode.ai/docs/build/plugins/server, crawled 2026-11-26 20:45 UTC) and the
installed SDK types (`@opencode-ai/plugin` 1.18.30, `@opencode-ai/sdk` 1.18.30 —
the versions this repo builds against).

### What does NOT exist

- **No SessionEnd hook, in either generation.** The V2 `SessionHooks` interface is a
  closed list: `prompt, context, compaction, generate, title, fork,
  experimental.model.resolve, model.request, http.request, http.response,
  experimental.ws.*, retry`. No `idle`, no `deleted`, no end-of-session hook.
- **No `experimental.idle` session hook** in the official surface. (A third-party
  plugin maps Claude's Stop onto the `session.idle` *bus event*, below — that is
  an event subscription, not a hook.)
- **No process-exit signal.** Nothing fires when the user quits the TUI, `opencode
  run` ends, or the server stops. `setup` may return a cleanup function that runs
  on plugin unload, but a killed process gets no cleanup, and unload has no session
  context and no model call — it can only flush what is already staged.

### What DOES exist — corrected by the A1 live probe (2026-12-13, D106)

The table below is the 2026-11-26 SDK-types reading. The A1 probe on
opencode 2.5.1 (maintainer machine, two rounds) **falsified the v2 half**:
v2 has no `session.idle` and no `message.updated` — a filtered subscription
to the assumed names delivered only `session.created` across two full
tool-calling turns. The unfiltered round-2 subscription measured the real
v2 taxonomy, and slice 2 is built only on it:

| Signal (v2, measured) | Payload | Semantics |
|---|---|---|
| `session.execution.succeeded` | `{ sessionID }` | Turn completed — the v2 idle equivalent, exactly once per turn |
| `session.inbox.enqueued` | `{ sessionID, item: { type: "user", payload: { text } } }` | User prompt text |
| `session.text.ended` | `{ sessionID, assistantMessageID, ordinal, text }` | Full assistant text |
| `session.tool.input.started` | `{ sessionID, id, name }` | Tool call begins (name) |
| `session.tool.called` | `{ sessionID, id, input }` | Tool call input, joined by call id |
| `session.tool.success` / `session.tool.failed` | `{ sessionID, id, content }` / `{ sessionID, id, error: { message } }` | Tool outcome |
| `session.created` | `{ sessionID, projectID, location: { directory } }` | Lifecycle bookkeeping |

Not observed (subscribed defensively, handled if they arrive):
`session.execution.failed`, `session.deleted`. Normal quit waits for plugin
cleanup (2 s measured), so the synchronous turn-end checkpoint write is
safe. The maintainer no longer has opencode 1, so the v1 half rests on the
production plugin's proven shapes (`Hooks.event` + `session.idle`,
`tool.execute.after`, `message.part.updated`) instead of a probe run. The
original SDK-types table follows for the record:

The session lifecycle is observable as **bus events**, reachable two ways:

| Signal | V1 plugin | V2 plugin | Payload | Semantics |
|---|---|---|---|---|
| `session.idle` | `event` hook | `ctx.event.subscribe` | `{ sessionID }` | Agent finished a turn; session is idle |
| `session.deleted` | `event` hook | `ctx.event.subscribe` | `{ sessionID, info }` | Session explicitly deleted |
| `session.error` | `event` hook | `ctx.event.subscribe` | `{ sessionID?, error? }` | Session errored |
| `session.created` / `updated` / `status` | `event` hook | `ctx.event.subscribe` | `{ sessionID, ... }` | Lifecycle bookkeeping |
| `session.compact(ed)` | `event` hook | `ctx.event.subscribe` | — | Compaction ran / is running |
| `compaction` hook | n/a (v1) | `ctx.session.hook("compaction")` | `{ messages }` | Runs for checkpoint summaries; can set `result` |
| `tool.execute.before/after` | v1 hooks | — (see note) | tool call + args | Tool-call observation |
| `message.updated` | `event` hook | `ctx.event.subscribe` | — | Transcript changes |

Notes:

- The V1 `event` hook (`Hooks.event`, installed types `index.d.ts:175`) receives every
  bus event; the V2 equivalent is `ctx.event.subscribe({ types })` (official docs).
  The event names above are verified in the installed SDK generated types, identical
  in the v1 and v2 unions.
- **Deletion is not exit.** SessionEnd fires on session *deletion*, not on process
  exit (third-party plugin docs, consistent with the event semantics). The common
  case — user quits — produces no `session.deleted`.
- V2 tool-call observation is the one gap: there is no v2 tool hook, and the v2 event
  union shows no `tool.execute.*` event type. The v2 fallback is deriving tool calls
  from `message.updated` (assistant messages carry tool parts). Exact v2 coverage is
  acceptance A1, confirmed by live probe, not assumed here.

### The trigger ladder (recommendation)

There is no single session-end moment, so v1 uses a ladder — each rung covers the
cases the rung above misses:

1. **Turn-end checkpoint (the workhorse)** — v1 `session.idle`, v2
   `session.execution.succeeded` (A1-measured; failed turns checkpoint too,
   D106). On every turn-end signal, append that turn's "what happened" to
   the global pool (§8). One
   SQLite write per turn, synchronous and durable; no LLM; no user-visible effect.
   This is what makes the design quit-proof for completed turns: by the time the
   user quits, everything from finished turns is already staged.

   Race window: a hard kill between a turn completing and the `session.idle` write
   committing loses that turn's candidates. The window is small (one synchronous
   write per turn), but it is real — the design is *not* quit-proof for the
   in-flight turn, and no rung below closes it. A3 tests the completed-turn case
   only.

   Reliability ceiling (Stone, 2026-12-13): idle is best-effort capture, not the
   foundation. Closing the window mid-turn, killing the process, or running in a
   client where the hook never fires (VS Code chat today — shelved, §7) can skip
   checkpoints entirely. The design accepts losing those turns; what it must not
   lose is *visibility* of what did get staged. That is the pool's job (§8) plus
   the daily organizer (§7), not the trigger's.
2. **`session.deleted` + `session.error` — session-closed flag.** Mark the session
   closed, freeze its candidates for review. This fires only on explicit delete or
   error — a minority of endings — so it is a flag, not the trigger.
3. **Explicit command — immediate finalize.** A `/memex-capture` command (and the
   `open-memex capture-review` CLI) runs distillation + the batch review on demand,
   in-session. This is the ai-memory `finalize-session` fallback, adopted as a
   first-class trigger rather than a fallback.

Deferred to v2 (not in the v1 ladder): the `compaction` hook / `session.compact`
pre-compaction capture (a safety net for what the per-turn pass missed — dedupe by
evidence pointer, §11 Q7); the plugin-unload best-effort flush (writes staged rows,
nothing else; assumes it may never run); and the out-of-process PID watcher (the
seance pattern — a second process outside the plugin, contradicting local-first
simplicity; revisit only if the ladder proves lossy in practice).

### Consequence for Q5

Because there is no reliable moment *at* session end to ask the human anything, the
batch confirmation cannot happen at session end. It moves to **the next session
start in any project** (§7) — not the same project, because the user rotates
across projects and may not reopen the originating one for weeks; a same-project
wake would let candidates rot unseen until expiry. The ladder's job is to make
sure the candidates survive until then, and the global pool's job is to make sure
they are seen from wherever the user sits down next.

## §4 Q2 — Distillation: rules first

Two layers. Layer A is built; layer B is deliberately not built in the capture path.

### Layer A — "what happened", deterministic, zero LLM

Inputs, all already observable without new API:

- **User text** — v1 `chat.message` (the same read D67 keyword capture uses);
  v2 `session.inbox.enqueued` carries the prompt text (A1-measured).
- **Tool calls** — v1 `tool.execute.after` + `message.part.updated` tool
  outcomes; v2 `session.tool.input.started` / `called` / `success` /
  `failed` joined by call id (A1-measured). What ran, with what arguments,
  success or failure.
- **Repo state** — the D89 working-state machinery already reads git status, branch,
  stash, and the changed file list. A turn's `git diff --stat` is the same read,
  scoped to the turn.
- **Decision sentences** — pattern rules over user + assistant text ("decided",
  "from now on", "don't", "always", "never", explicit corrections). Heuristic, so
  it is fixture-pinned: a labeled fixture of session excerpts, rules tuned until
  precision on the clearly-valuable class is high. A pattern that fires wrongly is
  a bug in the rule, fixed in the rule — never papered over with a model call.

Layer A output per turn: a short list of candidate records (text + evidence pointer:
turn number, tool call, diff hunk). Candidates are staged, never saved.

### Layer B — "what it means", not in the capture path

Interpretation is supplied where a model call is already being paid for, or by the
human:

- The agent in the loop can already restate a candidate in its own words when it
  surfaces one — that is interpretation, and it costs nothing extra.
- The human supplies the verdict at batch-confirm time (§7): save / discard / edit.
  Editing the text *is* the interpretation step for ambiguous candidates.

No new model calls, no provider config, no API keys, no per-turn cost. If a future
version wants LLM distillation, it goes through the agent loop (a tool the agent
calls), not through a plugin-side model client.

## §5 Q3 — Save-value triage: three classes

Pre-sort is deterministic rules only. No LLM judge in v1. The human's batch decision
is the actual triage; the classes only order the batch and set defaults.
Named 'classes', not 'tiers', to avoid collision with the zones spec's Hot/Warm/Cold tiers.

### Class 1 — clearly valuable → save-candidate (pre-checked in the batch UI)

- An explicit user decision or preference ("decided X", "from now on", "always/never").
- A correction of a prior memory or of the agent's stated fact.
- A repo-affecting change: commit, branch switch, config change, dependency change.
- An error + fix pair (the fix is the durable part; the error alone is not).
- A gotcha: something that cost time and will cost time again.

### Class 2 — clearly noise → drop (pre-checked as discard, staged only for audit)

- Transient exploration with no durable outcome (tried X, reverted, moved on).
- Repeated or already-answered questions.
- Tool-call chatter with no durable outcome.
- Sessions with no user decision and no repo change.

### Class 3 — ambiguous → ask (default bucket)

- Everything else. When in doubt, stage it and let the human decline. A declined
  candidate costs one keypress; a wrongly saved memory costs every future retrieval.
  The over-ask principle (§2.1) is implemented here: **the default bucket is ask,
  not save and not drop.**

Triage rules live in one place, are fixture-tested, and are versioned with the
spec. Thresholds (e.g. how many tool calls make a "session with no outcome") are
calibrated from the observation phase (§9), not hard-coded from intuition.
Observation verdict (2026-12-24, D107): 1114 pending in 9 days, class 1 at
51% — class 1 is now reserved for user-voice decision/correction/preference
sentences plus error+fix pairs; assistant sentences are class 3 under
narrower patterns; repo-affecting tool calls aggregate into one class-3
candidate per turn; class-2 audit rows no longer stage by default.

## §6 Q4 — Routing: four exits, simple v1 rules

| Candidate | Exit | Rule |
|---|---|---|
| Work done in this project | Project memory | Default: the session's scope. Project scope if the session worktree is a project scope, else personal |
| About the user's own workflow / preferences, not the project | Personal memory | Item mentions the user's habits, tools, or preferences with no project anchor |
| A durable rule, decision, or gotcha | AGENTS.md proposal | Candidate type is decision/gotcha/rule → propose via the existing `distill-agents` path (`--type decision,gotcha`), never write AGENTS.md directly |
| Class-2 noise, or human declines | Discard | Leaves zero trace in the memory index and D77 counters (pool row retained for the undo window, §8) |

Guardrails:

- Routing governs where an *accepted* item lands, not where a *pending* item
  waits. All candidates stage into the one global pool (§8) carrying a scope
  label and a proposed route; per §2.8 there is no privacy isolation between
  one user's projects, so no per-scope staging separation is maintained.
- Routing is a **suggestion in the batch**, not a decision. The human confirms or
  re-routes per item; re-routing changes the label on the pool row, nothing moves
  between databases.
- Saved items land in Warm (§2.6). Routing never promotes to Hot.

## §7 Q5 — Human interaction: global pool, announced at any session start

The §18 brief said "one batch confirmation at session end". Q1's answer moved it
to next session start; Stone's 2026-12-13 revision moves it once more: **the
pending pool is global, and every session start in any project announces it.**
The user runs many projects in parallel and does not know when a given project
reopens, so pending state tied to one project's wake would sit unseen. Equally,
a prompt that fires right after a question — or mid-focus — interrupts the
train of thought. The design therefore separates *announcing* (automatic,
count-only, non-blocking) from *reviewing* (explicit, batched, whenever the
user chooses).

- **Session-start announcement: one global pending ledger (default).** Capture
  candidates are not the only pending queue. Outbox drafts — memories already
  saved locally, waiting for the submit decision — wait in per-scope appdata
  outboxes, and D53 already reports their count at session start. Two separate
  announcements would compete; the user has one attention budget, so there is
  one ledger (Stone, 2026-12-13). When a session starts, the `wake` ritual
  (D94) checks every pending queue first and the wake note carries one line:
  "Pending: N capture candidates to review (project A x, personal y; oldest
  d days) · M outbox drafts to submit (project A p, project B q) —
  /memex-capture, or say 'sync memory'." Storage does not move: outbox drafts
  stay Markdown files in their scope outboxes (they are memories awaiting a
  share decision, a different lifecycle from candidates awaiting a save
  decision); only the *announcement* unifies, counting across all scopes the
  way `sync-status` already enumerates them. Count and distribution only —
  full text lives in the review UI and `sync-status`, not the wake note (the
  note already carries the zones resident layer; injecting candidate text
  would bloat it and risk re-capture loops). Ignoring the line costs nothing:
  it repeats as a count at the next start, with no escalation — except when
  the oldest capture candidate approaches the retention limit, where the line
  says so plainly, because unreviewed past the limit means dropped. Outbox
  drafts do not expire, so they never escalate. Queues that are state rather
  than decisions (repo review states, uncommitted repo files) stay in
  `sync-status` and out of the ledger until observation shows they need the
  user's decision often enough to earn a place in the line.
- **Review (explicit, batched).** `/memex-capture` in-session, or `open-memex
  capture-review` from the CLI, opens the batch grouped by scope: the user can
  clear one project's items and leave the rest pending. Accept-all /
  decline-all / edit per item within the group. Nothing is written before the
  decision (D78 batch-confirm precedent, D95).
- **Daily organizer (cron).** An OS-scheduled job (Task Scheduler / cron) runs
  `open-memex capture-digest` once a day: dedupe, expiry cleanup, and a digest
  file (pool distribution, class mix, accept/decline rates, auto-merged count)
  at the data root. Dedupe has two targets, because content enters memory
  through faster doors while a candidate waits (§2.9):
  - *Pool against saved memories, outbox drafts included.* A pending candidate
    that duplicates an existing memory — or an outbox draft awaiting submit —
    in its labelled scope is merged away automatically: exact
    content-hash match and semantic similarity at the D78/D95 auto tier
    (≥ 0.9) mark the row `merged` with the existing memory's id and remove it
    from pending — no human review of a duplicate. The uncertain band
    (0.8–0.9, the `findDuplicates` warn tier) is not auto-merged; the review
    UI shows it as "similar to existing <id>" and the human decides, including
    superseding the existing memory when the candidate carries newer
    information.
  - *Pool against itself.* Candidates staged by different sessions for the
    same fact collapse into one row keeping every evidence pointer (Q10
    threshold; exact-text only until calibrated).
  Auto-merge is undoable like everything else (§2.7): the row stays in the pool
  marked `merged` with its target, and undo flips it back to `pending`.
  *Open consideration (2026-12-23, bitter-lesson evidence):* write-time
  compression/consolidation showed zero-to-negative gain on strong models
  (Arjun Kumar, "The bitter lesson for agent memory", 2026-12-02 —
  vendor-reported). Before slice 4 builds, decide whether the ≥ 0.9 tier
  stays auto-merge or downgrades to proposal-only (marked "likely
  duplicate", human confirms in review). Exact-hash merge is not in
  question; the semantic tier is. **Decided by default in slice 3
  (D107): downgrade-to-proposal** — organizer-lite auto-merges exact
  hash only; all semantic similarity (0.8–0.9 and ≥ 0.9) is shown in
  review as "similar to <id>" for a human decision. Revisit only with
  labeled accept/decline data showing the human confirms ~always. The
  cron *organizes*; it does not *notify* — no desktop popup nobody sees, no
  mail dependency against local-first. Notification stays with the
  session-start announcement, which reads the pool (and the digest) at the
  moment the user sits down to work. No resident process: the scheduler starts
  a one-shot CLI, same pattern as other open-memex maintenance. The review UI
  also re-checks against memory at open time, so a duplicate recorded after
  the last organizer run is still caught before the human sees it.
- **Never per-item popups, never per-turn asks.** An idle-time nudge was considered
  and rejected: idle fires after every turn, so asking at idle is per-turn asking
  with a different name. The announcement waits for a start; the review waits
  for a command.
- **Client coverage.** The announcement mechanism is client-agnostic: wherever
  the wake ritual runs at session start, it checks the pool and carries the
  ledger line. Session-start loading is verified working in OpenCode and
  Copilot CLI (Stone's testing, 2026-12-13). VS Code chat does not load
  reliably today, but that is no reason to build it differently or leave it
  out (Stone, 2026-12-13): our side does its part the same way for every
  client, so if the VS Code side starts working, the announcement lights up
  there with no further change. Candidates staged from any client appear in
  the pool regardless of which client opens next.
- **Wake surfaces stay in sync.** When this ships, the announcement line joins
  the D94 wake convention, which lives in three places that must keep saying
  the same thing: README (en + zh), the bundled Agent Skill, and the MCP
  `SERVER_INSTRUCTIONS`. Updating one without the others is a defect.

If the user never reviews, pending candidates age out: the retention window is
**30 days** as a placeholder (calibrated from observation data, §9); expired
pool rows are dropped by the daily organizer's cleanup, never auto-saved.

## §8 Data model — the global pending pool

Candidates are **not memories** until a human accepts them: never injected, never
counted in D77 `retrieved_count` (zones §4 counting rule applies — staging is not
retrieval), never visible to search.

One `pending_candidates` table in a pool database at the **global data root**
(beside `working-state/`, outside every scope's `memories/` tree), holding
candidates from all projects and the personal scope together, each row carrying
its scope label (§2.8: no privacy isolation between one user's projects). One
table is the single source of truth for pending state — no per-scope staging
tables, no registry to keep consistent, no cross-database moves on re-route.
The pool database follows the D77 pattern: created `IF NOT EXISTS`, never
dropped by an index rebuild, because pending rows have no Markdown source to
rebuild from. It is not a memory store: nothing in it is injected, searched,
or counted until a human accepts it into a scope.

| Column | Meaning |
|---|---|
| `id` | Pool row id |
| `session_id` | Which session produced it |
| `scope` | Scope key label: which project (or `personal`) the candidate came from and, by default, returns to on accept |
| `turn_no` | Turn within the session (evidence pointer) |
| `source` | `user-text` / `tool-call` / `git-diff` / `decision-sentence` |
| `text` | Candidate text (Layer A output) |
| `evidence` | JSON, typed schema: `{ kind: 'turn' \| 'tool-call' \| 'diff-hunk', ref: string }` — turn number, tool call id, or diff hunk reference |
| `proposed_route` | Project / personal / AGENTS.md proposal / discard |
| `triage_class` | 1 / 2 / 3 (§5) |
| `status` | `pending` / `accepted` / `declined` / `merged` (auto-merged into an existing memory or a sibling candidate, §7) |
| `merged_into` | For `merged` rows: the existing memory id or surviving pool row id it merged into; null otherwise |
| `created_at` | Timestamp |

Accept moves the row's text into the labelled scope's index as a Warm memory
(normal save path, normal D77 counters from then on) and marks the row
`accepted`. Decline marks the row `declined` and writes nothing to any memory
index — the row itself stays in the pool for the undo window (§2.7: 'zero trace'
means zero trace in the memory index and the D77 counters, not that the row
disappears). Both are undoable through the existing `curate undo` machinery —
accept is undone by removing the saved memory, decline is undone by flipping the
row back to `pending`. The daily organizer (§7) is the only other writer: it
dedupes pending rows against saved memories and against each other (marking
losers `merged` with their target, never deleting the row) and drops expired
ones; it never accepts, declines, or saves anything.

## §9 Rollout — observation first

Zones §8 precedent, applied here:

- **v1 computes, stages, and reports only.** No auto-save of any class, including
  class 1. The daily digest (§7) plus a `sync-status`-style report show the pool
  distribution (candidates per session and scope, class mix, accept/decline
  rates once humans start reviewing, oldest pending age).
- **Flip bar for auto-saving class 1** (a separate decision, not this spec): human
  accept rate on class-1 candidates ≥ 0.9 over a labeled observation window, zero
  per-turn interruptions measured, and retrieval quality on the fixture not
  degraded by accepted items. Until then, every save goes through the batch.
- Retention window for unreviewed pool rows is 30 days as a placeholder (§7);
  the observation data calibrates it.

## §10 Acceptance criteria

- **A1 — Live probe. Done 2026-12-13 (D106).** Two probe rounds on opencode
  2.5.1: round 1 falsified the assumed v2 names (no `session.idle` /
  `message.updated`); round 2's unfiltered subscription measured the real
  taxonomy (§3 table). `session.execution.succeeded` ends a turn exactly
  once; tool calls join by call id across input.started/called/success/
  failed; user text rides `session.inbox.enqueued`, assistant text
  `session.text.ended`; normal quit waits for plugin cleanup (2 s). Not
  observed: `session.execution.failed`, `session.deleted`, compaction
  firing — subscribed defensively. No v1 machine remains; v1 shapes rest on
  the production plugin's proven handling.
- **A2 — Zero-LLM capture path.** An idle checkpoint writes pool rows with no
  model call and no user-visible latency (one SQLite write per turn).
- **A3 — Quit-proof for completed turns.** Kill the opencode process mid-session;
  all pool rows from completed turns survive and are announced at the next
  session start. The in-flight turn is out of scope (§3 race window).
- **A4 — Announcement + batch review work.** Announcement built in slice 2
  (D106); batch review is slice 3. Session start in *any* project
  announces the global pending ledger (capture candidates with per-scope
  distribution and oldest age, plus outbox drafts awaiting submit) without
  blocking or expanding; `/memex-capture` lists candidates grouped by scope
  with evidence + proposed routes; accept-all / decline-all / per-item edit
  all behave; nothing is written before the decision.
- **A5 — Nothing saved without a human accept.** With the batch declined, every
  scope's memory table and D77 retrieval counters are identical (no new
  memories, no counter movement). Pool writes happened, so the invariant is the
  memory tables and the counters, not any file's bytes.
- **A6 — Undo works.** Accept-then-undo removes the memory; decline-then-undo
  flips the row back to `pending`.
- **A7 — No per-turn interruption.** A full session with auto-capture on produces
  zero prompts, zero popups, zero extra user turns.
- **A8 — Cross-project visibility.** Candidates staged in project A are announced
  at the next session start in project B (and in a personal-scope session), with
  correct per-scope counts; reviewing from B can clear A's group or leave it
  pending, and accepted items land in A's scope, not B's.
- **A9 — Organizer is organize-only.** A `capture-digest` run dedupes pending
  rows, drops expired ones, and writes the digest; it accepts, declines, and
  saves nothing, and a second run immediately after is a no-op.
- **A10 — Already-recorded candidates merge away.** Stage a candidate, then save
  the same content through another door (explicit save or keyword capture);
  after the next organizer run — or on opening the review UI — the candidate
  is no longer pending: its row is `merged` with the saved memory's id, the
  announcement count drops accordingly, and undo returns it to `pending`. A
  candidate in the 0.8–0.9 band instead stays pending and is shown as similar
  to the existing memory for a human decision.
- **A11 — One pending ledger.** With capture candidates pending in project A
  and outbox drafts waiting in project B, a session start in either project
  announces both queues in the single ledger line with correct counts; the
  pre-existing D53 outbox count does not appear as a second, competing
  announcement; submitting B's drafts and reviewing A's candidates each drop
  their half of the line to zero independently.

## §11 Open questions

- **Q6 — Turn-end debounce.** The turn-end signal fires per turn; the checkpoint is one
  SQLite write per turn, which needs no debounce. If a turn produces dozens of
  candidates, cap the per-turn pool write and note the cap in the digest.
  (Calibration from observation, not a constant in this spec.)
- **Q7 — Compaction-hook capture scope.** **Deferred to v2 with the compaction rung
  (§3).** When it returns: the hook sees the full `messages` being summarized —
  staging from the compaction pass must dedupe against the per-turn checkpoints by
  evidence pointer, so it is a safety net, not a second pipeline.
- **Q8 — Concurrent sessions.** The global pool removes the one-session-per-scope
  assumption: rows are keyed by `session_id` + scope label, concurrent sessions
  in the same or different projects stage into the same table, and the review UI
  groups by scope. SQLite locking is the existing single-writer pattern (short
  synchronous writes); cross-session dedupe belongs to the daily organizer (§7),
  with its similarity threshold calibrated in the observation phase (Q10).
- **Q9 — The `wake` announcement and the zones resident layer.** **Resolved: the
  wake note carries one ledger line only (§7).** The wake note already carries
  the resident layer (zones §6); the pool announcement rides the same note as a
  count with per-scope distribution and oldest age, full text in the review UI.
  Token budget for the combined note is observation-phase work.
- **Q10 — Organizer dedupe thresholds.** Pool-against-memory reuses the shipped
  tiers (exact hash and ≥ 0.9 auto-merge, 0.8–0.9 human decides, §7) — no new
  constant. Pool-against-pool is the open one: how similar two pending
  candidates (same scope, different sessions) must be to collapse into one row
  keeping every evidence pointer. Calibrated from observation data; until then
  exact-text matches only.
- **Host note — opencode 2.70 (assessed 2026-12-29, no code change).**
  Code Mode scripts can batch-call MCP tools inside one `execute` call.
  Capture staging is bounded per turn (cap 8, tool calls aggregate to one
  candidate, exact dedupe), so batch calls do not amplify the pool; batch
  `memory_add` writes are fast-door saves already guarded by exact-duplicate
  return and `destructiveHint`. Observation caliber: capture rate counts
  turns, not tool calls — a Code Mode turn stages at most the same 8.
  `explore` gaining `execute` by default breaks no assumption here (no agent
  config ships with open-memex), and the new `opencode_api` permission needs
  no classification (open-memex defines no permission layers). Compaction
  checkpoints preserving subagents/tasks do not affect the first-turn wake
  note; `persistent: true` server keep-alive does not change the documented
  restart-after-upgrade requirement.

## Sources

- OpenCode official docs, Server plugin page (opencode.ai/docs/build/plugins/server,
  crawled 2026-11-26 20:45 UTC): `ctx.event.subscribe` (§ Events), `SessionHooks`
  closed list (§ Session reference), `setup` cleanup (§ setup).
- Installed SDK types, `@opencode-ai/plugin` 1.18.30 /
  `@opencode-ai/sdk` 1.18.30: `Hooks.event` (`plugin/dist/index.d.ts:175`),
  `tool.execute.before/after` (lines 235/249), bus-event unions incl.
  `session.idle` / `session.deleted` / `session.error` (v1 + v2 generated types,
  identical lists).
- Third-party plugin docs (secondary): opencode-claude-hooks — "SessionEnd: fired
  on session deletion, not on process exit"; seance opencode integration — wrapper
  tracks PID, fires session-end on exit; true-mem DeepWiki — `session.idle` →
  queue extraction, `session.deleted`/`session.error` → end-of-session maintenance.
- Repo: `src/index.ts` (v1 hooks in use), `src/opencode-v2.ts` (v1/v2 hook mapping,
  duck-typed `session.hook("prompt" | "context")`), `src/distill-agents.ts`,
  `src/cli.ts` (`distill-agents`, `capture-review` to be added), AGENTS.md (D67/D73/
  D78/D89/D94), V2-DESIGN §18 (7) brief.
