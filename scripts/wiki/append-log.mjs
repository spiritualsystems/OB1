#!/usr/bin/env node
// Append a single operation line to data/wiki/log.md.
//
// Usage:
//   appendLog({ op: "compile", cadence: "daily", created: 12, updated: 30, stale: 0 })
//
// Invoked programmatically by scripts/wiki/compile.mjs at the end of every
// wiki compile pass so the log stays in sync with every change (gist rule).

import { readFile, writeFile, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LOG_PATH = join(REPO_ROOT, "data/wiki/log.md");

/**
 * Append an entry to log.md. `op` is one of:
 *   ingest | query | lint | export | compile | bootstrap
 *
 * Additional fields are formatted as `| key: value` pairs trailing the date.
 */
export async function appendLog(entry) {
  const date = entry.date || new Date().toISOString().slice(0, 10);
  const op = entry.op || "event";
  const fields = Object.entries(entry)
    .filter(([k]) => !["date", "op"].includes(k))
    .map(([k, v]) => {
      const rendered = typeof v === "string" ? v : JSON.stringify(v);
      return `${k}: ${rendered}`;
    })
    .join(" | ");
  const line = `## [${date}] ${op}${fields ? " | " + fields : ""}\n`;

  let existing = "";
  try {
    await access(LOG_PATH, FS.F_OK);
    existing = await readFile(LOG_PATH, "utf8");
  } catch {
    existing =
      "# Wiki log\n\nChronological, append-only record of ingest, query, lint, compile, and export operations against the Brand Wiki. Never reorder or edit old entries.\n\n";
  }
  const trailing = existing.endsWith("\n") ? "" : "\n";
  await writeFile(LOG_PATH, existing + trailing + line, "utf8");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // CLI shim: parse key=value pairs from argv into an entry.
  const entry = {};
  for (const arg of process.argv.slice(2)) {
    const m = arg.match(/^--?([\w-]+)=(.*)$/);
    if (!m) continue;
    entry[m[1]] = m[2];
  }
  appendLog(entry).then(() => console.log("appended log entry:", entry));
}
