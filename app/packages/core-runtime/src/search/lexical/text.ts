import { Schema } from 'effect';

/** Search-only folding. Never use this for Catalog identifiers or displayed owner values. */
export const normalizeLexicalText = (value: string): string => {
  // ASCII needs neither decomposition nor recomposition. Default Unicode casing is locale independent.
  if (!/\P{ASCII}/u.test(value)) {
    return value.toLowerCase();
  }
  const folded = value.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase();
  return /\P{ASCII}/u.test(folded) ? folded.normalize('NFC') : folded;
};

const regexEscape = (codePoint: number): string =>
  codePoint > 0xff_ff
    ? `\\U${codePoint.toString(16).padStart(8, '0')}`
    : `\\u${codePoint.toString(16).padStart(4, '0')}`;

/** Unicode assigns combining marks only in the Basic and Supplementary Multilingual and the Supplementary Special planes. */
const markPlanes = [
  [0, 0x1_ff_ff],
  [0xe_00_00, 0xe_ff_ff],
] as const;

const markRanges = (): string => {
  const ranges: (readonly [number, number])[] = [];
  const mark = /^\p{M}$/u;
  for (const [first, last] of markPlanes) {
    for (let codePoint = first; codePoint <= last; codePoint += 1) {
      if (mark.test(String.fromCodePoint(codePoint))) {
        const previous = ranges.at(-1);
        if (previous?.[1] === codePoint - 1) {
          ranges[ranges.length - 1] = [previous[0], codePoint];
        } else {
          ranges.push([codePoint, codePoint]);
        }
      }
    }
  }
  const bracket = ranges.map(([from, to]) => (from === to ? [from] : [from, to]).map(regexEscape).join('-')).join('');
  return `[${bracket}]`;
};

/**
 * Every combining mark `normalizeLexicalText` removes, as one PostgreSQL regular-expression bracket, so an owner can fold
 * its stored texts in SQL as Search folds a query: NFKD, these marks removed, lowercase, NFC.
 */
export const LEXICAL_MARK_PATTERN = markRanges();

export const LexicalTokenSchema = Schema.Struct({
  end: Schema.Int,
  expandable: Schema.Boolean,
  normalized: Schema.String,
  start: Schema.Int,
  surface: Schema.String,
});
export type LexicalToken = typeof LexicalTokenSchema.Type;

/** Find a scheme once per whitespace chunk, avoiding unanchored regex backtracking. */
const schemeStart = (chunk: string): number | undefined => {
  const separator = chunk.indexOf('://');
  if (separator === -1) {
    return undefined;
  }
  let start = separator;
  while (start > 0 && /^[a-z0-9+.-]$/iu.test(chunk.charAt(start - 1))) {
    start -= 1;
  }
  return /^[a-z]$/iu.test(chunk.charAt(start)) ? start : undefined;
};

const chunkTokens = (chunk: string, offset: number): readonly LexicalToken[] => {
  const words = [...chunk.matchAll(/[\p{L}\p{N}\p{M}]+/gu)];
  const urlStart = schemeStart(chunk);
  const tokens: LexicalToken[] = [];
  let index = 0;
  let word = words[index];
  while (word !== undefined) {
    index += 1;
    const { index: start } = word;
    let end = start + word[0].length;
    const url = start === urlStart || (chunk.charAt(end) === '.' && word[0].toLowerCase() === 'www');
    if (url) {
      end = chunk.length;
    } else {
      let next = words[index];
      while (next !== undefined && next.index === end + 1 && '-_@./:'.includes(chunk.charAt(end))) {
        end = next.index + next[0].length;
        index += 1;
        next = words[index];
      }
    }
    const surface = chunk.slice(start, end);
    const normalized = normalizeLexicalText(surface);
    if (normalized.length > 0) {
      tokens.push({
        end: offset + end,
        expandable: /^[\p{L}\p{M}]+$/u.test(surface),
        normalized,
        start: offset + start,
        surface,
      });
    }
    if (url) {
      break;
    }
    word = words[index];
  }
  return tokens;
};

/** Connector-bearing code/URL-like terms remain atomic and cannot receive language expansion. */
export const tokenizeLexicalText = (text: string): readonly LexicalToken[] => {
  const tokens: LexicalToken[] = [];
  for (const chunk of text.matchAll(/\S+/gu)) {
    tokens.push(...chunkTokens(chunk[0], chunk.index));
  }
  return tokens;
};

/**
 * The words of a connector-joined token (`Mikiny/svetry` gives `Mikiny` and `svetry`), each with its own folding and
 * expandability; empty for a single word and for a URL, which stays one token. A token starts a URL exactly when its
 * surface holds a scheme separator or starts with `www.`: a connector join never produces either.
 */
export const lexicalConnectorWords = (token: LexicalToken): readonly LexicalToken[] => {
  if (token.expandable || token.surface.includes('://') || /^www\./iu.test(token.surface)) {
    return [];
  }
  const words = [...token.surface.matchAll(/[\p{L}\p{N}\p{M}]+/gu)];
  if (words.length < 2) {
    return [];
  }
  return words.flatMap((word) => {
    const normalized = normalizeLexicalText(word[0]);
    return normalized.length === 0
      ? []
      : [
          {
            end: token.start + word.index + word[0].length,
            expandable: /^[\p{L}\p{M}]+$/u.test(word[0]),
            normalized,
            start: token.start + word.index,
            surface: word[0],
          },
        ];
  });
};

/** The code points of a text, in order. */
export const lexicalCodePoints = (text: string): readonly string[] => text.match(/./gsu) ?? [];

