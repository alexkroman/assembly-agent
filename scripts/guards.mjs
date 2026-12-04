#!/usr/bin/env node
// The project's own guardrails, run by check.sh. Each guard is a rule this codebase
// depends on that no linter knows about. Usage: node scripts/guards.mjs <guard>...
//
//   length     no source file over MAX_CODE_LINES code lines (blank and comment lines
//              don't count): long files are where complexity hides
//   hatches    no escape hatches (`as any`, ts-ignore, ts-expect-error,
//              `biome-ignore`, `eslint-disable`): each one silences a check
//   tenancy    every Supabase query against a per-user table goes through forUser
//              (src/supabase.ts), which scopes it by client_id — the rule that keeps one
//              user out of another's data
//   secrets    no credential VALUE in a tracked file, and .env is never tracked
//   bundle     the built browser bundle holds no server env value

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseEnv } from "node:util";

const ROOT = new URL("..", import.meta.url).pathname;
const MAX_CODE_LINES = 500;

/** Tables whose every row belongs to one user (supabase/migrations); shared with evals. */
const PER_USER_TABLES = JSON.parse(
  readFileSync(new URL("../supabase/per-user-tables.json", import.meta.url), "utf8"),
);
/**
 * Per-user tables queried directly (`db(ctx).from(…)`, not forUser) on purpose, with
 * the reason: the filter each such query must carry instead of client_id.
 */
const TENANCY_EXEMPT = {
  // A call row is addressed by its unguessable id (Twilio's parameter); its owner is
  // checked from the row (calls.ts approveCall). The calling agent (caller/) has no user
  // at all: it finds the one call it was dialed for, by that id or its own session id.
  calls: /\.eq\(\s*"(id|call_session_id)",/,
  // A watch is found from Composio's signed webhook by trigger id, which IS the owner
  // lookup (watches.ts watchFor).
  app_watches: /\.eq\(\s*"trigger_id",/,
  // A user's AssemblyAI key is kept by server.mjs (assemblyai-keys.mjs), at sign-in and
  // for every session, outside any agent ctx, so it filters by client_id itself.
  assemblyai_connections: /\.eq\(\s*"client_id",|onConflict:\s*"client_id"/,
};
/** The modules that build the query layer, where `.from(table)` takes a variable. */
const QUERY_LAYER = new Set(["src/supabase.ts", "caller/supabase.ts"]);

const SKIP_DIRS = new Set([
  ".claude",
  "node_modules",
  ".aai",
  ".git",
  ".playwright-mcp",
  "supabase",
  ".vercel",
]);

function files(dir = ROOT, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else out.push(path);
  }
  return out;
}

let sources;
/** Every source file and its text, read once for all the guards. */
const source = () => {
  sources ??= files()
    .filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !f.endsWith(".d.ts"))
    .map((f) => ({ f, text: readFileSync(f, "utf8") }));
  return sources;
};
const rel = (f) => relative(ROOT, f);
const failures = [];
const fail = (msg) => failures.push(msg);

function codeLines(text) {
  let inBlock = false;
  let n = 0;
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) continue;
      inBlock = false;
      line = line.slice(end + 2).trim();
    }
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlock = true;
      continue;
    }
    if (line === "" || line.startsWith("//")) continue;
    n++;
  }
  return n;
}

/** Every file git sees: tracked, or new and not ignored. */
function gitFiles() {
  try {
    return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return files().map(rel);
  }
}

