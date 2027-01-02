import { Option, Schema, Struct } from 'effect';
import type { HttpApiGroup } from 'effect/http-api';

import { readStorefrontEndpoints } from './annotations.ts';
import { CART_COMPOSITION_OCCURRENCES } from './carts.ts';
import type { StorefrontEndpoint } from './annotations.ts';
import { MAXIMUM_ADDRESS_ALTERNATES } from './host-bindings.ts';
import { StorefrontApi } from './storefront-api.ts';
import type { StorefrontGroups } from './storefront-api.ts';

/** The operation ids of one group, with the HTTP method of each: `<group>.<endpoint>`. */
type OperationsOf<Group> =
  Group extends HttpApiGroup.HttpApiGroup<infer Id, infer Endpoints, infer _TopLevel>
    ? Endpoints extends { readonly identifier: infer Name extends string; readonly method: infer Method }
      ? { readonly id: `${Id}.${Name}`; readonly method: Method }
      : never
    : never;

type Operation = OperationsOf<StorefrontGroups>;

/** `<group>.<endpoint>` of every operation the Storefront API defines, which the compiler reads from its definition. */
export type ChannelRouteKey = Operation['id'];

export const isLocalizedResourceKey = Schema.is(
  Schema.Literals(['products.detail', 'contents.read', 'contents.product-read', 'contents.list']),
);

/** The operations that change something: every one that is not a `GET`, handled as `customerAction` or `publicAction`. */
export type ChangeRouteKey = Extract<Operation, { readonly method: 'DELETE' | 'PATCH' | 'POST' | 'PUT' }>['id'];

/** The operations that read: handled as `publicRead` or `customerRead`, as the definition's actors say. */
export type ReadRouteKey = Extract<Operation, { readonly method: 'GET' }>['id'];

/**
 * The operations that may be a question: a `POST`. The route's `body` says whether one is, and the handler form its
 * definition gives it holds the handler to that (`declaredRoute`).
 */
export type QuestionRouteKey = Extract<Operation, { readonly method: 'POST' }>['id'];

/*
 * The Product list scan. These are constants, not deployment configuration, because they decide what a page may reveal.
 */
/** The candidates of one page, whatever `limit` the storefront stated: as many as one Assortment listing answers. */
export const PRODUCT_SCAN_PAGE_SIZE = 50;
/** The most candidate pages one request examines. */
export const PRODUCT_SCAN_PAGE_BUDGET = 4;
/** Catalog is asked to summarize Products in multiples of this, as far as a page needs them. */
export const PRODUCT_SUMMARY_STEP = 5;
/** One candidate page costs its Catalog and Assortment calls and, at most, one summary call per step of candidates. */
const productScanPageCalls = 2 + Math.ceil(PRODUCT_SCAN_PAGE_SIZE / PRODUCT_SUMMARY_STEP);

/** The most listings one Content request asks; a named Product beyond them is not shown. */
export const CONTENT_VISIBILITY_BATCH_BUDGET = 2;

// Registration and inventory cost two reads. Each language can require Assortment,
// Catalog, Content and up to two Product visibility batches.
export const routingOwnerAttempts = (alternates: boolean) =>
  6 + (alternates ? 1 + MAXIMUM_ADDRESS_ALTERNATES : 1) * (3 + CONTENT_VISIBILITY_BATCH_BUDGET);

/**
 * A Content read asks Assortment, for the Products it names, as often as its listings need: one call is the Content
 * read itself and the rest are the declared owner calls but one.
 */
/**
 * A Cart route asks Catalog, Assortment and Availability once for each occurrence of its candidate, so beside the declared
 * owner calls (one each) it makes two more of each for every occurrence after the first. The first read of the Cart, which
 * learns its revision, is verified by the Cart as the storefront workload before it is read, which is one more call; a
 * transfer reads both Carts that way and issues a context for each side. A candidate that holds a Voucher choice is priced
 * twice, the second Pricing hop being one more attempt of the same declared operation.
 */
