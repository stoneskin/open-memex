---
description: Review staged auto-capture candidates (open-memex pending pool) in-session
---

Review the open-memex auto-capture pending pool with the user, in this
session. Arguments (optional): $ARGUMENTS

1. Run `open-memex capture-review --json` (add any filters from the
   arguments, e.g. `--class 1` or `--scope <key>`). If the `open-memex`
   bin is not on PATH, use `npx -y open-memex capture-review --json`.
2. Present the pending candidates grouped by scope, class 1 first.
   These are staged candidates, NOT saved memories — say so plainly.
   Show each candidate's text, class, source, and any "similar to"
   annotation (already-recorded near-duplicate; the user's call).
3. Ask the user for ONE batch decision per group (accept all / decline
   all / pick ids) — never per-item popups. Nothing is written before
   the user decides.
4. Apply exactly what the user approved:
   - accept: `open-memex capture-review accept <id...>` (or
     `accept --all` with the same filters)
   - decline: `open-memex capture-review decline <id...>` (or
     `decline --all` with filters)
   - undo a mistake: `open-memex capture-review undo <id>`
5. Report the outcome counts. Accept saves through the normal memory
   path; decline leaves zero trace in the memory index. Never accept
   or decline anything the user did not explicitly approve in this
   conversation.
