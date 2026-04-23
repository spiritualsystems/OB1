#!/usr/bin/env node
// Smoke test — exercises the cheap (non-LLM) parts of the ingest library.
// Validates: env resolution, module imports, sensitivity filter, speaker
// heuristics, metadata builder, dated-prefix generation, dedup probe.
//
// Does NOT call the classifier or chunker (those cost tokens). Those are
// exercised in Phase 2 against a real Fathom transcript.

import { supabase, contentFingerprint } from "./lib/supabase-client.mjs";
import { redact } from "./lib/sensitivity-filter.mjs";
import { detectSpeakers, classifyBySpeakers, reconcile } from "./lib/speaker-heuristics.mjs";
import { buildMetadata, datedPrefix, DENSITY_TARGETS } from "./lib/metadata-schema.mjs";

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  } else {
    console.log("  ok:", msg);
  }
}

console.log("=== sensitivity filter ===");
{
  const input = `Anna Smith called and said she had been prescribed 20mg of Xanax for anxiety. Her phone is (415) 555-1234. Her SSN is 123-45-6789 and email anna@example.com. She shared that she is filing for bankruptcy and was sexually assaulted years ago.`;
  const { text, flags, touched } = redact(input);
  assert(touched, "redaction touched input");
  assert(flags.medical > 0, "medical specifics flagged");
  assert(flags.phone === 1, "phone redacted");
  assert(flags.ssn === 1, "ssn redacted");
  assert(flags.email === 1, "email redacted");
  assert(flags.financial_distress > 0, "financial distress flagged");
  assert(flags.abuse_trauma > 0, "abuse/trauma flagged");
  assert(!text.includes("(415) 555-1234"), "phone string removed");
  assert(!text.includes("Xanax"), "Xanax removed");
  // Last-name redaction now handled by the chunker LLM rather than regex —
  // regex version produced thousands of false positives (Ra Netjer etc.).
  assert(flags.last_names === 0, "last_names regex disabled (delegated to chunker)");
  assert(text.includes("Anna"), "first name preserved");
}

console.log("\n=== speaker heuristics ===");
{
  const transcript = `Ra (00:01:02): When you sit this morning, notice the space before the thought.
Satya (00:01:45): It felt like something cracked open.
Ra (00:02:10): Yes. Rest in what is.
Prema (00:02:55): Can I ask about fear?
Ra (00:03:05): Always.
Satya (00:03:30): I wanted to add one thing.`;

  const { speakers, counts } = detectSpeakers(transcript);
  assert(speakers.size === 3, `3 unique speakers detected, got ${speakers.size}`);
  assert(counts.get("Ra") === 3, "Ra utterance count = 3");

  const verdict = classifyBySpeakers(transcript);
  assert(verdict.verdict === "group", `group verdict (>=3 speakers), got ${verdict.verdict}`);
  assert(verdict.dominant === "Ra", "Ra is dominant speaker");

  // "Personal Mentorship with Ra" quirk: calendar says 1on1, content says group.
  const rec = reconcile({ calendarGuess: "1on1", contentVerdict: verdict });
  assert(rec.mismatch === true, "mismatch detected between calendar 1on1 and content group");
  assert(rec.chosen === "group_mentorship", `content wins, chose ${rec.chosen}`);
}

console.log("\n=== metadata builder ===");
{
  const meta = buildMetadata({
    source: "fathom",
    sourceType: "transmission",
    sessionDate: "2026-04-19",
    sessionId: "meet_abc123",
    title: "Transmission & Satsang",
    speakers: ["Ra", "Satya", "Prema"],
    rawRef: "data/raw/fathom/2026-04-19-transmission.md",
    chunkIndex: 0,
    chunkTotal: 48,
    type: "teaching",
    topics: ["surrender", "presence"],
    people: ["Satya"],
  });
  assert(meta.source === "fathom", "source set");
  assert(meta.source_type === "transmission", "source_type set");
  assert(meta.enriched === false, "enriched defaults false");
  assert(meta.sensitivity_tier === "standard", "default sensitivity");
  assert(meta.importance === 3, "default importance");

  // Prefix rendering:
  const p = datedPrefix({ sourceType: "group_mentorship", sessionDate: "2026-04-16", seekerFirstName: "Satya" });
  assert(p === "[Group mentorship 2026-04-16 with Satya]", `prefix = ${p}`);
  const q = datedPrefix({ sourceType: "youtube_teaching", sessionDate: "2025-11-02", title: "On Surrender" });
  assert(q === "[YouTube 2025-11-02 — On Surrender]", `youtube prefix = ${q}`);
}

console.log("\n=== density targets ===");
{
  assert(DENSITY_TARGETS.transmission.min === 40, "transmission min density");
  assert(DENSITY_TARGETS.group_mentorship.max === 50, "group mentorship max density");
  assert(DENSITY_TARGETS.discord_thread.max === 15, "discord thread max density");
}

console.log("\n=== fingerprint (determinism + normalization) ===");
{
  const a = contentFingerprint("Hello   World");
  const b = contentFingerprint("hello world");
  const c = contentFingerprint(" HELLO   WORLD\n");
  assert(a === b, "whitespace normalized to single space");
  assert(b === c, "case + leading/trailing whitespace normalized");
  assert(a.length === 64, "SHA-256 hex is 64 chars");
}

console.log("\n=== supabase client (live connection probe) ===");
{
  const { data, error } = await supabase.from("thoughts").select("id", { count: "exact", head: true });
  if (error) {
    console.error("  FAIL: thoughts count probe:", error.message);
    process.exit(1);
  }
  console.log("  ok: connected to thoughts table");

  // Dedupe probe with a deterministic fingerprint (no write).
  const probe = contentFingerprint("smoke test dedupe probe — this string should not match any real thought");
  const { data: row } = await supabase
    .from("thoughts")
    .select("id")
    .eq("content_fingerprint", probe)
    .maybeSingle();
  assert(row === null, "dedupe probe returns null for synthetic fingerprint");

  // Entity tables exist (verifies Phase 0b migrations applied).
  const { error: entErr } = await supabase.from("entities").select("id", { head: true, count: "exact" });
  assert(!entErr, `entities table accessible: ${entErr?.message || "ok"}`);
  const { error: tedgeErr } = await supabase.from("thought_edges").select("id", { head: true, count: "exact" });
  assert(!tedgeErr, `thought_edges table accessible: ${tedgeErr?.message || "ok"}`);
  const { error: qErr } = await supabase
    .from("entity_extraction_queue")
    .select("thought_id", { head: true, count: "exact" });
  assert(!qErr, `entity_extraction_queue accessible: ${qErr ? JSON.stringify(qErr) : "ok"}`);
}

console.log("\nALL GREEN");
