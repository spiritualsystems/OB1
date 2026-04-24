#!/usr/bin/env node
// Fathom backfill runner.
//
// Processes transcript files under data/raw/fathom/ through the Phase 1
// pipeline (classify → redact → chunk → capture) and persists progress in
// data/sync/fathom.json so restarts are idempotent.
//
// The fetch step (`list_meetings` + `get_transcript`) is delegated to the
// assistant running Fathom MCP tools from Claude Code — the fetch helper
// writes files into data/raw/fathom/ in the format this runner consumes.
//
// USAGE
//   node scripts/ingest/fathom-backfill.mjs [flags]
//
// FLAGS
//   --source KIND       Source type label written into thought.metadata.source
//                       (fathom | youtube | discord). Default: fathom.
//   --raw-dir PATH      Transcript archive (default: data/raw/fathom)
//   --sync-file PATH    Sync log (default: data/sync/fathom.json)
//   --error-log PATH    Error log (default: data/logs/fathom-errors.jsonl)
//   --limit N           Max transcripts per invocation (default: 200)
//   --concurrency N     Chunker/capture parallelism (default: 4)
//   --only SLUG         Process only a specific transcript slug (basename w/o .md)
//   --dry-run           Run classifier + chunker but skip captureChunk writes
//   --force             Reprocess transcripts already marked complete in sync file
//   --verbose           Print per-chunk traces
//   --save-chunks DIR   Dump each transcript's chunker output as JSON under DIR
//                       (useful for QA during dry-run)
//
// TRANSCRIPT FILE FORMAT
//   data/raw/fathom/YYYY-MM-DD-<slug>.md — a markdown file with a YAML
//   frontmatter block and a transcript body:
//
//     ---
//     recording_id: <fathom meeting id>
//     session_date: YYYY-MM-DD
//     title: "<original calendar title>"
//     calendar_guess: transmission | group_mentorship | 1on1 | ...
//     duration_minutes: 88
//     url: https://fathom.video/calls/...
//     ---
//     <transcript text, one line per speaker utterance>

import { readdir, readFile, writeFile, mkdir, appendFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { classifySource } from "./lib/classify-source.mjs";
import { chunkFirstPerson } from "./lib/chunk-first-person.mjs";
import { captureBatch, contentFingerprint } from "./lib/supabase-client.mjs";
import { buildMetadata, firstNamesOnly } from "./lib/metadata-schema.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

function parseArgs(argv) {
  const args = {
    source: "fathom",
    rawDir: join(REPO_ROOT, "data/raw/fathom"),
    syncFile: join(REPO_ROOT, "data/sync/fathom.json"),
    errorLog: join(REPO_ROOT, "data/logs/fathom-errors.jsonl"),
    limit: 200,
    concurrency: 4,
    only: null,
    dryRun: false,
    force: false,
    verbose: false,
    saveChunks: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--source": args.source = argv[++i]; break;
      case "--raw-dir": args.rawDir = argv[++i]; break;
      case "--sync-file": args.syncFile = argv[++i]; break;
      case "--error-log": args.errorLog = argv[++i]; break;
      case "--limit": args.limit = parseInt(argv[++i], 10); break;
      case "--concurrency": args.concurrency = parseInt(argv[++i], 10); break;
      case "--only": args.only = argv[++i]; break;
      case "--dry-run": args.dryRun = true; break;
      case "--force": args.force = true; break;
      case "--verbose": args.verbose = true; break;
      case "--save-chunks": args.saveChunks = argv[++i]; break;
      case "-h":
      case "--help":
        console.log(HELP);
        process.exit(0);
    }
  }
  return args;
}

const HELP = `Fathom backfill runner. See header comment for full usage.`;

// --- frontmatter parser (no deps) ------------------------------------------

function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return { meta: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: raw };
  const block = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).replace(/^\s*\n/, "");
  const meta = {};
  for (const line of block.split("\n")) {
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else if (val === "true" || val === "false") {
      val = val === "true";
    } else if (/^-?\d+$/.test(val)) {
      val = parseInt(val, 10);
    } else if (/^-?\d+\.\d+$/.test(val)) {
      val = parseFloat(val);
    }
    meta[m[1]] = val;
  }
  return { meta, body };
}

function slugFromFilename(file) {
  return basename(file, ".md");
}

