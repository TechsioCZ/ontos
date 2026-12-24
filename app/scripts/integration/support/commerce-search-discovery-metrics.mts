import { isDeepStrictEqual } from 'node:util';
import { Effect, Schema } from 'effect';
import {
  seedStock,
  seedZeroStock,
} from '../../../apps/shell-super-app/tests/support/commerce-storefront-availability.ts';
import { seedDisplayPrices } from '../../../apps/shell-super-app/tests/support/commerce-storefront-price.ts';
import { runDiscoveryPrivatePrice } from './commerce-search-discovery-private-price.mts';
import type { DiscoveryMetricClient } from './commerce-search-discovery-guest.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import type { Host } from './commerce-search-discovery-host.spec.mts';
import type { DiscoveryMetricReader } from './commerce-search-discovery-retail.mts';
import { metricMismatches } from './commerce-search-discovery-metric-expectations.mts';
import type { MetricSelections, Phase } from './commerce-search-discovery-metric-expectations.mts';

const metricScenario = Schema.Literals(['prices', 'outages']);
export type MetricScenario = typeof metricScenario.Type;

interface Fixture {
  readonly axis: DiscoveryAxis;
  readonly client: DiscoveryMetricClient;
  readonly gtinVariantId: string;
  readonly limitProductIds: readonly string[];
  readonly marketId: string;
  readonly storefrontAppId: string;
  readonly unitId: string;
  readonly unpricedVariantId: string;
}
const stocked = (productId: string, variantId: string) => ({
  positions: [{ onHand: '5', shared: true }],
  productId,
  variantId,
});
const seedMetrics = Effect.fnUntraced(function* seedMetrics(host: Host, input: Fixture) {
  const { axis, gtinVariantId, limitProductIds, marketId, storefrontAppId, unitId, unpricedVariantId } = input;
  const [u] = limitProductIds;
  const q = limitProductIds.at(4);
  if (u === undefined || q === undefined) {
    return yield* Effect.fail(new Error('Discovery: missing Retail cohort'));
  }
  const { blueVariantId: dear, productId: p, redVariantId: cheap } = axis;
  const context = { legalEntityId: host.legalEntityId, marketId, storefrontAppId, tenantId: host.tenantId, unitId };
  const zero = yield* seedZeroStock(host, { ...context, productId: p, variantId: cheap });
  yield* seedStock(host, {
    ...context,
    backendConfigurationId: zero.configurationId,
    variants: [stocked(p, dear), stocked(q, gtinVariantId), stocked(u, unpricedVariantId)],
  });
  const shared = { amount: '150', productId: q, unitId, variantId: gtinVariantId };
  const [price] = yield* seedDisplayPrices(host, {
    ...context,
    currencyCode: 'CZK',
    variants: [
      { amount: '100', productId: p, unitId, variantId: cheap },
      { amount: '500', productId: p, unitId, variantId: dear },
      shared,
    ],
  });
  if (!price) {
    return yield* Effect.fail(new Error('Discovery: missing cheap price witness'));
  }
  return {
    ids: { cheap, dear, p, q, qVariant: gtinVariantId, u, unitId, uVariant: unpricedVariantId },
    price,
    shared,
    zero,
  };
});
const stockedQuery = (marketId: string, capped: boolean): Parameters<DiscoveryMetricReader['listing']>[0] => ({
  facets: true,
  filters: capped ? { price: { max: '200' }, stock: { inStock: true } } : { stock: { inStock: true } },
  limit: 24,
  stock: { marketId },
});
const verifyPhase = Effect.fnUntraced(function* verifyPhase(
  read: DiscoveryMetricReader,
  ids: MetricSelections,
  marketId: string,
  phase: Phase,
) {
  for (const [sort, capped] of [
    ['PRICE_ASC', false],
    ['PRICE_DESC', false],
    ['PRICE_ASC', true],
  ] as const) {
    const answer = yield* read.listing({ ...stockedQuery(marketId, capped), sort }, phase);
    const issues = metricMismatches(answer, ids, phase, sort, capped);
    if (issues.length > 0) {
      return yield* Effect.fail(
        new Error(`Discovery metrics: ${phase} ${sort} capped=${capped}: ${issues.join(', ')}`),
      );
    }
  }
  return yield* Effect.void;
});
// The combined filter hides both unbound Products and the cheaper, zero-stock Variant's price.
// First prove the same buyer can see each owner's complete answer, including those negative cases.
const verifySeparateMetrics = Effect.fnUntraced(function* verifySeparateMetrics(
  read: DiscoveryMetricReader,
  ids: MetricSelections,
  products: readonly string[],
) {
  const priced = yield* read.listing({ sort: 'PRICE_ASC' }, 'matching');
  const [first, second, ...unpriced] = priced.items;
  if (
    priced.total !== 5 ||
    priced.items.length !== 5 ||
    first?.productId !== ids.p ||
    second?.productId !== ids.q ||
    first.prices?.length !== 2 ||
    second.prices?.length !== 1 ||
    !unpriced.some(({ productId }) => productId === ids.u) ||
    unpriced.some(({ prices }) => prices?.length !== 0)
  ) {
    return yield* Effect.fail(new Error('Discovery: price-only order or absent prices differ from the seeded roster'));
  }
  const roster = yield* read.stockOnly();
  const states = roster.items.map(({ productId, stock }) => [productId, stock?.state]);
  const expected = [
    [ids.u, 'IN_STOCK'],
    [products[2], 'UNKNOWN'],
    [ids.p, 'IN_STOCK'],
    [products[3], 'UNKNOWN'],
    [ids.q, 'IN_STOCK'],
  ];
  const variants = roster.items.find(({ productId }) => productId === ids.p)?.stock?.variants;
  if (
    roster.total !== 5 ||
    !isDeepStrictEqual(states, expected) ||
    variants === undefined ||
    !variants.some(({ state, variantId }) => variantId === ids.cheap && state === 'OUT_OF_STOCK') ||
    !variants.some(({ state, variantId }) => variantId === ids.dear && state === 'IN_STOCK')
  ) {
    return yield* Effect.fail(
      new Error(
        `Discovery: stock-only states differ from the seeded roster (${states.map(([, state]) => state ?? 'missing').join('/')})`,
      ),
    );
  }
  return yield* Effect.void;
});
const outages = Effect.fnUntraced(function* outages(
  host: Host,
  read: DiscoveryMetricReader,
  ids: MetricSelections,
  { limitProductIds, marketId }: Fixture,
  phase: 'matching' | 'revised',
) {
  const scope = phase === 'matching' ? 'MATCHING_SELECTIONS' : 'PRODUCT_LEVEL';
  const optional = { limit: 24 };
  const before = yield* read.listing(optional, phase);
  const products = before.items.map((item) => item.productId);
  const retailOrder = [0, 2, 5, 3, 4].map((index) => limitProductIds[index]);
  if (
    before.metricScope !== scope ||
    !isDeepStrictEqual(products, retailOrder) ||
    before.total !== retailOrder.length ||
    !before.items.some((item) => item.productId === ids.q && item.prices?.length === 1)
  ) {
    return yield* Effect.fail(new Error('Discovery: optional prices not released'));
  }
  yield* host.metrics.withOwnerStopped(
    'pricing',
    Effect.gen(function* pricingStopped() {
      yield* host.metrics.requireRunning('availability');
      const degraded = yield* read.listing(optional, phase);
      if (
        degraded.metricScope !== scope ||
        degraded.pricing?.state !== 'unavailable' ||
        degraded.total !== before.total ||
        !isDeepStrictEqual(
          products,
          degraded.items.map((item) => item.productId),
        ) ||
        degraded.items.some((item) => item.prices !== undefined)
      ) {
        return yield* Effect.fail(new Error('Discovery: pricing outage changed membership or exposed a price'));
      }
      yield* read.refused({ sort: 'PRICE_ASC' }, 'CUSTOMER_DATA_UNAVAILABLE');
      return yield* read.refused({ filters: { price: { max: '200' } } }, 'CUSTOMER_DATA_UNAVAILABLE');
    }),
  );
  yield* verifyPhase(read, ids, marketId, phase);
  const stockRequest = { ...optional, stock: { marketId } };
  const stockedPage = yield* read.listing(stockRequest, phase);
  if (!stockedPage.items.some((item) => item.productId === ids.q && item.stock?.state === 'IN_STOCK')) {
    return yield* Effect.fail(new Error('Discovery: optional stock not released'));
  }
  yield* host.metrics.withOwnerStopped(
    'availability',
    Effect.gen(function* availabilityStopped() {
      yield* host.metrics.requireRunning('pricing');
      const degraded = yield* read.listing(stockRequest, phase);
      if (
        degraded.metricScope !== scope ||
        degraded.stock?.state !== 'unavailable' ||
        degraded.total !== before.total ||
        !isDeepStrictEqual(
          products,
          degraded.items.map((item) => item.productId),
        ) ||
        degraded.items.some((item) => item.stock !== undefined) ||
        !degraded.items.some((item) => item.productId === ids.q && item.prices?.length === 1)
      ) {
        return yield* Effect.fail(
          new Error('Discovery: stock outage changed membership, lost pricing or fabricated stock'),
        );
      }
      return yield* read.refused(stockedQuery(marketId, false), 'PRODUCT_DATA_UNAVAILABLE');
    }),
  );
  return yield* verifyPhase(read, ids, marketId, phase);
});

