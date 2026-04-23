#!/usr/bin/env node
// Wiki compile — thin wrapper around recipes/wiki-compiler/compile-wiki.mjs
// that adds the three pieces missing from the generic compiler:
//
//   1. Points --out-dir at data/wiki/_staging/ (not ./compiled-wiki/) so the
//      generic compiler's output goes into a staging tree, not on top of the
//      Brand Wiki schema files.
//   2. Runs scripts/wiki/route-categories.mjs to map each generated page into
//      the right Brand Wiki folder (identity / seekers / teachings / ...).
//   3. Regenerates data/wiki/index.md and appends data/wiki/log.md in the
//      same pass (gist rules: first-read + index freshness + append log).
//
// Usage: node scripts/wiki/compile.mjs [pass-through flags]
//
// By default runs a "daily light" compile (flags from Nate's wiki-compiler
// README). Override with --cadence weekly for the deeper pass, or pass raw
// flags after --.
//
// Examples:
//   node scripts/wiki/compile.mjs                    # daily light
//   node scripts/wiki/compile.mjs --cadence weekly   # weekly deep
//   node scripts/wiki/compile.mjs -- --topic voice --skip-extraction
//
// Prerequisites:
//   - OPEN_BRAIN_URL, OPEN_BRAIN_SERVICE_KEY, LLM_API_KEY in .env.local
//   - Phase 0 schemas applied + entity_extraction_queue substantially drained
//   - data/wiki/CLAUDE.md, index.md, log.md already present (bootstrapped)

import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeCategories } from "./route-categories.mjs";
import { regenIndex } from "./regen-index.mjs";
import { appendLog } from "./append-log.mjs";

// Preload env from the parent repo's .env.local (entity-wiki/generate-wiki.mjs
// only looks in process.cwd(), which for us is the worktree — but the env
// file lives at the main OpenBrain repo root). Walk up until found.
function preloadEnv(startDir) {
  let dir = startDir;
  for (let i = 0; i < 10; i++) {
    const p = join(dir, ".env.local");
    if (existsSync(p)) {
      for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
        if (!m) continue;
        if (process.env[m[1]] !== undefined) continue;
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
      return p;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const STAGING = join(REPO_ROOT, "data/wiki/_staging");
const COMPILER = join(REPO_ROOT, "recipes/wiki-compiler/compile-wiki.mjs");

const CADENCE_FLAGS = {
  daily: [
    "--edge-limit", "25",
    "--entity-batch-limit", "15",
    "--topic", "autobiography",
    "--topic", "voice",
    "--topic", "seekers",
  ],
  weekly: [
    "--edge-limit", "150",
    "--entity-batch-limit", "75",
    "--topic", "autobiography",
    "--topic", "voice",
    "--topic", "seekers",
    "--topic", "teachings",
    "--topic", "frameworks",
    "--topic", "transmissions",
    "--re-evaluate",
  ],
  smoke: [
    "--skip-extraction",
    "--skip-edges",
    "--entity-batch-limit", "5",
    "--skip-topic-wiki",
  ],
};

function parseArgs(argv) {
  const args = { cadence: "daily", dryRun: false, passthrough: [] };
  let seenSeparator = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { seenSeparator = true; continue; }
    if (seenSeparator) { args.passthrough.push(a); continue; }
    switch (a) {
      case "--cadence": args.cadence = argv[++i]; break;
      case "--dry-run": args.dryRun = true; break;
      default: args.passthrough.push(a);
    }
  }
  return args;
}

function runCompiler(cadence, extraArgs, { dryRun }) {
  const baseFlags = CADENCE_FLAGS[cadence];
  if (!baseFlags) throw new Error(`Unknown cadence "${cadence}". Use daily|weekly|smoke.`);
  const args = [COMPILER, "--out-dir", STAGING, ...baseFlags, ...extraArgs];
  if (dryRun) args.push("--dry-run");
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", args, { stdio: "inherit", cwd: REPO_ROOT });
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`compile-wiki exited with code ${code}`));
    });
    child.on("error", reject);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envPath = preloadEnv(HERE);
  console.log(`[wiki compile] cadence=${args.cadence} dry-run=${args.dryRun} staging=${STAGING}`);
  console.log(`[wiki compile] env from: ${envPath ?? "(none found)"}`);

  // Clean staging before run to avoid stale artifacts. We never clean the
  // category folders — that's the adapter's job and is idempotent.
  await rm(STAGING, { recursive: true, force: true });

  await runCompiler(args.cadence, args.passthrough, { dryRun: args.dryRun });

  if (args.dryRun) {
    console.log("[wiki compile] dry-run complete — skipping route/index/log steps");
    return;
  }

  const routed = await routeCategories();
  const indexed = await regenIndex();
  await appendLog({
    op: "compile",
    cadence: args.cadence,
    entities_routed: routed.entities,
    topics_routed: routed.topics,
    total_articles: indexed.total,
    by_category: routed.byCategory,
  });
  console.log("[wiki compile] done");
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