function inferRaParticipation({ meta, speakers }) {
  // Discord frontmatter carries an explicit ra_message_count; trust it.
  if (typeof meta.ra_message_count === "number") {
    return meta.ra_message_count > 0;
  }
  // For Fathom and YouTube, Ra is the teacher by construction unless the
  // speaker list explicitly excludes him. Normalize + match against common
  // Ra handles.
  const lowered = speakers.map((s) => String(s).toLowerCase());
  const raAliases = new Set(["ra", "ra netjer", "ra.netjer"]);
  if (lowered.some((s) => raAliases.has(s))) return true;
  // Default: for youtube and fathom, assume Ra participates (his own channels).
  // For Discord, if ra_message_count is missing, default to FALSE (safer to
  // testimony-mode than misattribute).
  return meta.source !== "discord" && meta.calendar_guess !== "discord_thread";
}

// --- sync file persistence -------------------------------------------------

async function loadSync(syncFile) {
  if (!existsSync(syncFile)) return { processed: {}, version: 1 };
  try {
    return JSON.parse(await readFile(syncFile, "utf8"));
  } catch {
    return { processed: {}, version: 1 };
  }
}

async function saveSync(syncFile, state) {
  await mkdir(dirname(syncFile), { recursive: true });
  await writeFile(syncFile, JSON.stringify(state, null, 2));
}

