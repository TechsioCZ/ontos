// How a search is read, once for every place that answers one: the header's suggestions, the results page, a category's
// search, the variant table and the cart import. Merchandise stores its product texts folded by the same rules
// (`storefront_technical_text` in PostgreSQL); `storefront-suggestions-postgres.test.ts` holds the two together.

/** Longer text is cut to this many characters, never rejected. */
export const SEARCH_QUERY_MAX_LENGTH = 200;

/** Case, diacritics and outer spaces do not count: „Šroub“ is „sroub“. Codes are compared in this form. */
export const foldSearchText = (value: string) =>
  value
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036F]/gu, '')
    .toLocaleLowerCase('cs')
    .trim();

/** Standards glued together („dineniso“): one step parts the first one, and there are only four to part. */
const PART_STANDARDS = {
  from: /(?<![a-z0-9])(?<kept>din|iso|csn|en)(?=(?:din|iso|csn|en)+(?:[^a-z]|$))/gu,
  to: '$<kept> ',
} as const;

/**
 * One spelling of dimensions and standards in an already folded text, however they were typed: „M8 × 30“ is `m8x30`;
 * „din 933“, „din-933“ and „din933“ are `din933`; „din-en-iso 4017“ and „dineniso4017“ are `din en iso4017`; „csn 02
 * 1101“ is `csn021101`. No step looks further than the word and the separator it stands at, so the work grows with the
 * length of the text only. `storefront_technical_text` in PostgreSQL takes the same steps, naming the no-break space
 * that its `\s` leaves out: change both.
 */
export const TECHNICAL_TEXT_STEPS: readonly { readonly from: RegExp; readonly to: string }[] = [
  { from: /(?<kept>\d)\s*[x×]\s*(?=\d)/gu, to: '$<kept>x' },
  PART_STANDARDS,
  PART_STANDARDS,
  PART_STANDARDS,
  {
    from: /(?<![a-z0-9])(?<kept>din|iso|csn|en)[\s–-]+(?=(?:din|iso|csn|en)(?:[^a-z]|$))/gu,
    to: '$<kept> ',
  },
  { from: /(?<![a-z0-9])(?<kept>din|iso|csn|en)[\s–-]+(?=\d)/gu, to: '$<kept>' },
  { from: /(?<![a-z0-9])(?<kept>csn\d{2})[\s–-]+(?=\d{4}(?:\D|$))/gu, to: '$<kept>' },
];
const technical = (folded: string) => {
  let text = folded;
  for (const { from, to } of TECHNICAL_TEXT_STEPS) {
    text = text.replaceAll(from, to);
  }
  return text;
};

/** The fold of names, SKUs and texts a query is looked up in. */
export const technicalSearchText = (value: string) => technical(foldSearchText(value));

/** A typed search, read. */
export interface SearchQuery {
  /** The text as a code: only an equal SKU is that code. */
  readonly literal: string;
  /** The whole text, folded like the names it is compared with. */
  readonly needle: string;
  /**
   * Patterns, of JavaScript and of PostgreSQL alike, of the standards it names. Each matches only its whole number:
   * `din933` is neither `din9331` nor `din933z1`.
   */
  readonly standards: readonly string[];
  /** Its distinct words; a hit holds every one. None: the query asks for nothing. */
  readonly words: readonly string[];
}

export const readSearchQuery = (typed: string): SearchQuery => {
  const literal = foldSearchText(typed.slice(0, SEARCH_QUERY_MAX_LENGTH));
  // „din-“ is a standard still being typed; „sku-10-“ is a code; a dash that stands alone names nothing.
  const needle = technical(literal.replace(/(?<![a-z0-9])(?<kept>din|iso|csn|en)[\s–-]+$/u, '$<kept>'));
  const words = [...new Set(needle.split(/\s+/u))].filter((word) => /[^–-]/u.test(word));
  const standards = words.flatMap((word) => {
    const [standard] = /^(?:din|iso|csn|en)\d[a-z0-9]*/u.exec(word) ?? [];
    return standard === undefined ? [] : [`(?<![a-z0-9])${standard}(?![a-z0-9])`];
  });
  return { literal, needle, standards, words };
};

export const holdsWords = (text: string, words: readonly string[]) => words.every((word) => text.includes(word));

/**
 * The relevance of a hit by its folded name and SKU, best first: the name or SKU itself, a part of it, its words, other
 * text. Products named after the very standards of the query go before all others but the name or SKU itself.
 */
export const searchRankOf = (query: SearchQuery) => {
  const standards = query.standards.map((pattern) => new RegExp(pattern, 'u'));
  return (nameKey: string, skuKey: string): number => {
    // Merchandise adds the names a search rule gives a product as further fields (`withSearchAliases`).
    if (nameKey.split('\u001F').includes(query.needle) || skuKey === query.needle) {
      return 0;
    }
    const keys = `${nameKey} ${skuKey}`;
    const base = standards.every((standard) => standard.test(keys)) ? 0 : 3;
    if (nameKey.includes(query.needle) || skuKey.includes(query.needle)) {
      return base + 1;
    }
    return base + (holdsWords(keys, query.words) ? 2 : 3);
  };
};
