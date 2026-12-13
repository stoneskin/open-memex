/**
 * Auto-capture A1 live probe (D105 slice 1, spec
 * docs/design/auto-capture.md §10 A1).
 *
 * Records which opencode events ACTUALLY arrive on each adapter, so
 * slice 2's trigger ladder is built only on confirmed signals:
 *   - bus events: session.idle / session.deleted / session.error /
 *     session.created / message.updated / session.compact(ed) / ...
 *   - v1 tool hooks: tool.execute.before / tool.execute.after
 *   - the compaction hook name (v2 `compaction` vs the older
 *     `experimental.session.compacting` surface)
 *   - whether a normal quit waits for pending async event handlers
 *     and for plugin cleanup (see the idle/cleanup timers below)
 *
 * Zero effect on memory: this plugin registers no tools, writes no
 * memories, and only appends timestamped lines to a log file. No
 * runtime imports of host SDK packages (D58/D60) — node builtins
 * only, duck-typed context, dual { id, setup, server } export like
 * the real plugin.
 *
 * HOW TO RUN (maintainer, on a machine with opencode):
 *   1. Point opencode at this plugin. The two generations load
 *      plugins differently (D60) — use YOUR checkout path, e.g. on
 *      Windows, in ~/.config/opencode/opencode.jsonc:
 *        opencode 2 (directories in "plugins"; a file entry is
 *        silently skipped):
 *          "plugins": ["C:\\github\\open-memex\\scripts\\auto-capture-probe"]
 *        opencode 1 (file entries in "plugin"):
 *          "plugin": ["file:///C:/github/open-memex/scripts/auto-capture-probe/index.ts"]
 *      It can coexist with the real open-memex plugin; loading it
 *      alone keeps the log cleanest. Restart opencode after editing
 *      config (plugins are not hot-reloaded).
 *   2. Run one ordinary session: ask something that makes the agent
 *      call a tool (e.g. "read README.md and summarize it"), let the
 *      turn finish, then QUIT NORMALLY right away (within ~2s of the
 *      answer completing — that timing is the quit-semantics test).
 *   3. Restart opencode, open the same session if possible, then
 *      delete the session (tests session.deleted). Optionally trigger
 *      compaction (/compact) in a long session (tests the compaction
 *      hook/event names).
 *   4. Repeat on the other opencode generation (v1 and v2) — the log
 *      lines are tagged [v1] / [v2].
 *   5. Send back the log file. Default location:
 *        ~/open-memex-auto-capture-probe.log
 *      Override with OPEN_MEMEX_PROBE_LOG=/path/to/log.
 *
 * WHAT TO LOOK FOR IN THE LOG:
 *   - "event session.idle" after each completed turn (the workhorse
 *     trigger, §3 rung 1).
 *   - Round 2 (opencode 2.5.1): round 1's filtered subscription
 *     delivered only session.created — no idle/message events under
 *     the assumed names. The v2 adapter now also subscribes
 *     unfiltered and logs the first sample of every event type, to
 *     discover the host's actual event names. The maintainer no
 *     longer has opencode 1; the v1 shape rests on the production
 *     plugin's proven event handling instead of a probe run.
 *   - "idle-async-completed" vs "process exit": if you quit within
 *     the 3s window and idle-async-completed is missing, a normal
 *     quit does NOT wait for pending async handlers.
 *   - "cleanup-done" after "cleanup-start": same question for plugin
 *     unload cleanup (2s delay built in).
 *   - v2: which subscribe shape worked, and whether message.updated
 *     payloads carry tool parts (v2 tool-call derivation, §3).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_PATH =
  process.env.OPEN_MEMEX_PROBE_LOG ??
  path.join(os.homedir(), "open-memex-auto-capture-probe.log");

function log(adapter: string, what: string, payload?: unknown): void {
  let line = `${new Date().toISOString()} [${adapter}] ${what}`;
  if (payload !== undefined) {
    try {
      const seen = new WeakSet<object>();
      const json = JSON.stringify(payload, (_k, v: unknown) => {
        if (v && typeof v === "object") {
          if (seen.has(v)) return "[circular]";
          seen.add(v);
        }
        return v;
      });
      line += " " + (json ?? String(payload)).slice(0, 800);
    } catch {
      line += " [unserializable payload]";
    }
  }
  try {
    fs.appendFileSync(LOG_PATH, line + "\n", "utf8");
  } catch {
    /* probe must never break the host session */
  }
}

let exitHooksInstalled = false;
function installExitHooks(adapter: string): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on("beforeExit", () => log(adapter, "process beforeExit"));
  process.on("exit", (code) => log(adapter, `process exit code=${code}`));
}

/** Quit-semantics test: async work scheduled from an idle handler. */
function scheduleIdleAsync(adapter: string): void {
  log(adapter, "idle-async-scheduled (3s)");
  setTimeout(() => log(adapter, "idle-async-completed"), 3000);
}

const BUS_EVENT_TYPES = [
  "session.created",
  "session.updated",
  "session.status",
  "session.idle",
  "session.deleted",
  "session.error",
  "session.compact",
  "session.compacted",
  "message.updated",
  "message.part.updated",
];

