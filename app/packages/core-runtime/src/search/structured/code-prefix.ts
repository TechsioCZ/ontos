/*
 * Code prefix lookup: a code probe also finds the codes it starts, as they are typed (`KVX20` finds
 * `KVX2025-0001`, `859400` a GTIN starting with it). Exact code lookup is unchanged: it compares the
 * owner's value exactly. The prefix compares the ASCII-case-folded value in code point order, over
 * one btree expression index (`core_search_structured_codes_prefix_idx`), with one bounded range
 * per probe. Folding is ASCII only, written the same way in SQL (`translate`) and here, so the
 * stored index and the in-memory evaluator agree whatever the database collation.
 */

/** The SQL `translate` arguments of the fold, as quoted literals; the prefix index uses the same text. */
export const STRUCTURED_CODE_FOLD_FROM = "'ABCDEFGHIJKLMNOPQRSTUVWXYZ'";
export const STRUCTURED_CODE_FOLD_TO = "'abcdefghijklmnopqrstuvwxyz'";

/** A probe shorter than this many code points finds codes only exactly. */
export const STRUCTURED_CODE_PREFIX_MIN_CODE_POINTS = 2;

/**
 * The SQL fold of a code value column, exactly the expression of the prefix index: the expression
 * must match it character for character for PostgreSQL to use the index, so the literals are inline.
 */
export const STRUCTURED_CODE_FOLD_SQL = (column: string): string =>
  `(translate(${column}, ${STRUCTURED_CODE_FOLD_FROM}, ${STRUCTURED_CODE_FOLD_TO}) collate "C")`;

/** The fold `STRUCTURED_CODE_FOLD_SQL` computes: ASCII letters lowercased, everything else kept. */
export const foldStructuredCode = (value: string): string =>
  value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());

/** The folded codes a range holds: `from` inclusive to `to` exclusive in code point order; no `to` = unbounded. */
export interface StructuredCodePrefixRange {
  readonly from: string;
  readonly to?: string;
}

const MAX_CODE_POINT = 0x10_ff_ff;
const SURROGATES_FIRST = 0xd8_00;
const SURROGATES_LAST = 0xdf_ff;

/** The least text after every text that starts with `prefix`, in code point order; undefined = none. */
const successor = (prefix: readonly number[]): string | undefined => {
  const points = [...prefix];
  while (points.length > 0) {
    const last = points.pop() ?? MAX_CODE_POINT;
    if (last < MAX_CODE_POINT) {
      const next = last + 1 === SURROGATES_FIRST ? SURROGATES_LAST + 1 : last + 1;
      return String.fromCodePoint(...points, next);
    }
  }
  return undefined;
};

const codePoints = (text: string): readonly number[] =>
  Array.from(text.matchAll(/./gsu), ([point]) => point.codePointAt(0) ?? 0);

/** The prefix ranges of the probes long enough to be a prefix, one per distinct folded probe. */
export const structuredCodePrefixRanges = (probes: readonly string[]): readonly StructuredCodePrefixRange[] =>
  [...new Set(probes.map(foldStructuredCode))].flatMap((from): readonly StructuredCodePrefixRange[] => {
    const points = codePoints(from);
    if (points.length < STRUCTURED_CODE_PREFIX_MIN_CODE_POINTS) {
      return [];
    }
    const to = successor(points);
    return [to === undefined ? { from } : { from, to }];
  });

/** Whether a code value starts with one of the prefixes: the in-memory form of the range probe. */
export const structuredCodeHasPrefix = (prefixes: readonly StructuredCodePrefixRange[], value: string): boolean => {
  const folded = foldStructuredCode(value);
  return prefixes.some(({ from }) => folded.startsWith(from));
};
