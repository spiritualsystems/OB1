// Shared contract for thought.metadata across Fathom / YouTube / Discord ingest.
// Every ingest script produces chunks whose metadata conforms to this shape.

export const SOURCES = Object.freeze(["fathom", "youtube", "discord", "derived"]);

/**
 * Strip any secondary tokens from a speaker name so only the first token is
 * kept. "Neil Young" → "Neil"; "Ra Netjer" → "Ra"; "Jiyati Verma" → "Jiyati".
 * Applied at ingest time so thought.metadata.speakers never stores last names
 * (the chunks themselves are protected by the chunker's system prompt).
 */
export function firstNameOnly(name) {
  if (typeof name !== "string") return name;
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  // Preserve compound/honorific forms like "Sai Maa" or "MaaReene" when a
  // single token; split on first whitespace otherwise.
  const first = trimmed.split(/\s+/)[0];
  return first;
}

export function firstNamesOnly(names) {
  if (!Array.isArray(names)) return [];
  const out = [];
  const seen = new Set();
  for (const n of names) {
    const f = firstNameOnly(n);
    if (f && !seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  return out;
}

export const SOURCE_TYPES = Object.freeze([
  "transmission",
  "group_mentorship",
  "1on1",
  "consultation",
  "team_meeting",
  "youtube_teaching",
  "youtube_interview",
  "discord_thread",
  "derived_synthesis",
]);

export const CHUNK_TYPES = Object.freeze([
  "teaching",
  "distinction",
  "framework",
  "testimony",
  "seeker-question",
  "signature-phrase",
  "context",
]);

export const SENSITIVITY_TIERS = Object.freeze(["standard", "personal", "guarded"]);
export const CONFIDENCES = Object.freeze(["firm", "tentative", "exploring"]);

export const DENSITY_TARGETS = Object.freeze({
  transmission: { min: 40, max: 60 },
  group_mentorship: { min: 30, max: 50 },
  "1on1": { min: 20, max: 35 },
  consultation: { min: 15, max: 30 },
  team_meeting: { min: 10, max: 25 },
  youtube_teaching: { min: 15, max: 30 },
  youtube_interview: { min: 15, max: 30 },
  discord_thread: { min: 5, max: 15 },
});

function assertEnum(name, value, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(`metadata.${name}="${value}" not in ${JSON.stringify(allowed)}`);
  }
}

/**
 * Build and validate the JSONB payload for a single chunk.
 *
 * Returns an object suitable to pass as the `metadata` field of upsert_thought's
 * payload: { content, payload: { metadata: <this> } }.
 */
export function buildMetadata({
  source,
  sourceType,
  sessionDate,
  sessionId,
  title = null,
  url = null,
  speakers = [],
  rawRef,
  chunkIndex,
  chunkTotal,
  type,
  topics = [],
  people = [],
  sensitivityTier = "standard",
  importance = 3,
  confidence = "tentative",
  extra = {},
}) {
  assertEnum("source", source, SOURCES);
  assertEnum("source_type", sourceType, SOURCE_TYPES);
  assertEnum("type", type, CHUNK_TYPES);
  assertEnum("sensitivity_tier", sensitivityTier, SENSITIVITY_TIERS);
  assertEnum("confidence", confidence, CONFIDENCES);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new Error(`metadata.session_date must be YYYY-MM-DD, got "${sessionDate}"`);
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new Error("metadata.session_id is required");
  }
  if (typeof rawRef !== "string" || rawRef.length === 0) {
    throw new Error("metadata.raw_ref is required (path into data/raw/)");
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error("metadata.chunk_index must be a non-negative integer");
  }
  if (!Number.isInteger(chunkTotal) || chunkTotal <= 0) {
    throw new Error("metadata.chunk_total must be a positive integer");
  }
  if (!Number.isInteger(importance) || importance < 1 || importance > 5) {
    throw new Error("metadata.importance must be an integer in [1, 5]");
  }

  return {
    source,
    source_type: sourceType,
    session_date: sessionDate,
    session_id: sessionId,
    title,
    url,
    speakers: [...new Set(speakers)],
    raw_ref: rawRef,
    chunk_index: chunkIndex,
    chunk_total: chunkTotal,
    type,
    topics: [...new Set(topics)],
    people: [...new Set(people)],
    sensitivity_tier: sensitivityTier,
    importance,
    confidence,
    enriched: false,
    ...extra,
  };
}

export function datedPrefix({ sourceType, sessionDate, title = null, seekerFirstName = null }) {
  switch (sourceType) {
    case "transmission":
      return `[Transmission ${sessionDate}]`;
    case "group_mentorship":
      return seekerFirstName
        ? `[Group mentorship ${sessionDate} with ${seekerFirstName}]`
        : `[Group mentorship ${sessionDate}]`;
    case "1on1":
      return seekerFirstName
        ? `[1:1 ${sessionDate} with ${seekerFirstName}]`
        : `[1:1 ${sessionDate}]`;
    case "consultation":
      return seekerFirstName
        ? `[Consultation ${sessionDate} with ${seekerFirstName}]`
        : `[Consultation ${sessionDate}]`;
    case "team_meeting":
      return `[Team meeting ${sessionDate}]`;
    case "youtube_teaching":
    case "youtube_interview":
      return title ? `[YouTube ${sessionDate} — ${title}]` : `[YouTube ${sessionDate}]`;
    case "discord_thread":
      return title ? `[Discord ${sessionDate} in ${title}]` : `[Discord thread ${sessionDate}]`;
    default:
      return `[${sourceType} ${sessionDate}]`;
  }
}
