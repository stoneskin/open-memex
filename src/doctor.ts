// `open-memex doctor` — environment health checks.
//
// Read-only except that paths() and the MCP handshake may create the (empty)
// data directories, exactly like a normal `open-memex mcp` start would.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, configSource, DEFAULT_CONFIG, stripJsonComments } from "./config.ts";
import { paths, homeOverride } from "./paths.ts";
import { resolveCwdScope } from "./scope.ts";
import {
  MIN_NODE_VERSION,
  nativeDriverFloorMessage,
  nodeSupportsNativeDriver,
} from "./runtime-floor.ts";
import { db, backendName } from "./store/db.ts";
import { lastInjectionAttempt, formatInjectionAttempt } from "./store/injection.ts";
import { countVectors } from "./store/embeddings.ts";
import { embeddingModelDir } from "./retrieve/embedding.ts";
import { createRequire } from "node:module";
import {
  INSTRUCTIONS_MARKER,
  LEGACY_PACKAGE_NAME,
  binOnPath,
  copilotHome,
  copilotInstructionsPath,
  copilotMcpConfigPath,
  opencodeGlobalConfigPath,
  userMcpConfigPath,
} from "./init.ts";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

// D64: the MCP server exposes fourteen tools; checking only the eight the
// opencode plugin carries let a half-registered server pass as healthy.
const EXPECTED_TOOLS = [
  "memory_add",
  "memory_search",
  "memory_list",
  "memory_supersede",
  "memory_forget",
  "memory_useful",
  "memory_workingstate",
  "memory_status",
  "memory_submit",
  "memory_propose",
  "memory_promote",
  "memory_resolve",
  "memory_pr_status",
  "memory_recall",
];

function nodeCheck(): Check {
  const [major, minor] = process.versions.node.split(".").map(Number);
  // Two independent floors, and the higher one wins: 22.6 for
  // --experimental-strip-types, 22.14 for the native SQLite driver (D74).
  const stripTypesOk = major > 22 || (major === 22 && minor >= 6);
  const driverOk = nodeSupportsNativeDriver(process.versions.node);
  const ok = stripTypesOk && driverOk;
  let detail = `v${process.versions.node}`;
  if (!stripTypesOk) {
    detail += ` (need >= 22.6 for --experimental-strip-types)`;
  } else if (!driverOk) {
    detail += ` (need >= ${MIN_NODE_VERSION}: better-sqlite3 13 is built against Node-API 10 and segfaults below it)`;
  } else {
    detail += " (>= 22.14: ok for type stripping and the SQLite driver)";
  }
  return { name: "node", ok, detail };
}

/**
 * D74: the native driver used to fail by segfaulting — invisible to any
 * in-process try/catch. Now that `loadDatabase` refuses below the floor, the
 * load is safe to attempt here, so a broken driver reports itself here instead
 * of killing the first command the user runs.
 */
function driverCheck(): Check {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    return { name: "sqlite driver", ok: true, detail: "bun:sqlite (built-in, no native module)" };
  }
  // Resolve the driver from THIS package's directory, not from the caller's
  // cwd: `doctor` routinely runs with cwd set to a user project, where a bare
  // `require("better-sqlite3")` would not find our node_modules at all.
  const pkgRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  try {
    const probe = execFileSync(
      process.execPath,
      [
        "-e",
        "const p=process.argv[1];const D=require(require.resolve('better-sqlite3',{paths:[p]}));const db=new D(':memory:');db.exec('create table t(a)');db.close();process.stdout.write('ok')",
        pkgRoot,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    return {
      name: "sqlite driver",
      ok: probe.includes("ok"),
      detail: probe.includes("ok")
        ? "better-sqlite3 loaded and opened an in-memory database"
        : `probe returned ${JSON.stringify(probe)}`,
    };
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; stderr?: string };
    // A native crash arrives as a huge unsigned status (0xC0000005 on Windows,
    // 139 via SIGSEGV elsewhere). Print both forms - the hex is the one people
    // recognize from Event Viewer or a shell's `exit=139`.
    const how = e.signal
      ? `signal ${e.signal}`
      : typeof e.status === "number" && e.status > 255
        ? `exit code ${e.status} (0x${(e.status >>> 0).toString(16).toUpperCase()})`
        : `exit code ${e.status}`;
    return {
      name: "sqlite driver",
      ok: false,
      detail:
        `better-sqlite3 could not open a database (${how}). ` +
        (e.stderr ? String(e.stderr).trim().split("\n").slice(-2).join(" ") + " " : "") +
        nativeDriverFloorMessage(),
    };
  }
}

