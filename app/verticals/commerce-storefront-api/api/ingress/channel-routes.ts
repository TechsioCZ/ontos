import type { StorefrontChannel } from '@app/commerce-storefront-api-contracts';
import { Config, Effect, Schema, Struct } from 'effect';

/**
 * What every route of the edge must declare before it may be mounted: the adapter form, the
 * mandatory Channels and the owner capabilities one request may call. Declaring a route here mounts
 * nothing.
 */
interface ChannelRouteDeclaration {
  readonly channels: readonly [StorefrontChannel, ...StorefrontChannel[]];
  readonly form: 'customerAction' | 'customerRead' | 'publicRead';
  /**
   * The most owner attempts one request makes, where it calls a declared owner more than once, or only some of the
   * declared ones.
   */
  readonly ownerAttempts?: number;
  readonly ownerCalls: readonly [string, ...string[]];
}

const currentApplication = 'commerce.storefront-registry.api.current-storefront-application';
const portalSubjects = 'commerce.customer-context.api.portal-access-subjects';
const portalCounterpartySubjects = 'commerce.customer-context.api.portal-counterparty-subjects';
const customerContext = 'commerce.customer-context';

const both = ['B2C', 'B2B'] as const;
const retailOnly = ['B2C'] as const;
const counterpartyOnly = ['B2B'] as const;

/** A route whose owner checks the stated profile or Counterparty itself needs no subject read first. */
const ownerCheckedRoute = <
  const Channels extends ChannelRouteDeclaration['channels'],
  const Form extends 'customerAction' | 'customerRead',
>(
  channels: Channels,
  form: Form,
  capability: string,
) => ({ channels, form, ownerCalls: [currentApplication, capability] as const });
const retailProfileRead = (capability: string) => ownerCheckedRoute(retailOnly, 'customerRead', capability);
const retailChange = (slug: string) => ownerCheckedRoute(retailOnly, 'customerAction', `${customerContext}.${slug}`);
const counterpartyRead = (capability: string) => ownerCheckedRoute(counterpartyOnly, 'customerRead', capability);
const counterpartyChange = (slug: string) =>
  ownerCheckedRoute(counterpartyOnly, 'customerAction', `${customerContext}.${slug}`);

const profileRead = `${customerContext}.api.customer-profile-read`;
const addressList = `${customerContext}.api.saved-address-list`;
const addressDetail = `${customerContext}.api.saved-address-detail`;
const addressDefaults = `${customerContext}.api.saved-address-defaults`;
const paymentTermEntitlements = `${customerContext}.api.customer-payment-term-entitlement-read`;
const currentPaymentTerms = 'payment.term-catalog.api.current-payment-terms';

/**
 * The signed-in customer's current payment terms: Customer Context answers which terms the stated profile holds, as the
 * customer; Payment Term Catalog then names them, as the storefront workload, and is not asked when there are none.
 */
const paymentTermsRead = <const Channels extends ChannelRouteDeclaration['channels']>(channels: Channels) => ({
  channels,
  form: 'customerRead' as const,
  ownerCalls: [currentApplication, paymentTermEntitlements, currentPaymentTerms] as const,
});

/*
 * What happened to a change the customer already sent (#1423): the change's owner reads its own record of exactly that
 * change for that customer. Nothing is dispatched, and one request asks one owner.
 */
const customerChangeCommit = `${customerContext}.api.customer-change-commit`;
const counterpartyChangeResolution = counterpartyRead(customerChangeCommit);

const catalogProductPage = 'commerce.catalog.api.customer-product-page';
const catalogProductDetail = 'commerce.catalog.api.customer-product-detail';
const productListing = 'commerce.assortment.api.storefront-product-listing';
const productVisibility = 'commerce.assortment.api.storefront-product-visibility';
const currentAvailability = 'commerce.availability.api.current-availability';
const storefrontPurchasingContext = 'commerce.customer-context.api.storefront-purchasing-context';
const customerPurchasingContext = 'commerce.customer-context.api.customer-purchasing-context';
const quantityPreparation = 'commerce.catalog.api.quantity-preparation';
const currentPricingDecision = 'commerce.pricing.api.current-pricing-decision';

/*
 * The Product list scan. These are constants, not deployment configuration, because they decide what a page may reveal.
 */
/** The candidates of one page, whatever `limit` the storefront stated: as many as one Assortment listing answers. */
export const PRODUCT_SCAN_PAGE_SIZE = 50;
/** The most candidate pages one request examines. */
export const PRODUCT_SCAN_PAGE_BUDGET = 4;
/** Catalog is asked to summarize Products in multiples of this, as far as a page needs them. */
export const PRODUCT_SUMMARY_STEP = 5;
/** The most Products of one Catalog summary call, which assesses them together. */
export const PRODUCT_SUMMARY_BATCH_SIZE = 25;
/** One candidate page costs its Catalog and Assortment calls and, at most, one summary call per step of candidates. */
const productScanPageCalls = 2 + Math.ceil(PRODUCT_SCAN_PAGE_SIZE / PRODUCT_SUMMARY_STEP);

