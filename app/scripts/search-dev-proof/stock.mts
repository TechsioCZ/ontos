import { Effect, Option, Schema } from 'effect';

import { channelRouteOwnerAttempts } from '../../packages/commerce-storefront-api-contracts/src/deployment.ts';
import type { ChannelRouteKey } from '../../packages/commerce-storefront-api-contracts/src/deployment.ts';
import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchStock } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { httpStatusField, problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { classifyAnswer } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

/*
 * Stock in storefront search on DEV (P6; #1687, #1696, #1767), read for the run Product the storefront already serves,
 * as the Guest of the B2C storefront asks it. A stocked listing and a stocked Full Search must state the Product's
 * stock as Availability read it now, each proven Variant with its amount in its own Unit; the in-stock filter must keep
 * the Product exactly when it is in stock; a question that asks no stock must carry none. Nothing here writes. A stock
 * outage, a route limit too small for stock, a Product whose Catalog roster names no Variant, or a stock Availability
 * could not prove (UNKNOWN) is BLOCKED and names what DEV lacks; a stocked answer without the Product's stock, or one
 * that contradicts it, FAILs.
 */

type StockRoute = Extract<GuestRoute, 'full' | 'listing'>;
type ProvenState = Exclude<StorefrontSearchStock['state'], 'UNKNOWN'>;
type VariantStock = StorefrontSearchStock['variants'][number];

const PHASE = 'storefront';
const LISTING: StockRoute = 'listing';
const FULL: StockRoute = 'full';
const CONFIGURATION_UNAVAILABLE = 'STOREFRONT_CONFIGURATION_UNAVAILABLE';
const STATED = 'HTTP 200 naming the run Product with its stock state';
const UNAVAILABLE = 'unavailable';

const AVAILABILITY_NEED =
  'Availability answering for the OntOS Demo storefront on DEV: the availability unit in ' +
  'app/topology/application-release-intent.json, ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS naming the Demo ' +
  "tenant's Inventory Customer Configuration, commerce.availability active for ontos-demo, and Customer Context " +
  "issuing the Demo Market's display purchasing context; without them a stocked answer says stock unavailable.";
/** The Storefront route each stocked question asks: a stocked question needs that route's full owner attempts. */
const ROUTE_KEYS = { full: 'search.full', listing: 'search.list' } satisfies Readonly<
  Record<StockRoute, ChannelRouteKey>
>;

/** What DEV lacks when a stocked question answers 503 STOREFRONT_CONFIGURATION_UNAVAILABLE on its route. */
const routeLimitNeed = (route: StockRoute) => {
  const routeKey = ROUTE_KEYS[route];
  return (
    `${routeKey} with ${channelRouteOwnerAttempts(routeKey)} owner attempts in DEV's ONTOS_STOREFRONT_ROUTE_LIMITS ` +
    `(app/zerops.yaml): with fewer a stocked ${route} question answers 503 ${CONFIGURATION_UNAVAILABLE}.`
  );
};
const ROSTER_NEED =
  "A stock Variant of the run Product in Search's Catalog roster: Search names a Variant for stock only when " +
  "Catalog's roster gives it a Product Unit quantity basis. Without one the Product states UNKNOWN with no Variant " +
  'and Availability is not asked.';
const STOCK_DATA_NEED =
  'Stock Availability can prove for a served Demo Variant: a selected Inventory backend in the Customer ' +
  'Configuration, a Stock Item bound to the Variant in its Catalog Unit, an Assortment PURCHASE eligibility and a ' +
  'current on-hand quantity. No governed Action on DEV sets an on-hand quantity (the Inventory worker host binds no ' +
  'backend adapter for stock receipts), so every Variant answers UNKNOWN.';

interface StockTarget {
  readonly marketId: string;
  readonly productId: string;
  /** The word that finds the run Product on the storefront now. */
  readonly query: string;
}

interface StockPage {
  /** No next cursor and an explicit total equal to the items: only then does a missing Product prove anything. */
  readonly complete: boolean;
  readonly items: readonly { readonly productId: string; readonly stock?: StorefrontSearchStock }[];
  /** The answer's own `stock: unavailable`: Availability did not answer, so no item states stock. */
  readonly outage: boolean;
}

const strict = { onExcessProperty: 'error' } as const;
const listingPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const fullPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);

/** The page of a Product answer; none for anything but a strict HTTP 200 results answer of the route. */
const pageOf = (route: StockRoute, answer: Exchange): Option.Option<StockPage> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === FULL) {
    return fullPage(answer.body).pipe(
      Option.map(({ products, stock }) => ({
        complete: products.nextCursor === undefined && products.total === products.items.length,
        items: products.items,
        outage: stock !== undefined,
      })),
    );
  }
  return listingPage(answer.body).pipe(
    Option.map(({ items, nextCursor, stock, total }) => ({
      complete: nextCursor === undefined && total === items.length,
      items,
      outage: stock !== undefined,
    })),
  );
};

const runProduct = (page: Option.Option<StockPage>, productId: string) =>
  page.pipe(Option.flatMap(({ items }) => Option.fromUndefinedOr(items.find((item) => item.productId === productId))));

const stockQuestion = ({ marketId }: StockTarget) => ({ marketId });

const question = ({ query }: StockTarget, extra: JsonBody = {}): JsonBody => ({
  limit: 24,
  locale: STOREFRONT_LOCALE,
  query,
  ...extra,
});

const variantText = ({ available, state, variantId }: VariantStock) =>
  available === undefined ? `${variantId} ${state}` : `${variantId} ${state} ${available.amount} ${available.unitId}`;