const guards = {
  length() {
    for (const { f, text } of source()) {
      const n = codeLines(text);
      if (n > MAX_CODE_LINES) fail(`${rel(f)}: ${n} code lines (max ${MAX_CODE_LINES}) — split it`);
    }
  },

  hatches() {
    const hatch = /\bas any\b|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore|eslint-disable/;
    for (const { f, text } of source()) {
      if (rel(f) === "scripts/guards.mjs") continue;
      text.split("\n").forEach((line, i) => {
        if (hatch.test(line)) fail(`${rel(f)}:${i + 1}: escape hatch: ${line.trim()}`);
      });
    }
  },

  tenancy() {
    const lineOf = (text, i) => text.slice(0, i).split("\n").length;
    for (const { f, text } of source()) {
      const file = rel(f);
      if (
        /\.test\.(ts|tsx|mjs)$|^(test|evals)\/|\.eval\./.test(file) ||
        file === "scripts/guards.mjs"
      )
        continue;
      // PostgREST by hand bypasses all of the below.
      for (const m of text.matchAll(/\brest(?:<[^>]*>)?\(|\/rest\/v1\/[a-z_]/g)) {
        if (!QUERY_LAYER.has(file))
          fail(`${file}:${lineOf(text, m.index)}: PostgREST by hand — use db()/forUser()`);
      }
      // A table named by a variable is the query layer's own business only.
      const byVariable = /(?<!\b(?:Array|Buffer|Uint8Array|Object))\.from\(\s*(?!["'`)])/g;
      for (const m of text.matchAll(byVariable)) {
        if (!QUERY_LAYER.has(file))
          fail(`${file}:${lineOf(text, m.index)}: table named by a variable — use forUser`);
      }
      for (const m of text.matchAll(/\.from\(\s*["'`]([a-z_]+)["'`]\s*\)/g)) {
        const table = m[1];
        if (!PER_USER_TABLES.includes(table)) continue;
        // The whole statement: the query chained on, up to its end.
        const end = text.indexOf(";", m.index);
        const query = text.slice(m.index, end < 0 ? undefined : end);
        const exempt = TENANCY_EXEMPT[table]?.test(query);
        // An insert names its owner in the row (server.mjs's sign-in email).
        const ownedInsert = /\.(insert|upsert)\(/.test(query) && /client_id/.test(query);
        if (!(exempt || ownedInsert)) {
          fail(`${file}:${lineOf(text, m.index)}: ${table} queried without forUser (client_id)`);
        }
      }
    }
  },

  secrets() {
    const tracked = gitFiles();
    for (const f of tracked) {
      if (/^\.env($|\.(?!example$))/.test(f)) fail(`${f}: an env file is tracked — remove it`);
    }
    const patterns = [
      [/sb_secret_[A-Za-z0-9_-]{20,}/, "Supabase secret key"],
      [/\bak_[A-Za-z0-9]{20,}/, "Composio API key"],
      [/\bAC[0-9a-f]{32}\b/, "Twilio account SID"],
      [/\bBSA[A-Za-z0-9_-]{20,}/, "Brave API key"],
      [/\bAIza[0-9A-Za-z_-]{30,}/, "Google API key"],
      [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
    ];
    const values = envValues();
    for (const f of tracked) {
      const path = join(ROOT, f);
      if (
        f.startsWith(".claude/") ||
        !existsSync(path) ||
        statSync(path).isDirectory() ||
        statSync(path).size > 2_000_000 ||
        /\.(png|jpg|ico)$/.test(f)
      )
        continue;
      const text = readFileSync(path, "utf8");
      for (const [re, what] of patterns) if (re.test(text)) fail(`${f}: looks like a ${what}`);
      for (const [k, v] of values) if (text.includes(v)) fail(`${f}: contains the value of ${k}`);
    }
  },

  bundle() {
    const dir = join(ROOT, ".aai/client");
    if (!existsSync(dir)) return fail(".aai/client is not built (run `npx aai build` first)");
    const values = envValues();
    for (const f of files(dir)) {
      const text = readFileSync(f, "utf8");
      for (const [k, v] of values) if (text.includes(v)) fail(`${rel(f)}: ships the value of ${k}`);
    }
  },
};

/** The non-trivial values in .env: what must never leave the server. */
function envValues() {
  const path = join(ROOT, ".env");
  if (!existsSync(path)) return [];
  return Object.entries(parseEnv(readFileSync(path, "utf8"))).filter(
    ([, v]) => v.length >= 12 && !/^https?:\/\//.test(v),
  );
}

const asked = process.argv.slice(2);
for (const name of asked.length ? asked : Object.keys(guards)) {
  if (!guards[name]) {
    console.error(`unknown guard: ${name}`);
    process.exit(2);
  }
  guards[name]();
}
if (failures.length) {
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