const publishedContent = 'commerce.content.api.published-content';
const publishedContentSet = 'commerce.content.api.published-content-set';
const contentChanges = 'commerce.content.api.content-changes';
/** The most Products one Assortment listing decides, which is how a Content answer's named Products are asked. */
export const CONTENT_VISIBILITY_BATCH_SIZE = 50;
/** The most listings one Content request asks; a named Product beyond them is not shown. */
export const CONTENT_VISIBILITY_BATCH_BUDGET = 2;

/**
 * One Content read of the storefront, for the Tenant context only (D23-G16), then Assortment for the Products it names.
 * A read about a Product first asks Assortment and Catalog about that Product.
 */
const contentRead = (ownerCalls: readonly [string, ...string[]]) => ({
  channels: retailOnly,
  form: 'publicRead' as const,
  ownerAttempts: ownerCalls.length - 1 + CONTENT_VISIBILITY_BATCH_BUDGET,
  ownerCalls,
});
const subjectContentRead = contentRead([
  currentApplication,
  productVisibility,
  catalogProductDetail,
  publishedContent,
  productListing,
]);

/** The routes the design marks publishable; blocked and deferred operations have no entry. */
export const channelRoutes = {
  'context.read': {
    channels: both,
    form: 'publicRead',
    ownerCalls: [currentApplication, `${customerContext}.api.market-bootstrap-resolution`],
  },
  'counterparty-access-change.grant': counterpartyChange('grant-counterparty-commerce-access'),
  'counterparty-access-change.revoke': counterpartyChange('revoke-counterparty-commerce-access'),
  'counterparty-access.list': counterpartyRead(`${customerContext}.api.counterparty-commerce-access-list`),
  'counterparty-address-book.add': counterpartyChange('add-saved-address'),
  'counterparty-address-book.clear-default-billing': counterpartyChange('clear-default-billing-address'),
  'counterparty-address-book.clear-default-delivery': counterpartyChange('clear-default-delivery-destination'),
  'counterparty-address-book.remove': counterpartyChange('remove-saved-address'),
  'counterparty-address-book.set-default-billing': counterpartyChange('set-default-billing-address'),
  'counterparty-address-book.set-default-delivery': counterpartyChange('set-default-delivery-destination'),
  'counterparty-address-book.update': counterpartyChange('update-saved-address'),
  'counterparty-change-resolution.access': counterpartyChangeResolution,
  'counterparty-change-resolution.profile': counterpartyChangeResolution,
  'counterparty-payment-terms.read': paymentTermsRead(counterpartyOnly),
  'counterparty-profile.address-defaults.read': counterpartyRead(addressDefaults),
  'counterparty-profile.address.list': counterpartyRead(addressList),
  'counterparty-profile.address.read': counterpartyRead(addressDetail),
  'counterparty-profile.read': counterpartyRead(profileRead),
  /** The signed-in customer's subjects: Retail profiles for B2C, Counterparties for B2B, one owner read each. */
  'me.read': {
    channels: both,
    form: 'customerRead',
    ownerAttempts: 2,
    ownerCalls: [currentApplication, portalSubjects, portalCounterpartySubjects],
  },
  /**
   * Retail only: anonymous Assortment visibility is decided for B2C (#701). Assortment answers before Catalog.
   * Availability and the display price (ADR-0036) are asked last, only when the storefront asks about an exact
   * purchase, for the one purchasing context Customer Context issues then; a failure of any of them never fails the
   * Product.
   */
  'products.detail': {
    channels: retailOnly,
    form: 'publicRead',
    ownerCalls: [
      currentApplication,
      productVisibility,
      catalogProductDetail,
      storefrontPurchasingContext,
      currentAvailability,
      quantityPreparation,
      currentPricingDecision,
    ],
  },
  /**
   * Catalog pages of candidates, of which Assortment names the disclosable ones and Catalog then summarizes those it
   * lists, until one page is filled.
   */
  'products.list': {
    channels: retailOnly,
    form: 'publicRead',
    ownerAttempts: 1 + PRODUCT_SCAN_PAGE_BUDGET * productScanPageCalls,
    ownerCalls: [currentApplication, catalogProductPage, productListing],
  },
  'retail-address-book.add': retailChange('add-saved-address'),
  'retail-address-book.clear-default-billing': retailChange('clear-default-billing-address'),
  'retail-address-book.clear-default-delivery': retailChange('clear-default-delivery-destination'),
  'retail-address-book.remove': retailChange('remove-saved-address'),
  'retail-address-book.set-default-billing': retailChange('set-default-billing-address'),
  'retail-address-book.set-default-delivery': retailChange('set-default-delivery-destination'),
  'retail-address-book.update': retailChange('update-saved-address'),
  'retail-change-resolution.resolve': {
    channels: retailOnly,
    form: 'customerRead',
    ownerAttempts: 2,
    ownerCalls: [currentApplication, customerChangeCommit],
  },
  'retail-payment-terms.read': paymentTermsRead(retailOnly),
  /**
   * A signed-in Retail customer's display price (ADR-0036), only for a Product the public visibility already shows.
   * Customer Context issues the customer's own context and Pricing is asked as the customer.
   */
  'contents.changes': contentRead([currentApplication, contentChanges, productListing]),
  'contents.list': contentRead([currentApplication, publishedContentSet, productListing]),
  'contents.product-read': subjectContentRead,
  'contents.read': contentRead([currentApplication, publishedContent, productListing]),
  'contents.variant-read': subjectContentRead,
  'retail-product-price.read': {
    channels: retailOnly,
    form: 'customerRead',
    ownerCalls: [
      currentApplication,
      productVisibility,
      catalogProductDetail,
      storefrontPurchasingContext,
      customerPurchasingContext,
      quantityPreparation,
      currentPricingDecision,
    ],
  },
  'retail-profile.address-defaults.read': retailProfileRead(addressDefaults),
  'retail-profile.address.list': retailProfileRead(addressList),
  'retail-profile.address.read': retailProfileRead(addressDetail),
  'retail-profile.read': retailProfileRead(profileRead),
  /** Customer Context answers a repeat itself; no change lookup covers invitations. */
  'counterparty-invitation.revoke': counterpartyChange('revoke-counterparty-access-invitation'),
  /**
   * The revision in `If-Match` is the payment terms revision: Customer Context's read says whether a preference is
   * held at all, so a repeat after a committed clear answers `204` too, and only then is the change forwarded.
   */
  'retail-payment-term-preference.clear': {
    channels: retailOnly,
    form: 'customerAction',
    ownerCalls: [
      currentApplication,
      paymentTermEntitlements,
      `${customerContext}.change-retail-payment-term-preference`,
    ],
  },
} as const satisfies Record<string, ChannelRouteDeclaration>;