const cartOwnerAttempts = (ownerCalls: number, further = 2) =>
  ownerCalls + 3 * (CART_COMPOSITION_OCCURRENCES - 1) + further;

const contentOwnerAttempts = (ownerCalls: number) => ownerCalls - 1 + CONTENT_VISIBILITY_BATCH_BUDGET;

/** The most Markets one Market list answers: Customer Context decides the display currency of each in its own call. */
export const STOREFRONT_MARKETS_BUDGET = 10;

/**
 * The routes that make more owner attempts than they declare owner calls, or fewer. The number is a budget of the edge,
 * not a fact of the definition, so it stays here; a route without an entry makes one attempt per declared owner call.
 */
const ownerAttemptsOf = {
  'cart-changes.add': cartOwnerAttempts,
  'cart-changes.change': cartOwnerAttempts,
  'cart-changes.confirm-price': cartOwnerAttempts,
  'cart-changes.remove': cartOwnerAttempts,
  'cart-changes.repeat-order': (ownerCalls) => cartOwnerAttempts(ownerCalls, 3),
  // A signed-in typed Voucher Code asks Promotion's admission twice: for the candidate it is read against, then for the changed one.
  'cart-changes.set-choice': (ownerCalls) => cartOwnerAttempts(ownerCalls, 4),
  'cart-changes.transfer': (ownerCalls) => cartOwnerAttempts(ownerCalls, 5),
  'carts.checkout-entry': cartOwnerAttempts,
  'carts.read': cartOwnerAttempts,
  // Checkout rests on the same verified Cart read, then asks the Cart's one `checkout` Action.
  'checkout-changes.consent-price': cartOwnerAttempts,
  'checkout-changes.review': cartOwnerAttempts,
  // A submission first reads the Cart on its scope alone, to tell the named open Cart from a closed one.
  'checkout-changes.submit': (ownerCalls) => cartOwnerAttempts(ownerCalls, 5),
  'checkout.read': cartOwnerAttempts,
  'contents.article-image': contentOwnerAttempts,
  'contents.changes': contentOwnerAttempts,
  'contents.list': () => routingOwnerAttempts(false),
  'contents.product-read': () => routingOwnerAttempts(false),
  'contents.read': () => routingOwnerAttempts(false),
  'contents.variant-read': contentOwnerAttempts,
  /** The Market list asks for one display currency per Market, the last declared owner call. */
  'markets.list': (ownerCalls: number) => ownerCalls - 1 + STOREFRONT_MARKETS_BUDGET,
  /** The signed-in customer's subjects: Retail profiles for B2C, Counterparties for B2B, one owner read each. */
  'me.read': () => 2,
  'products.detail': (ownerCalls: number) => Math.max(ownerCalls, routingOwnerAttempts(false)),
  'products.list': () => 2 + PRODUCT_SCAN_PAGE_BUDGET * productScanPageCalls,
  /**
   * A priced Retail listing repeats the proof and Search calls. Beside stock it also asks Availability, in the Market's
   * display purchasing context its pricing already issued, so the priced and stocked listing bounds every other.
   */
  'search.list': (ownerCalls: number) => ownerCalls + 2,
} as const satisfies Partial<Record<ChannelRouteKey, (ownerCalls: number) => number>>;

/** What stock adds to a priced listing: one Availability set read. A priced listing that asks no stock needs less. */
export const LISTING_STOCK_OWNER_ATTEMPTS = 1;

const hasOwnerAttempts = Schema.is(Schema.Literals(Struct.keys(ownerAttemptsOf)));

const { endpoints, gaps } = readStorefrontEndpoints(StorefrontApi);
const byId = new Map(endpoints.map((endpoint) => [endpoint.operationId, endpoint]));
const declared = (key: ChannelRouteKey) => Option.getOrThrow(Option.fromNullishOr(byId.get(key)));

