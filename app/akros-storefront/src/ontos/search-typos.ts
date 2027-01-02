// Typo tolerance of the search: a typed word that nothing holds is read as the nearest word the catalogue knows.
import { foldSearchText } from "@app/merchandise-storefront-contracts/search-text";

interface SearchTexts {
  readonly text: string;
  readonly variantTexts: readonly string[];
}
/** The distinct words of a catalogue, each with the number of products that name it, grouped by length. */
export type SearchVocabulary = ReadonlyMap<number, readonly (readonly [string, number])[]>;

/** Letters only: a code, a number or a dimension is never guessed. */
const LETTERS = /^\p{L}+$/u;
const WORDS = /[\p{L}\p{N}]+/gu;
const SHORTEST_TYPO = 4;
const LONG_WORD = 8;

/** How many edits a folded word may hold; 0: it is taken as typed. */
const editsAllowed = (word: string) => {
  if (word.length < SHORTEST_TYPO || !LETTERS.test(word)) {
    return 0;
  }
  return word.length < LONG_WORD ? 1 : 2;
};

export const searchVocabularyOf = (products: Iterable<SearchTexts>): SearchVocabulary => {
  const counts = new Map<string, number>();
  for (const { text, variantTexts } of products) {
    for (const word of new Set([text, ...variantTexts].join(" ").match(WORDS))) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  const byLength = new Map<number, [string, number][]>();
  for (const entry of counts) {
    const [word] = entry;
    if (word.length >= SHORTEST_TYPO - 1 && LETTERS.test(word)) {
      const same = byLength.get(word.length);
      if (same === undefined) {
        byLength.set(word.length, [entry]);
      } else {
        same.push(entry);
      }
    }
  }
  return byLength;
};

/** Letters added, left out, changed or swapped with their neighbour between two words; past `most` only „more“. */
const editsBetween = (left: string, right: string, most: number): number => {
  let beforeLast: number[] = [];
  let last = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const changed = left[row - 1] === right[column - 1] ? 0 : 1;
      let edits = Math.min(last[column] + 1, current[column - 1] + 1, last[column - 1] + changed);
      if (
        row > 1 &&
        column > 1 &&
        left[row - 1] === right[column - 2] &&
        left[row - 2] === right[column - 1]
      ) {
        edits = Math.min(edits, beforeLast[column - 2] + 1);
      }
      current.push(edits);
    }
    if (Math.min(...current) > most) {
      return most + 1;
    }
    beforeLast = last;
    last = current;
  }
  return last[right.length];
};

/** The words a folded word may stand for, best first: the fewest edits, then the most products. */
const nearestWords = (vocabulary: SearchVocabulary, typed: string): string[] => {
  const most = editsAllowed(typed);
  const near: { readonly count: number; readonly edits: number; readonly word: string }[] = [];
  for (let length = typed.length - most; length <= typed.length + most; length += 1) {
    for (const [word, count] of vocabulary.get(length) ?? []) {
      const edits = editsBetween(typed, word, most);
      if (edits <= most) {
        near.push({ count, edits, word });
      }
    }
  }
  return near
    .toSorted((left, right) => left.edits - right.edits || right.count - left.count)
    .map(({ word }) => word);
};

const MAX_TYPOS = 3;

/**
 * The words of a query without a hit, with each word nothing holds replaced by the nearest one that gives the whole
 * query a hit. `undefined`: nothing to correct, or no correction helps.
 */
export const correctedWords = <Product>(
  words: readonly string[],
  vocabulary: () => SearchVocabulary,
  /** Whether anything of the shop holds the word as it was typed. */
  isKnown: (word: string) => boolean,
  products: readonly Product[],
  isHit: (product: Product, words: readonly string[]) => boolean,
): ReadonlyMap<string, string> | undefined => {
  const unknown = [...new Set(words)].filter((word) => !isKnown(word));
  if (
    unknown.length === 0 ||
    unknown.length > MAX_TYPOS ||
    unknown.some((word) => editsAllowed(word) === 0)
  ) {
    return undefined;
  }
  const known = words.filter((word) => !unknown.includes(word));
  const hits = products.filter((product) => isHit(product, known));
  if (hits.length === 0) {
    return undefined;
  }
  const guesses = unknown.map((typed) => nearestWords(vocabulary(), typed));
  /** The guesses for the typos after `read`; one that leaves a later typo without a hit gives way to the next. */
  const guessed = (
    read: readonly string[],
    among: readonly Product[],
  ): readonly string[] | undefined => {
    if (read.length === guesses.length) {
      return read;
    }
    for (const word of guesses[read.length]) {
      const next = [...read, word];
      // Only what the words before it left is looked through.
      const left = among.filter((product) => isHit(product, [...known, ...next]));
      const found = left.length === 0 ? undefined : guessed(next, left);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  const found = guessed([], hits);
  return found && new Map(unknown.map((typed, index) => [typed, found[index]]));
};

/** A folded word with the diacritics the names of the catalogue give it: „sroub“ is „šroub“, also from „Šrouby“. */
export const spelledAs = (names: Iterable<string>, folded: string): string => {
  let stem: string | undefined;
  for (const name of names) {
    for (const word of name.normalize("NFC").toLocaleLowerCase("cs").match(WORDS) ?? []) {
      const read = foldSearchText(word);
      if (read === folded) {
        return word;
      }
      if (stem === undefined && read.startsWith(folded)) {
        stem = word.slice(0, folded.length);
      }
    }
  }
  return stem ?? folded;
};
