import type { Layout } from '../lib/layouts.ts';
import type { CategoryMissReason, HomeMiss, HomeMissReason, PageKind, Visit } from './clock.ts';

/** Reporting threshold only; elapsed time never fails a visit. */
export const LIMIT_MS = 2_000;

export const AUDIENCES = {
  guest: { label: 'Guest', pages: ['home', 'category', 'product', 'search', 'cart', 'checkout'] },
  customer: {
    label: 'Signed in (B2C)',
    pages: ['home', 'category', 'product', 'search', 'orders', 'account', 'cart', 'checkout'],
  },
  company: {
    label: 'Signed in (B2B)',
    pages: ['home', 'category', 'product', 'search', 'orders', 'account', 'cart', 'checkout'],
  },
} as const satisfies Record<string, { label: string; pages: readonly PageKind[] }>;
export type Audience = keyof typeof AUDIENCES;

export const PAGE_LABELS: Record<PageKind, string> = {
  home: 'Home: prices of the featured products',
  category: 'Category: prices',
  product: 'Product: price',
  search: 'Search: results with prices',
  cart: 'Cart: confirmed total',
  checkout: 'Checkout: ready to fill in',
  orders: 'Account: orders',
  account: 'Account: overview',
};

export interface Sample extends Visit {
  audience: Audience;
  page: PageKind;
  layout: Layout;
  visit: 'first' | 'repeat';
  round: number;
  /** This layout opened the page before the other one in this round. */
  openedFirst: boolean;
}

export type ImportState = 'yes' | 'no' | 'unknown';

/** Whether a Symmy import runs. The shop does not say, so only the runner of the suite can. */
export function importState(value: string | undefined): ImportState {
  if (value === undefined || value === '') return 'unknown';
  if (value === 'yes' || value === 'no' || value === 'unknown') return value;
  throw new Error('AKROS_IMPORT_RUNNING must be yes, no or unknown');
}

/** An odd number of rounds, so that the middle value is one that was measured. */
export function roundsOf(value: string | undefined): number {
  const rounds = Number(value ?? '3');
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds % 2 === 0)
    throw new Error('AKROS_PAGE_TIME_ROUNDS must be an odd whole number');
  return rounds;
}

export interface PagePass {
  pages: readonly PageKind[];
  fromRound: number;
  untilRound: number;
}

/**
 * Cover the whole shop before repeating a page. Keep all cart rounds together so a signed-in shopper only needs
 * one temporary draft. The last browsing rounds run after that draft is gone, never against its goods.
 */
export function pagePasses(audience: Audience, rounds: number) {
  const pages: readonly PageKind[] = AUDIENCES[audience].pages;
  const needsGoods = (page: PageKind) => page === 'cart' || page === 'checkout';
  const plain = pages.filter((page) => !needsGoods(page));
  return {
    first: { pages: plain, fromRound: 0, untilRound: 1 },
    withGoods: { pages: pages.filter(needsGoods), fromRound: 0, untilRound: rounds },
    remaining: { pages: plain, fromRound: 1, untilRound: rounds },
  } satisfies Record<string, PagePass>;
}

export interface Row {
  audience: Audience;
  page: PageKind;
  layout: Layout;
  visit: Sample['visit'];
  samples: Sample[];
  /** The middle value; content that never appeared counts as slower than any time. Null when that is the middle. */
  medianMs: number | null;
  firstByteMs: number | null;
  requests: number;
  /** `slow`: the middle value is above the limit. `outlier`: it is not, but a single visit was. */
  verdict: 'ok' | 'outlier' | 'slow' | 'missing' | 'not-shown';
}

const middle = (values: readonly (number | null)[]): number | null => {
  const sorted = values.map((value) => value ?? Infinity).toSorted((a, b) => a - b);
  const value = sorted[Math.floor(sorted.length / 2)];
  return value === undefined || value === Infinity ? null : value;
};

