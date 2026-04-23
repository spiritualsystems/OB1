// Shared Supabase client for ingest scripts.
//
// Bypasses the open-brain-mcp tool schema (which only accepts `content`) and
// writes directly through the `upsert_thought` RPC with a full metadata
// payload, then UPDATEs the embedding column — mirroring what open-brain-mcp
// does internally but letting us control metadata.
//
// Env resolution (walks up from this file until `.env.local` is found so
// scripts can be invoked from anywhere):
//
//   OPEN_BRAIN_URL         — Supabase project URL
//   OPEN_BRAIN_SERVICE_KEY — Supabase service-role key
//   LLM_API_KEY            — OpenRouter API key (used for embeddings + chunker)
//   LLM_BASE_URL           — defaults to https://openrouter.ai/api/v1
//   EMBEDDING_MODEL        — defaults to openai/text-embedding-3-small

import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

function findEnvFile() {
  const override = process.env.OPEN_BRAIN_ENV_FILE;
  if (override && existsSync(override)) return override;

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, ".env.local");
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const envPath = findEnvFile();
if (envPath) loadEnv({ path: envPath });
else loadEnv();

const SUPABASE_URL = process.env.OPEN_BRAIN_URL || process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.OPEN_BRAIN_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const LLM_API_KEY = process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY;
const LLM_BASE_URL = process.env.LLM_BASE_URL || "https://openrouter.ai/api/v1";
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || "openai/text-embedding-3-small";

if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error(
    "Missing OPEN_BRAIN_URL or OPEN_BRAIN_SERVICE_KEY. " +
      `Looked for .env.local at: ${envPath || "(none found)"}`,
  );
}
if (!LLM_API_KEY) {
  throw new Error("Missing LLM_API_KEY (OpenRouter key) — required for embeddings.");
}

export const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false },
});

export function contentFingerprint(text) {
  const normalized = String(text).trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex");
}

export async function generateEmbedding(text, { timeoutMs = 30_000 } = {}) {
  const truncated = text.length > 8000 ? text.slice(0, 8000) : text;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${LLM_BASE_URL}/embeddings`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: truncated }),
    });
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(`Embedding call failed: ${res.status} ${msg.slice(0, 200)}`);
    }
    const data = await res.json();
    return data.data[0].embedding;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Capture one chunk. Idempotent on `content_fingerprint` — duplicates return
 * `{ id, duplicate: true }` without re-embedding.
 *
 * Writes through `upsert_thought(p_content, p_payload)` then UPDATEs the
 * embedding column. Same shape as open-brain-mcp's capture_thought.
 */
export async function captureChunk({ content, metadata, dryRun = false }) {
  if (!content || content.length < 20) {
    throw new Error("content too short (< 20 chars)");
  }

  const fingerprint = contentFingerprint(content);

  if (dryRun) {
    return { id: null, duplicate: false, fingerprint, dryRun: true };
  }

  // Probe dedupe before any LLM spend.
  const existing = await supabase
    .from("thoughts")
    .select("id")
    .eq("content_fingerprint", fingerprint)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data?.id) {
    return { id: existing.data.id, duplicate: true, fingerprint };
  }

  const embedding = await generateEmbedding(content);

  const { data: upserted, error: upsertErr } = await supabase.rpc("upsert_thought", {
    p_content: content,
    p_payload: { metadata },
  });
  if (upsertErr) throw upsertErr;

  // upsert_thought is a SETOF-returning RPC; Supabase wraps scalar returns as
  // [{ upsert_thought: "<uuid>" }]. Handle scalar, {id}, and {upsert_thought}
  // shapes defensively.
  const first = Array.isArray(upserted) ? upserted[0] : upserted;
  const thoughtId =
    typeof first === "string"
      ? first
      : first?.id ?? first?.upsert_thought ?? null;
  if (!thoughtId || typeof thoughtId !== "string") {
    throw new Error(
      `upsert_thought returned unexpected shape: ${JSON.stringify(upserted)?.slice(0, 200)}`,
    );
  }

  const { error: embErr } = await supabase
    .from("thoughts")
    .update({ embedding })
    .eq("id", thoughtId);
  if (embErr) throw embErr;

  return { id: thoughtId, duplicate: false, fingerprint };
}

/**
 * Batch-capture a list of chunks with bounded concurrency. Returns per-chunk
 * results and never throws on individual failures — the caller inspects the
 * `error` field and handles logging / retries.
 */
export async function captureBatch(chunks, { concurrency = 4, dryRun = false } = {}) {
  const results = new Array(chunks.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= chunks.length) return;
      try {
        results[i] = await captureChunk({ ...chunks[i], dryRun });
      } catch (err) {
        results[i] = { error: err.message ?? String(err), fingerprint: contentFingerprint(chunks[i].content) };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return results;
}

/**
 * Backfill `entity_extraction_queue` for thoughts created before the trigger.
 * Safe to call repeatedly — ON CONFLICT DO NOTHING via the unique index on
 * (thought_id) inside the queue table.
 */
export async function enqueueForEntityExtraction({ limit = 100, onlyRecent = true } = {}) {
  const orderCol = onlyRecent ? "created_at" : "created_at";
  const sinceFilter = onlyRecent ? "" : "";
  const { data, error } = await supabase.rpc("enqueue_entity_extraction_backfill", {
    p_limit: limit,
  });
  if (error && !/does not exist/i.test(error.message)) throw error;
  if (error) {
    // Fallback: inline insert if the helper RPC isn't present.
    const { data: ids, error: e2 } = await supabase
      .from("thoughts")
      .select("id")
      .order(orderCol, { ascending: false })
      .limit(limit);
    if (e2) throw e2;
    const rows = ids.map((r) => ({ thought_id: r.id, status: "pending" }));
    const { error: insErr } = await supabase
      .from("entity_extraction_queue")
      .upsert(rows, { onConflict: "thought_id", ignoreDuplicates: true });
    if (insErr) throw insErr;
    return { enqueued: rows.length, fallback: true };
  }
  return { enqueued: data?.enqueued ?? limit, fallback: false };
}

export const llmConfig = Object.freeze({
  apiKey: LLM_API_KEY,
  baseUrl: LLM_BASE_URL,
  chunkerModel: process.env.LLM_MODEL || "openai/gpt-4o-mini",
  classifierModel: process.env.CLASSIFIER_MODEL || process.env.LLM_MODEL || "openai/gpt-4o-mini",
  embeddingModel: EMBEDDING_MODEL,
});
