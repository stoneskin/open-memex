/**
 * Auto-capture turn accumulation (D106 slice 2, spec
 * docs/design/auto-capture.md §3–§4): assemble one turn's Layer A
 * inputs from host events, per session, until the turn-end signal
 * hands the completed turn to the staging checkpoint.
 *
 * Pure state machine — no host imports, no I/O. The adapters
 * (src/index.ts v1, src/opencode-v2.ts v2) translate their host's
 * shapes into the calls below; everything host-shaped stops there.
 *
 * Event shapes are the A1-probe-measured ones (2026-12-13, opencode
 * 2.5.1): v2 has no `session.idle` / `message.updated`; a turn ends
 * with `session.execution.succeeded`, user text rides
 * `session.inbox.enqueued`, assistant text `session.text.ended`, and
 * tool calls arrive as input.started (name) / called (input) /
 * success|failed (outcome), joined by call id. v1 keeps its
 * production-proven shapes: `chat.message` user text,
 * `tool.execute.after`, `message.part.updated` text/tool parts, and
 * `session.idle` as the turn-end signal.
 */
import type { TurnInput, TurnToolCall } from "./rules.ts";

/** One finished turn, ready for `stageTurnCheckpoint`. */
export interface CompletedTurn {
  sessionId: string;
  turnNo: number;
  turn: TurnInput;
  /** True when the host reported the turn as failed/errored. */
  failed: boolean;
}

interface ToolRecord {
  id: string;
  name?: string;
  args?: unknown;
  success?: boolean;
  error?: string;
}

/**
 * Accumulates a single in-flight turn. Tool events join by call id in
 * first-seen order; a name/input/outcome arriving in any order (the
 * v2 bus splits them across three events) lands on the same record.
 */
export class TurnAccumulator {
  private userTexts: string[] = [];
  private assistantTexts: string[] = [];
  /** v1 text parts keyed by part id (latest text wins), with the
   *  owning message id so user parts can be told from assistant ones
   *  once `message.updated` reports the role. */
  private textParts = new Map<string, { messageId: string; text: string }>();
  private messageRoles = new Map<string, string>();
  private tools = new Map<string, ToolRecord>();

  addUserText(text: string): void {
    if (text.trim()) this.userTexts.push(text);
  }

  addAssistantText(text: string): void {
    if (text.trim()) this.assistantTexts.push(text);
  }

  /** v1: one `message.part.updated` text part (full text so far). */
  assistantTextPart(partId: string, messageId: string, text: string): void {
    this.textParts.set(partId, { messageId, text });
  }

  /** v1: `message.updated` role for a message id. */
  noteMessageRole(messageId: string, role: string): void {
    this.messageRoles.set(messageId, role);
  }

  private tool(id: string): ToolRecord {
    let rec = this.tools.get(id);
    if (!rec) {
      rec = { id };
      this.tools.set(id, rec);
    }
    return rec;
  }

  toolStarted(id: string, name: string): void {
    this.tool(id).name = name;
  }

  toolCalled(id: string, input: unknown): void {
    this.tool(id).args = input;
  }

  toolSucceeded(id: string): void {
    const rec = this.tool(id);
    // An error already recorded for this call is the durable fact; a
    // later success event for the same id does not erase it (the
    // error+fix pair rule looks at the NEXT call, not this one).
    if (rec.success === undefined) rec.success = true;
  }

  toolFailed(id: string, error?: string): void {
    const rec = this.tool(id);
    rec.success = false;
    if (error) rec.error = error;
  }

  /** v1 `tool.execute.after`: name + args + implicit success in one. */
  toolAfter(id: string, name: string, args: unknown): void {
    const rec = this.tool(id);
    rec.name = name;
    rec.args = args;
    if (rec.success === undefined) rec.success = true;
  }

  get isEmpty(): boolean {
    return (
      this.userTexts.length === 0 &&
      this.assistantTexts.length === 0 &&
      this.textParts.size === 0 &&
      this.tools.size === 0
    );
  }

  /** Snapshot the turn and reset for the next one. */
  take(): TurnInput {
    const partTexts = [...this.textParts.values()]
      .filter((p) => this.messageRoles.get(p.messageId) === "assistant")
      .map((p) => p.text)
      .filter((t) => t.trim());
    const assistantText = [...this.assistantTexts, ...partTexts].join("\n");
    const toolCalls: TurnToolCall[] = [...this.tools.values()].map((r) => ({
      id: r.id,
      // A call whose name event never arrived still counts as chatter
      // for the class-2 audit row; rules match on name, so an unnamed
      // call simply stages nothing individually.
      name: r.name ?? "unknown",
      args: r.args,
      success: r.success,
      error: r.error,
    }));
    const turn: TurnInput = {
      userText: this.userTexts.join("\n") || undefined,
      assistantText: assistantText || undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    };
    this.userTexts = [];
    this.assistantTexts = [];
    this.textParts.clear();
    this.messageRoles.clear();
    this.tools.clear();
    return turn;
  }
}

