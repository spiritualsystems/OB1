#!/usr/bin/env node
// Discord historical fetch — pulls all messages from allowlisted channels
// via the Discord HTTP API, groups them into thread units by time-gap, and
// archives each thread as a markdown file under data/raw/discord/ in the
// format the backfill runner consumes.
//
// API reference: https://discord.com/developers/docs/resources/channel#get-channel-messages
//   GET https://discord.com/api/v10/channels/{channel_id}/messages?limit=100&before={msg_id}
//   Auth: Authorization: Bot <DISCORD_BOT_TOKEN>
//
// USAGE
//   node scripts/ingest/discord-fetch.mjs [flags]
//
// FLAGS
//   --channel ID       Only fetch this channel (can repeat, or comma-list)
//   --limit N          Max threads to archive this run (default 10000)
//   --gap-minutes N    Time-gap threshold for thread boundary (default 30)
//   --min-ra N         Min Ra-authored messages per thread (default 3)
//   --min-chars N      Min total chars per thread (default 200)
//   --raw-dir PATH     Archive dir (default data/raw/discord)
//   --sync-file PATH   Per-channel cursor log (default data/sync/discord-fetch.json)
//   --ra-username STR  Discord username to treat as Ra (auto-detected from
//                      most-active author in #announcements if not supplied)
//   --dry-run          List threads without writing markdown
//   --force            Overwrite existing archives
//   --verbose
//
// ENV
//   DISCORD_BOT_TOKEN     required
//   DISCORD_GUILD_ID      required
//   DISCORD_CHANNELS      comma-list "name:id,name:id,..." (default allowlist)

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { constants as FS_CONST, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

(function loadDotenv() {
  let dir = HERE;
  for (let i = 0; i < 10; i++) {
    const p = join(dir, ".env.local");
    if (existsSync(p)) { loadEnv({ path: p }); return; }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  loadEnv();
})();

const API_BASE = "https://discord.com/api/v10";
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID = process.env.DISCORD_GUILD_ID;
if (!TOKEN) { console.error("DISCORD_BOT_TOKEN missing"); process.exit(1); }

function parseArgs(argv) {
  const args = {
    channelArgs: [],
    limit: 10000,
    gapMinutes: 30,
    minRa: 3,
    minChars: 200,
    rawDir: join(REPO_ROOT, "data/raw/discord"),
    syncFile: join(REPO_ROOT, "data/sync/discord-fetch.json"),
    errorLog: join(REPO_ROOT, "data/logs/discord-fetch-errors.jsonl"),
    raUsername: null,
    dryRun: false,
    force: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--channel": args.channelArgs.push(argv[++i]); break;
      case "--limit": args.limit = parseInt(argv[++i], 10); break;
      case "--gap-minutes": args.gapMinutes = parseInt(argv[++i], 10); break;
      case "--min-ra": args.minRa = parseInt(argv[++i], 10); break;
      case "--min-chars": args.minChars = parseInt(argv[++i], 10); break;
      case "--raw-dir": args.rawDir = argv[++i]; break;
      case "--sync-file": args.syncFile = argv[++i]; break;
      case "--ra-username": args.raUsername = argv[++i]; break;
      case "--dry-run": args.dryRun = true; break;
      case "--force": args.force = true; break;
      case "--verbose": args.verbose = true; break;
    }
  }
  return args;
}

function resolveChannels(args) {
  const envChannels = (process.env.DISCORD_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const parsed = envChannels.map((entry) => {
    const [name, id] = entry.split(":");
    return { name: (name || id).trim(), id: (id || name).trim() };
  });
  if (args.channelArgs.length === 0) return parsed;
  const filter = new Set(args.channelArgs.flatMap((s) => s.split(",").map((x) => x.trim())));
  return parsed.filter((c) => filter.has(c.id) || filter.has(c.name) || filter.has(`#${c.name}`));
}

async function discordFetch(path, { retries = 4 } = {}) {
  const url = API_BASE + path;
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bot ${TOKEN}` } });
      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        const wait = Math.max((j.retry_after || 1) * 1000, 1000);
        lastErr = new Error(`Discord 429, retry_after=${j.retry_after}`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Discord ${path} ${res.status}: ${body.slice(0, 300)}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err ?? new Error(`Discord ${path} threw undefined`);
      if (attempt === retries - 1) break;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1) ** 2));
    }
  }
  throw lastErr ?? new Error(`Discord ${path} retries exhausted`);
}

// Paginate channel messages newest-first (Discord API default). We flip to
// oldest-first in the caller so thread boundary detection is chronological.
async function fetchAllMessages(channelId, { verbose = false } = {}) {
  const all = [];
  let before = null;
  while (true) {
    const path = `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`;
    const page = await discordFetch(path);
    if (!page.length) break;
    all.push(...page);
    before = page[page.length - 1].id;
    if (verbose) console.log(`    fetched ${all.length} messages (oldest=${page[page.length - 1].timestamp})`);
    // Conservative throttle between pages.
    await new Promise((r) => setTimeout(r, 220));
    if (page.length < 100) break;
  }
  // Flip to oldest-first.
  return all.reverse();
}

function detectRaUsername(allMessagesByChannel, channels) {
  // Pick the most-active author in #announcements (announcements are Ra's).
  const announceCh = channels.find((c) => /announce/i.test(c.name));
  if (!announceCh) return null;
  const msgs = allMessagesByChannel.get(announceCh.id) || [];
  const counts = new Map();
  for (const m of msgs) {
    if (m.author?.bot) continue;
    const u = m.author?.username;
    if (!u) continue;
    counts.set(u, (counts.get(u) || 0) + 1);
  }
  let best = null, bestCount = 0;
  for (const [u, c] of counts) if (c > bestCount) { best = u; bestCount = c; }
  return best;
}

function groupThreads(messages, { gapMinutes }) {
  const threads = [];
  let cur = null;
  for (const m of messages) {
    const t = new Date(m.timestamp).getTime();
    if (m.author?.bot) continue;
    if (!cur || t - cur.lastTime > gapMinutes * 60 * 1000) {
      if (cur) threads.push(cur);
      cur = { messages: [m], firstTime: t, lastTime: t };
    } else {
      cur.messages.push(m);
      cur.lastTime = t;
    }
  }
  if (cur) threads.push(cur);
  return threads;
}

function slugify(s) {
  return String(s || "untitled").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

function firstNameOf(username) {
  if (!username) return "Unknown";
  // Discord usernames are often lowercase/snakeish; just take the first alnum token, title-case.
  const token = String(username).replace(/[^A-Za-z]/g, " ").trim().split(/\s+/)[0] || username;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function renderThreadMarkdown({ thread, channelName, guildId, raUsername, title }) {
  const first = thread.messages[0];
  const last = thread.messages[thread.messages.length - 1];
  const sessionDate = new Date(first.timestamp).toISOString().slice(0, 10);
  const threadId = first.id;
  const participantsSet = new Set();
  const lines = [];
  let raMessages = 0, totalChars = 0;
  for (const m of thread.messages) {
    const isRa = raUsername && m.author?.username === raUsername;
    const display = isRa ? "Ra" : firstNameOf(m.author?.global_name || m.author?.username);
    participantsSet.add(display);
    const ts = new Date(m.timestamp).toISOString().replace("T", " ").slice(0, 19);
    let text = (m.content || "").replace(/\s+/g, " ").trim();
    if (!text && m.attachments?.length) text = `[attachment: ${m.attachments[0].filename}]`;
    if (!text && m.embeds?.length) text = `[embed]`;
    if (!text) continue;
    lines.push(`${display} (${ts}): ${text}`);
    totalChars += text.length;
    if (isRa) raMessages++;
  }
  const frontmatter = [
    "---",
    `recording_id: discord-${channelName}-${threadId}`,
    `session_date: ${sessionDate}`,
    `title: "${(title || channelName).replace(/"/g, '\\"')}"`,
    `calendar_guess: discord_thread`,
    `channel: "#${channelName}"`,
    `guild_id: ${guildId}`,
    `first_message_at: ${first.timestamp}`,
    `last_message_at: ${last.timestamp}`,
    `message_count: ${thread.messages.length}`,
    `ra_message_count: ${raMessages}`,
    `participants: ${JSON.stringify([...participantsSet])}`,
    "---",
    "",
  ].join("\n");
  return {
    markdown: frontmatter + lines.join("\n") + "\n",
    raMessages,
    totalChars,
    sessionDate,
    threadId,
    participantsCount: participantsSet.size,
  };
}

