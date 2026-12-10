/**
 * Finds the parts of a source passage that support the answer sentences citing it, so the UI
 * can highlight them. Purely presentational: it never changes what is shown, only what is marked.
 *
 * A segment (sentence, or table row) is scored by what it shares with the citing sentences:
 * figures (amounts, days, percentages) count 3, other meaningful words count 1. Only segments
 * that clearly match are marked; if nothing does, nothing is highlighted rather than guessing.
 */

const STOP = new Set(
  "about above after again also among and any are been before being below both but can could does doing down during each from further have having here how into its just more most must need not off once only other our out over own same shall should some such than that the their them then there these they this those through under until very was were what when where which while who whom why will with within without would your you yes per may might".split(
    " ",
  ),
);

const CITATION = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

function numbers(text: string): Set<string> {
  return new Set([...text.replace(/(\d),(?=\d)/g, "$1").matchAll(/\d+(?:\.\d+)?/g)].map((m) => m[0]));
}

function words(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}][\p{L}'-]{3,}/gu) ?? [])
      .map((w) => w.replace(/(ies|es|s|ing|ed)$/, ""))
      .filter((w) => w.length >= 4 && !STOP.has(w)),
  );
}

/** Splits an answer into sentences, keeping a citation written after the full stop ("… month. [1]") with its sentence. */
function sentences(answer: string): string[] {
  const out: string[] = [];
  for (const piece of answer.split(/\n+|(?<=[.!?])\s+/)) {
    const citationOnly = /^[\s\d,[\].;:]*$/.test(piece) && /\[\d/.test(piece);
    if (citationOnly && out.length > 0) out[out.length - 1] += ` ${piece}`;
    else out.push(piece);
  }
  return out;
}

/** The answer's sentences that cite source n, with citation markers removed. */
export function claimsFor(answer: string, n: number): string[] {
  return sentences(answer)
    .filter((s) => [...s.matchAll(CITATION)].some((m) => m[1].split(",").some((x) => Number(x.trim()) === n)))
    .map((s) => s.replace(CITATION, "").replace(/\*\*/g, ""));
}

function scorer(claims: string[]) {
  const claimNumbers = numbers(claims.join(" "));
  const claimWords = words(claims.join(" "));
  return (segment: string) => {
    let score = 0;
    for (const n of numbers(segment)) if (claimNumbers.has(n)) score += 3;
    for (const w of words(segment)) if (claimWords.has(w)) score += 1;
    return score;
  };
}

function pick(scores: number[]): boolean[] {
  const best = Math.max(0, ...scores);
  if (best < 3) return scores.map(() => false);
  return scores.map((s) => s >= 3 && s >= best * 0.6);
}

export interface Segment {
  text: string;
  evidence: boolean;
}

/** Splits prose into sentences (keeping all original characters) and marks the supporting ones. */
export function markText(quote: string, claims: string[]): Segment[] {
  // A full stop followed by a digit ("4.1", "1.5%") does not end a sentence.
  const parts = quote.match(/(?:[^.!?\n]|[.!?](?=\d))+(?:[.!?]+["')\]”’]*)?[^\S\n]*|\n+/g) ?? [quote];
  if (claims.length === 0) return [{ text: quote, evidence: false }];
  const score = scorer(claims);
  const flags = pick(parts.map((p) => (p.trim() ? score(p) : 0)));
  return parts.map((text, i) => ({ text, evidence: flags[i] }));
}

/** For table passages: which body rows (header excluded) support the claims. */
export function markRows(rows: string[][], claims: string[]): boolean[] {
  if (claims.length === 0) return rows.map(() => false);
  const score = scorer(claims);
  return pick(rows.map((r) => score(r.join(" "))));
}
