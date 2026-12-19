import { Schema } from 'effect';

/*
 * The launch-size corpus of the CI benchmark (`launch.mts`, #1708 H5, #1701 G5): the H-PERFORMANCE B population of
 * 100,000 Products with 5 Variants each (500,000), generated deterministically page by page, never held whole. Each
 * Product carries a two-level Category closure, each Variant a size, a colour, an availability, a price, a current SKU
 * and a current GTIN. Titles combine one of 40 nouns, one of 20 adjectives and a unique model token, so a noun matches
 * 2,500 Products, a noun and an adjective 125, and a three-letter prefix exactly one vocabulary word.
 *
 * The questions and their oracles come from the same functions, so a wrong total is a wrong answer, not a guess:
 * listings without text have an exact total; a text answer must hold at least every Product whose title has the
 * asked words (morphology and typo tolerance may add more, never fewer); a code probe finds exactly its Product.
 * Pure: no I/O, so `scripts/tests/search-launch-benchmark.test.mts` checks it without a database.
 */

/** Nouns and adjectives of the titles. Plain ASCII, as shoppers type; the first three letters of each word differ. */
export const LAUNCH_NOUNS = [
  'lampa',
  'zidle',
  'stul',
  'kreslo',
  'pohovka',
  'postel',
  'skrin',
  'regal',
  'komoda',
  'zrcadlo',
  'koberec',
  'polstar',
  'deka',
  'vaza',
  'hodiny',
  'obraz',
  'hrnek',
  'talir',
  'miska',
  'sklenice',
  'konvice',
  'panev',
  'tacek',
  'nuz',
  'vidlicka',
  'lzice',
  'batoh',
  'kufr',
  'penezenka',
  'destnik',
  'bunda',
  'kalhoty',
  'triko',
  'ksiltovka',
  'rukavice',
  'sala',
  'boty',
  'ponozky',
  'cepice',
  'pasek',
] as const;
export const LAUNCH_ADJECTIVES = [
  'cerna',
  'bila',
  'seda',
  'modra',
  'zelena',
  'zluta',
  'ruda',
  'hneda',
  'oranzova',
  'fialova',
  'ruzova',
  'velka',
  'mala',
  'lehka',
  'tezka',
  'mekka',
  'tvrda',
  'drevena',
  'kovova',
  'plastova',
] as const;
export const LAUNCH_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;
const COLOURS = 8;
const ROOTS = 20;
const LEAVES_PER_ROOT = 10;
const LEAVES = ROOTS * LEAVES_PER_ROOT;
const IN_STOCK = 'in-stock';

/** The facet, metric and code names the corpus indexes and the questions filter and count on. */
export const LAUNCH_FACETS = {
  availability: 'availability',
  category: 'category',
  colour: 'colour',
  price: 'price',
  size: 'size',
} as const;
export const LAUNCH_IN_STOCK = IN_STOCK;
export const LAUNCH_SOLD_OUT = 'sold-out';

export interface LaunchScale {
  readonly products: number;
  readonly variantsPerProduct: number;
}
/** H-PERFORMANCE B, confirmed by the product owner in #1708. */
export const LAUNCH_PROFILE: LaunchScale = { products: 100_000, variantsPerProduct: 5 };

export interface LaunchVariant {
  readonly available: boolean;
  readonly colour: string;
  readonly gtin: string;
  readonly key: string;
  readonly price: number;
  readonly size: string;
  readonly sku: string;
}
export interface LaunchProduct {
  readonly adjective: number;
  readonly categories: readonly [root: string, leaf: string];
  readonly id: string;
  readonly leaf: number;
  readonly noun: number;
  readonly root: number;
  readonly title: string;
  readonly variants: readonly LaunchVariant[];
}

const capitalized = (word: string) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;
const rootValue = (root: number) => `k${String(root)}`;
const leafValue = (leaf: number) => `k${String(Math.floor(leaf / LEAVES_PER_ROOT))}/${String(leaf)}`;

/** A GTIN-13 with its check digit, unique per Variant ordinal. */
const gtinOf = (index: number) => {
  const body = `29${String(index).padStart(10, '0')}`;
  const sum = Array.from(body, (digit, position) => Number(digit) * (position % 2 === 0 ? 1 : 3)).reduce(
    (total, digit) => total + digit,
    0,
  );
  return `${body}${String((10 - (sum % 10)) % 10)}`;
};

