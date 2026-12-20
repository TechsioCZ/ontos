import { Effect, Option } from 'effect';
import type { StorefrontProductSearchResults as Page } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { decodeListing } from './portal.mts';
import { check, record } from './report.mts';

type Item = Page['items'][number];
const compare = (a: string, b: string) => {
  const [x = '', xf = ''] = a.split('.');
  const [y = '', yf = ''] = b.split('.');
  const length = Math.max(xf.length, yf.length);
  const l = x + xf.padEnd(length, '0');
  const r = y + yf.padEnd(length, '0');
  if (l.length !== r.length) {
    return l.length - r.length;
  }
  if (l === r) {
    return 0;
  }
  return l < r ? -1 : 1;
};
export const minimum = (item: Item) => item.prices?.map((price) => price.amount).toSorted(compare)[0];
const byPrice = (direction: number) => (a: Item, b: Item) => {
  const x = minimum(a);
  const y = minimum(b);
  const tie = a.productId.localeCompare(b.productId);
  if (x === undefined) {
    return y === undefined ? tie : 1;
  }
  return y === undefined ? -1 : direction * compare(x, y) || tie;
};
export const decode = (response: Exchange) =>
  response.status === 200 ? Option.getOrUndefined(decodeListing(response.body)) : undefined;
const verdict = (pass: boolean) => (pass ? 'PASS' : 'FAIL');
export const result = (step: string, pass: boolean, expected: string, missing?: string) =>
  record(
    check('storefront', `retail: ${step}`, missing === undefined ? verdict(pass) : 'BLOCKED', {
      expected: missing ?? expected,
    }),
  );
export const same = (page: Page | undefined, items: Page['items']) =>
  page !== undefined &&
  page.total === items.length &&
  page.nextCursor === undefined &&
  page.items.length === items.length &&
  page.items.every((item, i) => {
    const wanted = items[i];
    return (
      wanted !== undefined &&
      item.productId === wanted.productId &&
      item.prices !== undefined &&
      minimum(item) === minimum(wanted)
    );
  });
const asc = 'PRICE_ASC';
const desc = 'PRICE_DESC';
const priceOrders = (page: Page) => page.sorts?.includes(asc) === true && page.sorts.includes(desc);
const facetCheck = (page: Page, prices: readonly string[]) => {
  const group = page.facets?.state === 'ready' ? page.facets.items.find((f) => f.key.kind === 'price') : undefined;
  const low = prices.at(0);
  const high = prices.at(-1);
  const [price] = page.items.flatMap((item) => item.prices ?? []);
  return result(
    'price facet bounds',
    group?.kind === 'range' &&
      'currencyCode' in group &&
      group.currencyCode === price?.currencyCode &&
      group.unitId === price?.unitId &&
      low !== undefined &&
      high !== undefined &&
      compare(group.min, low) === 0 &&
      compare(group.max, high) === 0,
    'bounds of Product minima in their shared basis',
    group === undefined ? 'enabled Price facet' : undefined,
  );
};
type Ask<R> = (extra: JsonBody) => Effect.Effect<Exchange, never, R>;
const boundary = <R,>(ask: Ask<R>, queries: readonly string[], retail: JsonBody) =>
  Effect.gen(function* broad() {
    const need = '--existing-query finding more than 24 Products';
    const step = 'above one page refuses prices';
    let wide: { readonly page: Page; readonly query: string } | undefined;
    for (const query of queries) {
      const answer = yield* ask({ query, retail });
      const plain = decode(answer);
      if (plain === undefined) {
        yield* result(step, false, `HTTP 200 unpriced listing for ${need}`);
        return;
      }
      if (plain.nextCursor !== undefined && plain.items.length === 24) {
        wide = { page: plain, query };
        break;
      }
    }
    if (wide === undefined) {
      yield* result(step, false, need, need);
      return;
    }
    const { page: plain, query } = wide;
    yield* result(
      'an unpriced listing offers no price order',
      plain.sorts !== undefined && !plain.sorts.includes(asc) && !plain.sorts.includes(desc),
      'sorts without PRICE_ASC and PRICE_DESC',
    );
    const refused = yield* ask({ query });
    yield* result(
      step,
      refused.status === 413 && problemOf(refused) === 'REQUEST_TOO_LARGE',
      'HTTP 413 REQUEST_TOO_LARGE',
    );
  });
export const proveOrders = <R,>(page: Page, ask: Ask<R>, label: string) =>
  Effect.gen(function* orders() {
    const minima = page.items
      .flatMap((item) => {
        const amount = minimum(item);
        return amount === undefined ? [] : [amount];
      })
      .toSorted(compare);
    if (!label) {
      yield* facetCheck(page, minima);
    }
    for (const sort of [asc, desc] as const) {
      const ordered = page.items.toSorted(byPrice(sort === asc ? 1 : -1));
      const changed = ordered.some((item, i) => item.productId !== page.items[i]?.productId);
      const reply = decode(yield* ask({ sort }));
      const valid = reply?.sort === sort && same(reply, ordered);
      yield* result(
        label + sort,
        valid,
        'Product minimum, then Product id',
        valid && !changed ? 'pricedQuery with different relevance order' : undefined,
      );
      const shown = reply?.items ?? [];
      const firstUnknown = shown.findIndex((item) => minimum(item) === undefined);
      yield* result(
        `${label}${sort} unknown last`,
        reply?.sort === sort &&
          firstUnknown !== -1 &&
          shown.slice(firstUnknown).every((item) => minimum(item) === undefined),
        'unpriced after priced',
        ordered.some((item) => minimum(item) === undefined) ? undefined : 'an unpriced Product',
      );
    }
    const min = minima.at(-1);
    const low = minima.at(0);
    const step = `${label}inclusive price range`;
    if (min === undefined || low === undefined || compare(low, min) === 0) {
      yield* result(step, false, step, 'two different Product minima');
      return;
    }
    const ranged = decode(yield* ask({ filters: { price: { max: min, min } } }));
    const kept = page.items.filter((item) => {
      const amount = minimum(item);
      return amount !== undefined && compare(amount, min) === 0;
    });
    yield* result(step, same(ranged, kept), 'exact total and only maxima at the inclusive bounds');
  });

export const provePrices = <R,>(page: Page, ask: Ask<R>, queries: readonly string[], retail: JsonBody) =>
  Effect.gen(function* prices() {
    const all = page.items.flatMap((item) => item.prices ?? []);
    const basis = all.every(
      (price) =>
        price.currencyCode === all[0]?.currencyCode && price.unitId === all[0]?.unitId && price.quantity === '1',
    );
    yield* result('comparable prices', basis, 'one currency and Unit across one-unit prices');
    yield* result(
      'one page offers price orders',
      priceOrders(page) && page.metricScope !== undefined,
      'both price orders and metricScope',
    );
    yield* boundary(ask, queries, retail);
    if (!basis) {
      return;
    }
    yield* proveOrders(page, ask, '');
  });
