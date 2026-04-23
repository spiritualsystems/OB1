// Defensive JSON parser for LLM outputs.
//
// Even with response_format: { type: "json_object" } set, some OpenRouter
// routes return markdown-fenced JSON like "```json\n{...}\n```". Also handles
// leading commentary like "Here's the JSON:\n{...}". Never throws on the
// happy path; falls back to JSON.parse and lets that throw.

export function safeParseJson(raw) {
  if (typeof raw !== "string") throw new TypeError("safeParseJson expects a string");
  let text = raw.trim();

  // Strip ```json / ``` fences.
  const fenced = text.match(/^```(?:json|JSON)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fenced) text = fenced[1].trim();

  // If the response has leading chatter then a { or [ appears, snip to the
  // first brace. Balance by finding the matching closing brace from the end.
  const firstObj = text.indexOf("{");
  const firstArr = text.indexOf("[");
  const firstBrace =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
  if (firstBrace > 0) text = text.slice(firstBrace);

  const lastObj = text.lastIndexOf("}");
  const lastArr = text.lastIndexOf("]");
  const lastBrace = Math.max(lastObj, lastArr);
  if (lastBrace !== -1 && lastBrace < text.length - 1) text = text.slice(0, lastBrace + 1);

  return JSON.parse(text);
}
