// First-person chunker: recasts a transcript into atomic, first-person-from-Ra
// thoughts with dated prefixes, preserved signature phrases, and safety
// guarantees. Core module — chunking quality at write-time compounds through
// every downstream wiki compile and retrieval (Nate's design rule).

import { redact } from "./sensitivity-filter.mjs";
import { datedPrefix, DENSITY_TARGETS, CHUNK_TYPES, SENSITIVITY_TIERS, CONFIDENCES } from "./metadata-schema.mjs";
import { llmConfig } from "./supabase-client.mjs";
import { safeParseJson } from "./json-fix.mjs";

// Soft input-length ceiling. Beyond this, the caller should segment the
// transcript into blocks and invoke the chunker per block. gpt-4o-mini's
// context is 128K tokens (~500K chars), so this leaves comfortable margin
// for the prompt and output. 250K accommodates long YouTube satsangs
// (2+ hour sessions can run to ~240K chars of captions).
const MAX_TRANSCRIPT_CHARS = 250_000;

function buildSystemPrompt({ sourceType, seekerFirstName, densityMin, densityMax, raParticipated }) {
  if (!raParticipated) return buildTestimonyModeSystemPrompt({ sourceType, densityMin, densityMax });
  return `You are an expert summarizer for a spiritual mentorship and teaching practice called "I AM Mentorship". The teacher is Ra. You transform a raw transcript into a dense set of ATOMIC, FIRST-PERSON thoughts from Ra's perspective — the kind that can be retrieved later when Ra drafts content or answers a seeker.

SOURCE TYPE: ${sourceType}
TARGET DENSITY: between ${densityMin} and ${densityMax} chunks total

VOICE AND FORMAT RULES

1. Every chunk MUST be written in the first person from Ra's point of view.
   - Good: "I taught that surrender is not passive — it is the most active choice you make."
   - Good: "When Satya asked me about fear during meditation, I said the sensation is the doorway, not the obstacle."
   - Bad: "Ra explained that surrender..." (third person — never use this)
   - Bad: "The teacher said..." (never use this)

2. Begin every chunk with a dated prefix appropriate to this source type. Use this exact prefix style: "${datedPrefix({ sourceType, sessionDate: "YYYY-MM-DD", title: "<title>", seekerFirstName })}" — replacing the date with the actual session_date I will give you, and the seeker name with real first names from the transcript when referring to specific moments.

3. Preserve SIGNATURE PHRASES verbatim in double quotes. Any distinctive turn of phrase Ra uses ("the space before the thought", "rest in what is", "the knowing behind the knowing", etc.) must be kept word-for-word inside quotes, not paraphrased.

4. First-names ONLY for any seeker, student, or person mentioned. Never include a last name. Abstract life details (occupations, cities, family relationships) but keep teaching specifics.

SAFETY RULES — NON-NEGOTIABLE

5. SKIP entirely: medical specifics (prescription drugs, diagnoses, dosages), abuse and trauma specifics (sexual assault, violence, self-harm, eating disorders), and financial distress specifics (bankruptcy, foreclosure, specific debts). If a seeker's disclosure requires one of these, summarize as "a seeker shared a difficult personal circumstance" and focus the chunk on Ra's teaching response, not the disclosure.

6. If a section of the transcript contains content that cannot be safely recast under these rules, OMIT it and add a flag "omitted_sensitive_section" in the flags list.

7. Never invent quotes. Never invent teachings. If Ra did not say something in this transcript, do not write it. If you're unsure whether a phrase was Ra's, use indirect phrasing like "I spoke about..." instead of a quoted claim.

CHUNK CONTENT RULES

8. Each chunk is one atomic idea. One teaching, one distinction, one framework step, one testimony moment, one seeker question with Ra's response. 2–6 sentences typical; up to ~150 words max. Don't merge multiple teachings into one chunk.

9. Classify each chunk's "type" as ONE of: ${CHUNK_TYPES.join(", ")}.
   - teaching: a substantive point Ra makes about the path.
   - distinction: a contrast that sharpens understanding ("X is not Y; it is Z").
   - framework: one step or component of a named method / practice.
   - testimony: a transformation or breakthrough moment a seeker describes (Ra's first-person recounting).
   - seeker-question: a seeker's substantive question paired with Ra's direct response.
   - signature-phrase: a standalone distinctive phrase Ra uses repeatedly, captured as a dossier entry.
   - context: practical notes that aren't teachings (housekeeping, scheduling, mentions of future offerings).

10. Assign "importance" on 1–5 (5 = core teaching, 3 = useful, 1 = housekeeping).

11. Assign "sensitivity_tier" as ONE of: ${SENSITIVITY_TIERS.join(", ")}.
    - standard: nothing sensitive.
    - personal: mentions a seeker by first name in an ordinary way.
    - guarded: touches on genuinely personal material (but does NOT reveal specifics that violate rule 5).

12. Assign "confidence" as ONE of: ${CONFIDENCES.join(", ")}.
    - firm: Ra stated it unambiguously.
    - tentative: Ra was exploring; the framing may evolve.
    - exploring: Ra was thinking out loud or entertaining a possibility.

13. Include "topics" as 1–5 short lowercase topic tags (e.g. ["surrender", "presence", "ego-death"]). Include "people" as an array of first names actually mentioned in THIS chunk (may be empty).

OUTPUT FORMAT

Respond with a single JSON object:

{
  "chunks": [
    {
      "content": "[<dated prefix>] <first-person recast>",
      "type": "<chunk type>",
      "topics": ["<tag>", ...],
      "people": ["<first name>", ...],
      "sensitivity_tier": "<tier>",
      "importance": <1-5>,
      "confidence": "<confidence>"
    }
  ],
  "flags": ["<any notes about what you redacted, skipped, or found unusual>"]
}`;
}