async function appendError(errorLog, entry) {
  await mkdir(dirname(errorLog), { recursive: true });
  await appendFile(errorLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

// --- core per-file processor ----------------------------------------------

async function processTranscript({ file, slug, args }) {
  const raw = await readFile(file, "utf8");
  const { meta, body } = parseFrontmatter(raw);
  if (!meta.session_date || !meta.recording_id) {
    throw new Error(
      `${slug}: frontmatter missing required keys (recording_id, session_date)`,
    );
  }
  // Floor matches the chunker's own minimum; below this, signal is too thin
  // to yield even a single coherent first-person chunk. Discord threads from
  // short channels like #gratitude can legitimately hit this; that's fine.
  if (body.length < 200) {
    throw new Error(`${slug}: body too short (${body.length} chars)`);
  }

  // 1. Classify (structural + LLM).
  const classification = await classifySource({
    transcript: body,
    title: meta.title ?? null,
    calendarGuess: meta.calendar_guess ?? null,
  });

  const speakers = firstNamesOnly(classification.speakerVerdict.speakers);

  // 2. Chunk (redact → first-person recast → validate).
  //    For Discord threads, check if Ra actually participated — if not, chunker
  //    switches to testimony mode (no first-person Ra voice, no teaching/distinction
  //    types, strict attribution to seeker first names).
  const raParticipated = inferRaParticipation({ meta, speakers });
  const chunked = await chunkFirstPerson({
    transcript: body,
    sourceType: classification.sourceType,
    sessionDate: meta.session_date,
    title: meta.title ?? null,
    speakers,
    raParticipated,
  });

  // 3. Build payload for captureBatch.
  const chunkTotal = chunked.chunks.length;
  const payloads = chunked.chunks.map((c, i) => {
    const metadata = buildMetadata({
      source: args.source,
      sourceType: classification.sourceType,
      sessionDate: meta.session_date,
      sessionId: String(meta.recording_id),
      title: meta.title ?? null,
      url: meta.url ?? null,
      speakers,
      rawRef: `data/raw/${args.source}/${slug}.md`,
      chunkIndex: i,
      chunkTotal,
      type: c.type,
      topics: c.topics ?? [],
      people: c.people ?? [],
      sensitivityTier: c.sensitivity_tier ?? "standard",
      importance: c.importance ?? 3,
      confidence: c.confidence ?? "tentative",
      extra: {
        classifier_method: classification.method,
        classifier_reason: classification.reason,
        calendar_guess: classification.calendarGuess,
        classifier_mismatch: classification.mismatch,
        speaker_count: classification.speakerVerdict.speakerCount,
        sensitivity_flags: chunked.sensitivityFlags,
        chunker_flags: chunked.chunkerFlags,
      },
    });
    return { content: c.content, metadata };
  });

  if (args.saveChunks) {
    await mkdir(args.saveChunks, { recursive: true });
    const dumpPath = join(args.saveChunks, `${slug}.json`);
    await writeFile(
      dumpPath,
      JSON.stringify(
        {
          slug,
          session_date: meta.session_date,
          title: meta.title,
          calendar_guess: meta.calendar_guess ?? null,
          classifier: {
            source_type: classification.sourceType,
            method: classification.method,
            reason: classification.reason,
            mismatch: classification.mismatch,
            speaker_verdict: classification.speakerVerdict,
          },
          sensitivity_flags: chunked.sensitivityFlags,
          chunker_flags: chunked.chunkerFlags,
          chunks: chunked.chunks,
        },
        null,
        2,
      ),
    );
  }

  // 4. Capture (or dry-run).
  const results = await captureBatch(payloads, {
    concurrency: args.concurrency,
    dryRun: args.dryRun,
  });

  const captured = results.filter((r) => r && !r.error).length;
  const duplicates = results.filter((r) => r?.duplicate).length;
  const errors = results.filter((r) => r?.error);

  return {
    slug,
    recording_id: meta.recording_id,
    session_date: meta.session_date,
    source_type: classification.sourceType,
    classifier_method: classification.method,
    classifier_mismatch: classification.mismatch,
    speaker_count: classification.speakerVerdict.speakerCount,
    sensitivity_flags: chunked.sensitivityFlags,
    chunker_flags: chunked.chunkerFlags,
    chunks_produced: chunkTotal,
    chunks_captured: captured,
    chunks_duplicate: duplicates,
    chunks_error: errors.length,
    errors: errors.slice(0, 5),
  };
}

// --- main ------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sync = await loadSync(args.syncFile);

  let entries;
  try {
    entries = (await readdir(args.rawDir))
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .sort();
  } catch (err) {
    console.error(`No transcripts under ${args.rawDir}: ${err.message}`);
    process.exit(2);
  }

  if (args.only) {
    entries = entries.filter((f) => slugFromFilename(f) === args.only);
    if (!entries.length) {
      console.error(`--only ${args.only} did not match any file in ${args.rawDir}`);
      process.exit(2);
    }
  }

  const pending = entries.filter((f) => {
    const slug = slugFromFilename(f);
    return args.force || sync.processed[slug]?.status !== "complete";
  });

  const toRun = pending.slice(0, args.limit);
  console.log(
    `Fathom backfill: ${entries.length} total | ${pending.length} pending | running ${toRun.length} | concurrency=${args.concurrency} | dry-run=${args.dryRun}`,
  );

  let batchStats = { total: 0, captured: 0, duplicate: 0, errors: 0 };
  for (const f of toRun) {
    const slug = slugFromFilename(f);
    const file = join(args.rawDir, f);
    const t0 = Date.now();
    console.log(`\n→ ${slug}`);
    try {
      const r = await processTranscript({ file, slug, args });
      const ms = Date.now() - t0;
      console.log(
        `  source_type=${r.source_type} (${r.classifier_method}) chunks=${r.chunks_captured}/${r.chunks_produced} duplicate=${r.chunks_duplicate} errors=${r.chunks_error} in ${ms}ms`,
      );
      if (r.classifier_mismatch) {
        console.log(`  ⚠ classifier mismatch: calendar said "${sync.processed[slug]?.calendar_guess || "(none)"}", content says "${r.source_type}"`);
      }
      if (r.sensitivity_flags && Object.values(r.sensitivity_flags).some((n) => n > 0)) {
        console.log(`  ⚠ sensitivity flags: ${JSON.stringify(r.sensitivity_flags)}`);
      }
      if (r.chunker_flags?.length) {
        console.log(`  ⚠ chunker flags: ${JSON.stringify(r.chunker_flags)}`);
      }
      if (args.verbose) {
        console.log(`  first chunk preview: ${(await readFile(file, "utf8")).slice(0, 0) /* suppress */, ""}`);
      }

      sync.processed[slug] = {
        status: args.dryRun ? "dry_run" : r.chunks_error > 0 ? "partial" : "complete",
        recording_id: r.recording_id,
        session_date: r.session_date,
        source_type: r.source_type,
        chunks_produced: r.chunks_produced,
        chunks_captured: r.chunks_captured,
        chunks_duplicate: r.chunks_duplicate,
        chunks_error: r.chunks_error,
        last_run_ts: new Date().toISOString(),
        ms,
      };
      batchStats.total++;
      batchStats.captured += r.chunks_captured;
      batchStats.duplicate += r.chunks_duplicate;
      batchStats.errors += r.chunks_error;

      if (r.chunks_error > 0) {
        for (const e of r.errors) {
          await appendError(args.errorLog, { slug, fingerprint: e.fingerprint, error: e.error });
        }
      }
    } catch (err) {
      console.error(`  ✗ ${err.message}`);
      await appendError(args.errorLog, { slug, error: err.message, stack: err.stack });
      sync.processed[slug] = {
        status: "failed",
        last_error: err.message,
        last_run_ts: new Date().toISOString(),
      };
      batchStats.errors++;
    }
    await saveSync(args.syncFile, sync);
  }

  console.log("\n=== batch summary ===");
  console.log(JSON.stringify(batchStats, null, 2));
  console.log(`Sync file: ${args.syncFile}`);
  if (batchStats.errors > 0) console.log(`Error log: ${args.errorLog}`);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
