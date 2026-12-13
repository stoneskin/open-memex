import type { Plugin } from "@opencode-ai/plugin";
import {
  PLUGIN_ID,
  bootstrapPlugin,
  captureFromText,
  captureHandoff,
  checkpointCompletedTurn,
  injectOnce,
  surfacePendingLedgerOnce,
  surfaceWorkingStateOnce,
} from "./plugin-core.ts";
import { pickScopeRoot } from "./scope.ts";
import { makeTools } from "./tools/memory.ts";
import { v2Plugin } from "./opencode-v2.ts";

/**
 * One entrypoint, both opencode generations (D60):
 * - OpenCode 2 structurally decodes the default export as `{ id, setup }`
 *   and ignores `server` (see src/opencode-v2.ts).
 * - OpenCode 1 (≥1.18.29) reads `server` off the same default export and
 *   ignores `setup` — the function below is the v1 plugin exactly as it
 *   behaved before dual support.
 * Neither host runtime-imports an SDK package from this file: v1's SDK is
 * type-only (D58), and v2's decode is structural.
 */
const server: Plugin = async ({ worktree, directory }) => {
  // v1's `worktree` is the filesystem root for non-git folders — never seed a
  // scope on it (D71). `pickScopeRoot` falls back to the opened `directory`.
  const state = bootstrapPlugin(pickScopeRoot(worktree, directory));
  const tools = makeTools(() => state.scope, state.cfg);
  // D106: sessions whose last turn errored, so the idle checkpoint can
  // mark the staged turn failed (it stages either way).
  const erroredSessions = new Set<string>();

  return {
    tool: tools,

    async "chat.message"(input, output) {
      const parts = (output.parts ?? []) as Array<{ type: string; text?: string }>;
      const text = parts
        .map((p) => (p?.type === "text" ? p.text ?? "" : ""))
        .filter(Boolean)
        .join("\n");
      captureFromText(text, state, input.sessionID ?? "");
      // D106: the same user text feeds auto-capture accumulation
      // (spec §4 — reuse the D67 read, not a second one).
      if (state.cfg.autoCapture) state.captureTracker.v1UserText(input.sessionID ?? "", text);
    },

    // D106: auto-capture accumulation + trigger (spec §3 rung 1). The
    // v1 shapes are the production-proven ones: `session.idle` ends a
    // turn, `message.updated` reports message roles,
    // `message.part.updated` carries assistant text parts and tool
    // outcomes (the only v1 surface that reports tool failure).
    async event({ event }) {
      if (!state.cfg.autoCapture) return;
      const tracker = state.captureTracker;
      switch (event.type) {
        case "message.updated": {
          const info = event.properties.info;
          tracker.v1MessageRole(info.sessionID, info.id, info.role);
          break;
        }
        case "message.part.updated": {
          const part = event.properties.part;
          if (part.type === "text" && !part.synthetic && !part.ignored) {
            tracker.v1TextPart(part.sessionID, part.id, part.messageID, part.text);
          } else if (part.type === "tool") {
            if (part.state.status === "error") {
              tracker.v1ToolOutcome(part.sessionID, part.callID, part.tool, part.state.error);
            } else if (part.state.status === "completed") {
              tracker.v1ToolOutcome(part.sessionID, part.callID, part.tool);
            }
          }
          break;
        }
        case "session.error": {
          const sessionID = event.properties.sessionID;
          if (sessionID) erroredSessions.add(sessionID);
          break;
        }
        case "session.idle": {
          const sessionID = event.properties.sessionID;
          const failed = erroredSessions.delete(sessionID);
          checkpointCompletedTurn(state, tracker.v1Idle(sessionID, failed));
          break;
        }
        case "session.deleted": {
          const sessionID = event.properties.info.id;
          erroredSessions.delete(sessionID);
          tracker.v1Deleted(sessionID);
          break;
        }
        default:
          break;
      }
    },

    async "tool.execute.after"(input) {
      if (!state.cfg.autoCapture) return;
      state.captureTracker.v1ToolAfter(input.sessionID, input.callID, input.tool, input.args);
    },

    async "experimental.chat.system.transform"(input, output) {
      const sessionID = input.sessionID ?? "";
      injectOnce(sessionID, state, (block) => {
        output.system.push(block);
      });
      // D89: the working-state note rides the same one-time pass — with a
      // fresh note it surfaces even when the memory lists are empty.
      surfaceWorkingStateOnce(sessionID, state, (block) => {
        output.system.push(block);
      });
      // D106: the pending-ledger line rides it too (spec §7).
      surfacePendingLedgerOnce(sessionID, state, (block) => {
        output.system.push(block);
      });
      // D73: runs on every request, so the note lands on the very turn whose
      // message the hook just captured. Delivered once per capture.
      const handoff = captureHandoff(sessionID, state);
      if (handoff) output.system.push(handoff);
    },
  };
};

export default { id: PLUGIN_ID, setup: v2Plugin.setup, server };
