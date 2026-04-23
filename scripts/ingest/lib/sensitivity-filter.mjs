// Pattern-based redaction for transcripts before LLM chunking.
//
// Runs BEFORE the chunker so sensitive material never leaves the local machine
// via LLM prompts. Redactions are conservative (prefer false-positive redaction
// over leakage). Flags returned so upstream scripts can log which categories
// triggered and spot patterns across batches.

const NAME_TITLES = /\b(?:Mr|Mrs|Ms|Miss|Dr|Prof|Sri|Sir|Rev|Fr)\.?\s+[A-Z][a-zA-Z]+\s+([A-Z][a-zA-Z]{2,})/g;

// Last-name pattern: detect "FirstName LastName" where we preserve FirstName
// and redact the last-name token. Conservative: only triggers when the
// preceding first-name is in a small seed whitelist or when a title precedes
// the name. The chunker's system prompt also reinforces first-names only, so
// this filter is a second line of defense.
const TWO_CAP_WORDS = /\b([A-Z][a-zA-Z'\-]{1,})\s+([A-Z][a-zA-Z'\-]{2,})\b/g;

const PHONE = /\b(?:\+?\d{1,3}[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}\b/g;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CREDIT_CARD = /\b(?:\d[ -]*?){13,16}\b/g;

// Medical specifics: prescription drugs, diagnoses, psychiatric meds. Names of
// conditions only redacted when they appear near first-person disclosure.
// Medical regex deliberately narrow: we want prescription / diagnosis cues,
// NOT common verbs like "taking" that match benign phrases ("taking a breath",
// "taking in the light"). The chunker's system prompt handles the softer cases
// (any medical context Ra summarizes) — this regex is the deterministic floor.
const MEDICAL_SPECIFICS = [
  /\b(?:prescribed|diagnosed\s+with|suffer(?:ing)?\s+from|dosage\s+of|\d+\s*mg\s+of)\s+[A-Za-z][\w-]{3,}/gi,
  /\b(?:anti-?depressants?|anti-?psychotics?|benzodiazepines?|lithium|prozac|zoloft|xanax|adderall|ritalin|SSRI)s?\b/gi,
  /\b(?:cancer|leukemia|lymphoma|tumor)\b/gi,
];

const ABUSE_TRAUMA_SPECIFICS = [
  /\b(?:sexually?\s+(?:abus(?:ed?|ing)|assault(?:ed|ing)?|molest(?:ed|ing)?)|r[a@]p(?:ed|ing)?|molest(?:ed|ing)?|child(?:hood)?\s+abuse|violent\s+(?:ex|partner|husband|wife))/gi,
  /\b(?:eating\s+disorder|anorexia|bulimia|self[-\s]?harm|suicid(?:e|al))\b/gi,
];

const FINANCIAL_DISTRESS = [
  /\b(?:filing\s+for\s+)?bankrupt(?:cy)?\b/gi,
  /\b(?:foreclos(?:ed|ure)|eviction|homeless|on\s+welfare|food\s+stamps)\b/gi,
  /\b\$\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})?\s+(?:debt|owe[ds]?|loan|mortgage)\b/gi,
];

// Seed of safe first names that often appear near surnames in transcripts.
// Used by LAST_NAME_ADJACENT heuristic.
const KNOWN_FIRST_NAMES = new Set(
  [
    // Seeded from pilot's thought_stats people: first names we've already
    // confirmed appear in Ra's corpus. Extend over time.
    "Ra", "Satya", "Neil", "Chaitanya", "Sai", "Ma", "MaaReene", "Jen", "Emre",
    "Prema", "Molly", "André", "Anna", "David", "Michael", "Sarah", "John",
    "Mary", "Lisa", "James", "Robert", "Patricia", "Linda", "Barbara",
  ].map((n) => n.toLowerCase()),
);

// Historical: an earlier version of this filter redacted every "FirstName
// LastName" pattern where FirstName was in KNOWN_FIRST_NAMES. That produced
// thousands of false positives (Ra Netjer, Sai Ma, Satya Yoga etc. all got
// clobbered). The chunker LLM's system prompt enforces first-names-only for
// seekers with full context, so we no longer pre-redact at the regex level.
// Only the explicit title+surname pattern (Mr./Dr./Sri. + Surname) remains —
// that's a strong signal we can act on deterministically.
function redactLastNames(text) {
  return { out: text, flagged: 0 };
}

function applyRegexList(text, list, label) {
  let flagged = 0;
  let out = text;
  for (const re of list) {
    out = out.replace(re, (m) => {
      flagged++;
      return `[${label.toUpperCase()}_REDACTED]`;
    });
  }
  return { out, flagged };
}

/**
 * Redact sensitive material from a transcript.
 *
 * Returns:
 *   {
 *     text:    redacted transcript
 *     flags:   { last_names: N, phone: N, email: N, ssn: N, credit_card: N,
 *                medical: N, abuse_trauma: N, financial_distress: N }
 *     touched: boolean (any redaction happened)
 *   }
 */
export function redact(input) {
  if (typeof input !== "string") throw new TypeError("redact expects a string");
  const flags = {
    last_names: 0,
    phone: 0,
    email: 0,
    ssn: 0,
    credit_card: 0,
    medical: 0,
    abuse_trauma: 0,
    financial_distress: 0,
    titles_with_surname: 0,
  };

  let text = input;
  text = text.replace(NAME_TITLES, (m, surname) => {
    flags.titles_with_surname++;
    return m.replace(surname, "███");
  });

  const lastName = redactLastNames(text);
  text = lastName.out;
  flags.last_names = lastName.flagged;

  const phone = applyRegexList(text, [PHONE], "phone");
  text = phone.out;
  flags.phone = phone.flagged;

  const email = applyRegexList(text, [EMAIL], "email");
  text = email.out;
  flags.email = email.flagged;

  const ssn = applyRegexList(text, [SSN], "ssn");
  text = ssn.out;
  flags.ssn = ssn.flagged;

  const cc = applyRegexList(text, [CREDIT_CARD], "credit_card");
  text = cc.out;
  flags.credit_card = cc.flagged;

  const medical = applyRegexList(text, MEDICAL_SPECIFICS, "medical");
  text = medical.out;
  flags.medical = medical.flagged;

  const abuse = applyRegexList(text, ABUSE_TRAUMA_SPECIFICS, "abuse_trauma");
  text = abuse.out;
  flags.abuse_trauma = abuse.flagged;

  const financial = applyRegexList(text, FINANCIAL_DISTRESS, "financial_distress");
  text = financial.out;
  flags.financial_distress = financial.flagged;

  const touched = Object.values(flags).some((v) => v > 0);
  return { text, flags, touched };
}

export const _internal = { NAME_TITLES, TWO_CAP_WORDS, KNOWN_FIRST_NAMES };