interface SessionState {
  acc: TurnAccumulator;
  turnNo: number;
}

/** The v2 bus event types slice 2 subscribes to (A1-measured names,
 *  plus the two defensive ones that were not observed). */
export const V2_CAPTURE_EVENT_TYPES = [
  "session.inbox.enqueued",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.deleted",
] as const;

interface V2BusEvent {
  type?: string;
  data?: Record<string, unknown>;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * Per-session turn tracking for both adapters. Feed methods return a
 * CompletedTurn exactly when the turn-end signal arrives and the turn
 * held anything; empty turns advance the counter silently (nothing to
 * stage, no pool write).
 */
export class CaptureTracker {
  private sessions = new Map<string, SessionState>();

  private session(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { acc: new TurnAccumulator(), turnNo: 0 };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  private finish(sessionId: string, failed: boolean): CompletedTurn | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    s.turnNo++;
    if (s.acc.isEmpty) return null;
    return { sessionId, turnNo: s.turnNo, turn: s.acc.take(), failed };
  }

  /** Drop a session's in-flight turn without staging it (explicit
   *  deletion: the user erased the session; its already-staged
   *  candidates from completed turns stay pending per spec §3 rung 2). */
  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  // ---- v2 bus events (A1 shapes) ----

  feedV2Event(ev: V2BusEvent): CompletedTurn | null {
    const data = ev.data ?? {};
    const sessionId = str(data.sessionID);
    if (!sessionId) return null;
    switch (ev.type) {
      case "session.inbox.enqueued": {
        const item = data.item as
          | { type?: string; payload?: { text?: string } }
          | undefined;
        if (item?.type === "user" && item.payload?.text) {
          this.session(sessionId).acc.addUserText(item.payload.text);
        }
        return null;
      }
      case "session.text.ended":
        this.session(sessionId).acc.addAssistantText(str(data.text));
        return null;
      case "session.tool.input.started":
        this.session(sessionId).acc.toolStarted(str(data.id), str(data.name));
        return null;
      case "session.tool.called":
        this.session(sessionId).acc.toolCalled(str(data.id), data.input);
        return null;
      case "session.tool.success":
        this.session(sessionId).acc.toolSucceeded(str(data.id));
        return null;
      case "session.tool.failed": {
        const err = data.error as { message?: string } | undefined;
        this.session(sessionId).acc.toolFailed(str(data.id), err?.message);
        return null;
      }
      case "session.execution.succeeded":
        return this.finish(sessionId, false);
      case "session.execution.failed":
        // A failed turn still holds decisions and corrections; stage
        // it like any other (build decision, D106).
        return this.finish(sessionId, true);
      case "session.deleted":
        this.dropSession(sessionId);
        return null;
      default:
        return null;
    }
  }

  // ---- v1 hooks (production-proven shapes) ----

  v1UserText(sessionId: string, text: string): void {
    if (sessionId) this.session(sessionId).acc.addUserText(text);
  }

  v1MessageRole(sessionId: string, messageId: string, role: string): void {
    if (sessionId) this.session(sessionId).acc.noteMessageRole(messageId, role);
  }

  v1TextPart(sessionId: string, partId: string, messageId: string, text: string): void {
    if (sessionId) this.session(sessionId).acc.assistantTextPart(partId, messageId, text);
  }

  v1ToolAfter(sessionId: string, callId: string, name: string, args: unknown): void {
    if (sessionId) this.session(sessionId).acc.toolAfter(callId, name, args);
  }

  /** v1 tool part outcome: the only v1 surface that reports failure. */
  v1ToolOutcome(sessionId: string, callId: string, name: string, error?: string): void {
    if (!sessionId) return;
    const acc = this.session(sessionId).acc;
    acc.toolStarted(callId, name);
    if (error !== undefined) acc.toolFailed(callId, error);
    else acc.toolSucceeded(callId);
  }

  /** v1 turn end. `failed` mirrors a preceding `session.error`. */
  v1Idle(sessionId: string, failed = false): CompletedTurn | null {
    if (!sessionId) return null;
    return this.finish(sessionId, failed);
  }

  v1Deleted(sessionId: string): void {
    if (sessionId) this.dropSession(sessionId);
  }
}