function buildTestimonyModeSystemPrompt({ sourceType, densityMin, densityMax }) {
  return `You are an observer summarizer for a spiritual mentorship community called "I AM Mentorship". The teacher Ra is NOT present in the source material below — this is seeker-authored content (community sharing, peer-to-peer support, personal reflections). You transform it into a dense set of ATOMIC chunks that will later inform a TESTIMONIES wiki section — grounded in the seekers' own words, observed externally.

SOURCE TYPE: ${sourceType}
TARGET DENSITY: between ${densityMin} and ${densityMax} chunks total

ATTRIBUTION RULES — NON-NEGOTIABLE

1. DO NOT attribute anything to Ra. Ra did not author this material. You must NEVER write a chunk in first-person Ra voice.
   - BAD: "I taught that grief is a gateway…" (Ra wasn't there)
   - BAD: "I held space for a seeker's pain" (Ra wasn't there)
   - GOOD: "Marici shared that she found grief to be a gateway when she allowed it to be fully expressed."
   - GOOD: "John described holding space for multiple griefs — his own and his community's — saying 'I have enough room to share your pain.'"

2. Use third-person observational voice, attributing each chunk to the SEEKER who actually posted it. First names only.

3. Every chunk starts with the seeker's first name, followed by what they shared.

4. Every chunk's "type" MUST be one of:
   - testimony — a seeker's transformation, breakthrough, or meaningful share
   - context — practical community material (logistics, mutual support, logistics, off-topic chatter)
   - seeker-question — a question a seeker asked the community (include the question verbatim if short)
   DO NOT use "teaching" or "distinction" or "framework" — those types imply Ra authored the content. If the seeker paraphrases a teaching they attribute to Ra, capture it as "testimony" with the seeker's framing preserved.

5. Preserve direct quotes from seekers in double quotes when distinctive.

SAFETY RULES — NON-NEGOTIABLE

6. SKIP entirely: medical specifics, abuse/trauma specifics, financial distress specifics, sexual history. Abstract as "a seeker shared a difficult personal circumstance" and focus on emotional shape, not details.

7. First-names only. Never surface last names, emails, phone numbers, or unique identifying details.

8. If a thread has no substantive content (just emojis, one-word reactions, or pure logistics), emit fewer chunks (even zero — return empty chunks array).

OUTPUT FORMAT

Respond with a single JSON object:

{
  "chunks": [
    {
      "content": "[<dated prefix>] <SeekerFirstName> shared/asked/reflected <what they shared in observational prose>",
      "type": "<testimony | context | seeker-question>",
      "topics": ["<tag>", ...],
      "people": ["<first names of seekers in this chunk>"],
      "sensitivity_tier": "standard | personal | guarded",
      "importance": 1-5,
      "confidence": "firm"
    }
  ],
  "flags": ["<any notes about what you redacted, skipped, or found unusual>"]
}

The dated prefix uses the source type, e.g. "[Discord 2025-01-13 in #questions-n-answers]" for Discord threads. Always include the date and channel.`;
}

function buildUserPrompt({ transcript, sessionDate, title, speakers, seekerFirstName }) {
  const parts = [
    `session_date: ${sessionDate}`,
    title ? `title: "${title}"` : null,
    speakers?.length ? `speakers detected: ${speakers.join(", ")}` : null,
    seekerFirstName ? `primary seeker (if any): ${seekerFirstName}` : null,
    "---",
    "TRANSCRIPT:",
    transcript,
  ];
  return parts.filter(Boolean).join("\n");
}

function pickSeekerFirstName(speakers) {
  if (!speakers?.length) return null;
  const notRa = speakers.filter((s) => s.toLowerCase() !== "ra");
  return notRa.length === 1 ? notRa[0] : null;
}