// ---------- v1 adapter ----------
async function server(ctx: {
  worktree?: string;
  directory?: string;
}): Promise<Record<string, unknown>> {
  installExitHooks("v1");
  log("v1", "plugin loaded", { worktree: ctx?.worktree, directory: ctx?.directory });
  return {
    // Every bus event arrives here on v1 (Hooks.event).
    async event(input: { event?: { type?: string; properties?: unknown } }) {
      const type = input?.event?.type ?? "(no type)";
      log("v1", `event ${type}`, input?.event?.properties);
      if (type === "session.idle") scheduleIdleAsync("v1");
    },
    async "tool.execute.before"(input: unknown) {
      log("v1", "tool.execute.before", input);
    },
    async "tool.execute.after"(input: unknown) {
      log("v1", "tool.execute.after", input);
    },
    async "chat.message"(input: unknown) {
      log("v1", "chat.message", input);
    },
    // Older plugin surfaces exposed this name; if it never logs while
    // a session.compact(ed) bus event does, the hook name is gone.
    async "experimental.session.compacting"(input: unknown) {
      log("v1", "experimental.session.compacting HOOK FIRED", input);
    },
  };
}

// ---------- v2 adapter (duck-typed, defensive) ----------
interface V2ProbeContext {
  app?: { version?: string };
  location?: { directory?: string; project?: { directory?: string } };
  event?: {
    subscribe?: (...args: unknown[]) => unknown;
  };
  session?: {
    hook?: (name: string, cb: (event: unknown) => void) => Promise<unknown>;
  };
}

async function setup(ctx: V2ProbeContext): Promise<() => Promise<void>> {
  installExitHooks("v2");
  log("v2", "plugin loaded", {
    version: ctx?.app?.version,
    directory: ctx?.location?.directory ?? ctx?.location?.project?.directory,
  });

  const seenIds = new Set<string>();
  const typeCounts = new Map<string, number>();
  const onEvent = (source: string) => (ev: unknown) => {
    const e = ev as { id?: string; type?: string; properties?: unknown } | null;
    const type = e?.type ?? "(no type)";
    // The filtered and unfiltered subscriptions may both deliver the
    // same event; dedupe on the event id when present.
    if (e?.id) {
      if (seenIds.has(e.id)) return;
      seenIds.add(e.id);
    }
    const n = (typeCounts.get(type) ?? 0) + 1;
    typeCounts.set(type, n);
    // First sample of each type in full (structure discovery);
    // repeats as count lines so the log stays readable.
    if (n === 1) log("v2", `event ${type} [${source}] first sample`, e?.properties ?? ev);
    else log("v2", `event ${type} [${source}] #${n}`);
    if (type === "session.idle") scheduleIdleAsync("v2");
  };

  // Round 1 (2026-12-13, opencode 2.5.1): the filtered subscription
  // below delivered ONLY session.created across two full tool-calling
  // turns — no session.idle, no message.updated, no session.status.
  // Either those names do not exist on this host or the filter drops
  // them. Round 2 therefore ALSO tries an unfiltered subscription to
  // discover the actual event names, keeping the filtered one as the
  // known-working baseline.
  const subscribe = ctx?.event?.subscribe;
  if (typeof subscribe !== "function") {
    log("v2", "ctx.event.subscribe MISSING — no bus access on this host");
  } else {
    const attempts: Array<[string, () => unknown]> = [
      ["unfiltered subscribe(handler)", () => subscribe(onEvent("unfiltered"))],
      ["unfiltered subscribe({})", () => subscribe({})],
      [
        "filtered subscribe({types}, handler)",
        () => subscribe({ types: BUS_EVENT_TYPES }, onEvent("filtered")),
      ],
    ];
    for (const [name, attempt] of attempts) {
      try {
        const result = await attempt();
        const iterable = result as AsyncIterable<unknown> | null;
        if (iterable && typeof iterable[Symbol.asyncIterator] === "function") {
          log("v2", `subscribe OK: ${name} (async iterable)`);
          const source = name.startsWith("unfiltered") ? "unfiltered" : "filtered";
          void (async () => {
            try {
              for await (const ev of iterable) onEvent(source)(ev);
              log("v2", `event iterable ended (${name})`);
            } catch (e) {
              log("v2", `event iterable error (${name})`, String(e));
            }
          })();
        } else {
          log("v2", `subscribe OK: ${name}`, typeof result);
        }
      } catch (e) {
        log("v2", `subscribe FAILED: ${name}`, String(e));
      }
    }
  }

  // Compaction hook name confirmation + the two hooks the real
  // plugin already uses (prompt/context), for timing comparison.
  for (const hookName of ["compaction", "prompt", "context"]) {
    try {
      await ctx?.session?.hook?.(hookName, (ev: unknown) => {
        const e = ev as { sessionID?: string } | null;
        log("v2", `session.hook ${hookName} FIRED`, { sessionID: e?.sessionID });
      });
      log("v2", `session.hook registered: ${hookName}`);
    } catch (e) {
      log("v2", `session.hook registration FAILED: ${hookName}`, String(e));
    }
  }

  // Quit-semantics test for unload cleanup: if "cleanup-done" is
  // missing after a normal quit, the host does not wait for cleanup.
  return async () => {
    log("v2", "cleanup-start (2s delay)");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    log("v2", "cleanup-done");
  };
}

export default { id: "open-memex-auto-capture-probe", setup, server };