function configCheck(): Check {
  try {
    const cfg = loadConfig();
    const src = configSource();
    const customized = (Object.keys(DEFAULT_CONFIG) as (keyof typeof DEFAULT_CONFIG)[]).filter(
      (k) => JSON.stringify(cfg[k]) !== JSON.stringify(DEFAULT_CONFIG[k]),
    );
    const detail =
      (src ?? "built-in defaults") +
      (customized.length > 0 ? ` — customized: ${customized.join(", ")}` : "");
    return { name: "config", ok: true, detail };
  } catch (err) {
    return { name: "config", ok: false, detail: String(err) };
  }
}

function scopeCheck(): Check {
  try {
    const s = resolveCwdScope(process.cwd());
    return { name: "scope", ok: true, detail: `cwd → ${s.kind} scope "${s.key}"` };
  } catch (err) {
    return { name: "scope", ok: false, detail: String(err) };
  }
}

function storageCheck(): Check {
  try {
    const p = paths();
    fs.accessSync(p.memories, fs.constants.W_OK);
    // D62: when the root came from the legacy env var, say so (still ok —
    // the fallback is supported, doctor just names the current one).
    const via = homeOverride()?.via;
    const note =
      via === "MY_O_MEMORY_HOME"
        ? " (via legacy MY_O_MEMORY_HOME — OPEN_MEMEX_HOME is the current name)"
        : "";
    return { name: "storage", ok: true, detail: `${p.root} (writable)${note}` };
  } catch (err) {
    return { name: "storage", ok: false, detail: String(err) };
  }
}

/**
 * D57: several processes share one index (CLI, MCP per editor, opencode
 * plugin). WAL + a 5s busy timeout is what keeps an overlapping write a
 * brief wait instead of an instant failure — report the live settings.
 */
