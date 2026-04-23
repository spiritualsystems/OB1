#!/usr/bin/env node
// Fathom fetch — pulls meetings + transcripts from the Fathom REST API and
// archives them as markdown files under data/raw/fathom/ in the format the
// backfill runner consumes.
//
// API reference: https://developers.fathom.ai/quickstart
//   GET https://api.fathom.ai/external/v1/meetings
//   GET https://api.fathom.ai/external/v1/recordings/{id}/transcript
//   Auth: X-Api-Key header (user-level key created from Fathom Settings)
//
// USAGE
//   node scripts/ingest/fathom-fetch.mjs [flags]
//
// FLAGS
//   --limit N            Max transcripts to archive this run (default 200)
//   --concurrency N      Transcript fetch parallelism (default 3)
//   --created-before ISO Only fetch meetings created before this timestamp
//   --created-after  ISO Only fetch meetings created after this timestamp
//   --raw-dir PATH       Archive dir (default data/raw/fathom)
//   --sync-file PATH     Fetch log (default data/sync/fathom-fetch.json)
//   --dry-run            List-only; do not fetch transcripts
//   --force              Overwrite already-archived transcripts
//   --verbose
//
// ENV
//   FATHOM_API_KEY       Required. Paste into OpenBrain/.env.local.

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { constants as FS_CONST } from "node:fs";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

import { buildFathomMarkdown, slugify, inferCalendarGuess } from "./lib/fathom-transcript.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

// Resolve .env.local the same way supabase-client.mjs does (walk up from here).
(function loadDotenv() {
  let dir = HERE;
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, ".env.local");
    if (existsSync(candidate)) {
      loadEnv({ path: candidate });
      return;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  loadEnv();
})();

const API_BASE = process.env.FATHOM_API_BASE || "https://api.fathom.ai/external/v1";
const API_KEY = process.env.FATHOM_API_KEY;
if (!API_KEY) {
  console.error("FATHOM_API_KEY missing. Generate from Fathom settings → Developer, then add to OpenBrain/.env.local as FATHOM_API_KEY=...");
  process.exit(1);
}

function parseArgs(argv) {
  const args = {
    rawDir: join(REPO_ROOT, "data/raw/fathom"),
    syncFile: join(REPO_ROOT, "data/sync/fathom-fetch.json"),
    errorLog: join(REPO_ROOT, "data/logs/fathom-fetch-errors.jsonl"),
    limit: 200,
    concurrency: 3,
    createdBefore: null,
    createdAfter: null,
    dryRun: false,
    force: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--raw-dir": args.rawDir = argv[++i]; break;
      case "--sync-file": args.syncFile = argv[++i]; break;
      case "--limit": args.limit = parseInt(argv[++i], 10); break;
      case "--concurrency": args.concurrency = parseInt(argv[++i], 10); break;
      case "--created-before": args.createdBefore = argv[++i]; break;
      case "--created-after": args.createdAfter = argv[++i]; break;
      case "--dry-run": args.dryRun = true; break;
      case "--force": args.force = true; break;
      case "--verbose": args.verbose = true; break;
    }
  }
  return args;
}

async function fileExists(p) {
  try {
    await access(p, FS_CONST.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function appendError(errorLog, entry) {
  await mkdir(dirname(errorLog), { recursive: true });
  await writeFile(errorLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { flag: "a" });
}

async function fathomFetch(path, { params = {}, retries = 3 } = {}) {
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
  }
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { "X-Api-Key": API_KEY, Accept: "application/json" } });
      if (res.status === 429) {
        const retryAfter = parseFloat(res.headers.get("retry-after") || "5");
        lastErr = new Error(`Fathom ${path} rate-limited 429 (attempt ${attempt + 1}/${retries})`);
        await new Promise((r) => setTimeout(r, (retryAfter + 0.5) * 1000));
        continue;
      }
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Fathom ${path} ${res.status}: ${body.slice(0, 300)}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err ?? new Error(`Fathom ${path} threw undefined`);
      if (attempt === retries - 1) break;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1) ** 2));
    }
  }
  throw lastErr ?? new Error(`Fathom ${path}: retries exhausted with no captured error`);
}

async function listMeetingsPage({ cursor = null, createdBefore = null, createdAfter = null }) {
  const params = { cursor, created_before: createdBefore, created_after: createdAfter };
  return fathomFetch("/meetings", { params });
}

