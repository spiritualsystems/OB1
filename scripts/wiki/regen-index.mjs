#!/usr/bin/env node
// Regenerate data/wiki/index.md from the current state of data/wiki/*/*.md.
//
// Per the Brand Wiki schema: one line per article, grouped by category,
// containing title, one-line summary, source count, and last_updated.
// "Stale index is worse than no index" — run this in the same pass as any
// article change.

import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const WIKI_DIR = join(REPO_ROOT, "data/wiki");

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

function parseFrontmatter(raw) {
  if (!raw.startsWith("---")) return {};
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return {};
  const block = raw.slice(3, end).trim();
  const meta = {};
  for (const line of block.split("\n")) {
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (val.startsWith("[") && val.endsWith("]")) {
      try { val = JSON.parse(val); } catch { /* keep raw */ }
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try { val = JSON.parse(val.replace(/'/g, '"')); } catch { val = val.slice(1, -1); }
    } else if (/^-?\d+$/.test(val)) val = parseInt(val, 10);
    meta[m[1]] = val;
  }
  return meta;
}

function firstHeadingOrSentence(body) {
  if (!body) return "";
  // Prefer the first H1/H2 heading text, else first non-empty sentence.
  const h = body.match(/^#+\s+(.+)$/m);
  if (h) return h[1].trim().slice(0, 160);
  const firstPara = body
    .split(/\n\n/)
    .map((s) => s.trim())
    .find((s) => s && !s.startsWith("#") && !s.startsWith(">"));
  if (!firstPara) return "";
  const sentence = firstPara.split(/(?<=[.!?])\s/)[0];
  return sentence.replace(/\s+/g, " ").slice(0, 160);
}

async function main() {
  const lines = [
    "# Wiki index",
    "",
    "Content-oriented catalog of every article in the Brand Wiki. Regenerated in the same pass as any article change by `scripts/wiki/regen-index.mjs`. Grouped by category. Never edit by hand.",
    "",
  ];

  let total = 0;
  for (const cat of CATEGORIES) {
    const dir = join(WIKI_DIR, cat);
    let entries;
    try { entries = await readdir(dir); } catch { entries = []; }
    const mdFiles = entries.filter((f) => f.endsWith(".md") && f !== "README.md").sort();

    lines.push(`## ${cat}`);
    if (mdFiles.length === 0) {
      lines.push("_(none yet — awaiting first compile)_");
    } else {
      for (const f of mdFiles) {
        const full = join(dir, f);
        const raw = await readFile(full, "utf8");
        const meta = parseFrontmatter(raw);
        const body = raw.slice(raw.indexOf("\n---", 3) + 4);
        const title = meta.title || basename(f, ".md");
        const summary = firstHeadingOrSentence(body) || "_no summary_";
        const conf = meta.confidence || "unknown";
        const sources = Array.isArray(meta.sources) ? meta.sources.length : 0;
        const lastUpd = meta.last_updated || "";
        lines.push(
          `- [${title}](${cat}/${f}) — ${summary} _(${conf}, ${sources} sources, ${lastUpd})_`,
        );
        total++;
      }
    }
    lines.push("");
  }

  lines.push(`_Last regen: ${new Date().toISOString()} · ${total} total articles_`);
  lines.push("");

  await writeFile(join(WIKI_DIR, "index.md"), lines.join("\n"), "utf8");
  console.log(`regen-index: ${total} articles across ${CATEGORIES.length} categories`);
  return { total };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
}

export { main as regenIndex };
