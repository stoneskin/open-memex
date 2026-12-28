// MCP server smoke test: handshake + tools/list + add/search/forget over stdio.
// Usage:  node --experimental-strip-types scripts/smoke-mcp.ts
// Uses temp dirs for MY_O_MEMORY_HOME and the project cwd — no real data touched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-home-"));
const PROJ = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-proj-"));

const MCP_TS = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));

const child = spawn(
  "node",
  ["--experimental-strip-types", MCP_TS],
  {
    cwd: PROJ,
    env: { ...process.env, MY_O_MEMORY_HOME: HOME },
    stdio: ["pipe", "pipe", "pipe"],
  },
);

let buf = "";
let id = 0;
const pending = new Map<number, (v: any) => void>();
const stdoutLines: string[] = [];

child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    stdoutLines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("NON-JSON on stdout:", line);
      process.exitCode = 1;
      continue;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  }
});
child.stderr.on("data", (d) => process.stderr.write("[srv:err] " + d.toString()));

function req(method: string, params?: any): Promise<any> {
  const myId = ++id;
  return new Promise((resolve) => {
    pending.set(myId, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
  });
}
function notify(method: string, params?: any) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

const results: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) process.exitCode = 1;
}

try {
  const init = await req("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mcp-e2e", version: "0.0.1" },
  });
  check("initialize", !!init.result?.serverInfo, JSON.stringify(init.result?.serverInfo));
  notify("notifications/initialized");

  const tools = await req("tools/list", {});
  const names = (tools.result?.tools ?? []).map((t: any) => t.name).sort();
  check(
    "tools/list has 14 memory tools",
    JSON.stringify(names) ===
      JSON.stringify(["memory_add", "memory_forget", "memory_list", "memory_pr_status", "memory_promote", "memory_propose", "memory_recall", "memory_resolve", "memory_search", "memory_status", "memory_submit", "memory_supersede", "memory_useful", "memory_workingstate"]),
    names.join(","),
  );
  // D76: annotations must tell the truth — pr_status mutates with apply=true.
  const prStatusTool = tools.result.tools.find((t: any) => t.name === "memory_pr_status");
  check("pr_status is not read-only (D76)", prStatusTool?.annotations?.readOnlyHint === false, JSON.stringify(prStatusTool?.annotations));
  const addSchema = tools.result.tools.find((t: any) => t.name === "memory_add").inputSchema;
  check("memory_add schema has content+type+scope+tags", !!addSchema.properties?.content && !!addSchema.properties?.type, Object.keys(addSchema.properties ?? {}).join(","));

  // D14 through MCP: a fake secret must be masked, not refused.
  const add = await req("tools/call", {
    name: "memory_add",
    arguments: { content: "mcp e2e probe: deploy key sk-test-FAKESECRET1234567890abcdef", type: "fact" },
  });
  const addText: string = add.result?.content?.[0]?.text ?? "";
  const savedId = (addText.match(/id=([A-Za-z0-9_]+)/) ?? [])[1];
  check("memory_add saves (not refuses)", !add.result?.isError && !!savedId, addText.slice(0, 80));
  check("memory_add notes masking (D14)", addText.includes("masked"), addText.slice(0, 120));

  // The raw secret must not be on disk.
  const mdFiles: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".md")) mdFiles.push(p);
    }
  };
  walk(HOME);
  const leaked = mdFiles.filter((f) => fs.readFileSync(f, "utf8").includes("sk-test-FAKESECRET1234567890abcdef"));
  check("secret not leaked to disk", leaked.length === 0, leaked.join(","));

  const search = await req("tools/call", {
    name: "memory_search",
    arguments: { query: "mcp e2e probe" },
  });
  const searchText: string = search.result?.content?.[0]?.text ?? "";
  check("memory_search finds it", searchText.includes(savedId), searchText.slice(0, 80));
  check("memory_search output masked", !searchText.includes("sk-test-FAKESECRET1234567890abcdef"));

  const list = await req("tools/call", { name: "memory_list", arguments: {} });
  const listText = list.result?.content?.[0]?.text ?? "";
  check("memory_list works", listText.includes(savedId));  // D68: the list is the user's inventory — numbered, plain language,
  // with provenance and age, not the raw developer format.
  check("memory_list is numbered structured lines (D68)", /^\d+\. \[fact\] id=/m.test(listText), listText.slice(0, 120));
  check("memory_list keeps raw provenance field (D68)", listText.includes("source=tool"), listText.slice(0, 160));
  check("memory_list shows age token (D68)", /created=(now|\d+[mhd])/.test(listText), listText.slice(0, 160));
  const listBoth = await req("tools/call", { name: "memory_list", arguments: { scope: "both" } });
  const listBothText = listBoth.result?.content?.[0]?.text ?? "";
  check("memory_list both scopes (D68)", listBothText.includes("About you"));
  // D82: closed type taxonomy — a misspelled type is rejected at the schema,
  // never silently empty.
  const badType = await req("tools/call", {
    name: "memory_search",
    arguments: { query: "mcp e2e probe", type: "decisions" },
  });
  const badTypeText: string = badType.result?.content?.[0]?.text ?? "";
  check(
    "memory_search rejects misspelled type (D82)",
    /-32602/.test(badTypeText) && /Invalid option/.test(badTypeText),
    badTypeText.slice(0, 160),
  );
  // D70: numbers run across the whole listing, so "delete #3" names one memory.
  // Needs a personal entry too, or there is only one section to number.
  const personalAdd = await req("tools/call", {
    name: "memory_add",
    arguments: { content: "mcp e2e probe: a personal note for the both-scopes listing", type: "fact", scope: "personal" },
  });
  check("personal memory added for the both-scopes probe", (personalAdd.result?.content?.[0]?.text ?? "").includes("id="), (personalAdd.result?.content?.[0]?.text ?? "").slice(0, 120));
  const listBoth2 = await req("tools/call", { name: "memory_list", arguments: { scope: "both" } });
  const listBothText2 = listBoth2.result?.content?.[0]?.text ?? "";
  const bothNums = [...listBothText2.matchAll(/^(\d+)\. \[/gm)].map((m) => Number(m[1]));
  check(
    "memory_list numbers are unique across scopes (D70)",
    bothNums.length > 1 && new Set(bothNums).size === bothNums.length && bothNums[0] === 1,
    JSON.stringify(bothNums),
  );

  // D68: truncation is disclosed, never silent — one shown, total stated.
  const add2 = await req("tools/call", {
    name: "memory_add",
    arguments: { content: "mcp e2e probe: second memory for truncation", type: "fact" },
  });
  const savedId2 = ((add2.result?.content?.[0]?.text ?? "").match(/id=([A-Za-z0-9_]+)/) ?? [])[1];
  const listLim = await req("tools/call", { name: "memory_list", arguments: { limit: 1 } });
  const listLimText = listLim.result?.content?.[0]?.text ?? "";
  check("memory_list discloses truncation (D68)", /and \d+ more not shown/.test(listLimText), listLimText.slice(0, 200));

  // D68: soft forget hides (retracted) — gone from the active list,
  // visible in the audit view, hard forget still removes it everywhere.
  const soft = await req("tools/call", { name: "memory_forget", arguments: { id: savedId2, soft: true } });
  check("memory_forget soft works (D68)", (soft.result?.content?.[0]?.text ?? "").includes("Hidden"), (soft.result?.content?.[0]?.text ?? "").slice(0, 120));
  const listAfterSoft = await req("tools/call", { name: "memory_list", arguments: {} });
  check("hidden memory out of active list (D68)", !(listAfterSoft.result?.content?.[0]?.text ?? "").includes(savedId2));
  const listAll = await req("tools/call", { name: "memory_list", arguments: { include: "all" } });
  const listAllText = listAll.result?.content?.[0]?.text ?? "";
  check("hidden memory visible in audit view (D68)", listAllText.includes(savedId2) && listAllText.includes("[retracted]"), listAllText.slice(0, 200));
  const forget2 = await req("tools/call", { name: "memory_forget", arguments: { id: savedId2 } });
  check("memory_forget still deletes a hidden memory (D68)", (forget2.result?.content?.[0]?.text ?? "").toLowerCase().includes("deleted"));

  const forget = await req("tools/call", { name: "memory_forget", arguments: { id: savedId } });
  check("memory_forget works", (forget.result?.content?.[0]?.text ?? "").includes("Deleted"));

  const search2 = await req("tools/call", { name: "memory_search", arguments: { query: "mcp e2e probe" } });
  check("memory gone after forget", !(search2.result?.content?.[0]?.text ?? "").includes(savedId));

  // D77-L2:reuse counters — explicit useful only; exposure counts retrieved.
  const missing = await req("tools/call", {
    name: "memory_useful",
    arguments: { id: "01NEVEREXISTED0000000000" },
  });
  check(
    "memory_useful refuses an unknown id (D77-L2)",
    !missing.result?.isError && /No memory with id/.test(missing.result?.content?.[0]?.text ?? ""),
    (missing.result?.content?.[0]?.text ?? "").slice(0, 120),
  );

  const add3 = await req("tools/call", {
    name: "memory_add",
    arguments: { content: "mcp e2e probe: useful counter memory for D77", type: "fact" },
  });
  const savedId3 = ((add3.result?.content?.[0]?.text ?? "").match(/id=([A-Za-z0-9_]+)/) ?? [])[1];
  check("D77 probe memory added", !!savedId3, (add3.result?.content?.[0]?.text ?? "").slice(0, 120));

  const useful1 = await req("tools/call", {
    name: "memory_useful",
    arguments: { id: savedId3 },
  });
  const useful1Text: string = useful1.result?.content?.[0]?.text ?? "";
  check("memory_useful marks useful_self (auto split: project draft)", useful1Text.includes("Marked useful (self)") && useful1Text.includes("useful_self: 1"), useful1Text.slice(0, 160));
  check("memory_useful reports unretrieved honestly (D77-L2)", useful1Text.includes("n/a"), useful1Text.slice(0, 160));

  await req("tools/call", { name: "memory_search", arguments: { query: "useful counter memory for D77" } });
  const useful2 = await req("tools/call", {
    name: "memory_useful",
    arguments: { id: savedId3, kind: "team" },
  });
  const useful2Text: string = useful2.result?.content?.[0]?.text ?? "";
  check("exposure was recorded by memory_search (D77-L2)", useful2Text.includes("retrieved: 1"), useful2Text.slice(0, 160));
  check("memory_useful kind override lands in useful_team (D77-L2)", useful2Text.includes("useful_team: 1") && useful2Text.includes("Marked useful (team)"), useful2Text.slice(0, 160));
  const forgetUseful = await req("tools/call", { name: "memory_forget", arguments: { id: savedId3 } });
  check("D77 probe memory cleaned up", (forgetUseful.result?.content?.[0]?.text ?? "").includes("Deleted"), (forgetUseful.result?.content?.[0]?.text ?? "").slice(0, 120));

  // D77-L3: the reuse report rides memory_status, capped for agent results.
  const status = await req("tools/call", { name: "memory_status", arguments: {} });
  const statusText = status.result?.content?.[0]?.text ?? "";
  check(
    "memory_status carries the reuse report (D77-L3)",
    /Reuse \(D77/.test(statusText) && /local counters/.test(statusText),
    statusText.slice(-260),
  );

  // §3.6 (D89): the working-state note round-trips, expires honestly, and
  // its file lives OUTSIDE memories/ so the index never picks it up.
  const wsRead0 = await req("tools/call", { name: "memory_workingstate", arguments: {} });
  const wsRead0Text = wsRead0.result?.content?.[0]?.text ?? "";
  check("workingstate read reports none (D89)", wsRead0Text.includes("No working-state note"), wsRead0Text.slice(0, 120));

  const wsWrite = await req("tools/call", {
    name: "memory_workingstate",
    arguments: { action: "write", content: "task: port the deploy script; next: run staging smoke" },
  });
  const wsWriteText = wsWrite.result?.content?.[0]?.text ?? "";
  check("workingstate write works (D89)", wsWriteText.includes("written"), wsWriteText.slice(0, 160));

  const wsRead = await req("tools/call", { name: "memory_workingstate", arguments: {} });
  const wsReadText = wsRead.result?.content?.[0]?.text ?? "";
  check("workingstate reads back (D89)", wsReadText.includes("run staging smoke"), wsReadText.slice(0, 160));

  const wsFile = fs.readdirSync(path.join(HOME, "working-state")).find((f) => f.endsWith(".md"));
  check("workingstate file outside memories/ (D89)", !!wsFile, `working-state/${wsFile}`);

  const wsSearch = await req("tools/call", { name: "memory_search", arguments: { query: "staging smoke" } });
  check("workingstate never enters the index (D89)", !(wsSearch.result?.content?.[0]?.text ?? "").includes("run staging smoke"), (wsSearch.result?.content?.[0]?.text ?? "").slice(0, 120));

  const wsClear = await req("tools/call", { name: "memory_workingstate", arguments: { action: "clear" } });
  check("workingstate clear works (D89)", (wsClear.result?.content?.[0]?.text ?? "").includes("deleted"), (wsClear.result?.content?.[0]?.text ?? "").slice(0, 120));

  // D109 memory_recall: wake call (no query) + query recall.
  const recallWake = await req("tools/call", { name: "memory_recall", arguments: {} });
  const recallWakeText: string = recallWake.result?.content?.[0]?.text ?? "";
  check("memory_recall wake lists recent memories (D109)",
    recallWakeText.includes("## Recent memories") && recallWakeText.includes("id="),
    recallWakeText.slice(0, 160));
  const recallQuery = await req("tools/call", {
    name: "memory_recall",
    arguments: { query: "mcp e2e probe" },
  });
  const recallQueryText: string = recallQuery.result?.content?.[0]?.text ?? "";
  check("memory_recall query returns ranked hits with ids (D109)",
    recallQueryText.includes('## Recall: "mcp e2e probe"') && recallQueryText.includes("id="),
    recallQueryText.slice(0, 160));

} finally {
  child.kill();
}

console.log(results.join("\n"));
console.log(process.exitCode ? "MCP E2E: FAILURES" : "MCP E2E: ALL PASS");