export type ChannelRouteKey = keyof typeof channelRoutes;

export const channelRouteKeys = Struct.keys(channelRoutes);

/** The least owner attempt budget a route's configuration may state. */
export const channelRouteOwnerAttempts = (routeKey: ChannelRouteKey): number => {
  const { ownerAttempts, ownerCalls }: ChannelRouteDeclaration = channelRoutes[routeKey];
  return ownerAttempts ?? ownerCalls.length;
};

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

const attemptBudgetCovers = (routeKey: ChannelRouteKey, { maxOwnerAttempts }: { readonly maxOwnerAttempts: number }) =>
  maxOwnerAttempts >= channelRouteOwnerAttempts(routeKey);
const attemptBudgetMessage = 'An owner attempt budget must cover the owner calls of its route';

export const ChannelRouteLimitsSchema = Schema.Record(Schema.Literals(channelRouteKeys), ChannelRouteLimitSchema).check(
  Schema.makeFilter((limits) =>
    channelRouteKeys.every((routeKey) => attemptBudgetCovers(routeKey, limits[routeKey]))
      ? undefined
      : attemptBudgetMessage,
  ),
);

/**
 * One entry of the deployment document as written: an object of scalars, not yet the limit of its route. A member that
 * is not a scalar fails the whole document; a missing or unusable entry fails only its own route (`decodeRouteLimit`).
 */
const RouteLimitEntrySchema = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);

const routeLimitsDocument = Config.schema(
  Schema.fromJsonString(Schema.Record(Schema.String, RouteLimitEntrySchema)),
  'ONTOS_STOREFRONT_ROUTE_LIMITS',
);

const decodeRouteLimit = (routeKey: ChannelRouteKey) =>
  Schema.decodeUnknownEffect(
    ChannelRouteLimitSchema.check(
      Schema.makeFilter((limit) => (attemptBudgetCovers(routeKey, limit) ? undefined : attemptBudgetMessage)),
    ),
  );

/**
 * The limits of one route, read from the deployment document per request. Only the entry of this route has to be
 * present and usable, so a missing or invalid entry never takes down another route.
 */
export const channelRouteLimits = (routeKey: ChannelRouteKey) =>
  routeLimitsDocument.pipe(
    Effect.flatMap((document) =>
      decodeRouteLimit(routeKey)(document[routeKey]).pipe(Effect.mapError((cause) => new Config.ConfigError(cause))),
    ),
  );
