import { isDeepStrictEqual } from 'node:util';
import { Schema } from 'effect';
import type { StorefrontProductSearchResults } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';

export interface MetricSelections {
  readonly cheap: string;
  readonly dear: string;
  readonly p: string;
  readonly q: string;
  readonly qVariant: string;
  readonly u: string;
  readonly unitId: string;
  readonly uVariant: string;
}
const phaseSchema = Schema.Literals(['matching', 'product', 'recounted', 'revised']);
export type Phase = typeof phaseSchema.Type;
export const metricExpectation = (ids: MetricSelections, phase: Phase, descending: boolean, capped: boolean) => {
  const { cheap, dear, p, q, qVariant, u, uVariant } = ids;
  const matching = phase === 'matching';
  const stocked = phase === 'recounted' || phase === 'revised';
  const amount = phase === 'revised' ? '250' : '100';
  const pFirst = !matching && amount === '100';
  const order = pFirst === descending ? [q, p] : [p, q];
  const range = {
    matching: ['150', '500'],
    product: ['100', '150'],
    recounted: ['100', '150'],
    revised: ['150', '250'],
  }[phase];
  const cappedOrder = pFirst ? order : [q];
  const prices = new Map([
    [
      p,
      matching
        ? [[dear, '500']]
        : [
            [cheap, amount],
            [dear, '500'],
          ],
    ],
    [q, [[qVariant, '150']]],
    [u, []],
  ]);
  const stock = new Map([
    [
      p,
      [
        [cheap, stocked ? '5' : '0'],
        [dear, '5'],
      ],
    ],
    [q, [[qVariant, '5']]],
    [u, [[uVariant, '5']]],
  ]);
  return {
    order: capped ? cappedOrder : [...order, u],
    prices,
    range,
    scope: matching ? 'MATCHING_SELECTIONS' : 'PRODUCT_LEVEL',
    stock,
  };
};
const decimal = (amount: string) => amount.replace(/\.0+$/u, '');
const linesMatch = (observed: string[][] | undefined, expected: string[][] | undefined) =>
  observed !== undefined && expected !== undefined && isDeepStrictEqual(new Set(observed), new Set(expected));
// Use fixture labels only: never put a customer's identifiers, price, quantity or response in CI logs.
const productLabel = ({ p, q, u }: MetricSelections, productId: string) => {
  const labels = new Map([
    [p, 'P'],
    [q, 'Q'],
    [u, 'U'],
  ]);
  return labels.get(productId) ?? 'other';
};
const itemMismatches = (
  item: StorefrontProductSearchResults['items'][number],
  expected: ReturnType<typeof metricExpectation>,
  ids: MetricSelections,
) => {
  const { unitId } = ids;
  const prices = item.prices?.map((price) =>
    price.unitId === unitId &&
    price.currencyCode === 'CZK' &&
    price.quantity === '1' &&
    price.packageId === undefined &&
    price.packageOptionId === undefined
      ? [price.variantId, decimal(price.amount)]
      : [],
  );
  const stock = item.stock?.variants.map(({ available, state, variantId }) =>
    available?.unitId === unitId && state === (available.amount === '0' ? 'OUT_OF_STOCK' : 'IN_STOCK')
      ? [variantId, available.amount]
      : [],
  );
  const label = productLabel(ids, item.productId);
  const issues = [];
  if (item.stock?.state !== 'IN_STOCK') {
    issues.push(`${label} not in stock`);
  }
  if (!linesMatch(prices, expected.prices.get(item.productId))) {
    issues.push(`${label} prices (lines=${prices?.length ?? 'missing'})`);
  }
  if (!linesMatch(stock, expected.stock.get(item.productId))) {
    const states = item.stock?.variants.map(({ state }) => state).join('/') ?? 'missing';
    issues.push(`${label} stock (${states})`);
  }
  return issues;
};
export const metricMismatches = (
  answer: StorefrontProductSearchResults,
  ids: MetricSelections,
  phase: Phase,
  sort: 'PRICE_ASC' | 'PRICE_DESC',
  capped: boolean,
) => {
  const expected = metricExpectation(ids, phase, sort === 'PRICE_DESC', capped);
  const groups = answer.facets?.state === 'ready' ? answer.facets.items : [];
  const prices = groups.filter((group) => group.key.kind === 'price');
  const stocks = groups.filter((group) => group.kind === 'in_stock');
  const [price] = prices;
  const issues = answer.items.flatMap((item) => itemMismatches(item, expected, ids));
  if (answer.metricScope !== expected.scope) {
    issues.push('scope');
  }
  if (answer.sort !== sort || answer.nextCursor !== undefined || answer.total !== expected.order.length) {
    issues.push(`sort=${answer.sort} continuation=${answer.nextCursor !== undefined} total=${answer.total}`);
  }
  const order = answer.items.map((item) => item.productId);
  if (!isDeepStrictEqual(order, expected.order)) {
    issues.push(`order=${order.map((id) => productLabel(ids, id)).join('/')}`);
  }
  if (answer.facets?.state !== 'ready') {
    issues.push('facets not ready');
    return issues;
  }
  if (prices.length !== 1 || price?.kind !== 'range' || !('currencyCode' in price)) {
    issues.push('price facet missing or duplicated');
  } else if (
    price.currencyCode !== 'CZK' ||
    price.unitId !== ids.unitId ||
    !isDeepStrictEqual([decimal(price.min), decimal(price.max)], expected.range)
  ) {
    issues.push('price facet basis or bounds');
  }
  if (stocks.length !== 1 || stocks[0]?.count !== answer.total) {
    issues.push('stock facet count');
  }
  return issues;
};