/** Compile against the exact operation set; reject incomplete annotations before accepting any limits. */
export const channelEndpoints: Readonly<Record<ChannelRouteKey, StorefrontEndpoint>> = Option.getOrThrow(
  Option.liftPredicate(
    {
      'cart-changes.add': declared('cart-changes.add'),
      'cart-changes.change': declared('cart-changes.change'),
      'cart-changes.confirm-price': declared('cart-changes.confirm-price'),
      'cart-changes.remove': declared('cart-changes.remove'),
      'cart-changes.repeat-order': declared('cart-changes.repeat-order'),
      'cart-changes.set-choice': declared('cart-changes.set-choice'),
      'cart-changes.transfer': declared('cart-changes.transfer'),
      'carts.checkout-entry': declared('carts.checkout-entry'),
      'carts.read': declared('carts.read'),
      'checkout-changes.consent-price': declared('checkout-changes.consent-price'),
      'checkout-changes.review': declared('checkout-changes.review'),
      'checkout-changes.submit': declared('checkout-changes.submit'),
      'checkout.read': declared('checkout.read'),
      'checkout.submission': declared('checkout.submission'),
      'contents.article-image': declared('contents.article-image'),
      'contents.changes': declared('contents.changes'),
      'contents.list': declared('contents.list'),
      'contents.product-read': declared('contents.product-read'),
      'contents.read': declared('contents.read'),
      'contents.variant-read': declared('contents.variant-read'),
      'context.read': declared('context.read'),
      'counterparty-access-change.grant': declared('counterparty-access-change.grant'),
      'counterparty-access-change.revoke': declared('counterparty-access-change.revoke'),
      'counterparty-access.list': declared('counterparty-access.list'),
      'counterparty-address-book.add': declared('counterparty-address-book.add'),
      'counterparty-address-book.clear-default-billing': declared('counterparty-address-book.clear-default-billing'),
      'counterparty-address-book.clear-default-delivery': declared('counterparty-address-book.clear-default-delivery'),
      'counterparty-address-book.remove': declared('counterparty-address-book.remove'),
      'counterparty-address-book.set-default-billing': declared('counterparty-address-book.set-default-billing'),
      'counterparty-address-book.set-default-delivery': declared('counterparty-address-book.set-default-delivery'),
      'counterparty-address-book.update': declared('counterparty-address-book.update'),
      'counterparty-invitation-detail.read': declared('counterparty-invitation-detail.read'),
      'counterparty-invitation.create': declared('counterparty-invitation.create'),
      'counterparty-invitation.deliver': declared('counterparty-invitation.deliver'),
      'counterparty-invitation.revoke': declared('counterparty-invitation.revoke'),
      'counterparty-payment-terms.read': declared('counterparty-payment-terms.read'),
      'counterparty-profile.address-defaults.read': declared('counterparty-profile.address-defaults.read'),
      'counterparty-profile.address.list': declared('counterparty-profile.address.list'),
      'counterparty-profile.address.read': declared('counterparty-profile.address.read'),
      'counterparty-profile.read': declared('counterparty-profile.read'),
      'customer-enrollment-detail.read': declared('customer-enrollment-detail.read'),
      'customer-enrollments.start': declared('customer-enrollments.start'),
      'invitation-acceptance.accept': declared('invitation-acceptance.accept'),
      'invoices.list': declared('invoices.list'),
      'markets.list': declared('markets.list'),
      'me.read': declared('me.read'),
      // Demo divergence: the demo storefronts' Commerce Portal realm routes (`portal-realm.ts`).
      'portal-account-changes.address-book': declared('portal-account-changes.address-book'),
      'portal-account-changes.consent': declared('portal-account-changes.consent'),
      'portal-account-changes.email-verification': declared('portal-account-changes.email-verification'),
      'portal-account-changes.email-verification-request': declared(
        'portal-account-changes.email-verification-request',
      ),
      'portal-account-changes.enrollment-restart': declared('portal-account-changes.enrollment-restart'),
      'portal-account-changes.enrollment-resumption': declared('portal-account-changes.enrollment-resumption'),
      'portal-account-changes.password': declared('portal-account-changes.password'),
      'portal-account-changes.password-reset': declared('portal-account-changes.password-reset'),
      'portal-account-changes.password-reset-request': declared('portal-account-changes.password-reset-request'),
      'portal-account-changes.profile': declared('portal-account-changes.profile'),
      'portal-account-changes.sign-in': declared('portal-account-changes.sign-in'),
      'portal-account-changes.sign-out': declared('portal-account-changes.sign-out'),
      'portal-account.addresses': declared('portal-account.addresses'),
      'portal-account.consent': declared('portal-account.consent'),
      'portal-account.enrollment': declared('portal-account.enrollment'),
      'portal-account.prices': declared('portal-account.prices'),
      'portal-account.profile': declared('portal-account.profile'),
      'portal-account.session': declared('portal-account.session'),
      'products.availability': declared('products.availability'),
      'products.b2b-availability': declared('products.b2b-availability'),
      'products.b2b-detail': declared('products.b2b-detail'),
      'products.b2b-price': declared('products.b2b-price'),
      'products.detail': declared('products.detail'),
      'products.list': declared('products.list'),
      'products.price': declared('products.price'),
      'retail-address-book.add': declared('retail-address-book.add'),
      'retail-address-book.clear-default-billing': declared('retail-address-book.clear-default-billing'),
      'retail-address-book.clear-default-delivery': declared('retail-address-book.clear-default-delivery'),
      'retail-address-book.remove': declared('retail-address-book.remove'),
      'retail-address-book.set-default-billing': declared('retail-address-book.set-default-billing'),
      'retail-address-book.set-default-delivery': declared('retail-address-book.set-default-delivery'),
      'retail-address-book.update': declared('retail-address-book.update'),
      'retail-consent-change.change': declared('retail-consent-change.change'),
      'retail-consents.list': declared('retail-consents.list'),
      'retail-payment-term-preference.clear': declared('retail-payment-term-preference.clear'),
      'retail-payment-term-preference.set': declared('retail-payment-term-preference.set'),
      'retail-payment-terms.read': declared('retail-payment-terms.read'),
      'retail-product-price.read': declared('retail-product-price.read'),
      'retail-profile.address-defaults.read': declared('retail-profile.address-defaults.read'),
      'retail-profile.address.list': declared('retail-profile.address.list'),
      'retail-profile.address.read': declared('retail-profile.address.read'),
      'retail-profile.read': declared('retail-profile.read'),
      'search.full': declared('search.full'),
      'search.list': declared('search.list'),
      'search.preview': declared('search.preview'),
      'search.suggestions': declared('search.suggestions'),
      // Demo divergence: the demo storefronts' groups (`demo-storefront-groups.ts`).
      'storefront-catalog-reads.inventory-on-hand': declared('storefront-catalog-reads.inventory-on-hand'),
      'storefront-catalog-reads.market-catalog': declared('storefront-catalog-reads.market-catalog'),
      'storefront-catalog-reads.media': declared('storefront-catalog-reads.media'),
      'storefront-catalog-reads.prices': declared('storefront-catalog-reads.prices'),
      'storefront-catalog-reads.product-facts': declared('storefront-catalog-reads.product-facts'),
      'storefront-catalog-reads.product-groups': declared('storefront-catalog-reads.product-groups'),
      'storefront-catalog-reads.stock': declared('storefront-catalog-reads.stock'),
      'storefront-inquiries.submit': declared('storefront-inquiries.submit'),
      'storefront-live-changes.changes': declared('storefront-live-changes.changes'),
      'storefront-merchandise.customer-carts': declared('storefront-merchandise.customer-carts'),
      'storefront-merchandise.customer-orders': declared('storefront-merchandise.customer-orders'),
      'storefront-merchandise.customer-orders-currency': declared('storefront-merchandise.customer-orders-currency'),
      'storefront-merchandise.homepage-sections': declared('storefront-merchandise.homepage-sections'),
      'storefront-merchandise.media': declared('storefront-merchandise.media'),
      'storefront-merchandise.order-document': declared('storefront-merchandise.order-document'),
      'storefront-merchandise.records': declared('storefront-merchandise.records'),
      'storefront-merchandise.records-currency': declared('storefront-merchandise.records-currency'),
      'storefront-orders.place': declared('storefront-orders.place'),
      'storefront-orders.place-currency': declared('storefront-orders.place-currency'),
      'storefront-orders.record-feed-run': declared('storefront-orders.record-feed-run'),
      'storefront-orders.save-carts': declared('storefront-orders.save-carts'),
      'storefront-orders.withdraw': declared('storefront-orders.withdraw'),
    },
    () => gaps.length === 0,
  ),
);