function lockingCheck(): Check {
  try {
    const d = db();
    const jm = (d.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
    const bt = (d.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
    const ok = jm === "wal" && bt >= 1000;
    return {
      name: "locking",
      ok,
      detail: `journal=${jm}, busy_timeout=${bt}ms (${backendName()})`,
    };
  } catch (err) {
    return { name: "locking", ok: false, detail: String(err) };
  }
}

/**
 * D59/D60: patrol the opencode native-plugin entries. The D58 field failure
 * was silent — the entry was configured, the host never loaded it, and
 * nothing anywhere said why. Death modes to catch:
 *   1. the entry's target does not exist (package moved, nvm rolled to a
 *      new version dir, checkout deleted);
 *   2. the plugin's import closure runtime-imports a host SDK package
 *      (@opencode-ai/plugin on v1, @opencode/plugin on v2) — unresolvable
 *      from a global install, the host silently skips the plugin (D58);
 *   3. (D60) the config wires only the other host generation: an
 *      opencode 2 host never reads the v1 `plugin` file entry (it demands
 *      a directory under `plugins`), and opencode 1 cannot read `plugins`.
 * Read-only; only inspects the user-level opencode configs.
 */
function opencodePluginCheck(): Check {
  const name = "opencode plugin";
  try {
    const jsonPath = opencodeGlobalConfigPath();
    const candidates = [jsonPath, jsonPath.replace(/\.json$/, ".jsonc")];
    const v1Entries: string[] = [];
    const v2Entries: string[] = [];
    let sawConfig = false;
    const v2EntryPackage = (entry: unknown): string | null => {
      if (typeof entry === "string") return entry;
      if (entry !== null && typeof entry === "object" && "package" in entry) {
        const p = (entry as { package?: unknown }).package;
        return typeof p === "string" ? p : null;
      }
      return null;
    };
    for (const f of candidates) {
      if (!fs.existsSync(f)) continue;
      sawConfig = true;
      const text = fs.readFileSync(f, "utf8");
      try {
        const doc = JSON.parse(text) as { plugin?: unknown; plugins?: unknown };
        if (Array.isArray(doc.plugin)) {
          for (const e of doc.plugin) if (typeof e === "string") v1Entries.push(e);
        }
        if (Array.isArray(doc.plugins)) {
          for (const e of doc.plugins) {
            const p = v2EntryPackage(e);
            if (p !== null) v2Entries.push(p);
          }
        }
      } catch {
        // JSONC (comments/trailing commas): fall back to scanning quoted
        // strings for plugin entries.
        for (const m of text.matchAll(/"(file:[^"]+|[^"]+\.(?:ts|js|mts|mjs))"/g)) {
          v1Entries.push(m[1]!);
        }
      }
    }
    if (!sawConfig) {
      return { name, ok: true, detail: "no global opencode config found (skipped)" };
    }

    const problems: string[] = [];
    // Host SDK packages per generation; a runtime import of either from a
    // globally installed plugin cannot resolve (D58).
    const RUNTIME_SDK_IMPORT =
      /^\s*import\s+(?!type\b)[^;]*?["']@opencode(?:-ai)?\/plugin(?:\/[^"']*)?["']/m;
    const RUNTIME_SDK_REQUIRE = /require\(\s*["']@opencode(?:-ai)?\/plugin(?:\/[^"']*)?["']\s*\)/;

    const toPath = (entry: string): string | null => {
      try {
        return entry.startsWith("file:") ? fileURLToPath(entry) : entry;
      } catch {
        return null;
      }
    };
    // An entry is ours when its path names the package, or when the target
    // file carries the plugin's "[open-memex]" log marker (source checkouts
    // can live at any path).
    const fileHasMarker = (target: string): boolean => {
      try {
        return fs.readFileSync(target, "utf8").slice(0, 65536).includes("[open-memex]");
      } catch {
        return false;
      }
    };
    /** Resolve an OpenCode 2 directory entry to its entry file, if any. */
    const resolveV2EntryFile = (target: string): string | null => {
      try {
        if (!fs.existsSync(target)) return null;
        if (fs.statSync(target).isFile()) return target;
        for (const idx of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
          const p = path.join(target, idx);
          if (fs.existsSync(p)) return p;
        }
        const pkgJson = path.join(target, "package.json");
        if (fs.existsSync(pkgJson)) {
          const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8")) as { main?: unknown };
          if (typeof pkg.main === "string") {
            const main = path.join(target, pkg.main);
            if (fs.existsSync(main)) return main;
          }
        }
      } catch {
        return null;
      }
      return null;
    };
    const isOursV1 = (entry: string): boolean => {
      if (entry.includes("open-memex")) return true;
      const target = toPath(entry);
      return target !== null && fs.existsSync(target) && fileHasMarker(target);
    };
    const isOursV2 = (entry: string): boolean => {
      if (entry.includes("open-memex")) return true;
      const target = toPath(entry);
      if (target === null) return false;
      const file = resolveV2EntryFile(target);
      return file !== null && fileHasMarker(file);
    };
    const scanSdkImports = (entryFile: string): string[] => {
      // Walk the entry's relative-import closure looking for host-SDK
      // runtime imports (type-only imports are erased and fine).
      const offenders: string[] = [];
      const seen = new Set<string>();
      const queue = [entryFile];
      while (queue.length > 0 && seen.size < 300) {
        const file = queue.shift()!;
        if (seen.has(file)) continue;
        seen.add(file);
        let src: string;
        try {
          src = fs.readFileSync(file, "utf8");
        } catch {
          continue;
        }
        if (RUNTIME_SDK_IMPORT.test(src) || RUNTIME_SDK_REQUIRE.test(src)) {
          offenders.push(file);
        }
        for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
          const spec = m[1]!;
          const base = path.resolve(path.dirname(file), spec);
          for (const cand of [base, `${base}.ts`, `${base}.js`, path.join(base, "index.ts")]) {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              queue.push(cand);
              break;
            }
          }
        }
      }
      return offenders;
    };

    const oursV1 = v1Entries.filter(isOursV1);
    const oursV2 = v2Entries.filter(isOursV2);
    if (oursV1.length === 0 && oursV2.length === 0) {
      return { name, ok: true, detail: "no global plugin entry (per-project or MCP wiring is not checked)" };
    }
    for (const entry of oursV1) {
      const target = toPath(entry);
      if (target === null) {
        problems.push(`entry "${entry}" is not a parseable file URL`);
        continue;
      }
      if (!fs.existsSync(target)) {
        problems.push(
          `entry points at ${target}, which does not exist — run \`open-memex init --client opencode --global --force\` to re-point it`,
        );
        continue;
      }
      for (const f of scanSdkImports(target)) {
        problems.push(
          `${f} runtime-imports a host SDK package — opencode silently skips plugins whose imports it cannot resolve from a global install (D58)`,
        );
      }
    }
    for (const entry of oursV2) {
      // A bare package name ("open-memex" via `opencode plugin add`) is
      // resolved by the host's plugin manager; there is no local path to
      // verify.
      const isPackageName =
        !entry.startsWith("file:") &&
        !entry.startsWith(".") &&
        !path.isAbsolute(entry) &&
        !/^[a-zA-Z]:[\\/]/.test(entry);
      if (isPackageName) continue;
      const target = toPath(entry);
      if (target === null || !fs.existsSync(target)) {
        problems.push(
          `opencode 2 entry "${entry}" does not resolve to an existing path — run \`open-memex init --client opencode --global --force\` to re-point it`,
        );
        continue;
      }
      const entryFile = resolveV2EntryFile(target);
      if (entryFile === null) {
        problems.push(
          `opencode 2 entry "${entry}" has no loadable plugin file (looked for index.ts/index.js and package.json main)`,
        );
        continue;
      }
      for (const f of scanSdkImports(entryFile)) {
        problems.push(
          `${f} runtime-imports a host SDK package — opencode silently skips plugins whose imports it cannot resolve from a global install (D58)`,
        );
      }
    }

    // D60: generation mismatch — the config wires only the generation the
    // installed host cannot read. Best-effort: no binary, no opinion.
    let hostMajor: number | null = null;
    try {
      const out = execFileSync("opencode", ["--version"], {
        timeout: 3000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
      if (m) hostMajor = Number(m[1]);
    } catch {
      hostMajor = null;
    }
    if (hostMajor !== null && hostMajor >= 2 && oursV1.length > 0 && oursV2.length === 0) {
      problems.push(
        `the installed opencode is v${hostMajor} but the config only has the opencode 1 "plugin" entry — v2 loads directories from "plugins" and will silently skip this plugin; run \`open-memex init --client opencode --global --force\` to add the v2 entry`,
      );
    } else if (hostMajor === 1 && oursV2.length > 0 && oursV1.length === 0) {
      problems.push(
        `the installed opencode is v1 but the config only has the opencode 2 "plugins" entry — v1 reads the "plugin" key and will not load this plugin; run \`open-memex init --client opencode --global --force\` to add the v1 entry`,
      );
    }

    if (problems.length > 0) {
      return { name, ok: false, detail: problems.join("; ") };
    }
    return {
      name,
      ok: true,
      detail: `${oursV1.length + oursV2.length} plugin ${oursV1.length + oursV2.length === 1 ? "entry" : "entries"}: target exists, no host-SDK runtime imports`,
    };
  } catch (err) {
    return { name, ok: false, detail: String(err) };
  }
}

/** Spawn the real MCP server, handshake, and verify the twelve tools list. */
function mcpCheck(): Promise<Check> {
  const name = "mcp";
  return new Promise((resolve) => {
    // D21: the installed package runs compiled JS from dist/ (Node refuses
    // --experimental-strip-types for files under node_modules), while a source
    // checkout runs src/ directly. Resolve the server entry the same way this
    // file itself is running.
    const here = fileURLToPath(import.meta.url);
    const fromDist = here.endsWith(`dist${path.sep}doctor.js`);
    const server = fromDist
      ? path.join(path.dirname(here), "mcp.js")
      : path.join(path.dirname(path.dirname(here)), "src", "mcp.ts");
    if (!fs.existsSync(server)) {
      resolve({ name, ok: false, detail: `server entry not found: ${server}` });
      return;
    }
    const child = spawn(
      process.execPath,
      fromDist ? [server] : ["--experimental-strip-types", server],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const done = (c: Check) => {
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* already exited */
      }
      resolve(c);
    };
    const timer = setTimeout(
      () => done({ name, ok: false, detail: "handshake timed out after 20s" }),
      20000,
    );

    let buf = "";
    const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");

    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: number; result?: { tools?: { name: string }[] } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // ignore non-JSON lines on stdout
        }
        if (msg.id === 1 && msg.result) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          const names = (msg.result?.tools ?? []).map((t) => t.name);
          const missing = EXPECTED_TOOLS.filter((t) => !names.includes(t));
          done({
            name,
            ok: missing.length === 0,
            detail:
              missing.length === 0
                ? `handshake OK, ${names.length} tools listed (${names.join(", ")})`
                : `missing tools: ${missing.join(", ")}`,
          });
        }
      }
    });
    child.on("error", (err) =>
      done({ name, ok: false, detail: `spawn failed: ${(err as Error).message}` }),
    );
    // Server stderr is its own log; not a doctor failure signal.

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "open-memex-doctor", version: "0.0.0" },
      },
    });
  });
}

