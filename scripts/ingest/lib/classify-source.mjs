// Content-based source-type classifier.
//
// Per the Brand Wiki gist: "Don't rely on the filename or any auto-generated
// title to determine what a source is. Read the first few minutes of content
// and classify it yourself."
//
// Flow:
//   1. Run speaker-heuristics to get a structural verdict (group / 1on1 /
//      monologue) from utterance counting — cheap and deterministic.
//   2. If structural is conclusive AND matches the calendar metadata, return.
//   3. Otherwise call an LLM to classify from a content sample, producing
//      one of: transmission | group_mentorship | 1on1 | consultation |
//      team_meeting | youtube_teaching | youtube_interview | discord_thread.

import { classifyBySpeakers } from "./speaker-heuristics.mjs";
import { SOURCE_TYPES } from "./metadata-schema.mjs";
import { llmConfig } from "./supabase-client.mjs";
import { safeParseJson } from "./json-fix.mjs";

const SYSTEM_PROMPT = `You classify recorded-session transcripts for a spiritual mentorship and teaching practice called "I AM Mentorship" (teacher: Ra).

Respond with JSON only: {"source_type": "<one of: transmission, group_mentorship, 1on1, consultation, team_meeting, youtube_teaching, youtube_interview, discord_thread>", "reason": "<one short sentence>"}

Definitions:
- transmission: Ra teaches a live community of seekers (typically weekly, many attendees, some Q&A). Usually labeled "Transmission" or "Satsang" in the title. Ra does most of the talking; multiple seekers may briefly share.
- group_mentorship: paid weekly group sessions with returning students. 3-15 seekers share and ask questions; Ra teaches and responds individually. The title often (mis)labels these as "Personal Mentorship with Ra" on the calendar — content, not title, decides.
- 1on1: true one-on-one mentorship or coaching. Exactly two speakers (Ra + one seeker).
- consultation: intro / discovery call. Usually shorter, two speakers, seeker is exploring whether to work with Ra.
- team_meeting: internal operations between Ra and team members (Seva, ops, content production). Not a teaching session.
- youtube_teaching: public teaching content for a YouTube audience. Often monologue-style or lightly interactive.
- youtube_interview: podcast or interview format where Ra is interviewed by someone else, or interviews a guest.
- discord_thread: community messaging thread summarized as a single unit.

Rules:
- TITLE IS A STRONG SIGNAL. If the title explicitly contains "Transmission", "Satsang", or both, classify as transmission — even when multiple seekers share at the opening or during Q&A. A transmission may include satsang (question-and-answer time); that does NOT make it group_mentorship.
- group_mentorship is specifically the weekly paid container for returning students who share personal coaching updates. The cues are: (a) seekers discussing their own growth arcs session-over-session, (b) Ra addressing each by name with context about prior work together, (c) no prepared teaching arc for a broad audience, (d) title often mis-labeled as "Personal Mentorship with Ra" on the calendar.
- If the title contains neither "Transmission" nor "Satsang" but the calendar says "Personal Mentorship" with 4+ unique speakers, it's group_mentorship, NOT 1on1.
- If there's only one speaker throughout and it's prepared teaching content with production cues, it's youtube_teaching.
- If unsure between two options, pick the more specific one and note it in reason.`;

function buildUserPrompt({ transcriptSample, title, calendarGuess, speakerVerdict }) {
  return [
    title ? `Title (may be misleading): "${title}"` : null,
    calendarGuess ? `Calendar hint: ${calendarGuess}` : null,
    speakerVerdict
      ? `Speaker analysis: ${speakerVerdict.speakerCount} unique speakers detected; verdict=${speakerVerdict.verdict}; dominant=${speakerVerdict.dominant ?? "n/a"}.`
      : null,
    "---",
    "Transcript (first ~4000 chars):",
    transcriptSample,
  ]
    .filter(Boolean)
    .join("\n");
}

function sampleTranscript(text, maxChars = 4000) {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + "\n[...truncated...]";
}

async function llmClassify({ transcriptSample, title, calendarGuess, speakerVerdict, timeoutMs = 30_000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${llmConfig.baseUrl}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${llmConfig.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: llmConfig.classifierModel,
        temperature: 0,
        // Classifier returns a tiny JSON object ({"source_type": "...", "reason": "..."}).
        // Explicit max_tokens so OpenRouter's pre-flight balance check doesn't reserve
        // the model's full context window (causes 402 on low-balance accounts).
        max_tokens: 500,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: buildUserPrompt({ transcriptSample, title, calendarGuess, speakerVerdict }),
          },
        ],
      }),
    });
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(`Classifier LLM call failed: ${res.status} ${msg.slice(0, 200)}`);
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("Classifier returned no content");
    const parsed = safeParseJson(content);
    if (!SOURCE_TYPES.includes(parsed.source_type)) {
      throw new Error(`Classifier returned invalid source_type: ${parsed.source_type}`);
    }
    return { sourceType: parsed.source_type, reason: parsed.reason || null, raw: parsed };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Classify a source by its content, reconciling with calendar metadata and
 * speaker structure. Returns a single decision plus all the inputs that
 * produced it so mismatches can be logged.
 *
 * Params:
 *   transcript      — full transcript text
 *   title           — original title (from calendar, video metadata, etc.)
 *   calendarGuess   — source_type guessed from calendar/filename (optional)
 *   forceLLM        — skip structural shortcut even if unambiguous
 */
export async function classifySource({
  transcript,
  title = null,
  calendarGuess = null,
  forceLLM = false,
}) {
  const speakerVerdict = classifyBySpeakers(transcript);

  // Deterministic shortcut: if structural signal is strong AND matches a
  // plausible calendar guess, skip the LLM. Saves time on bulk runs.
  if (!forceLLM) {
    if (speakerVerdict.verdict === "group" && calendarGuess === "group_mentorship") {
      return { sourceType: "group_mentorship", reason: "speaker structure confirms group", method: "structural", speakerVerdict, calendarGuess, mismatch: false };
    }
    if (speakerVerdict.verdict === "1on1" && calendarGuess === "1on1") {
      return { sourceType: "1on1", reason: "two speakers confirm 1on1", method: "structural", speakerVerdict, calendarGuess, mismatch: false };
    }
    if (speakerVerdict.verdict === "monologue" && calendarGuess === "youtube_teaching") {
      return { sourceType: "youtube_teaching", reason: "single-speaker monologue", method: "structural", speakerVerdict, calendarGuess, mismatch: false };
    }
  }

  // LLM path handles transmissions, consultations, team meetings, mismatches,
  // and the notorious "Personal Mentorship with Ra"-labeled group sessions.
  const sample = sampleTranscript(transcript);
  const llm = await llmClassify({
    transcriptSample: sample,
    title,
    calendarGuess,
    speakerVerdict,
  });

  // Safety net: if the LLM says 1on1 but we detected >=3 speakers, override.
  let finalType = llm.sourceType;
  let reason = llm.reason;
  if (finalType === "1on1" && speakerVerdict.speakerCount >= 3) {
    finalType = "group_mentorship";
    reason = `LLM said 1on1 but ${speakerVerdict.speakerCount} unique speakers detected — structural override (per "Personal Mentorship with Ra" quirk)`;
  }

  const mismatch = Boolean(calendarGuess && finalType !== calendarGuess);
  return {
    sourceType: finalType,
    reason,
    method: "llm",
    speakerVerdict,
    calendarGuess,
    llmRaw: llm.raw,
    mismatch,
  };
}