export const launchProduct = (ordinal: number, { variantsPerProduct }: Pick<LaunchScale, 'variantsPerProduct'>) => {
  const noun = ordinal % LAUNCH_NOUNS.length;
  const adjective = Math.floor(ordinal / LAUNCH_NOUNS.length) % LAUNCH_ADJECTIVES.length;
  const leaf = (ordinal * 7) % LEAVES;
  const root = Math.floor(leaf / LEAVES_PER_ROOT);
  const id = `launch-${String(ordinal).padStart(7, '0')}`;
  return {
    adjective,
    categories: [rootValue(root), leafValue(leaf)],
    id,
    leaf,
    noun,
    root,
    title: `${capitalized(LAUNCH_NOUNS[noun] ?? '')} ${LAUNCH_ADJECTIVES[adjective] ?? ''} x${ordinal.toString(36)}`,
    variants: Array.from({ length: variantsPerProduct }, (_, position) => {
      const size = LAUNCH_SIZES[position % LAUNCH_SIZES.length] ?? 'M';
      const index = ordinal * variantsPerProduct + position;
      return {
        available: (ordinal + position * 3) % 4 !== 0,
        colour: `c${String((ordinal + position) % COLOURS)}`,
        gtin: gtinOf(index),
        key: `${id}-${String(position)}`,
        price: 100 + ((ordinal * 37 + position * 13) % 4900),
        size,
        sku: `L${String(ordinal).padStart(7, '0')}-${size}${position < LAUNCH_SIZES.length ? '' : String(position)}`,
      };
    }),
  } satisfies LaunchProduct;
};

/** The ordinals of one staging page: at most `pageSize`, in order, so the whole corpus is never in memory. */
export const launchPage = (scale: LaunchScale, page: number, pageSize: number) =>
  Array.from({ length: Math.max(0, Math.min(pageSize, scale.products - page * pageSize)) }, (_, index) =>
    launchProduct(page * pageSize + index, scale),
  );

export const launchPageCount = (scale: LaunchScale, pageSize: number) => Math.ceil(scale.products / pageSize);

/** What the corpus holds: the counts the rebuild check compares the active generation with. */
export const launchPopulation = ({ products, variantsPerProduct }: LaunchScale) => ({
  codes: products * variantsPerProduct * 2,
  products,
  variants: products * variantsPerProduct,
});

export const launchOperations = ['suggestions', 'full', 'listing'] as const;
export const LaunchOperationSchema = Schema.Literals(launchOperations);
export type LaunchOperation = typeof LaunchOperationSchema.Type;

/**
 * One question of the load. `expect` judges the answer: `exact` the total, `atLeast` a lower bound of the total
 * (text answers, which morphology and typo tolerance may widen), `hits` the page length of a suggestion read.
 */
export interface LaunchQuestion {
  readonly availableOnly: boolean;
  readonly category?: string;
  readonly code?: string;
  readonly expect:
    | { readonly kind: 'atLeast'; readonly total: number }
    | { readonly kind: 'exact'; readonly total: number }
    | { readonly hits: number; readonly kind: 'hits' };
  readonly id: string;
  readonly operation: LaunchOperation;
  readonly text?: string;
}

export const LAUNCH_SUGGESTION_PAGE = 5;
export const LAUNCH_RESULT_PAGE = 24;

const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

/**
 * Counts every question's oracle in one pass over the corpus. Listings: every Category leaf and root (odd ones only in
 * stock), and a noun inside a root. Full search: every noun, one noun with an adjective each, and SKU and GTIN probes.
 * Suggestions: the three-letter prefix of every word.
 */