/** One row for each page, layout and visit that the audience should have, measured or not. */
export function rowsOf(audience: Audience, samples: readonly Sample[]): Row[] {
  return AUDIENCES[audience].pages.flatMap((page) =>
    (['desktop', 'mobile'] as const).flatMap((layout) =>
      (['first', 'repeat'] as const).map((visit): Row => {
        const own = samples.filter(
          (sample) =>
            sample.audience === audience && sample.page === page && sample.layout === layout && sample.visit === visit,
        );
        const medianMs = middle(own.map(({ shownMs }) => shownMs));
        let verdict: Row['verdict'] = 'ok';
        if (own.length === 0) verdict = 'missing';
        else if (own.some(({ shownMs }) => shownMs === null)) verdict = 'not-shown';
        else if (medianMs !== null && medianMs > LIMIT_MS) verdict = 'slow';
        else if (own.some(({ shownMs }) => shownMs !== null && shownMs > LIMIT_MS)) verdict = 'outlier';
        return {
          audience,
          page,
          layout,
          visit,
          samples: own,
          medianMs,
          firstByteMs: middle(own.map(({ firstByteMs }) => firstByteMs)),
          requests: middle(own.map(({ requests }) => requests)) ?? 0,
          verdict,
        };
      }),
    ),
  );
}

/**
 * The visits that also time the document's own response: a signed-in customer's home, product and cart, their list on a
 * repeat visit, and the home a guest opens first.
 */
export const asksDocumentEnd = ({ audience, page, visit }: Pick<Sample, 'audience' | 'page' | 'visit'>): boolean =>
  audience === 'guest'
    ? page === 'home' && visit === 'first'
    : page === 'home' ||
      page === 'product' ||
      page === 'cart' ||
      (visit === 'repeat' && (page === 'category' || page === 'search'));

/** The visits that also tell their parts: every home its first paint, a signed-in customer's product and cart their answers. */
export const asksParts = ({ audience, page }: Pick<Sample, 'audience' | 'page'>): boolean =>
  page === 'home' || (audience !== 'guest' && (page === 'product' || page === 'cart'));

export const seconds = (ms: number | null) => (ms === null ? 'not shown' : `${(ms / 1000).toFixed(2)} s`);

const nameOf = (row: Row) => `${PAGE_LABELS[row.page]}, ${row.layout}, ${row.visit} visit`;

const MISS_LABELS: Record<CategoryMissReason | HomeMissReason, string> = {
  'no-cards': 'no cards',
  loading: 'still loading',
  'price-unavailable': 'prices unavailable',
  'price-hidden': 'prices hidden',
  'cards-replaced': 'cards replaced',
  'no-price': 'no card has a price',
  'no-ready-cards': 'no cards in a ready list',
  'not-stable': 'prices not yet there for long enough',
  'price-not-visible': 'a price absent, empty or hidden',
  unknown: 'unknown',
};
const MISS_COUNTS = [
  'cards',
  'priced',
  'unavailable',
  'hidden',
  'waiting',
  'replaced',
] as const satisfies readonly (keyof HomeMiss)[];

/**
 * Why a home or a category was not shown, from closed words and a home's counts alone; empty for a shown visit and for
 * every other page.
 */
export const missOf = ({ miss, page, shownMs }: Sample): string => {
  if ((page !== 'home' && page !== 'category') || shownMs !== null) {
    return '';
  }
  if (!miss) return MISS_LABELS.unknown;
  if (!('cards' in miss)) {
    return MISS_LABELS[miss.reason];
  }
  return `${MISS_LABELS[miss.reason]}: ${MISS_COUNTS.map((name) => `${miss[name]} ${name}`).join(', ')}`;
};
const missesOf = (row: Row) => {
  const misses = row.samples.map(missOf).filter((miss) => miss !== '');
  return misses.length === 0 ? '' : ` (${misses.join('; ')})`;
};

/** Pages where a customer never saw the content: a functional failure, whatever the time. */
export const notShown = (rows: readonly Row[]): string[] =>
  rows.filter(({ verdict }) => verdict === 'not-shown').map((row) => `${nameOf(row)}${missesOf(row)}`);

/** A slow measurement still covers the page. A missing measurement does not. */
export const notMeasured = (rows: readonly Row[]): string[] =>
  rows.filter(({ verdict }) => verdict === 'missing').map(nameOf);
