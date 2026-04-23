// Convert Fathom MCP `get_transcript` responses into the markdown format the
// backfill runner consumes. Accepts either the raw Fathom JSON (array of
// {speaker, text, timestamp}) or the outer MCP envelope ([{type, text}]).

export function extractFathomTranscript(rawInput) {
  let input = rawInput;
  // Peel MCP envelope if present: [{type: "text", text: "<json string>"}]
  if (Array.isArray(input) && input.length === 1 && input[0]?.type === "text" && typeof input[0].text === "string") {
    input = JSON.parse(input[0].text);
  } else if (typeof input === "string") {
    input = JSON.parse(input);
  }
  if (!input || !Array.isArray(input.transcript)) {
    throw new Error("Input is not a Fathom transcript object (expected {transcript: [...]})");
  }
  return input.transcript;
}

function padTimestamp(ts) {
  if (!ts) return "";
  return ts;
}

/**
 * Render a Fathom transcript into the newline-per-utterance markdown shape
 * the backfill runner expects. Every line:
 *   "Speaker (HH:MM:SS): utterance text"
 */
export function renderTranscriptBody(utterances) {
  const lines = [];
  for (const u of utterances) {
    const name = u?.speaker?.display_name ?? u?.speaker_name ?? "Speaker";
    const text = (u?.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const ts = padTimestamp(u?.timestamp);
    lines.push(ts ? `${name} (${ts}): ${text}` : `${name}: ${text}`);
  }
  return lines.join("\n");
}

/**
 * Build the complete markdown file (frontmatter + body) from a Fathom meeting
 * object (from list_meetings) and its transcript envelope.
 */
export function buildFathomMarkdown({ meeting, transcriptEnvelope, calendarGuess = null }) {
  const utterances = extractFathomTranscript(transcriptEnvelope);
  const body = renderTranscriptBody(utterances);

  const dateISO = (meeting.recording_start_time || meeting.scheduled_start_time || meeting.created_at || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
    throw new Error(`Could not infer session_date from meeting: ${JSON.stringify({ id: meeting.recording_id })}`);
  }
  const durationMinutes = computeDurationMinutes(meeting);

  const safeTitle = (meeting.title || meeting.meeting_title || "").replace(/"/g, '\\"');
  const frontmatter = [
    "---",
    `recording_id: ${meeting.recording_id}`,
    `session_date: ${dateISO}`,
    `title: "${safeTitle}"`,
    calendarGuess ? `calendar_guess: ${calendarGuess}` : null,
    durationMinutes ? `duration_minutes: ${durationMinutes}` : null,
    meeting.url ? `url: ${meeting.url}` : null,
    meeting.share_url ? `share_url: ${meeting.share_url}` : null,
    "---",
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");

  return frontmatter + body + "\n";
}

function computeDurationMinutes(meeting) {
  const s = meeting.recording_start_time;
  const e = meeting.recording_end_time;
  if (!s || !e) return null;
  const dt = (new Date(e).getTime() - new Date(s).getTime()) / 60000;
  return Number.isFinite(dt) ? Math.round(dt) : null;
}

/**
 * Derive a filename slug from the meeting title.
 *   "Transmission Teaching & Satsang with Ra Netjer" → "transmission-teaching-satsang-with-ra-netjer"
 * Combine with the date at the caller: `${date}-${slug}.md`.
 */
export function slugify(title) {
  return String(title || "untitled")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Guess a plausible source_type from Fathom meeting metadata alone. This is a
 * hint only; the classifier's content-based pass is authoritative.
 */
export function inferCalendarGuess(meeting) {
  const title = String(meeting.title || meeting.meeting_title || "").toLowerCase();
  const invitees = (meeting.calendar_invitees || []).filter(
    (inv) => !inv.email || !inv.email.endsWith("@awakenwithra.com"),
  );
  if (/transmission|satsang/.test(title)) return "transmission";
  if (/personal mentorship/.test(title)) return "group_mentorship"; // pilot quirk
  if (/group mentorship/.test(title)) return "group_mentorship";
  if (/consultation/.test(title)) return "consultation";
  if (invitees.length === 1) return "1on1";
  if (invitees.length >= 2) return "group_mentorship";
  return null;
}