// Only the storefront activation separates the two policies. Neither live owner write drives Search work.
export const runDiscoveryMetrics = Effect.fnUntraced(function* runDiscoveryMetrics<A, E, R>(
  host: Host,
  input: Fixture,
  read: DiscoveryMetricReader,
  activateProducts: Effect.Effect<A, E, R>,
  scenario: MetricScenario,
) {
  const { ids, price, shared, zero } = yield* seedMetrics(host, input);
  // Recovery needs real owner restarts. Keep both policies on the same host, but never let a restart
  // change the sessions or owner state of the independent private-price and live revision proof.
  if (scenario === 'outages') {
    yield* outages(host, read, ids, input, 'matching');
    yield* activateProducts;
    yield* zero.recount();
    yield* price.revise('250');
    return yield* outages(host, read, ids, input, 'revised');
  }
  const verify = (phase: Phase) => verifyPhase(read, ids, input.marketId, phase);
  yield* verifySeparateMetrics(read, ids, input.limitProductIds);
  yield* verify('matching');
  const verifyPrivate = yield* runDiscoveryPrivatePrice({
    ...input.client,
    cccBaseUrl: host.ownerBaseUrl('commerce-customer-context'),
    currencyCode: 'CZK',
    legalEntityId: host.legalEntityId,
    limitProductIds: input.limitProductIds,
    marketId: input.marketId,
    privateAmount: '11.73',
    retail: host.retail,
    runtime: host.runtime,
    scope: host.scope,
    seedPrivateShopper: host.seedPrivateShopper,
    tenantId: host.tenantId,
    variant: shared,
  });
  yield* activateProducts;
  yield* verify('product');
  yield* verifyPrivate('PRODUCT_LEVEL');
  yield* zero.recount();
  yield* verify('recounted');
  yield* price.revise('250');
  yield* verify('revised');
  return yield* Effect.void;
});