export const channelRouteKeys = Struct.keys(channelEndpoints);

/** Minimum request budget: one call per owner operation unless this route has a different fan-out. */
export const channelRouteOwnerAttempts = (routeKey: ChannelRouteKey): number => {
  const calls = channelEndpoints[routeKey].annotations.ownerOperations.length;
  return hasOwnerAttempts(routeKey) ? ownerAttemptsOf[routeKey](calls) : calls;
};

const listingRouteKey: ChannelRouteKey = 'search.list';

/**
 * The owner attempts one listing question checks before it asks any owner. Only a priced listing that also asks stock
 * needs the route's whole budget; a priced listing alone, and a Guest or unpriced stocked one, fit one Availability read
 * fewer, so a deployment still budgeted for them answers them as before.
 */
export const listingQuestionOwnerAttempts = ({
  priced,
  stocked,
}: {
  readonly priced: boolean;
  readonly stocked: boolean;
}): number => channelRouteOwnerAttempts(listingRouteKey) - (priced && stocked ? 0 : LISTING_STOCK_OWNER_ATTEMPTS);

const positive = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * The most bytes of a change body the server keeps for the route to read, ahead of any authentication. A route's
 * configured body limit may not exceed it, so the limit alone decides what the route accepts. `server/modern.server.ts`
 * states the same number.
 */
