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

/** A read whose owner checks the stated profile or Counterparty itself needs no subject read first. */
const ownerCheckedRead = <const Channels extends ChannelRouteDeclaration['channels']>(
  channels: Channels,
  capability: string,
) => ({ channels, form: 'customerRead' as const, ownerCalls: [currentApplication, capability] as const });
const retailProfileRead = (capability: string) => ownerCheckedRead(retailOnly, capability);
const counterpartyRead = (capability: string) => ownerCheckedRead(counterpartyOnly, capability);

/*
 * A change answers a repeat from its owner's record (ADR-0037, decision 4): Customer Context's record of the change
 * under the storefront's key is asked before the owner Action, as the customer. `reads` state the change first.
 */
const customerChangeCommit = `${customerContext}.api.customer-change-commit`;
const recordedChange = <const Channels extends ChannelRouteDeclaration['channels']>(
  channels: Channels,
  slug: string,
  reads: readonly string[] = [],
) => ({
  channels,
  form: 'customerAction' as const,
  ownerCalls: [currentApplication, ...reads, customerChangeCommit, `${customerContext}.${slug}`] as const,
});
const retailChange = (slug: string) => recordedChange(retailOnly, slug);
const counterpartyChange = (slug: string, reads?: readonly string[]) => recordedChange(counterpartyOnly, slug, reads);

const profileRead = `${customerContext}.api.customer-profile-read`;
const addressList = `${customerContext}.api.saved-address-list`;
const addressDetail = `${customerContext}.api.saved-address-detail`;
const addressDefaults = `${customerContext}.api.saved-address-defaults`;
const paymentTermEntitlements = `${customerContext}.api.customer-payment-term-entitlement-read`;
const currentPaymentTerms = 'payment.term-catalog.api.current-payment-terms';
const accessList = `${customerContext}.api.counterparty-commerce-access-list`;
const invitationRead = `${customerContext}.api.counterparty-access-invitation-read`;

/**
 * The signed-in customer's current payment terms: Customer Context answers which terms the stated profile holds, as the
 * customer; Payment Term Catalog then names them, as the storefront workload, and is not asked when there are none.
 */
const paymentTermsRead = <const Channels extends ChannelRouteDeclaration['channels']>(channels: Channels) => ({
  channels,
  form: 'customerRead' as const,
  ownerCalls: [currentApplication, paymentTermEntitlements, currentPaymentTerms] as const,
});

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
  /** A revocation states the named grant as Customer Context lists it in this storefront. */
  'counterparty-access-change.revoke': counterpartyChange('revoke-counterparty-commerce-access', [accessList]),
  'counterparty-access.list': counterpartyRead(accessList),
  'counterparty-address-book.add': counterpartyChange('add-saved-address'),
  'counterparty-address-book.clear-default-billing': counterpartyChange('clear-default-billing-address'),
  'counterparty-address-book.clear-default-delivery': counterpartyChange('clear-default-delivery-destination'),
  'counterparty-address-book.remove': counterpartyChange('remove-saved-address'),
  'counterparty-address-book.set-default-billing': counterpartyChange('set-default-billing-address'),
  'counterparty-address-book.set-default-delivery': counterpartyChange('set-default-delivery-destination'),
  'counterparty-address-book.update': counterpartyChange('update-saved-address'),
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
   * Retail only: anonymous Assortment visibility is decided for B2C (#701). Assortment answers before Catalog, and the
   * price and the availability of a Variant are asked only of a Product that is shown, for a Variant it lists, in the
   * one purchasing context Customer Context issues for the Market Assortment decided.
   */
  'products.availability': {
    channels: retailOnly,
    form: 'publicRead',
    ownerCalls: [
      currentApplication,
      productVisibility,
      catalogProductDetail,
      storefrontPurchasingContext,
      currentAvailability,
    ],
  },
  'products.detail': {
    channels: retailOnly,
    form: 'publicRead',
    ownerCalls: [currentApplication, productVisibility, catalogProductDetail],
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
  /** The display price (ADR-0036); a price no owner verified in time is unverified, never a failure of the route. */
  'products.price': {
    channels: retailOnly,
    form: 'publicRead',
    ownerCalls: [
      currentApplication,
      productVisibility,
      catalogProductDetail,
      storefrontPurchasingContext,
      quantityPreparation,
      currentPricingDecision,
    ],
  },
  'retail-address-book.add': retailChange('add-saved-address'),
  'retail-address-book.clear-default-billing': retailChange('clear-default-billing-address'),
  'retail-address-book.clear-default-delivery': retailChange('clear-default-delivery-destination'),
  'retail-address-book.remove': retailChange('remove-saved-address'),
  'retail-address-book.set-default-billing': retailChange('set-default-billing-address'),
  'retail-address-book.set-default-delivery': retailChange('set-default-delivery-destination'),
  'retail-address-book.update': retailChange('update-saved-address'),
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
  /**
   * The owner Action answers a repeat itself (no change record covers invitations), so no record is asked. Customer
   * Context asks Party Registry for a create and a resend itself, relaying the customer; the edge does not.
   */
  'counterparty-invitation.create': {
    channels: counterpartyOnly,
    form: 'customerAction',
    ownerCalls: [currentApplication, `${customerContext}.create-counterparty-access-invitation`, invitationRead],
  },
  'counterparty-invitation.deliver': {
    channels: counterpartyOnly,
    form: 'customerAction',
    ownerCalls: [currentApplication, `${customerContext}.resend-counterparty-access-invitation`, invitationRead],
  },
  /** The invitation and the delivery its owner recorded, as the customer who may read the Counterparty's access. */
  'counterparty-invitation-detail.read': counterpartyRead(invitationRead),
  'counterparty-invitation.revoke': {
    channels: counterpartyOnly,
    form: 'customerAction',
    ownerCalls: [currentApplication, `${customerContext}.revoke-counterparty-access-invitation`],
  },
  /** Privacy decides the list by the customer's own binding, which it asks Customer Context for itself (#332). */
  'retail-consents.list': {
    channels: retailOnly,
    form: 'customerRead',
    ownerCalls: [currentApplication, 'privacy.core.api.own-consents'],
  },
  /** Privacy compares the revision in `If-Match` and answers a repeat itself; no change record covers Consent. */
  'retail-consent-change.change': {
    channels: retailOnly,
    form: 'customerAction',
    ownerCalls: [currentApplication, 'privacy.core.consent-self-service'],
  },
  /**
   * The invited customer's own acceptance: Customer Context redeems the secret, compares the customer's verified address
   * and runs its claim Action inside that one owner call, and answers a repeat with the same secret itself.
   */
  'invitation-acceptance.accept': {
    channels: counterpartyOnly,
    form: 'customerAction',
    ownerCalls: [currentApplication, `${customerContext}.accept-counterparty-access-invitation`],
  },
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
  /**
   * The same read first: only a term the profile holds is sent, and a term already preferred restates the first
   * request from the stored preference, so the owner Action's own idempotency answers a repeat.
   */
  'retail-payment-term-preference.set': {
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