/** Parse JSON tolerating line/block comments plus trailing commas
 * (VS Code's settings.json is JSONC). Uses config.ts's string-aware
 * stripper — one parser, not two (P0 review, 2026-10-03). */
function parseLenientJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* fall through to comment stripping */
  }
  return JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
}

function vscodeSettingsPath(): string | null {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA;
    return appdata ? path.join(appdata, "Code", "User", "settings.json") : null;
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Code", "User", "settings.json");
  }
  return path.join(home, ".config", "Code", "User", "settings.json");
}

/** True when a Windows system policy disables MCP (value name contains "mcp",
 * data is 0/0x0/false). Checks HKLM and HKCU policy keys. */
function windowsMcpPolicyDisabled(): string | null {
  if (process.platform !== "win32") return null;
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      const stdout = execFileSync(
        "reg",
        ["query", `${hive}\\SOFTWARE\\Policies\\Microsoft\\VSCode`],
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
      ) as string;
      for (const line of stdout.split("\n")) {
        const m = line.match(/^\s{2,}(\S+)\s+REG_\w+\s+(\S+)/);
        if (m && /mcp/i.test(m[1]) && /^(0x0|0|false)$/i.test(m[2])) {
          return `${hive}\\SOFTWARE\\Policies\\Microsoft\\VSCode!${m[1]}`;
        }
      }
    } catch {
      /* policy key absent — no policy */
    }
  }
  return null;
}

