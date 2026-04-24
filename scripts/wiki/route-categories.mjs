#!/usr/bin/env node
// Route categories — takes entity-wiki + topic-wiki output from a staging
// directory and moves each page into the Brand Wiki folder that matches its
// entity_type (or topic name), rewriting frontmatter to conform to the schema
// declared in data/wiki/CLAUDE.md.
//
// INPUT  (from compile-wiki --out-dir data/wiki/_staging/)
//   data/wiki/_staging/entities/*.md   — one file per entity
//   data/wiki/_staging/topics/*.md     — one file per topic-synthesis
//
// OUTPUT (into Brand Wiki category folders)
//   data/wiki/{identity|seekers|teachings|frameworks|transmissions|voice|
//              testimonies|community|landscape}/*.md
//
// Deterministic mapping rules (override via data/wiki/_overrides.json —
// keyed by filename slug, values are Brand Wiki category names):
//
//   entity_type=person   AND canonical_name∈RA_NAMES → identity/
//   entity_type=person                                → seekers/
//   entity_type=topic                                 → teachings/
//   entity_type=project  (offerings/programs)        → transmissions/
//   entity_type=tool     (methods, practices)        → frameworks/
//   entity_type=organization                          → community/
//   entity_type=place                                 → landscape/
//   wiki-synthesis topics:
//     autobiography / origin / lineage               → identity/
//     voice / signature-phrases                       → voice/
//     testimonies / transformations                   → testimonies/
//     community / gatherings                          → community/
//     (anything else)                                 → teachings/

