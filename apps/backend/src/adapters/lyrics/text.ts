import { Converter } from "opencc-js/t2cn";

export const toSimplified = Converter({ from: "tw", to: "cn" });
const han = /\p{Script=Han}/u;

// Encode Han as ASCII terms so SQLite's Unicode tokenizer agrees with JavaScript
// even for characters introduced after SQLite's Unicode 6.1 token tables.
function hanCode(point: string): string {
  return point.codePointAt(0)!.toString(16);
}

export function shortHanTerm(query: string): string | null {
  if (!/^\p{Script=Han}{1,2}$/u.test(query)) return null;
  return "h" + Array.from(query, hanCode).join("z");
}

export function hanTerms(normalized: string): string {
  const terms = new Set<string>();
  for (const [run] of normalized.matchAll(/\p{Script=Han}+/gu)) {
    let previous = "";
    for (const point of run) {
      const code = hanCode(point);
      terms.add("h" + code);
      if (previous) terms.add("h" + previous + "z" + code);
      previous = code;
    }
  }
  return [...terms].join(" ");
}

// Keep the word boundaries in English; CJK lyrics often add spaces for syllables.
export function normalizeLyric(value: string): string {
  const folded = value.normalize("NFKC").toLowerCase();
  return (han.test(folded) ? toSimplified(folded) : folded)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/['’]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, "");
}

function sourceOffset(body: string, normalizedOffset: number): number {
  // NFKC, punctuation and Chinese conversion can change the offsets.
  let low = 0;
  let high = Math.min(body.length, normalizedOffset + 8);
  while (high < body.length && normalizeLyric(body.slice(0, high)).length < normalizedOffset) {
    low = high + 1;
    high = Math.min(body.length, high * 2);
  }
  while (low < high) {
    const middle = Math.floor((high + low) / 2);
    if (normalizeLyric(body.slice(0, middle)).length < normalizedOffset) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function makeSnippet(body: string, normalized: string, query: string): string {
  const offset = normalized.indexOf(query);
  const start = sourceOffset(body, offset + 1);
  const points = Array.from(body);
  const center = Array.from(body.slice(0, start)).length;
  if (points.length < 2) return "…";
  const size = Math.min(60, Math.ceil(points.length * 0.75), points.length - 1);
  const left = Math.min(points.length - size, Math.max(0, center - Math.min(12, Math.ceil(size / 4))));
  const end = left + size;
  return (left > 0 ? "…" : "") + points.slice(left, end).join("").replace(/\s+/gu, " ").trim() +
    (end < points.length ? "…" : "");
}