export const CHANGE_BODY_CEILING_BYTES = 65_536;

/**
 * The deadline, body size and owner attempt budget of one route. They come from required deployment
 * configuration set from measurement: there is no default and no unlimited value.
 */
const ChannelRouteLimitSchema = Schema.Struct({
  deadlineMillis: positive,
  maxBodyBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(CHANGE_BODY_CEILING_BYTES),
  ),
  maxOwnerAttempts: positive,
});

/**
 * The fewest owner attempts a route may be deployed with: its declared owner attempts. Only the listing and Full Search
 * may be deployed below their priced or stocked budget: a question without prices or stock, a Guest's or a business
 * buyer's, needs Registry, proof and Search. A stocked or priced question checks its full budget when it is asked.
 */
const minimumOwnerAttempts = (routeKey: ChannelRouteKey) =>
  routeKey === listingRouteKey || routeKey === 'search.full' ? 3 : channelRouteOwnerAttempts(routeKey);

const attemptBudgetCovers = (routeKey: ChannelRouteKey, { maxOwnerAttempts }: { readonly maxOwnerAttempts: number }) =>
  maxOwnerAttempts >= minimumOwnerAttempts(routeKey);
const attemptBudgetMessage = 'An owner attempt budget must cover the owner calls of its route';

export const ChannelRouteLimitsSchema = Schema.Record(Schema.Literals(channelRouteKeys), ChannelRouteLimitSchema).check(
  Schema.makeFilter((limits) =>
    channelRouteKeys.every((routeKey) => attemptBudgetCovers(routeKey, limits[routeKey]))
      ? undefined
      : attemptBudgetMessage,
  ),
);

export const decodeRouteLimit = (routeKey: ChannelRouteKey) =>
  Schema.decodeUnknownEffect(
    ChannelRouteLimitSchema.check(
      Schema.makeFilter((limit) => (attemptBudgetCovers(routeKey, limit) ? undefined : attemptBudgetMessage)),
    ),
  );