function settingsMcpDisabled(file: string): boolean {
  try {
    const parsed = parseLenientJson(fs.readFileSync(file, "utf8"));
    return parsed["chat.mcp.enabled"] === false;
  } catch {
    return false; // unreadable file: don't claim anything
  }
}

/** VS Code ignores MCP server entries entirely when MCP is switched off —
 * either in settings.json or, on managed machines, by system policy. */
function vscodeMcpCheck(): Check {
  const name = "vscode-mcp";
  const policyHit = windowsMcpPolicyDisabled();
  if (policyHit) {
    return {
      name,
      ok: false,
      detail:
        `MCP is disabled by system policy (${policyHit}) — managed by your organization. ` +
        `VS Code will ignore open-memex's MCP entry on this machine.`,
    };
  }
  const files: string[] = [];
  const user = vscodeSettingsPath();
  if (user) files.push(user);
  const ws = path.join(process.cwd(), ".vscode", "settings.json");
  if (!files.includes(ws)) files.push(ws);
  const found: string[] = [];
  const disabled: string[] = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    found.push(f);
    if (settingsMcpDisabled(f)) disabled.push(f);
  }
  if (disabled.length > 0) {
    return {
      name,
      ok: false,
      detail:
        `chat.mcp.enabled is false in ${disabled.join(", ")} — VS Code will not load ` +
        `MCP servers. Set it to true (or ask IT if the setting shows as managed).`,
    };
  }
  return {
    name,
    ok: true,
    detail:
      found.length > 0
        ? `MCP enabled (checked ${found.join(", ")})`
        : "VS Code settings not found on this machine — nothing to check",
  };
}