async function getTranscript(recordingId) {
  return fathomFetch(`/recordings/${encodeURIComponent(recordingId)}/transcript`);
}

async function loadSync(syncFile) {
  if (!existsSync(syncFile)) return { cursor: null, last_run_ts: null, archived_count: 0 };
  try {
    return JSON.parse(await readFile(syncFile, "utf8"));
  } catch {
    return { cursor: null, last_run_ts: null, archived_count: 0 };
  }
}

async function saveSync(syncFile, state) {
  await mkdir(dirname(syncFile), { recursive: true });
  await writeFile(syncFile, JSON.stringify(state, null, 2));
}

function filenameFor(meeting) {
  const date = (meeting.recording_start_time || meeting.scheduled_start_time || meeting.created_at || "").slice(0, 10);
  const slug = `${date}-${slugify(meeting.title || meeting.meeting_title || `meeting-${meeting.recording_id}`)}`;
  return `${slug}.md`;
}

async function archiveOne({ meeting, args }) {
  const fname = filenameFor(meeting);
  const outPath = join(args.rawDir, fname);
  if (!args.force && (await fileExists(outPath))) {
    return { slug: fname, skipped: "already-archived" };
  }

  if (args.dryRun) {
    return { slug: fname, dryRun: true };
  }

  const transcriptEnvelope = await getTranscript(meeting.recording_id);
  const md = buildFathomMarkdown({
    meeting,
    transcriptEnvelope,
    calendarGuess: inferCalendarGuess(meeting),
  });
  await mkdir(args.rawDir, { recursive: true });
  await writeFile(outPath, md);
  return { slug: fname, bytes: md.length };
}

// Bounded-concurrency queue runner that returns a batch of results at once.
async function runBatch(items, fn, concurrency) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        const e = err ?? new Error("worker threw undefined");
        results[i] = { error: e.message ?? String(e) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sync = await loadSync(args.syncFile);
  console.log(
    `Fathom fetch: limit=${args.limit} concurrency=${args.concurrency} dry-run=${args.dryRun} ` +
      `created_after=${args.createdAfter ?? "(none)"} created_before=${args.createdBefore ?? "(none)"}`,
  );

  let archived = 0;
  let skipped = 0;
  let errors = 0;
  let pages = 0;
  let cursor = sync.cursor || null;

  outer: while (archived + skipped < args.limit) {
    pages++;
    const page = await listMeetingsPage({
      cursor,
      createdBefore: args.createdBefore,
      createdAfter: args.createdAfter,
    });
    const items = page?.items ?? [];
    cursor = page.next_cursor || null;
    if (args.verbose) {
      console.log(`  page ${pages}: ${items.length} items (next_cursor=${cursor ? "y" : "n"})`);
    }
    if (!items.length) break;

    // Drain this page immediately, capped at remaining limit. Concurrency
    // parallelism applies within each page batch.
    const remaining = Math.max(0, args.limit - archived);
    const chunk = items.slice(0, Math.max(remaining, items.length)); // process all on this page; limit stops outer loop
    const results = await runBatch(chunk, (m) => archiveOne({ meeting: m, args }), args.concurrency);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const m = chunk[i];
      if (r?.error) {
        errors++;
        await appendError(args.errorLog, { recording_id: m.recording_id, title: m.title, error: r.error });
        if (args.verbose) console.log(`  ✗ ${m.recording_id}: ${r.error}`);
      } else if (r?.skipped) {
        skipped++;
        if (args.verbose) console.log(`  ~ ${r.slug} (${r.skipped})`);
      } else {
        archived++;
        if (args.verbose) console.log(`  ✓ ${r.slug} (${r.bytes ?? 0} bytes)${r.dryRun ? " [DRY]" : ""}`);
      }
      if (archived >= args.limit) break outer;
    }

    sync.cursor = cursor;
    sync.last_run_ts = new Date().toISOString();
    await saveSync(args.syncFile, sync);

    if (!cursor) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  console.log(`\n=== fetch summary ===`);
  console.log(JSON.stringify({ pages, archived, skipped, errors, next_cursor: cursor }, null, 2));
  console.log(`Raw archive: ${args.rawDir}`);
  console.log(`Sync: ${args.syncFile}`);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