/**
 * Whether two code point ranges are at most one optimal-string-alignment edit apart. A shared
 * prefix and suffix align for free, so only the differing middle is inspected; one edit leaves one
 * side empty with the other at most one code point long, one substituted code point per side, or
 * one swapped adjacent pair per side. Allocates nothing.
 */
const isWithinOneEdit = (
  left: readonly string[],
  leftStart: number,
  leftEnd: number,
  right: readonly string[],
  rightStart: number,
  rightEnd: number,
): boolean => {
  if (Math.abs(leftEnd - leftStart - (rightEnd - rightStart)) > 1) {
    return false;
  }
  let fromLeft = leftStart;
  let fromRight = rightStart;
  while (fromLeft < leftEnd && fromRight < rightEnd && left[fromLeft] === right[fromRight]) {
    fromLeft += 1;
    fromRight += 1;
  }
  let toLeft = leftEnd;
  let toRight = rightEnd;
  while (fromLeft < toLeft && fromRight < toRight && left[toLeft - 1] === right[toRight - 1]) {
    toLeft -= 1;
    toRight -= 1;
  }
  const leftSpan = toLeft - fromLeft;
  const rightSpan = toRight - fromRight;
  if (leftSpan === 0) {
    return rightSpan <= 1;
  }
  if (rightSpan === 0) {
    return leftSpan <= 1;
  }
  if (leftSpan === 1 && rightSpan === 1) {
    return true;
  }
  return (
    leftSpan === 2 &&
    rightSpan === 2 &&
    left[fromLeft] === right[fromRight + 1] &&
    left[fromLeft + 1] === right[fromRight]
  );
};

/**
 * Whether two nonempty code point ranges whose common prefix and suffix are trimmed are exactly
 * two optimal-string-alignment edits apart. Every alignment starts at the first mismatch with a
 * deletion, an insertion, a substitution or a transposition of the two leading symbols, so each
 * branch consumes that first edit and asks whether the rest is within one edit. The transposition
 * consumes both swapped code points on each side, so no later edit can overlap them.
 */
const isWithinTwoEdits = (
  left: readonly string[],
  leftStart: number,
  leftEnd: number,
  right: readonly string[],
  rightStart: number,
  rightEnd: number,
): boolean => {
  const leftSpan = leftEnd - leftStart;
  const rightSpan = rightEnd - rightStart;
  const lengthDelta = leftSpan - rightSpan;
  if (lengthDelta >= 0 && isWithinOneEdit(left, leftStart + 1, leftEnd, right, rightStart, rightEnd)) {
    return true;
  }
  if (lengthDelta <= 0 && isWithinOneEdit(left, leftStart, leftEnd, right, rightStart + 1, rightEnd)) {
    return true;
  }
  if (
    lengthDelta >= -1 &&
    lengthDelta <= 1 &&
    isWithinOneEdit(left, leftStart + 1, leftEnd, right, rightStart + 1, rightEnd)
  ) {
    return true;
  }
  return (
    leftSpan >= 2 &&
    rightSpan >= 2 &&
    Math.abs(lengthDelta) <= 1 &&
    left[leftStart] === right[rightStart + 1] &&
    left[leftStart + 1] === right[rightStart] &&
    isWithinOneEdit(left, leftStart + 2, leftEnd, right, rightStart + 2, rightEnd)
  );
};

/**
 * `boundedLexicalEditDistance` of two texts already split into code points
 * (`lexicalCodePoints`), so a caller comparing one text with many splits each text once.
 *
 * Bounded optimal-string-alignment distance: insertion, deletion, substitution and adjacent
 * transposition, with no distance matrix or row allocation. A shared prefix and suffix align for
 * free; the differing middle is at distance zero when empty, at distance one or two through a
 * single edit or a leading edit plus a suffix within one edit, and otherwise beyond the budget.
 */
export const boundedCodePointEditDistance = (
  a: readonly string[],
  b: readonly string[],
  maximum: 0 | 1 | 2,
): number | undefined => {
  const leftLength = a.length;
  const rightLength = b.length;
  if (Math.abs(leftLength - rightLength) > maximum) {
    return undefined;
  }
  let leftStart = 0;
  let rightStart = 0;
  while (leftStart < leftLength && rightStart < rightLength && a[leftStart] === b[rightStart]) {
    leftStart += 1;
    rightStart += 1;
  }
  let leftEnd = leftLength;
  let rightEnd = rightLength;
  while (leftStart < leftEnd && rightStart < rightEnd && a[leftEnd - 1] === b[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  const leftSpan = leftEnd - leftStart;
  const rightSpan = rightEnd - rightStart;
  if (leftSpan === 0 || rightSpan === 0) {
    const remaining = leftSpan + rightSpan;
    return remaining <= maximum ? remaining : undefined;
  }
  if (maximum === 0) {
    return undefined;
  }
  const oneEdit =
    (leftSpan === 1 && rightSpan === 1) ||
    (leftSpan === 2 && rightSpan === 2 && a[leftStart] === b[rightStart + 1] && a[leftStart + 1] === b[rightStart]);
  if (oneEdit) {
    return 1;
  }
  if (maximum === 1) {
    return undefined;
  }
  return isWithinTwoEdits(a, leftStart, leftEnd, b, rightStart, rightEnd) ? 2 : undefined;
};

/**
 * Bounded optimal-string-alignment distance: insertion, deletion, substitution and adjacent
 * transposition. It compares code points and returns undefined outside the requested budget.
 */
export const boundedLexicalEditDistance = (left: string, right: string, maximum: 0 | 1 | 2): number | undefined =>
  boundedCodePointEditDistance(lexicalCodePoints(left), lexicalCodePoints(right), maximum);