async function loadSync(syncFile) {
  if (!existsSync(syncFile)) return { channels: {}, last_run_ts: null };
  try { return JSON.parse(await readFile(syncFile, "utf8")); } catch { return { channels: {}, last_run_ts: null }; }
}
async function saveSync(syncFile, state) {
  await mkdir(dirname(syncFile), { recursive: true });
  await writeFile(syncFile, JSON.stringify(state, null, 2));
}
async function fileExists(p) {
  try { await access(p, FS_CONST.F_OK); return true; } catch { return false; }
}
async function appendError(errorLog, entry) {
  await mkdir(dirname(errorLog), { recursive: true });
  await writeFile(errorLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { flag: "a" });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const channels = resolveChannels(args);
  if (!channels.length) {
    console.error("No channels resolved. Set DISCORD_CHANNELS or pass --channel.");
    process.exit(2);
  }
  console.log(`Discord fetch: ${channels.length} channels | gap=${args.gapMinutes}min | min_ra=${args.minRa} min_chars=${args.minChars} dry-run=${args.dryRun}`);

  const sync = await loadSync(args.syncFile);
  const allByChannel = new Map();

  // Phase 1: pull all messages per channel.
  for (const ch of channels) {
    console.log(`\n→ #${ch.name} (${ch.id})`);
    try {
      const msgs = await fetchAllMessages(ch.id, { verbose: args.verbose });
      allByChannel.set(ch.id, msgs);
      console.log(`  fetched ${msgs.length} messages`);
    } catch (err) {
      console.error(`  ✗ ${err.message}`);
      await appendError(args.errorLog, { channel: ch.name, id: ch.id, error: err.message });
      allByChannel.set(ch.id, []);
    }
  }

  // Phase 2: detect / remember Ra's username.
  // Order of preference: --ra-username flag > sync file cache > in-fetch #announcements
  // > separate #announcements probe (when current run doesn't include that channel).
  let raUsername = args.raUsername || sync.ra_username || detectRaUsername(allByChannel, channels);
  if (!raUsername) {
    const envChannels = (process.env.DISCORD_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const annEntry = envChannels.find((e) => /announce/i.test(e.split(":")[0]));
    if (annEntry) {
      const [name, id] = annEntry.split(":");
      console.log(`\n→ fetching #${name.trim()} briefly to detect Ra's username…`);
      try {
        const page = await discordFetch(`/channels/${id.trim()}/messages?limit=100`);
        const counts = new Map();
        for (const m of page) {
          if (m.author?.bot) continue;
          const u = m.author?.username;
          if (!u) continue;
          counts.set(u, (counts.get(u) || 0) + 1);
        }
        let bestU = null, bestN = 0;
        for (const [u, c] of counts) if (c > bestN) { bestU = u; bestN = c; }
        raUsername = bestU;
      } catch (err) {
        console.warn(`  probe failed: ${err.message}`);
      }
    }
  }
  if (raUsername) sync.ra_username = raUsername;
  console.log(`\n→ ra_username = ${raUsername ?? "(not detected; all authors treated as seekers)"}`);

  // Phase 3: group threads + archive.
  let archived = 0, skippedThin = 0, skippedExisting = 0, threadsTotal = 0;
  for (const ch of channels) {
    const msgs = allByChannel.get(ch.id) || [];
    const threads = groupThreads(msgs, { gapMinutes: args.gapMinutes });
    threadsTotal += threads.length;
    console.log(`\n#${ch.name}: ${msgs.length} msgs -> ${threads.length} threads`);
    for (const thread of threads) {
      const rendered = renderThreadMarkdown({
        thread, channelName: ch.name, guildId: GUILD_ID, raUsername, title: `#${ch.name}`,
      });
      // Signal filter.
      const raOk = rendered.raMessages >= args.minRa;
      const charOk = rendered.totalChars >= args.minChars;
      if (!raOk && !charOk) { skippedThin++; continue; }

      const fname = `${rendered.sessionDate}-${slugify(ch.name)}-${rendered.threadId}.md`;
      const outPath = join(args.rawDir, fname);
      if (!args.force && (await fileExists(outPath))) { skippedExisting++; continue; }
      if (args.dryRun) {
        if (args.verbose) console.log(`  [DRY] ${fname} (${rendered.raMessages} Ra msgs, ${rendered.totalChars} chars, ${rendered.participantsCount} participants)`);
        archived++;
        continue;
      }
      await mkdir(args.rawDir, { recursive: true });
      await writeFile(outPath, rendered.markdown);
      archived++;
      if (args.verbose) console.log(`  ✓ ${fname}`);
      if (archived >= args.limit) break;
    }
    sync.channels[ch.id] = {
      name: ch.name,
      messages_fetched: msgs.length,
      threads_detected: threads.length,
      last_message_at: msgs.length ? msgs[msgs.length - 1].timestamp : null,
      last_run_ts: new Date().toISOString(),
    };
    await saveSync(args.syncFile, sync);
    if (archived >= args.limit) break;
  }

  console.log(`\n=== discord fetch summary ===`);
  console.log(JSON.stringify({
    channels: channels.length,
    threads_total: threadsTotal,
    archived,
    skipped_thin: skippedThin,
    skipped_existing: skippedExisting,
    ra_username: raUsername,
  }, null, 2));
}

main().catch((err) => { console.error("FATAL:", err); process.exit(1); });
