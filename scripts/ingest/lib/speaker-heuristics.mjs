// Speaker heuristics for group-vs-1:1 detection.
//
// Context (from pilot, 2026-04-22): Ra's Fathom calendar creates recurring
// "Personal Mentorship with Ra" slots that look like 1:1s but are actually
// weekly group mentorship sessions. The calendar metadata lies. This module
// parses the transcript content to get ground truth about who's speaking.
//
// Rule (from pilot): >=3 unique speakers in the transcript => group session,
// regardless of calendar metadata.

// Common Fathom / Otter / Zoom transcript line formats we recognize:
//   "Ra (00:01:23): content..."
//   "Ra 00:01:23: content..."
//   "Ra: content..."
//   "[Ra] content..."
//   "**Ra:** content..."
// Keep pattern tolerant: first capture group is the speaker name,
// followed by optional timestamp in various bracket/paren forms,
// then a colon or dash.
const SPEAKER_LINE = /^(?:\*\*|\[)?([A-Z][\w .'\-]{0,40}?)(?:\*\*|\])?(?:\s*[\(\[]\d{1,2}:\d{2}(?::\d{2})?[\)\]])?\s*[:\-–]\s+/gm;

const SPEAKER_STOPWORDS = new Set(
  [
    "speaker", "speaker 1", "speaker 2", "speaker 3", "speaker 4",
    "transcript", "date", "duration", "meeting", "participants", "attendees",
    "summary", "notes", "action items", "key takeaways", "topics",
    "everyone", "all", "unknown", "inaudible", "crosstalk",
  ].map((s) => s.toLowerCase()),
);

function normalizeSpeaker(name) {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[,.;:]$/, "")
    .replace(/^\*+|\*+$/g, "");
}

/**
 * Extract unique speakers from a transcript. Returns both the set of names
 * and per-speaker utterance counts so downstream code can decide who's the
 * dominant voice (usually Ra).
 */
export function detectSpeakers(transcript) {
  const counts = new Map();
  let match;
  SPEAKER_LINE.lastIndex = 0;
  while ((match = SPEAKER_LINE.exec(transcript)) !== null) {
    const name = normalizeSpeaker(match[1]);
    const lower = name.toLowerCase();
    if (!name || name.length < 2) continue;
    if (SPEAKER_STOPWORDS.has(lower)) continue;
    if (/^\d+$/.test(name)) continue;
    // Guard against headers like "Duration" being caught: require the name to
    // start with a capital letter and contain at least one lowercase letter or
    // be a known short form. This filters "DURATION: 45:00".
    if (name === name.toUpperCase() && name.length > 3) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const speakers = new Set(counts.keys());
  return { speakers, counts };
}

/**
 * Classify a transcript's session type purely from speaker count.
 *
 * Returns one of:
 *   "group"        — >=3 unique speakers
 *   "1on1"         — exactly 2 unique speakers
 *   "monologue"    — exactly 1 unique speaker (likely a YouTube teaching)
 *   "inconclusive" — 0 speakers detected (unparseable transcript format)
 */
export function classifyBySpeakers(transcript, { minGroupSpeakers = 3 } = {}) {
  const { speakers, counts } = detectSpeakers(transcript);
  const n = speakers.size;
  let verdict;
  if (n === 0) verdict = "inconclusive";
  else if (n === 1) verdict = "monologue";
  else if (n === 2) verdict = "1on1";
  else if (n >= minGroupSpeakers) verdict = "group";
  else verdict = "1on1"; // defensive: should not hit since n is 2 above

  // Dominant speaker: highest utterance count.
  let dominant = null;
  let dominantCount = 0;
  for (const [name, c] of counts) {
    if (c > dominantCount) {
      dominant = name;
      dominantCount = c;
    }
  }

  return {
    verdict,
    speakerCount: n,
    speakers: [...speakers],
    counts: Object.fromEntries(counts),
    dominant,
    dominantShare: dominantCount && [...counts.values()].reduce((a, b) => a + b, 0)
      ? dominantCount / [...counts.values()].reduce((a, b) => a + b, 0)
      : null,
  };
}

/**
 * Reconcile a calendar-derived guess with the content-derived verdict.
 * Content wins; returns both so the mismatch can be logged.
 */
export function reconcile({ calendarGuess, contentVerdict }) {
  if (!calendarGuess) {
    return { chosen: contentVerdict, mismatch: false, calendarGuess: null, contentVerdict };
  }
  const contentType = contentVerdict.verdict === "group" ? "group_mentorship"
    : contentVerdict.verdict === "1on1" ? "1on1"
    : contentVerdict.verdict === "monologue" ? "youtube_teaching"
    : null;
  const mismatch = contentType !== null && contentType !== calendarGuess;
  return {
    chosen: contentType ?? calendarGuess,
    mismatch,
    calendarGuess,
    contentVerdict,
  };
}