/**
 * D103: GitHub Copilot CLI and VS Code's Copilot harness read one user-level
 * `~/.copilot/mcp-config.json` ($COPILOT_HOME when set); `init --client copilot`
 * writes it. The failure this check exists to catch is issue #110's silent one:
 * `init --client vscode` wrote Copilot instructions telling the agent to call
 * `memory_*` tools, while no MCP entry existed in the file Copilot actually
 * reads — so the agent reported "No tools found" and doctor still said all
 * checks passed. A local stdio server can additionally be blocked by an
 * organization's MCP registry policy; `copilot mcp list` is probed best-effort
 * and a probe failure never fails the check by itself.
 */
function copilotMcpCheck(): Check {
  const name = "copilot-mcp";
  const file = copilotMcpConfigPath();
  let entry: unknown;
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, "utf8");
      // An empty file is a normal first-run state, not a corrupt config.
      const doc = raw.trim() === "" ? {} : parseLenientJson(raw);
      const servers = doc["mcpServers"];
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        entry = (servers as Record<string, unknown>)["open-memex"];
      }
    } catch {
      return {
        name,
        ok: false,
        detail: `${file} could not be parsed — fix it manually, or re-run \`open-memex init --client copilot --force\``,
      };
    }
  }
  const cliOnPath = binOnPath("copilot", process.env.PATH ?? "", process.platform);
  const detected = cliOnPath || fs.existsSync(copilotHome());
  if (!entry) {
    let instructionsPromised = false;
    try {
      const f = copilotInstructionsPath();
      instructionsPromised =
        fs.existsSync(f) && fs.readFileSync(f, "utf8").includes(INSTRUCTIONS_MARKER);
    } catch {
      /* unreadable instructions — treat as absent */
    }
    if (instructionsPromised) {
      return {
        name,
        ok: false,
        detail:
          `Copilot instructions tell the agent to call memory_* tools, but ${file} has no open-memex server — ` +
          `run \`open-memex init --client copilot --yes\``,
      };
    }
    if (!detected) return { name, ok: true, detail: "Copilot CLI not detected (skipped)" };
    return {
      name,
      ok: true,
      detail:
        `Copilot detected, open-memex not wired — \`open-memex init --client copilot\` adds the memory tools`,
    };
  }
  if (cliOnPath) {
    // The CLI is a Node package; on Windows the bin is copilot.cmd, which
    // cannot be spawned without a shell. Static args, so no injection surface.
    const probe =
      process.platform === "win32"
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "copilot mcp list"], {
            encoding: "utf8",
            timeout: 8000,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawnSync("copilot", ["mcp", "list"], {
            encoding: "utf8",
            timeout: 8000,
            stdio: ["ignore", "pipe", "pipe"],
          });
    const text = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`;
    if (/blocked by policy/i.test(text) && /open-memex/i.test(text)) {
      return {
        name,
        ok: false,
        detail:
          `configured in ${file}, but \`copilot mcp list\` reports it blocked by your organization's MCP registry policy — ` +
          `local stdio servers outside the registry are denied. The CLI fallback still works ` +
          `(\`open-memex list --scope both\`, \`open-memex search ...\`); ask IT to allow the server.`,
      };
    }
  }
  return {
    name,
    ok: true,
    detail:
      `server configured in ${file}` +
      (cliOnPath ? " (copilot mcp list: no policy block reported)" : " (copilot CLI not on PATH — policy state unprobed)"),
  };
}

/**
 * D96: the cross-lingual rerank is opt-in and depends on an optional package
 * the default install deliberately does not pull. When the flag is on, say
 * plainly whether that package resolves and how much is cached — a silent
 * downgrade to BM25 is the failure mode this check exists to catch.
 */
function rerankCheck(): Check {
  const name = "cross-lingual rerank (D96)";
  const cfg = loadConfig();
  if (!cfg.crossLingualRerank) {
    return {
      name,
      ok: true,
      detail: "off (default; enable with: open-memex config set crossLingualRerank true)",
    };
  }
  let installed = false;
  try {
    const req = createRequire(import.meta.url);
    req.resolve("@huggingface/transformers");
    installed = true;
  } catch {
    installed = false;
  }
  if (!installed) {
    return {
      name,
      ok: false,
      detail: `on, but @huggingface/transformers is not installed — run: npm install -g @huggingface/transformers (search stays BM25 until then)`,
    };
  }
  let vectors = 0;
  try {
    vectors = countVectors(cfg.embeddingModel);
  } catch {
    vectors = 0;
  }
  return {
    name,
    ok: true,
    detail: `on (model ${cfg.embeddingModel}, ${vectors} cached vector(s), models in ${embeddingModelDir()})`,
  };
}