export const launchQuestions = (scale: LaunchScale): readonly LaunchQuestion[] => {
  const nouns = Array.from({ length: LAUNCH_NOUNS.length }, () => 0);
  const adjectives = Array.from({ length: LAUNCH_ADJECTIVES.length }, () => 0);
  const pairs = new Map<string, number>();
  const leaves = Array.from({ length: LEAVES }, () => 0);
  const leavesInStock = Array.from({ length: LEAVES }, () => 0);
  const roots = Array.from({ length: ROOTS }, () => 0);
  const rootsInStock = Array.from({ length: ROOTS }, () => 0);
  const nounRootsInStock = new Map<string, number>();
  for (let ordinal = 0; ordinal < scale.products; ordinal += 1) {
    const product = launchProduct(ordinal, scale);
    const inStock = product.variants.some(({ available }) => available);
    nouns[product.noun] = (nouns[product.noun] ?? 0) + 1;
    adjectives[product.adjective] = (adjectives[product.adjective] ?? 0) + 1;
    bump(pairs, `${String(product.noun)}:${String(product.adjective)}`);
    leaves[product.leaf] = (leaves[product.leaf] ?? 0) + 1;
    roots[product.root] = (roots[product.root] ?? 0) + 1;
    if (inStock) {
      leavesInStock[product.leaf] = (leavesInStock[product.leaf] ?? 0) + 1;
      rootsInStock[product.root] = (rootsInStock[product.root] ?? 0) + 1;
      bump(nounRootsInStock, `${String(product.noun)}:${String(product.root)}`);
    }
  }
  const suggestions = [...LAUNCH_NOUNS, ...LAUNCH_ADJECTIVES].map((word, index) => {
    const matches = index < LAUNCH_NOUNS.length ? nouns[index] : adjectives[index - LAUNCH_NOUNS.length];
    return {
      availableOnly: false,
      expect: { hits: Math.min(LAUNCH_SUGGESTION_PAGE, matches ?? 0), kind: 'hits' },
      id: `suggest-${word.slice(0, 3)}`,
      operation: 'suggestions',
      text: word.slice(0, 3),
    } satisfies LaunchQuestion;
  });
  const codeOrdinals = Array.from({ length: 20 }, (_, index) =>
    Math.floor(((index + 0.5) * scale.products) / 20),
  ).filter((ordinal) => ordinal < scale.products);
  const full = [
    ...LAUNCH_NOUNS.map(
      (noun, index) =>
        ({
          availableOnly: false,
          expect: { kind: 'atLeast', total: nouns[index] ?? 0 },
          id: `full-${noun}`,
          operation: 'full',
          text: noun,
        }) satisfies LaunchQuestion,
    ),
    ...LAUNCH_NOUNS.map((noun, index) => {
      const adjective = (index * 3) % LAUNCH_ADJECTIVES.length;
      return {
        availableOnly: false,
        expect: { kind: 'atLeast', total: pairs.get(`${String(index)}:${String(adjective)}`) ?? 0 },
        id: `full-${noun}-${LAUNCH_ADJECTIVES[adjective] ?? ''}`,
        operation: 'full',
        text: `${noun} ${LAUNCH_ADJECTIVES[adjective] ?? ''}`,
      } satisfies LaunchQuestion;
    }),
    ...codeOrdinals.flatMap((ordinal, index) => {
      const variant = launchProduct(ordinal, scale).variants[index % scale.variantsPerProduct];
      return variant === undefined
        ? []
        : (['sku', 'gtin'] as const).map(
            (kind) =>
              ({
                availableOnly: false,
                code: variant[kind],
                expect: { kind: 'exact', total: 1 },
                id: `full-${kind}-${String(index)}`,
                operation: 'full',
              }) satisfies LaunchQuestion,
          );
    }),
  ];
  const listing = [
    ...Array.from({ length: LEAVES }, (_, leaf) => {
      const availableOnly = leaf % 2 === 1;
      return {
        availableOnly,
        category: leafValue(leaf),
        expect: { kind: 'exact', total: (availableOnly ? leavesInStock[leaf] : leaves[leaf]) ?? 0 },
        id: `list-leaf-${String(leaf)}`,
        operation: 'listing',
      } satisfies LaunchQuestion;
    }),
    ...Array.from({ length: ROOTS }, (_, root) => {
      const availableOnly = root % 2 === 1;
      return {
        availableOnly,
        category: rootValue(root),
        expect: { kind: 'exact', total: (availableOnly ? rootsInStock[root] : roots[root]) ?? 0 },
        id: `list-root-${String(root)}`,
        operation: 'listing',
      } satisfies LaunchQuestion;
    }),
    ...LAUNCH_NOUNS.map((noun, index) => {
      // A noun reaches only some roots; the root of the noun's first Product is one of them.
      const { root } = launchProduct(index, scale);
      return {
        availableOnly: true,
        category: rootValue(root),
        expect: { kind: 'atLeast', total: nounRootsInStock.get(`${String(index)}:${String(root)}`) ?? 0 },
        id: `list-${noun}-k${String(root)}`,
        operation: 'listing',
        text: noun,
      } satisfies LaunchQuestion;
    }),
  ];
  return [...suggestions, ...full, ...listing];
};

/** Whether an answer meets its question's oracle; a reason when it does not. */
export const judgeLaunchAnswer = (
  question: Pick<LaunchQuestion, 'expect'>,
  answer: { readonly hits: number; readonly total: number | null },
): string | null => {
  const { expect } = question;
  if (expect.kind === 'hits') {
    return answer.hits === expect.hits ? null : `expected ${String(expect.hits)} hits, got ${String(answer.hits)}`;
  }
  if (answer.total === null) {
    return 'no total';
  }
  const page = Math.min(LAUNCH_RESULT_PAGE, answer.total);
  if (answer.hits !== page) {
    return `page of ${String(answer.hits)} hits for a total of ${String(answer.total)}`;
  }
  if (expect.kind === 'exact') {
    return answer.total === expect.total ? null : `expected total ${String(expect.total)}, got ${String(answer.total)}`;
  }
  return answer.total >= expect.total ? null : `expected at least ${String(expect.total)}, got ${String(answer.total)}`;
};

/**
 * The fixed attempt order of one window: the three operations interleaved, each walking its questions with a stride
 * coprime to their number, so every window asks the same questions in the same order and no two neighbours repeat.
 */
export const launchSchedule = (questions: readonly LaunchQuestion[], attemptsPerOperation: number) => {
  const byOperation = launchOperations.map((operation) =>
    questions.filter((question) => question.operation === operation),
  );
  return Array.from({ length: attemptsPerOperation }, (_, index) =>
    byOperation.flatMap((asked) => {
      const question = asked[(index * 7) % Math.max(1, asked.length)];
      return question === undefined ? [] : [question];
    }),
  ).flat();
};