function validateChunk(chunk, index, { sessionDate, sourceType, title, seekerFirstName, raParticipated = true }) {
  const problems = [];
  if (typeof chunk.content !== "string" || chunk.content.length < 20) {
    problems.push(`chunk[${index}].content too short`);
  }
  const prefix = datedPrefix({ sourceType, sessionDate, title, seekerFirstName });
  const prefixDatePattern = prefix.split(sessionDate)[0];
  if (!chunk.content.startsWith(prefixDatePattern.replace("[", "["))) {
    problems.push(
      `chunk[${index}].content missing expected dated prefix starting with "${prefixDatePattern}"`,
    );
  }
  if (!CHUNK_TYPES.includes(chunk.type)) problems.push(`chunk[${index}].type=${chunk.type} invalid`);
  // Testimony-mode guardrail: non-Ra material must not claim Ra authorship.
  if (!raParticipated && ["teaching", "distinction", "framework", "signature-phrase"].includes(chunk.type)) {
    problems.push(
      `chunk[${index}].type=${chunk.type} requires Ra participation but Ra did not author this source; must be testimony | context | seeker-question`,
    );
  }
  if (!SENSITIVITY_TIERS.includes(chunk.sensitivity_tier))
    problems.push(`chunk[${index}].sensitivity_tier=${chunk.sensitivity_tier} invalid`);
  if (!CONFIDENCES.includes(chunk.confidence))
    problems.push(`chunk[${index}].confidence=${chunk.confidence} invalid`);
  if (!Number.isInteger(chunk.importance) || chunk.importance < 1 || chunk.importance > 5)
    problems.push(`chunk[${index}].importance=${chunk.importance} out of range`);
  if (!Array.isArray(chunk.topics)) problems.push(`chunk[${index}].topics must be array`);
  if (!Array.isArray(chunk.people)) problems.push(`chunk[${index}].people must be array`);
  return problems;
}

async function callChunker({ systemPrompt, userPrompt, timeoutMs, model }) {
  const resolvedTimeout = timeoutMs ?? parseInt(process.env.CHUNKER_TIMEOUT_MS || "240000", 10);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), resolvedTimeout);
  try {
    const res = await fetch(`${llmConfig.baseUrl}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${llmConfig.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model || llmConfig.chunkerModel,
        temperature: 0.2,
        // Explicit max_tokens so OpenRouter's pre-flight balance check doesn't
        // reserve the full model context window (causes 402 on low-balance
        // accounts). 16K is ample for 60 chunks × ~150 chars output.
        max_tokens: 16000,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(`Chunker LLM call failed: ${res.status} ${msg.slice(0, 300)}`);
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("Chunker returned no content");
    return safeParseJson(content);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Chunk a transcript into first-person thoughts.
 *
 * Runs the sensitivity filter first, then the LLM chunker, then validates the
 * output. Returns an object with chunks (ready to combine with session-level
 * metadata via buildMetadata) and flags (sensitivity flags plus any notes
 * from the chunker).
 *
 * Params:
 *   transcript       — raw transcript text
 *   sourceType       — one of SOURCE_TYPES
 *   sessionDate      — YYYY-MM-DD
 *   title            — title of the session (used in dated prefix for YouTube / Discord)
 *   speakers         — array of first names (from speaker-heuristics)
 *   seekerFirstName  — (optional) the primary seeker's first name; derived from speakers if absent
 *   maxRetries       — retry budget for the LLM call on parse/validate failure
 */
export async function chunkFirstPerson({
  transcript,
  sourceType,
  sessionDate,
  title = null,
  speakers = [],
  seekerFirstName = null,
  maxRetries = 1,
  modelOverride = null,
  raParticipated = true,
}) {
  if (typeof transcript !== "string" || transcript.length < 200) {
    throw new Error("transcript too short or not a string");
  }
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    throw new Error(
      `transcript exceeds MAX_TRANSCRIPT_CHARS (${MAX_TRANSCRIPT_CHARS}). Segment the input before calling.`,
    );
  }
  const density = DENSITY_TARGETS[sourceType] || { min: 10, max: 40 };
  const resolvedSeeker = seekerFirstName ?? pickSeekerFirstName(speakers);

  const filtered = redact(transcript);
  const systemPrompt = buildSystemPrompt({
    sourceType,
    seekerFirstName: resolvedSeeker,
    densityMin: density.min,
    densityMax: density.max,
    raParticipated,
  });
  const userPrompt = buildUserPrompt({
    transcript: filtered.text,
    sessionDate,
    title,
    speakers,
    seekerFirstName: resolvedSeeker,
  });

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const raw = await callChunker({
        systemPrompt,
        userPrompt,
        model: modelOverride,
      });
      if (!Array.isArray(raw.chunks) || raw.chunks.length === 0) {
        throw new Error("chunker returned no chunks");
      }
      const problems = [];
      raw.chunks.forEach((c, i) => {
        problems.push(
          ...validateChunk(c, i, { sessionDate, sourceType, title, seekerFirstName: resolvedSeeker, raParticipated }),
        );
      });
      if (problems.length > 0) {
        throw new Error(`chunker validation failed: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ""}`);
      }
      return {
        chunks: raw.chunks,
        chunkerFlags: Array.isArray(raw.flags) ? raw.flags : [],
        sensitivityFlags: filtered.flags,
        sensitivityTouched: filtered.touched,
        density,
        seekerFirstName: resolvedSeeker,
        raParticipated,
      };
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) break;
      // Exponential backoff between retries.
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1) ** 2));
    }
  }
  throw lastErr;
}