/**
 * D98 (issue #92 part 1): report the latest session-start injection
 * attempt. A failed injection used to be visible only as a `console.error`
 * on the plugin process's stderr — no OpenCode UI surface shows it — so
 * the only way to tell was asking the model what was in its context. The
 * attempts are recorded persistently (see `src/store/injection.ts`), so
 * this check names the outcome: ok when the latest attempt succeeded (or
 * nothing was recorded yet — a fresh install), FAIL when it failed, with
 * the error and the session id. A failure clears itself on the next
 * successful injection.
 */
function injectionCheck(): Check {
  const name = "last injection";
  try {
    const last = lastInjectionAttempt();
    if (!last) return { name, ok: true, detail: "no session injection recorded yet" };
    return { name, ok: last.ok, detail: formatInjectionAttempt(last) };
  } catch (e) {
    return { name, ok: false, detail: `could not read injection record: ${(e as Error).message}` };
  }
}

export async function runDoctor(): Promise<boolean> {
  console.log("open-memex doctor");
  const checks: Check[] = [nodeCheck(), configCheck(), driverCheck(), scopeCheck(), storageCheck(), lockingCheck(), rerankCheck(), opencodePluginCheck(), injectionCheck(), vscodeMcpCheck(), copilotMcpCheck()];
  checks.push(await mcpCheck());
  checks.push(legacyCheck());
  let allOk = true;
  for (const c of checks) {
    console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
    if (!c.ok) allOk = false;
  }
  console.log(allOk ? "All checks passed." : "Some checks failed — see above.");
  return allOk;
}

/**
 * F30: the my-o-memory → open-memex rename left configs and data behind that
 * silently split memories across two data dirs (the exact trap: the old
 * opencode plugin kept loading and writing to the OLD dir). Read-only.
 */
function legacyCheck(): Check {
  const name = "legacy my-o-memory";
  const found: string[] = [];
  // D62: the override may arrive via either env var name; check the value
  // in effect, not just the legacy one.
  const envHome = homeOverride()?.dir;
  if (envHome && envHome.includes(LEGACY_PACKAGE_NAME))
    found.push(
      `memory home points at a pre-rename dir (${envHome}) — unset it, then merge old data with \`open-memex migrate --to-v2\``,
    );
  const root = paths().root;
  const legacyDir = path.join(path.dirname(root), LEGACY_PACKAGE_NAME);
  if (fs.existsSync(legacyDir) && fs.statSync(legacyDir).isDirectory())
    found.push(`legacy data dir ${legacyDir} — merge it with \`open-memex migrate --to-v2\``);
  // D64: v1 stored personal memories under the scope dir "user"; v2 reads
  // only "personal". Files left there are invisible to every read path —
  // an upgrader silently sees an empty personal scope. Surface them here;
  // the migration itself stays explicit (no silent moves).
  try {
    const userDir = path.join(root, "memories", "user");
    if (
      fs.existsSync(userDir) &&
      fs.readdirSync(userDir).some((f) => f.endsWith(".md"))
    )
      found.push(
        "v1 personal memories under " + userDir + " are invisible to v2 reads — convert them with `open-memex migrate --to-v2` (it moves them to the personal scope; preview with --dry-run)",
      );
  } catch {
    /* unreadable — not this check's problem */
  }
  for (const f of [opencodeGlobalConfigPath(), userMcpConfigPath("vscode"), userMcpConfigPath("cursor"), copilotMcpConfigPath()]) {
    try {
      if (fs.existsSync(f) && fs.readFileSync(f, "utf8").includes(LEGACY_PACKAGE_NAME))
        found.push(`stale "${LEGACY_PACKAGE_NAME}" reference in ${f} — re-run \`open-memex init --force --yes\``);
    } catch {
      /* unreadable — not this check's problem */
    }
  }
  return found.length === 0
    ? { name, ok: true, detail: "no pre-rename leftovers found" }
    : { name, ok: false, detail: found.join("; ") };
}