import { readFile, writeFile, mkdir, readdir, stat, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const WIKI_DIR = join(REPO_ROOT, "data/wiki");
const STAGING_ENTITIES = join(WIKI_DIR, "_staging/entities");
const STAGING_TOPICS = join(WIKI_DIR, "_staging/topics");
const OVERRIDES_FILE = join(WIKI_DIR, "_overrides.json");

const CATEGORIES = [
  "identity",
  "seekers",
  "teachings",
  "frameworks",
  "transmissions",
  "voice",
  "testimonies",
  "community",
  "landscape",
];

const RA_NAMES = new Set(
  ["ra", "ra netjer", "ra-netjer", "person-ra", "person-ra-netjer"].map((s) => s.toLowerCase()),
);

// ---------------- frontmatter helpers -------------------------------------

function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return { meta: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: raw };
  const block = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).replace(/^\s*\n/, "");
  const meta = {};
  for (const line of block.split("\n")) {
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (val.startsWith("[") && val.endsWith("]")) {
      try { val = JSON.parse(val); } catch { /* keep as string */ }
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try { val = JSON.parse(val.replace(/'/g, '"')); } catch { val = val.slice(1, -1); }
    } else if (val === "true" || val === "false") val = val === "true";
    else if (/^-?\d+$/.test(val)) val = parseInt(val, 10);
    meta[m[1]] = val;
  }
  return { meta, body };
}

function renderFrontmatter(meta) {
  const keys = [
    "title", "category", "status", "confidence",
    "sources", "related", "last_updated",
    "entity_id", "entity_type", "linked_thought_count", "derived_from",
  ];
  const lines = ["---"];
  for (const k of keys) {
    if (meta[k] === undefined) continue;
    const v = meta[k];
    let rendered;
    if (Array.isArray(v)) rendered = JSON.stringify(v);
    else if (typeof v === "string" && /[:#\-]/.test(v)) rendered = JSON.stringify(v);
    else if (typeof v === "string") rendered = `"${v.replace(/"/g, '\\"')}"`;
    else rendered = String(v);
    lines.push(`${k}: ${rendered}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

// ---------------- routing rules -------------------------------------------

function routeEntity(meta) {
  const name = String(meta.entity_name || "").toLowerCase();
  const type = String(meta.entity_type || "").toLowerCase();
  if (type === "person") {
    if (RA_NAMES.has(name)) return "identity";
    return "seekers";
  }
  if (type === "topic") return "teachings";
  if (type === "project") return "transmissions";
  if (type === "tool") return "frameworks";
  if (type === "organization") return "community";
  if (type === "place") return "landscape";
  return "teachings"; // sensible fallback for unknown types
}

function routeTopic(filename, meta) {
  const key = String(meta.scope_key || meta.topic || basename(filename, ".md")).toLowerCase();
  if (/^(autobiography|origin|lineage|story)/.test(key)) return "identity";
  if (/(voice|signature|phrase|banned)/.test(key)) return "voice";
  if (/(testimon|transformation|breakthrough)/.test(key)) return "testimonies";
  if (/(community|gathering|ritual)/.test(key)) return "community";
  if (/(landscape|competitor|adjacent|lineage)/.test(key)) return "landscape";
  return "teachings";
}

// ---------------- confidence derivation ------------------------------------

function deriveConfidence(linkedCount) {
  if (!Number.isFinite(linkedCount) || linkedCount < 3) return "low";
  if (linkedCount >= 7) return "high";
  return "medium";
}

// ---------------- override file --------------------------------------------

async function loadOverrides() {
  try {
    return JSON.parse(await readFile(OVERRIDES_FILE, "utf8"));
  } catch {
    return {};
  }
}

// ---------------- core routing -------------------------------------------

async function fileExists(p) {
  try { await access(p, FS.F_OK); return true; } catch { return false; }
}

async function routeFile({ sourcePath, defaultCategory, overrides, todayISO }) {
  const raw = await readFile(sourcePath, "utf8");
  const { meta, body } = parseFrontmatter(raw);
  const fname = basename(sourcePath);

  // Rewrite to Brand Wiki frontmatter schema.
  const outMeta = {
    title: meta.title
      ? (typeof meta.title === "string" ? meta.title.replace(/\s+Wiki$/i, "") : meta.entity_name)
      : meta.entity_name || meta.topic || basename(fname, ".md"),
    category: overrides[fname] || defaultCategory,
    status: "active",
    confidence: deriveConfidence(meta.linked_thought_count),
    sources: Array.isArray(meta.derived_from_ids)
      ? meta.derived_from_ids
      : (Array.isArray(meta.derived_from) ? meta.derived_from : []),
    related: Array.isArray(meta.related) ? meta.related : [],
    last_updated: todayISO,
    entity_id: meta.entity_id ?? null,
    entity_type: meta.entity_type ?? null,
    linked_thought_count: meta.linked_thought_count ?? null,
  };
  if (!CATEGORIES.includes(outMeta.category)) {
    throw new Error(`Routed ${fname} to invalid category: ${outMeta.category}`);
  }

  const targetDir = join(WIKI_DIR, outMeta.category);
  await mkdir(targetDir, { recursive: true });
  const outPath = join(targetDir, fname);
  await writeFile(outPath, renderFrontmatter(outMeta) + body, "utf8");
  return { category: outMeta.category, fname, outPath };
}

// ---------------- main -----------------------------------------------------

async function routeDir(dir, routerFn, overrides, todayISO) {
  let entries;
  try { entries = await readdir(dir); } catch { return []; }
  const results = [];
  for (const f of entries) {
    if (!f.endsWith(".md")) continue;
    const sourcePath = join(dir, f);
    const raw = await readFile(sourcePath, "utf8");
    const { meta } = parseFrontmatter(raw);
    const defaultCategory = routerFn(sourcePath, meta);
    try {
      const r = await routeFile({ sourcePath, defaultCategory, overrides, todayISO });
      results.push(r);
    } catch (err) {
      console.error(`route-categories: failed on ${f}: ${err.message}`);
    }
  }
  return results;
}

async function main() {
  const overrides = await loadOverrides();
  const todayISO = new Date().toISOString().slice(0, 10);
  const entResults = await routeDir(
    STAGING_ENTITIES,
    (_p, meta) => routeEntity(meta),
    overrides,
    todayISO,
  );
  const topResults = await routeDir(
    STAGING_TOPICS,
    (p, meta) => routeTopic(p, meta),
    overrides,
    todayISO,
  );
  const byCat = {};
  for (const r of [...entResults, ...topResults]) byCat[r.category] = (byCat[r.category] ?? 0) + 1;
  console.log(`route-categories: entities=${entResults.length}, topics=${topResults.length}`);
  console.log(`  distribution: ${JSON.stringify(byCat)}`);
  return { entities: entResults.length, topics: topResults.length, byCategory: byCat };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
}

export { main as routeCategories };
