import { Schema } from 'effect';

/** Search-only folding. Never use this for Catalog identifiers or displayed owner values. */
export const normalizeLexicalText = (value: string): string =>
  value
    .normalize('NFKD')
    .replaceAll(/\p{M}+/gu, '')
    .toLocaleLowerCase('und')
    .normalize('NFC');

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
    const url = start === urlStart || (word[0].toLocaleLowerCase('und') === 'www' && chunk.charAt(end) === '.');
    if (url) {
      end = chunk.length;
    } else {
      let next = words[index];
      while (next !== undefined && /^[-_@./:]$/u.test(chunk.slice(end, next.index))) {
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

/** The code points of a text, in order. */
export const lexicalCodePoints = (text: string): readonly string[] => text.match(/./gsu) ?? [];

/**
 * `boundedLexicalEditDistance` of two texts already split into code points
 * (`lexicalCodePoints`), so a caller comparing one text with many splits each text once.
 */
export const boundedCodePointEditDistance = (
  a: readonly string[],
  b: readonly string[],
  maximum: 0 | 1 | 2,
): number | undefined => {
  if (Math.abs(a.length - b.length) > maximum) {
    return undefined;
  }
  if (a.length === b.length && a.every((point, index) => point === b[index])) {
    return 0;
  }
  if (maximum === 0) {
    return undefined;
  }
  const outside = maximum + 1;
  let previousPrevious: readonly number[] = [];
  let previous: readonly number[] = Array.from({ length: b.length + 1 }, (_, index) =>
    index <= maximum ? index : outside,
  );
  for (let row = 1; row <= a.length; row += 1) {
    const current: number[] = Array.from({ length: b.length + 1 }, () => outside);
    current[0] = row <= maximum ? row : outside;
    const from = Math.max(1, row - maximum);
    const to = Math.min(b.length, row + maximum);
    for (let column = from; column <= to; column += 1) {
      let distance = Math.min(
        (previous[column] ?? outside) + 1,
        (current[column - 1] ?? outside) + 1,
        (previous[column - 1] ?? outside) + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
      if (row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1]) {
        distance = Math.min(distance, (previousPrevious[column - 2] ?? outside) + 1);
      }
      current[column] = Math.min(distance, outside);
    }
    previousPrevious = previous;
    previous = current;
  }
  const distance = previous[b.length] ?? outside;
  return distance <= maximum ? distance : undefined;
};

/**
 * Bounded optimal-string-alignment distance: insertion, deletion, substitution and adjacent
 * transposition. It compares code points and returns undefined outside the requested budget.
 */
export const boundedLexicalEditDistance = (left: string, right: string, maximum: 0 | 1 | 2): number | undefined =>
  boundedCodePointEditDistance(lexicalCodePoints(left), lexicalCodePoints(right), maximum);

const foldedTokens = (text: string): readonly string[] => tokenizeLexicalText(text).map(({ normalized }) => normalized);

/**
 * How well an owner's public text answers a typed query, both folded: 0 when the text is the query, 1 when it begins
 * with it, 2 when every query token is some token of the text. With `wordPrefix` a query token may also be a prefix of
 * the text token it answers, as the storefront's word-prefix matching allows. Undefined when the text does not answer
 * the query. Owners that serve a small public set without a Core index rank it by this.
 */
export const lexicalPrefixMatchRank = (query: string, text: string, wordPrefix: boolean): 0 | 1 | 2 | undefined => {
  const wanted = foldedTokens(query);
  const offered = foldedTokens(text);
  const answers = (token: string, candidate: string | undefined) =>
    candidate === token || (wordPrefix && candidate?.startsWith(token) === true);
  if (wanted.length === 0 || !wanted.every((token) => offered.some((candidate) => answers(token, candidate)))) {
    return undefined;
  }
  if (wanted.length === offered.length && wanted.every((token, index) => offered[index] === token)) {
    return 0;
  }
  const last = wanted.length - 1;
  return wanted.every((token, index) => (index === last ? answers(token, offered[index]) : offered[index] === token))
    ? 1
    : 2;
};
