// The normalization behind quote matching. It is part of check.yaml's version (checkVersion): change
// it, and the version and the pinned examples in test/normalize.test.ts change with it.

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WHITESPACE = /^\s+$/u;

/** Normalized text, and for each of its UTF-16 units the range of the original text it came from. */
export type Normalized = { text: string; starts: number[]; ends: number[] };

/**
 * NFKC per grapheme (so a halfwidth kana and its voiced mark, one grapheme, become one fullwidth
 * kana), with each run of whitespace (line breaks and tabs too) made into one space. Case is kept.
 * offset is where `text` begins in the original, so positions come back in the original's units.
 */
export function normalize(text: string, offset = 0): Normalized {
  let out = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let inWhitespace = false;
  for (const { segment, index } of segmenter.segment(text)) {
    const start = offset + index;
    const end = start + segment.length;
    const piece = segment.normalize("NFKC");
    if (WHITESPACE.test(piece)) {
      if (inWhitespace) {
        ends[ends.length - 1] = end;
      } else {
        out += " ";
        starts.push(start);
        ends.push(end);
        inWhitespace = true;
      }
      continue;
    }
    inWhitespace = false;
    out += piece;
    for (let unit = 0; unit < piece.length; unit += 1) {
      starts.push(start);
      ends.push(end);
    }
  }
  return { text: out, starts, ends };
}

/** The quote as it is searched for: normalized, with the spaces at either end dropped. */
export function normalizeQuote(quote: string): string {
  return normalize(quote).text.trim();
}

/**
 * The first place the quote occurs inside text[start, end), in the original text's positions. A
 * match must start and end on whole graphemes of the original: a character that NFKC turns into
 * several (㌔ into キロ) is never matched by a part of what it became.
 */
export function findQuote(
  text: string,
  quote: string,
  start: number,
  end: number,
): { start: number; end: number } | null {
  const needle = normalizeQuote(quote);
  if (needle === "") return null;
  const haystack = normalize(text.slice(start, end), start);
  const { starts, ends } = haystack;
  for (let at = haystack.text.indexOf(needle); at >= 0; at = haystack.text.indexOf(needle, at + 1)) {
    const last = at + needle.length - 1;
    const first = starts[at];
    const end = ends[last];
    if (first === undefined || end === undefined) return null;
    const startsWhole = at === 0 || starts[at - 1] !== first;
    const endsWhole = last === starts.length - 1 || starts[last + 1] !== starts[last];
    if (startsWhole && endsWhole) return { start: first, end };
  }
  return null;
}