const stockFields = ({ state, variants }: StorefrontSearchStock): ProofFields => ({
  state,
  variants: variants.map((variant) => variantText(variant)).join(', ') || 'none',
});

/** One stocked question on one route; the run Product's proven state, when the answer states one. */
const recordStocked = (read: GuestRead, route: StockRoute, target: StockTarget) =>
  Effect.gen(function* stocked() {
    const answer = yield* read(route, question(target, { stock: stockQuestion(target) }));
    const step = `${route} with stock states the run Product's stock`;
    const status = httpStatusField(answer.status);
    if (answer.status === 503 && problemOf(answer) === CONFIGURATION_UNAVAILABLE) {
      yield* needOnDev(routeLimitNeed(route));
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: routeLimitNeed(route),
          fields: { code: CONFIGURATION_UNAVAILABLE, route },
          ...status,
        }),
      );
      return Option.none<ProvenState>();
    }
    const page = pageOf(route, answer);
    if (page.pipe(Option.exists(({ outage }) => outage))) {
      yield* needOnDev(AVAILABILITY_NEED);
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: AVAILABILITY_NEED,
          fields: { route, stock: UNAVAILABLE },
          ...status,
        }),
      );
      return Option.none<ProvenState>();
    }
    const product = runProduct(page, target.productId);
    const stated = product.pipe(Option.flatMap(({ stock }) => Option.fromUndefinedOr(stock)));
    if (Option.isNone(stated)) {
      const { fields, outcome } = classifyAnswer(route, answer);
      yield* record(
        check(PHASE, step, 'FAIL', {
          expected: STATED,
          fields: { ...fields, found: Option.isSome(product), outcome, route },
          ...status,
        }),
      );
      return Option.none<ProvenState>();
    }
    const { state, variants } = stated.value;
    if (state === 'UNKNOWN') {
      const need = variants.length === 0 ? ROSTER_NEED : STOCK_DATA_NEED;
      yield* needOnDev(need);
      yield* record(
        check(PHASE, step, 'BLOCKED', { expected: need, fields: { ...stockFields(stated.value), route }, ...status }),
      );
      return Option.none<ProvenState>();
    }
    yield* record(check(PHASE, step, 'PASS', { fields: { ...stockFields(stated.value), route }, ...status }));
    return Option.some<ProvenState>(state);
  });

/** The in-stock filter keeps the run Product exactly when the stocked listing proved it in stock. */
const recordInStockFilter = (read: GuestRead, target: StockTarget, proven: Option.Option<ProvenState>) =>
  Effect.gen(function* inStockFilter() {
    const step = 'in-stock filter keeps the run Product exactly when it is in stock';
    if (Option.isNone(proven)) {
      yield* record(
        check(PHASE, step, 'BLOCKED', { expected: 'a proven stock state of the run Product on the stocked listing' }),
      );
      return;
    }
    const { value: state } = proven;
    const answer = yield* read(
      LISTING,
      question(target, { filters: { stock: { inStock: true } }, stock: stockQuestion(target) }),
    );
    const page = pageOf(LISTING, answer);
    if (page.pipe(Option.exists(({ outage }) => outage))) {
      yield* needOnDev(AVAILABILITY_NEED);
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: AVAILABILITY_NEED,
          fields: { state, stock: UNAVAILABLE },
          ...httpStatusField(answer.status),
        }),
      );
      return;
    }
    const found = Option.isSome(runProduct(page, target.productId));
    const complete = page.pipe(Option.exists(({ complete: whole }) => whole));
    const kept = state === 'IN_STOCK';
    yield* record(
      check(PHASE, step, complete && found === kept ? 'PASS' : 'FAIL', {
        expected: kept ? 'a complete answer naming the run Product' : 'a complete answer without the run Product',
        fields: { complete, found, outcome: classifyAnswer(LISTING, answer).outcome, state },
        ...httpStatusField(answer.status),
      }),
    );
  });

/** A question that asks no stock carries none: no item states stock and the answer states no stock outage. */
const recordUnstocked = (read: GuestRead, target: StockTarget) =>
  Effect.gen(function* unstocked() {
    const answer = yield* read(LISTING, question(target));
    const page = pageOf(LISTING, answer);
    const found = Option.isSome(runProduct(page, target.productId));
    const carried = page.pipe(
      Option.exists(({ items, outage }) => outage || items.some(({ stock }) => stock !== undefined)),
    );
    yield* record(
      check(PHASE, 'listing without stock carries no stock', found && !carried ? 'PASS' : 'FAIL', {
        expected: 'HTTP 200 naming the run Product, with no stock on any item and no stock outage',
        fields: { carried, found, outcome: classifyAnswer(LISTING, answer).outcome },
        ...httpStatusField(answer.status),
      }),
    );
  });

/**
 * The stock checks of the run Product the storefront serves, in order: stocked listing, stocked Full Search, the
 * in-stock filter (judged on the listing's proven state) and a listing without stock. BLOCKED without that Product.
 */
export const runStockChecks = (read: Option.Option<GuestRead>, target: Option.Option<StockTarget>) =>
  Effect.gen(function* stockChecks() {
    if (Option.isNone(read) || Option.isNone(target)) {
      yield* record(
        check(PHASE, 'storefront stock of the run Product', 'BLOCKED', {
          expected: 'the storefront serving the run Product and a Guest reader',
        }),
      );
      return;
    }
    const proven = yield* recordStocked(read.value, LISTING, target.value);
    yield* recordStocked(read.value, FULL, target.value);
    yield* recordInStockFilter(read.value, target.value, proven);
    yield* recordUnstocked(read.value, target.value);
  });
