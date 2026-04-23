#!/usr/bin/env node
// YouTube fetch — pulls Ra's channel videos + captions via Composio and
// archives them as markdown under data/raw/youtube/ for the backfill runner.
//
// Auth: relies on the pre-linked `youtube` Composio toolkit (run
// `composio whoami` to confirm).
//
// USAGE
//   node scripts/ingest/youtube-fetch.mjs [flags]
//
// FLAGS
//   --limit N         Max videos to archive this run (default 200)
//   --channel ID      Channel id or handle (default: mine=true)
//   --raw-dir PATH    Archive dir (default data/raw/youtube)
//   --sync-file PATH  Fetch log (default data/sync/youtube-fetch.json)
//   --concurrency N   Caption fetch parallelism (default 3)
//   --speaker LABEL   Default speaker label in caption lines (default "Ra")
//   --dry-run         List-only; do not fetch captions
//   --force           Re-archive even if file exists
//   --verbose

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { constants as FS_CONST } from "node:fs";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  composioExecute,
  parseCaptions,
  buildYouTubeMarkdown,
  slugify,
} from "./lib/youtube-transcript.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

function parseArgs(argv) {
  const args = {
    rawDir: join(REPO_ROOT, "data/raw/youtube"),
    syncFile: join(REPO_ROOT, "data/sync/youtube-fetch.json"),
    errorLog: join(REPO_ROOT, "data/logs/youtube-fetch-errors.jsonl"),
    limit: 200,
    concurrency: 3,
    channel: null,
    speaker: "Ra",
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
      case "--channel": args.channel = argv[++i]; break;
      case "--speaker": args.speaker = argv[++i]; break;
      case "--dry-run": args.dryRun = true; break;
      case "--force": args.force = true; break;
      case "--verbose": args.verbose = true; break;
    }
  }
  return args;
}

async function fileExists(p) {
  try { await access(p, FS_CONST.F_OK); return true; } catch { return false; }
}

async function appendError(errorLog, entry) {
  await mkdir(dirname(errorLog), { recursive: true });
  await writeFile(errorLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { flag: "a" });
}

async function loadSync(syncFile) {
  if (!existsSync(syncFile)) return { nextPageToken: null, last_run_ts: null, archived_count: 0 };
  try { return JSON.parse(await readFile(syncFile, "utf8")); } catch {
    return { nextPageToken: null, last_run_ts: null, archived_count: 0 };
  }
}

async function saveSync(syncFile, state) {
  await mkdir(dirname(syncFile), { recursive: true });
  await writeFile(syncFile, JSON.stringify(state, null, 2));
}

function videoFromPlaylistItem(it) {
  const s = it?.snippet ?? {};
  return {
    videoId: s.resourceId?.videoId ?? it.id,
    title: s.title ?? "(untitled)",
    description: s.description ?? "",
    publishedAt: s.publishedAt ?? null,
  };
}

async function listPage({ channel = null, pageToken = null }) {
  const input = {
    part: "snippet",
    maxResults: 50,
  };
  if (channel) input.channelId = channel;
  else input.mine = true;
  if (pageToken) input.pageToken = pageToken;
  const data = composioExecute("YOUTUBE_LIST_CHANNEL_VIDEOS", input);
  const items = data?.items ?? data?.data?.items ?? [];
  const nextPageToken = data?.nextPageToken ?? data?.data?.nextPageToken ?? null;
  return { items: items.map(videoFromPlaylistItem), nextPageToken };
}

async function listCaptionTracks(videoId) {
  const data = composioExecute("YOUTUBE_LIST_CAPTION_TRACK", {
    video_id: videoId,
    part: "id,snippet",
  });
  return data?.items ?? [];
}

function pickBestTrack(tracks, { preferredLang = "en" } = {}) {
  if (!tracks?.length) return null;
  // Prefer non-ASR same-language → same-language ASR → anything in preferred lang → first.
  const inLang = tracks.filter((t) => (t.snippet?.language || "").toLowerCase().startsWith(preferredLang));
  const nonAsr = inLang.filter((t) => (t.snippet?.trackKind || "") !== "asr");
  if (nonAsr.length) return nonAsr[0];
  if (inLang.length) return inLang[0];
  return tracks[0];
}

async function loadCaptionsSrt(captionId) {
  const data = composioExecute("YOUTUBE_LOAD_CAPTIONS", { id: captionId, tfmt: "srt" });
  const text = data?.captions_text ?? data?.data?.captions_text ?? data ?? "";
  if (typeof text !== "string" || text.length < 20) {
    throw new Error(`Empty/short captions response for caption ${captionId}`);
  }
  return text;
}

async function archiveOne({ video, args }) {
  const baseSlug = `${(video.publishedAt || "").slice(0, 10)}-${slugify(video.title || video.videoId)}`;
  const outPath = join(args.rawDir, `${baseSlug}.md`);
  if (!args.force && (await fileExists(outPath))) {
    return { slug: baseSlug, skipped: "already-archived" };
  }
  if (args.dryRun) return { slug: baseSlug, dryRun: true };

  const tracks = await listCaptionTracks(video.videoId);
  const track = pickBestTrack(tracks);
  if (!track) return { slug: baseSlug, skipped: "no-captions-available" };

  const srt = await loadCaptionsSrt(track.id);
  const cues = parseCaptions(srt, "srt");
  if (!cues.length) return { slug: baseSlug, skipped: "empty-captions" };

  const { markdown, slug } = buildYouTubeMarkdown({
    video,
    cues,
    speakerLabel: args.speaker,
  });
  const finalOut = join(args.rawDir, `${slug}.md`);
  await mkdir(args.rawDir, { recursive: true });
  await writeFile(finalOut, markdown);
  return { slug, bytes: markdown.length };
}

async function runBatch(items, fn, concurrency) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      try { results[i] = await fn(items[i]); } catch (err) {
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
  console.log(`YouTube fetch: limit=${args.limit} concurrency=${args.concurrency} dry-run=${args.dryRun} channel=${args.channel ?? "(mine)"}`);

  let archived = 0, skipped = 0, errors = 0, pages = 0;
  let pageToken = sync.nextPageToken || null;

  outer: while (archived + skipped < args.limit) {
    pages++;
    const { items, nextPageToken } = await listPage({ channel: args.channel, pageToken });
    pageToken = nextPageToken;
    if (args.verbose) console.log(`  page ${pages}: ${items.length} items (next_page=${pageToken ? "y" : "n"})`);
    if (!items.length) break;

    const results = await runBatch(items, (v) => archiveOne({ video: v, args }), args.concurrency);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const v = items[i];
      if (r?.error) {
        errors++;
        await appendError(args.errorLog, { videoId: v.videoId, title: v.title, error: r.error });
        if (args.verbose) console.log(`  ✗ ${v.videoId}: ${r.error}`);
      } else if (r?.skipped) {
        skipped++;
        if (args.verbose) console.log(`  ~ ${r.slug} (${r.skipped})`);
      } else {
        archived++;
        if (args.verbose) console.log(`  ✓ ${r.slug} (${r.bytes ?? 0} bytes)${r.dryRun ? " [DRY]" : ""}`);
      }
      if (archived >= args.limit) break outer;
    }

    sync.nextPageToken = pageToken;
    sync.last_run_ts = new Date().toISOString();
    await saveSync(args.syncFile, sync);
    if (!pageToken) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  console.log(`\n=== fetch summary ===`);
  console.log(JSON.stringify({ pages, archived, skipped, errors, next_page: pageToken }, null, 2));
  console.log(`Raw archive: ${args.rawDir}`);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
