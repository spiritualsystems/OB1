// Convert YouTube caption responses (SRT/VTT/SBV, returned by Composio's
// YOUTUBE_LOAD_CAPTIONS tool) into the markdown format the backfill runner
// consumes.
//
// YouTube captions are speaker-agnostic — they're just time-coded text. For
// Ra's channel, the default assumption is Ra speaking throughout. Interview
// videos get a caller-specified speaker label (usually "Ra / Guest") and the
// chunker is told to treat voice ambiguity as Ra-speaking unless content
// makes the guest attribution obvious.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Run a Composio tool and return its parsed JSON `data` payload. Shells out
 * to `composio execute <SLUG> -d <json>` which is the simplest way to invoke
 * authenticated tools without pulling in the full SDK.
 */
export function composioExecute(slug, input = {}) {
  const result = spawnSync("composio", ["execute", slug, "-d", JSON.stringify(input)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const msg = (result.stderr || result.stdout || "").slice(-500);
    throw new Error(`composio execute ${slug} exited ${result.status}: ${msg}`);
  }
  const stdout = result.stdout || "";
  // The CLI prefixes some warnings before the JSON body; strip until first '{'
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error(`composio ${slug} produced non-JSON output: ${stdout.slice(0, 300)}`);
  }
  const payload = JSON.parse(stdout.slice(start, end + 1));
  if (!payload.successful) {
    throw new Error(
      `composio ${slug} returned unsuccessful: ${JSON.stringify(payload.error ?? payload).slice(0, 400)}`,
    );
  }
  // Large outputs (>~100KB) are spilled to a temp JSON file. Inline-load them
  // so callers get the same `data` shape either way.
  if (payload.storedInFile && payload.outputFilePath) {
    const fileJson = JSON.parse(readFileSync(payload.outputFilePath, "utf8"));
    return fileJson.data ?? fileJson;
  }
  return payload.data ?? payload;
}

// ---------- SRT / VTT parsers -----------------------------------------------

function normalizeTs(ts) {
  // "00:01:02,500" → "00:01:02" ; "01:02.500" → "00:01:02"
  const t = String(ts).replace(",", ".").trim();
  const m = t.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.\d+)?$/);
  if (!m) return null;
  const [_, h, mm, ss] = m;
  return `${String(h ?? 0).padStart(2, "0")}:${mm.padStart(2, "0")}:${ss}`;
}

function parseSrt(text) {
  const blocks = text.replace(/\r\n/g, "\n").trim().split(/\n\n+/);
  const out = [];
  for (const b of blocks) {
    const lines = b.split("\n");
    // Some SRTs have a sequence number on line 0; skip if purely digits.
    let i = 0;
    if (/^\d+$/.test(lines[0]?.trim() ?? "")) i = 1;
    const timing = lines[i] ?? "";
    const m = timing.match(/(\d{1,2}:\d{2}(?::\d{2})?(?:[,.]\d+)?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[,.]\d+)?)/);
    if (!m) continue;
    const start = normalizeTs(m[1]);
    const body = lines
      .slice(i + 1)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (body) out.push({ timestamp: start, text: body });
  }
  return out;
}

function parseVtt(text) {
  const cleaned = text.replace(/^WEBVTT[^\n]*\n(?:[A-Za-z]+:\s*[^\n]+\n)*\n/, "");
  return parseSrt(cleaned); // VTT cue body syntax matches SRT closely enough for our use
}

function parseSbv(text) {
  // SBV: "HH:MM:SS.mmm,HH:MM:SS.mmm\n<text>\n\n"
  const blocks = text.replace(/\r\n/g, "\n").trim().split(/\n\n+/);
  const out = [];
  for (const b of blocks) {
    const [timing, ...rest] = b.split("\n");
    const m = timing.match(/(\d{1,2}:\d{2}:\d{2}(?:\.\d+)?),/);
    if (!m) continue;
    const start = normalizeTs(m[1]);
    const body = rest.join(" ").replace(/\s+/g, " ").trim();
    if (body) out.push({ timestamp: start, text: body });
  }
  return out;
}

/**
 * Parse a caption blob whose format is known.
 */
export function parseCaptions(text, format = "srt") {
  switch (String(format).toLowerCase()) {
    case "vtt":
      return parseVtt(text);
    case "sbv":
      return parseSbv(text);
    case "srt":
    default:
      return parseSrt(text);
  }
}

/**
 * Render caption cues as the backfill runner's line format. By default
 * labels every utterance as "Ra" (the dominant voice on Ra's own channel).
 * For interviews, pass speakerLabel="Ra / Guest".
 */
export function renderCaptionBody(cues, { speakerLabel = "Ra" } = {}) {
  const lines = [];
  for (const c of cues) {
    const ts = c.timestamp ?? "";
    const text = (c.text ?? "").trim();
    if (!text) continue;
    lines.push(ts ? `${speakerLabel} (${ts}): ${text}` : `${speakerLabel}: ${text}`);
  }
  return lines.join("\n");
}

function slugify(s) {
  return String(s || "untitled")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function inferCalendarGuess(video) {
  const title = String(video.title || "").toLowerCase();
  const description = String(video.description || "").toLowerCase();
  if (/(interview|podcast|q&?a|ama|conversation with|in conversation)/i.test(title + " " + description)) {
    return "youtube_interview";
  }
  return "youtube_teaching";
}

/**
 * Build the complete markdown file (frontmatter + body) from a YouTube video
 * metadata object and its parsed caption cues.
 */
export function buildYouTubeMarkdown({ video, cues, speakerLabel = "Ra", calendarGuess = null }) {
  const body = renderCaptionBody(cues, { speakerLabel });
  const dateISO = (video.publishedAt || video.published_at || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
    throw new Error(`Could not infer session_date from video: ${JSON.stringify({ id: video.videoId })}`);
  }
  const title = (video.title || "").replace(/"/g, '\\"');
  const url = video.videoId ? `https://youtu.be/${video.videoId}` : null;
  const guess = calendarGuess ?? inferCalendarGuess(video);

  const frontmatter = [
    "---",
    `recording_id: ${video.videoId}`,
    `session_date: ${dateISO}`,
    `title: "${title}"`,
    `calendar_guess: ${guess}`,
    video.duration ? `duration_minutes: ${video.duration}` : null,
    url ? `url: ${url}` : null,
    `source: youtube`,
    `speaker_label: "${speakerLabel}"`,
    "---",
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");

  const slug = `${dateISO}-${slugify(title || video.videoId)}`;
  return { markdown: frontmatter + body + "\n", slug };
}

export { slugify, inferCalendarGuess };
