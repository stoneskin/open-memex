# TODO

Action list for open-memex. Remainder of issue #98 (closed 2026-12-07; the done
parts: the three build/drop calls in PR #102, status-line fixes in PR #101).
The design record stays in `docs/V2-DESIGN.md` §18 and
`docs/design/decisions.md` — this file is only what is left to do or decide.
Check items off when done; the record of finished work belongs in the design
docs, not here.

## Build

- [x] D37/D39 — add `canonical_ref` frontmatter field (RAW-RAG also needs it as
  a raw-evidence anchor). Done in PR #105 (0.13.0-alpha.2).
- [x] D61 — auto-draft. Done in D109 (0.15.0-alpha.6): `auto-draft add|list`
  stages checkpoint drafts in the pool for human confirm.
- [ ] D77 — run the MemoryAgentBench second external data point.
- [x] D78/D95 — threshold learning. Done in D109 as suggestion report only
  (`curate thresholds`); thresholds never change automatically.
- [x] D88/D91/D97 — LLM-half remainder: candidate generation
  (`graph semantic`), `semantic` column on `graph_edges` + `refreshGraph`
  preservation rule, review-accept/decline of staged verdicts; wiki pages
  deferred to v1.1. (D102, 0.13.0-alpha.4; missing-page proposals + wiki
  pages still open.)
- [x] D92 — zombie review queue. Done in D109 (`zombies` CLI, marking
  only; no automatic demote/eviction).
- [x] Zones — specs drafted 2026-11-26
  (`docs/design/three-tier-zones.md`), thinktank-reviewed, zones spec
  reviewed and Q1–Q8 all decided 2026-12-07 per the spec's
  recommendations; v1 (observation-only) built 2026-12-07 (D101,
  0.13.0-alpha.3): policy, scope-relative staging, counting-rule fix,
  `zones` CLI + sync-status report, staging recall@5 1.000 on the fixture.
- [x] Auto-capture — spec drafted 2026-11-26
  (`docs/design/auto-capture.md`), thinktank-reviewed; direction revised
  2026-12-13 per Stone (global pending pool, any-project session-start
  announcement, daily cron organizer; no privacy isolation between one
  user's projects). Build approved 2026-12-13, core-first sequencing:
  slice 1 (pool core + rules + staging checkpoint + sync-status block +
  A1 probe script, D105, 0.15.0-alpha.1), slice 2 (trigger wiring on
  the A1-measured event shapes + pending-ledger announcement, D106,
  0.15.0-alpha.3), and slice 3 expanded (batch review CLI +
  organizer-lite dedupe + rule tightening after the 1114-row
  observation, D107, 0.15.0-alpha.4) and slice 4 (daily organizer
  expiry + digest + `/memex-capture`, D109, 0.15.0-alpha.6) built.
- [x] Retrieval-eval fixture — project-scope tier. Done in D109
  (68 memories + 53 queries; project slice R@1 0.833 / MRR 0.917).
- [ ] Cross-agent study.
- [ ] Injection-cost discipline (on-demand loading).
- [ ] Read-less compression.
- [ ] Knowledge upkeep — staleness signals to review queue, conflict inbox.
- [ ] Procedural-memory admission tier — workflow/skill memories cost the
  most when wrong, so they get the strictest write gate and version
  management, stricter than fact/preference memories. (Noted 2026-12-21
  from a generic agent-memory framework post; the rest of that post
  duplicates existing design.)
- [ ] Compression strong-retain list — when summarizing/compacting,
  explicitly preserve constraints, IDs/paths/config values, unresolved
  blockers, and verified conclusions; a fluent summary that drops a
  negation ("do not use X") is a failure mode. Applies to read-less
  compression and the auto-capture organizer. (Same source as above.)

## Decide (needs Stone's call)

- [ ] D70 — HTML i18n + size cap for very large stores.
- [ ] D7 — RRF / general hybrid needs its own gate (embeddings as
  retriever/default already judged FAIL, not to do).
- [x] `memory_recall` — built as the 14th tool in D109 (meow
  `session_search` justification; wake/resume one-call recall).

## Confirm & archive (no code, just confirm)

Verified 2026-12-07 against `docs/design/decisions.md` — all three are already
recorded correctly, no edit needed:

- [x] D73 — three deliberately-NOT-done items (fuzzy-matching upgrade,
  auto-merge of agent gloss, transcript store) — recorded in the D73 entry
  body ("What is deliberately NOT done"); mechanism status 已实现.
- [x] D79 — superseded by D80 — status already 已废弃 ("query-time 第二轮机制
  已废弃，D80 的 index-time expansion 取代").
- [x] D24 — superseded by D26 — status already 已废弃 ("被 D26 取代").

## Later / needs people (not code now)

- [ ] Phase 0 — corporate-Copilot validation, no recorded artifact.
- [ ] Phase 2B — 1–2 colleague pilot, no completion evidence (needs people,
  not code).
- [ ] Phase 2C — native plugins are candidates, not committed.
- [ ] Phase 3 — org layer. Phase 4 — signal-gated, not started.
- [ ] Phase 5 candidates — sequencing and scope TBD (per-client trust levels,
  cold-start Markdown import, multi-folder memoryDir, keyword filenames,
  bi-temporal validity window (valid_from/valid_to), write-side
  conflict check in the organizer, raw-layer sessions search tool
  (FTS5 over verbatim session history, bitter-lesson follow-up
  2026-12-23),
  doctor mis-registration check, schema-first query, token-budgeted MCP
  results, hybrid retrieval/RRF, NL-to-query lint, evidence-carrying links,
  cost-accounted evals; RAW-RAG four; Tantivy five; meow nine; SIM five).
- [x] Competitive-landscape numbers — September 2026 snapshot, stale;
  re-check before quoting publicly. Refreshed to Dec 2026 in PR #104.
