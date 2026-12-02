import type { StorefrontProblemCode } from './error-catalogue.ts';
import type { StorefrontChannel } from './request-headers.ts';

interface StorefrontRouteInventoryEntry {
  readonly actors: readonly ('b2b' | 'guest' | 'retail')[];
  readonly channels: readonly StorefrontChannel[];
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly method: 'DELETE' | 'GET' | 'POST' | 'PUT';
  readonly ownerOperations: readonly string[];
  readonly path: `/storefront/v${number}/${string}`;
  readonly permission: string;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly requestHeaders: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: string;
}

/** The refusals every route of a signed-in customer can answer before its owner is asked. */
const customerBoundaryCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'PROFILE_ACCESS_DENIED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const customerReadCodes = [
  ...customerBoundaryCodes,
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_DATA_UNAVAILABLE',
  'CUSTOMER_SESSION_REQUIRED',
  'OWNER_SERVICE_TIMEOUT',
] as const satisfies readonly StorefrontProblemCode[];

const customerRequestHeaders = [
  'authorization',
  'ontos-channel',
  'ontos-customer-session',
  'x-correlation-id',
  'traceparent',
] as const;
const CUSTOMER_CONTEXT = 'commerce.customer-context';
const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';

/** Retail customers act on `B2C` only and Counterparty representatives on `B2B` only. */
const retail = { actors: ['retail'] as const, channels: ['B2C'] as const };
const counterparty = { actors: ['b2b'] as const, channels: ['B2B'] as const };
type CustomerAudience = typeof counterparty | typeof retail;

/** One owner read of the signed-in customer. */
const customerReadRoute = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  readonly audience: CustomerAudience;
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly path: Path;
  readonly permission: string;
  readonly purpose: string;
  readonly read: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  ...entry.audience,
  errorCodes: [...entry.errorCodes].toSorted(),
  method: 'GET' as const,
  ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.api.${entry.read}`],
  path: entry.path,
  permission: entry.permission,
  purpose: entry.purpose,
  requestFields: entry.requestFields,
  requestHeaders: customerRequestHeaders,
  responseFields: entry.responseFields,
  routeKey: entry.routeKey,
});

const PRODUCT_LISTING = 'commerce.assortment.api.storefront-product-listing';
const PRODUCT_VISIBILITY = 'commerce.assortment.api.storefront-product-visibility';
const CATALOG_PRODUCT_PAGE = 'commerce.catalog.api.customer-product-page';
const CURRENT_AVAILABILITY = 'commerce.availability.api.current-availability';
const STOREFRONT_PURCHASING_CONTEXT = 'commerce.customer-context.api.storefront-purchasing-context';
const CATALOG_PRODUCT_DETAIL = 'commerce.catalog.api.customer-product-detail';
const CUSTOMER_PURCHASING_CONTEXT = 'commerce.customer-context.api.customer-purchasing-context';
const QUANTITY_PREPARATION = 'commerce.catalog.api.quantity-preparation';
const PRICING_DECISION = 'commerce.pricing.api.current-pricing-decision';

/** The refusals of both anonymous Product routes. */
const anonymousProductCodes = [
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'MARKET_SELECTION_REQUIRED',
  'MARKET_UNAVAILABLE_FOR_SELECTION',
  'OWNER_SERVICE_TIMEOUT',
  'PRODUCT_DATA_UNAVAILABLE',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

/** One public Product read of the storefront's own credential, without a customer session. */
const anonymousProductRead = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly path: Path;
  readonly purpose: string;
  /** The owner reads after the Current application, in call order. */
  readonly reads: readonly string[];
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  actors: ['guest'] as const,
  channels: ['B2C'] as const,
  errorCodes: [...entry.errorCodes].toSorted(),
  method: 'GET' as const,
  ownerOperations: [CURRENT_APPLICATION, ...entry.reads],
  path: entry.path,
  permission: 'commerce.storefront-client workload admitted by each owner accessActor',
  purpose: entry.purpose,
  requestFields: entry.requestFields,
  requestHeaders: customerRequestHeaders.filter((header) => header !== 'ontos-customer-session'),
  responseFields: entry.responseFields,
  routeKey: entry.routeKey,
});

/** Every saved address change is one owner Action, so all seven can answer the same refusals. */
const addressChangeCodes = [
  ...customerBoundaryCodes,
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'CUSTOMER_DATA_NOT_FOUND',
  'SAVED_ADDRESS_RECONCILIATION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

/** One change of the signed-in customer, forwarded once with the storefront's idempotency key. */
const customerChange = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  /** The owner's Action key without the module prefix. */
  readonly action: string;
  readonly audience: CustomerAudience;
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly method: 'POST' | 'PUT';
  readonly path: Path;
  readonly permission: string;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  ...entry.audience,
  errorCodes: [...entry.errorCodes].toSorted(),
  method: entry.method,
  ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.${entry.action}`],
  path: entry.path,
  permission: entry.permission,
  purpose: entry.purpose,
  requestFields: entry.requestFields,
  requestHeaders: [...customerRequestHeaders, 'idempotency-key'],
  responseFields: entry.responseFields,
  routeKey: entry.routeKey,
});

/** One Retail saved address change of the signed-in customer. */
const retailAddressChange = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  /** The owner's declared access key, without the module prefix. */
  readonly accessKey: string;
  readonly action: string;
  readonly method: 'POST' | 'PUT';
  readonly path: Path;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) =>
  customerChange({
    ...entry,
    audience: retail,
    errorCodes: addressChangeCodes,
    permission: `${CUSTOMER_CONTEXT}.${entry.accessKey}; Retail grant retail.address_book.manage on the bound profile`,
  });

const COUNTERPARTY_PATH = '/storefront/v1/counterparties/:counterpartyId';
const COUNTERPARTY_PROFILE_PATH = `${COUNTERPARTY_PATH}/profiles/:profileId` as const;
const counterpartyAddressFields = ['counterpartyId', 'profileId'] as const;

/** One saved address change in a Counterparty's shared address book. */
const counterpartyAddressChange = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  readonly accessKey: string;
  readonly action: string;
  readonly method: 'POST' | 'PUT';
  readonly path: Path;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) =>
  customerChange({
    ...entry,
    audience: counterparty,
    errorCodes: addressChangeCodes,
    permission: `${CUSTOMER_CONTEXT}.${entry.accessKey}; Counterparty-wide permission counterparty.address_book.manage on the named Counterparty`,
    requestFields: [...entry.requestFields, ...counterpartyAddressFields].toSorted(),
  });

/** An access change names no profile or saved address, and its owner may answer a rate limit. */
const accessChangeCodes = [
  ...customerBoundaryCodes,
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
] as const satisfies readonly StorefrontProblemCode[];

/** The revision, the held terms and the preferred one of one profile. */
const paymentTermsFields = ['preference', 'profileId', 'revision', 'terms'] as const;

/** One read of a profile's current payment terms: its owner as the customer, then the catalog's names. */
const paymentTermsRead = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  readonly audience: CustomerAudience;
  readonly path: Path;
  readonly permission: string;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => {
  const owned = customerReadRoute({
    ...entry,
    errorCodes: customerReadCodes,
    permission: `${entry.permission}; then the commerce.storefront-client workload admitted by Payment Term Catalog`,
    read: 'customer-payment-term-entitlement-read',
  });
  return { ...owned, ownerOperations: [...owned.ownerOperations, 'payment.term-catalog.api.current-payment-terms'] };
};

/** The withdrawal names no saved record: one refusal covers every scope that cannot be withdrawn. */
const consentWithdrawalCodes = [
  ...customerBoundaryCodes,
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'CONSENT_UPDATE_REJECTED',
] as const satisfies readonly StorefrontProblemCode[];

const ownConsentPermission = (capability: string) =>
  `privacy.core.own-consent.${capability}; Privacy then asks Customer Context for the customer’s own Active binding with Retail grant retail.consent.manage on the profile, and Party Registry whether its Party is a current person`;

/** What happened to a change already sent; the owner alone finds it, and nothing is sent to an Action. */
const changeResolutionRoute = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  readonly audience: CustomerAudience;
  readonly ownerOperations: readonly string[];
  readonly path: Path;
  readonly requestFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  ...entry.audience,
  errorCodes: [...customerReadCodes].toSorted(),
  method: 'POST' as const,
  ownerOperations: entry.ownerOperations,
  path: entry.path,
  permission:
    'the portal role’s change lookup capability (commerce.customer-context.customer-change-commit.read, privacy.core.own-change-commit.read); the signed-in customer’s own invocation only (same Tenant, company, Principal, Action and content), also after the change’s own Permission was revoked',
  purpose:
    'States whether a change sent under an Idempotency-Key is committed, still open or rejected. The caller states the change again; anything else under that key answers like not found. Only an open change may be sent again.',
  requestFields: entry.requestFields,
  requestHeaders: [...customerRequestHeaders],
  responseFields: ['invocationId', 'retryCommand', 'state'],
  routeKey: entry.routeKey,
});

/**
 * The versioned record of every published route (#1414, AC-01): what it is for, who may call it, what it accepts
 * and answers, which owner operations decide it and with which permission, and its public refusals. A route is
 * published only together with its entry; any change to a published route changes it and, if incompatible, the path
 * version.
 */
export const storefrontRouteInventory = {
  routes: [
    {
      actors: ['guest'],
      channels: ['B2C', 'B2B'],
      errorCodes: [
        'AUTHORIZATION_UNAVAILABLE',
        'CUSTOMER_SESSION_INVALID',
        'INTERNAL_ERROR',
        'MARKET_UNAVAILABLE_FOR_SELECTION',
        'OWNER_SERVICE_TIMEOUT',
        'REQUEST_INVALID',
        'REQUEST_LIMIT_EXCEEDED',
        'REQUEST_TOO_LARGE',
        'STOREFRONT_AUTHENTICATION_FAILED',
        'STOREFRONT_CHANNEL_FORBIDDEN',
        'STOREFRONT_CONFIGURATION_UNAVAILABLE',
        'STOREFRONT_NOT_CURRENT',
        'STOREFRONT_NOT_PERMITTED',
      ],
      method: 'GET',
      ownerOperations: [
        'commerce.storefront-registry.api.current-storefront-application',
        'commerce.customer-context.api.market-bootstrap-resolution',
      ],
      path: '/storefront/v1/context',
      /** The storefront workload, delegated through the edge; no customer permission is involved. */
      permission: 'commerce.storefront-client workload admitted by each owner accessActor',
      purpose: 'The Current Commerce Market context of the storefront for its Channel and Selling Legal Entity.',
      requestFields: ['marketId', 'sellingLegalEntityId'],
      requestHeaders: ['authorization', 'ontos-channel', 'x-correlation-id', 'traceparent'],
      responseFields: ['channel', 'choices', 'market', 'status'],
      routeKey: 'context.read',
    },
    anonymousProductRead({
      errorCodes: anonymousProductCodes,
      path: '/storefront/v1/products',
      purpose:
        'The Products of one page that an anonymous visitor of the storefront may see. Never a complete or counted set. Only when the bounded candidate scan of a request ends first may a page be short or empty and still carry a cursor.',
      reads: [CATALOG_PRODUCT_PAGE, PRODUCT_LISTING],
      requestFields: ['cursor', 'limit', 'locale', 'marketId'],
      responseFields: ['channel', 'items', 'listing', 'nextCursor', 'visibilityContext'],
      routeKey: 'products.list',
    }),
    anonymousProductRead({
      errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
      path: '/storefront/v1/products/:productId',
      purpose:
        'One Product an anonymous visitor of the storefront may see, with the informational availability and the display price of an exact purchase when asked. A hidden and an absent Product answer the same refusal.',
      reads: [
        PRODUCT_VISIBILITY,
        CATALOG_PRODUCT_DETAIL,
        STOREFRONT_PURCHASING_CONTEXT,
        CURRENT_AVAILABILITY,
        QUANTITY_PREPARATION,
        PRICING_DECISION,
      ],
      requestFields: ['locale', 'marketId', 'productId', 'quantity', 'unitId', 'variantId'],
      responseFields: [
        'availability',
        'channel',
        'description',
        'locale',
        'name',
        'notices',
        'price',
        'productId',
        'variants',
        'visibilityContext',
      ],
      routeKey: 'products.detail',
    }),
    {
      actors: ['retail', 'b2b'],
      channels: ['B2C', 'B2B'],
      errorCodes: [...customerReadCodes, 'PROFILE_RECONCILIATION_REQUIRED' as const].toSorted(),
      method: 'GET',
      ownerOperations: [
        CURRENT_APPLICATION,
        `${CUSTOMER_CONTEXT}.api.portal-access-subjects`,
        `${CUSTOMER_CONTEXT}.api.portal-counterparty-subjects`,
      ],
      path: '/storefront/v1/me',
      permission: `B2C: ${CUSTOMER_CONTEXT}.portal-access-subjects.read; a profile is listed only with the customer’s own Active binding and Retail grant retail.profile.read on it. B2B: ${CUSTOMER_CONTEXT}.portal-counterparty-subjects.read; a Counterparty is listed only with the customer’s own Active Counterparty Commerce Access grant for it, Counterparty-wide or for this storefront`,
      purpose:
        'The subjects the signed-in customer may currently use in the Selling Legal Entity of the token: Retail profiles on B2C, Counterparties with the customer’s own permissions on B2B. One owner read per request, chosen by the Channel. An empty list is a customer admitted to the company with no such subject; no Party or binding fact is published.',
      requestFields: [],
      requestHeaders: customerRequestHeaders,
      responseFields: ['counterparties', 'retailProfiles'],
      routeKey: 'me.read',
    },
    customerReadRoute({
      audience: retail,
      errorCodes: [...customerReadCodes, 'PROFILE_RECONCILIATION_REQUIRED'],
      path: '/storefront/v1/retail-profiles/:profileId',
      permission: `${CUSTOMER_CONTEXT}.customer-profile.read; Retail grant retail.profile.read on the bound profile`,
      purpose: 'The state of the signed-in customer’s own Retail profile. No Party fact is published.',
      read: 'customer-profile-read',
      requestFields: ['profileId'],
      responseFields: ['completeness', 'profileId', 'revision', 'state', 'unavailableSections'],
      routeKey: 'retail-profile.read',
    }),
    customerReadRoute({
      audience: retail,
      errorCodes: customerReadCodes,
      path: '/storefront/v1/retail-profiles/:profileId/addresses',
      permission: `${CUSTOMER_CONTEXT}.saved-address.list and ${CUSTOMER_CONTEXT}.saved-address-list.personal.read; Retail grant retail.address_book.use on the bound profile`,
      purpose: 'The saved addresses of the signed-in customer’s own Retail profile.',
      read: 'saved-address-list',
      requestFields: ['profileId'],
      responseFields: ['addresses'],
      routeKey: 'retail-profile.address.list',
    }),
    customerReadRoute({
      audience: retail,
      errorCodes: customerReadCodes,
      path: '/storefront/v1/retail-profiles/:profileId/addresses/:addressId',
      permission: `${CUSTOMER_CONTEXT}.saved-address.read and ${CUSTOMER_CONTEXT}.saved-address-detail.personal.read; Retail grant retail.address_book.use on the bound profile`,
      purpose: 'One saved address of the signed-in customer’s own Retail profile.',
      read: 'saved-address-detail',
      requestFields: ['addressId', 'profileId'],
      responseFields: ['address'],
      routeKey: 'retail-profile.address.read',
    }),
    customerReadRoute({
      audience: retail,
      errorCodes: customerReadCodes,
      path: '/storefront/v1/retail-profiles/:profileId/address-defaults',
      permission: `${CUSTOMER_CONTEXT}.saved-address.defaults-read; Retail grant retail.address_book.use on the bound profile`,
      purpose: 'The default billing and delivery address of the signed-in customer’s own Retail profile.',
      read: 'saved-address-defaults',
      requestFields: ['profileId'],
      responseFields: ['defaults'],
      routeKey: 'retail-profile.address-defaults.read',
    }),
    retailAddressChange({
      accessKey: 'saved-address.add',
      action: 'add-saved-address',
      method: 'POST',
      path: '/storefront/v1/retail-profiles/:profileId/addresses',
      purpose: 'Adds a postal address to the signed-in customer’s own saved addresses.',
      requestFields: ['label', 'postalAddress', 'profileId', 'purposes'],
      responseFields: ['address', 'outcome'],
      routeKey: 'retail-address-book.add',
    }),
    retailAddressChange({
      accessKey: 'saved-address.update',
      action: 'update-saved-address',
      method: 'PUT',
      path: '/storefront/v1/retail-profiles/:profileId/addresses/:addressId',
      purpose: 'Changes one saved address against the revision the customer read.',
      requestFields: ['addressId', 'expectedRevision', 'label', 'postalAddress', 'profileId', 'purposes'],
      responseFields: ['address', 'clearedDefaults', 'outcome'],
      routeKey: 'retail-address-book.update',
    }),
    retailAddressChange({
      accessKey: 'saved-address.remove',
      action: 'remove-saved-address',
      method: 'POST',
      path: '/storefront/v1/retail-profiles/:profileId/addresses/:addressId/removal',
      purpose: 'Removes one saved address; past orders keep their own snapshot.',
      requestFields: ['addressId', 'expectedRevision', 'profileId'],
      responseFields: ['address', 'clearedDefaults', 'outcome'],
      routeKey: 'retail-address-book.remove',
    }),
    retailAddressChange({
      accessKey: 'billing-address.set-default',
      action: 'set-default-billing-address',
      method: 'PUT',
      path: '/storefront/v1/retail-profiles/:profileId/address-defaults/billing',
      purpose: 'Selects the default billing address.',
      requestFields: ['addressId', 'expectedDefaultsRevision', 'profileId'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'retail-address-book.set-default-billing',
    }),
    retailAddressChange({
      accessKey: 'delivery-destination.set-default',
      action: 'set-default-delivery-destination',
      method: 'PUT',
      path: '/storefront/v1/retail-profiles/:profileId/address-defaults/delivery',
      purpose: 'Selects the default delivery address.',
      requestFields: ['addressId', 'expectedDefaultsRevision', 'profileId'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'retail-address-book.set-default-delivery',
    }),
    retailAddressChange({
      accessKey: 'billing-address.clear-default',
      action: 'clear-default-billing-address',
      method: 'POST',
      path: '/storefront/v1/retail-profiles/:profileId/address-defaults/billing/removal',
      purpose: 'Clears the default billing address.',
      requestFields: ['expectedDefaultsRevision', 'profileId'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'retail-address-book.clear-default-billing',
    }),
    retailAddressChange({
      accessKey: 'delivery-destination.clear-default',
      action: 'clear-default-delivery-destination',
      method: 'POST',
      path: '/storefront/v1/retail-profiles/:profileId/address-defaults/delivery/removal',
      purpose: 'Clears the default delivery address.',
      requestFields: ['expectedDefaultsRevision', 'profileId'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'retail-address-book.clear-default-delivery',
    }),
    customerReadRoute({
      audience: counterparty,
      errorCodes: [...customerReadCodes, 'PROFILE_RECONCILIATION_REQUIRED'],
      path: COUNTERPARTY_PROFILE_PATH,
      permission: `${CUSTOMER_CONTEXT}.customer-profile.read; Counterparty permission counterparty.profile.read on the named Counterparty`,
      purpose: 'The state of the Commerce purchasing profile of a Counterparty. No Party fact is published.',
      read: 'customer-profile-read',
      requestFields: [...counterpartyAddressFields],
      responseFields: ['completeness', 'counterpartyId', 'profileId', 'revision', 'state', 'unavailableSections'],
      routeKey: 'counterparty-profile.read',
    }),
    customerReadRoute({
      audience: counterparty,
      errorCodes: customerReadCodes,
      path: `${COUNTERPARTY_PROFILE_PATH}/addresses`,
      permission: `${CUSTOMER_CONTEXT}.saved-address.list and ${CUSTOMER_CONTEXT}.saved-address-list.personal.read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
      purpose: 'The shared saved addresses of a Counterparty.',
      read: 'saved-address-list',
      requestFields: [...counterpartyAddressFields],
      responseFields: ['addresses'],
      routeKey: 'counterparty-profile.address.list',
    }),
    customerReadRoute({
      audience: counterparty,
      errorCodes: customerReadCodes,
      path: `${COUNTERPARTY_PROFILE_PATH}/addresses/:addressId`,
      permission: `${CUSTOMER_CONTEXT}.saved-address.read and ${CUSTOMER_CONTEXT}.saved-address-detail.personal.read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
      purpose: 'One shared saved address of a Counterparty.',
      read: 'saved-address-detail',
      requestFields: ['addressId', ...counterpartyAddressFields],
      responseFields: ['address'],
      routeKey: 'counterparty-profile.address.read',
    }),
    customerReadRoute({
      audience: counterparty,
      errorCodes: customerReadCodes,
      path: `${COUNTERPARTY_PROFILE_PATH}/address-defaults`,
      permission: `${CUSTOMER_CONTEXT}.saved-address.defaults-read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
      purpose: 'The default billing and delivery address of a Counterparty.',
      read: 'saved-address-defaults',
      requestFields: [...counterpartyAddressFields],
      responseFields: ['defaults'],
      routeKey: 'counterparty-profile.address-defaults.read',
    }),
    counterpartyAddressChange({
      accessKey: 'saved-address.add',
      action: 'add-saved-address',
      method: 'POST',
      path: `${COUNTERPARTY_PROFILE_PATH}/addresses`,
      purpose: 'Adds a postal address to a Counterparty’s shared saved addresses.',
      requestFields: ['label', 'postalAddress', 'purposes'],
      responseFields: ['address', 'outcome'],
      routeKey: 'counterparty-address-book.add',
    }),
    counterpartyAddressChange({
      accessKey: 'saved-address.update',
      action: 'update-saved-address',
      method: 'PUT',
      path: `${COUNTERPARTY_PROFILE_PATH}/addresses/:addressId`,
      purpose: 'Changes one shared saved address against the revision the customer read.',
      requestFields: ['addressId', 'expectedRevision', 'label', 'postalAddress', 'purposes'],
      responseFields: ['address', 'clearedDefaults', 'outcome'],
      routeKey: 'counterparty-address-book.update',
    }),
    counterpartyAddressChange({
      accessKey: 'saved-address.remove',
      action: 'remove-saved-address',
      method: 'POST',
      path: `${COUNTERPARTY_PROFILE_PATH}/addresses/:addressId/removal`,
      purpose: 'Removes one shared saved address; past orders keep their own snapshot.',
      requestFields: ['addressId', 'expectedRevision'],
      responseFields: ['address', 'clearedDefaults', 'outcome'],
      routeKey: 'counterparty-address-book.remove',
    }),
    counterpartyAddressChange({
      accessKey: 'billing-address.set-default',
      action: 'set-default-billing-address',
      method: 'PUT',
      path: `${COUNTERPARTY_PROFILE_PATH}/address-defaults/billing`,
      purpose: 'Selects the default billing address of a Counterparty.',
      requestFields: ['addressId', 'expectedDefaultsRevision'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'counterparty-address-book.set-default-billing',
    }),
    counterpartyAddressChange({
      accessKey: 'delivery-destination.set-default',
      action: 'set-default-delivery-destination',
      method: 'PUT',
      path: `${COUNTERPARTY_PROFILE_PATH}/address-defaults/delivery`,
      purpose: 'Selects the default delivery address of a Counterparty.',
      requestFields: ['addressId', 'expectedDefaultsRevision'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'counterparty-address-book.set-default-delivery',
    }),
    counterpartyAddressChange({
      accessKey: 'billing-address.clear-default',
      action: 'clear-default-billing-address',
      method: 'POST',
      path: `${COUNTERPARTY_PROFILE_PATH}/address-defaults/billing/removal`,
      purpose: 'Clears the default billing address of a Counterparty.',
      requestFields: ['expectedDefaultsRevision'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'counterparty-address-book.clear-default-billing',
    }),
    counterpartyAddressChange({
      accessKey: 'delivery-destination.clear-default',
      action: 'clear-default-delivery-destination',
      method: 'POST',
      path: `${COUNTERPARTY_PROFILE_PATH}/address-defaults/delivery/removal`,
      purpose: 'Clears the default delivery address of a Counterparty.',
      requestFields: ['expectedDefaultsRevision'],
      responseFields: ['defaults', 'outcome'],
      routeKey: 'counterparty-address-book.clear-default-delivery',
    }),
    customerReadRoute({
      audience: counterparty,
      errorCodes: customerReadCodes,
      path: `${COUNTERPARTY_PATH}/access`,
      permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.list; Counterparty permission counterparty.access.read for the Counterparty in this storefront`,
      purpose:
        'The access grants of a Counterparty that hold in this storefront: the Counterparty-wide ones and the storefront’s own, active and revoked.',
      read: 'counterparty-commerce-access-list',
      requestFields: ['counterpartyId'],
      responseFields: ['grants'],
      routeKey: 'counterparty-access.list',
    }),
    customerChange({
      action: 'grant-counterparty-commerce-access',
      audience: counterparty,
      errorCodes: accessChangeCodes,
      method: 'POST',
      path: `${COUNTERPARTY_PATH}/access`,
      permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.grant; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions`,
      purpose: 'Grants one permission of the Counterparty to a Principal, Counterparty-wide or for this storefront.',
      requestFields: ['counterpartyId', 'permission', 'principalId', 'scope'],
      responseFields: ['grant', 'outcome'],
      routeKey: 'counterparty-access-change.grant',
    }),
    customerChange({
      action: 'revoke-counterparty-commerce-access',
      audience: counterparty,
      errorCodes: accessChangeCodes,
      method: 'POST',
      path: `${COUNTERPARTY_PATH}/access/:grantId/removal`,
      permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.revoke; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions`,
      purpose:
        'Revokes one named grant. The last access administrator of a Counterparty is protected and a mismatched statement revokes nothing; both answer an outcome, not an error.',
      requestFields: ['counterpartyId', 'grantId', 'permission', 'principalId', 'scope'],
      responseFields: ['grant', 'outcome'],
      routeKey: 'counterparty-access-change.revoke',
    }),
    paymentTermsRead({
      audience: retail,
      path: '/storefront/v1/retail-profiles/:profileId/payment-terms',
      permission: `${CUSTOMER_CONTEXT}.customer-payment-term-entitlement.read; Retail grant retail.profile.read on the bound profile`,
      purpose:
        'The payment terms the bound Retail profile holds now, the preferred one and the revision a change states. A held term the catalog cannot name makes the whole answer unavailable.',
      requestFields: ['profileId'],
      responseFields: [...paymentTermsFields],
      routeKey: 'retail-payment-terms.read',
    }),
    {
      ...retail,
      errorCodes: [
        ...customerReadCodes,
        'ASSORTMENT_VERIFICATION_UNAVAILABLE' as const,
        'MARKET_SELECTION_REQUIRED' as const,
        'MARKET_UNAVAILABLE_FOR_SELECTION' as const,
        'PRODUCT_DATA_UNAVAILABLE' as const,
        'PRODUCT_NOT_FOUND_OR_VISIBLE' as const,
        'PROFILE_RECONCILIATION_REQUIRED' as const,
      ].toSorted(),
      method: 'GET',
      ownerOperations: [
        CURRENT_APPLICATION,
        PRODUCT_VISIBILITY,
        CATALOG_PRODUCT_DETAIL,
        STOREFRONT_PURCHASING_CONTEXT,
        CUSTOMER_PURCHASING_CONTEXT,
        QUANTITY_PREPARATION,
        PRICING_DECISION,
      ],
      path: '/storefront/v1/retail-profiles/:profileId/products/:productId/price',
      permission:
        'As the customer: commerce.customer-context.customer-purchasing-context.read with retail.profile.read on the named profile, and commerce.pricing.decision.read. The other owner reads are the storefront workload’s',
      purpose:
        'The signed-in Retail customer’s own display price of one exact purchase, only for a Product the public visibility context shows. A customer with an assigned price group has no amount, never a general price. No B2B price is published.',
      requestFields: ['locale', 'marketId', 'productId', 'profileId', 'quantity', 'unitId', 'variantId'],
      requestHeaders: customerRequestHeaders,
      responseFields: ['channel', 'notices', 'price', 'productId', 'profileId', 'visibilityContext'],
      routeKey: 'retail-product-price.read',
    },
    paymentTermsRead({
      audience: counterparty,
      path: `${COUNTERPARTY_PROFILE_PATH}/payment-terms`,
      permission: `${CUSTOMER_CONTEXT}.customer-payment-term-entitlement.read; Counterparty permission counterparty.profile.read on the named Counterparty`,
      purpose:
        'The payment terms of a Counterparty’s purchasing profile and the preferred one. No change is published.',
      requestFields: [...counterpartyAddressFields],
      responseFields: ['counterpartyId', ...paymentTermsFields],
      routeKey: 'counterparty-payment-terms.read',
    }),
    {
      ...retail,
      errorCodes: [...customerReadCodes].toSorted(),
      method: 'GET',
      ownerOperations: [CURRENT_APPLICATION, 'privacy.core.api.own-consents'],
      path: '/storefront/v1/retail-profiles/:profileId/consents',
      permission: ownConsentPermission('read'),
      purpose:
        'The Current Consent of the signed-in customer behind their own Retail profile. A requested scope that is not theirs is left out like an unknown one. No Subject, Party or evidence is published.',
      requestFields: ['profileId', 'scopeRef'],
      requestHeaders: customerRequestHeaders,
      responseFields: ['consents'],
      routeKey: 'retail-consents.list',
    },
    {
      ...retail,
      errorCodes: [...consentWithdrawalCodes].toSorted(),
      method: 'POST',
      ownerOperations: [CURRENT_APPLICATION, 'privacy.core.own-consent-withdraw'],
      path: '/storefront/v1/retail-profiles/:profileId/consents/withdrawal',
      permission: ownConsentPermission('withdraw'),
      purpose:
        'Withdraws exactly one granted Consent scope of the signed-in customer, named with the decision they saw. A foreign, unknown, changed or not withdrawable scope answers one refusal. It grants nothing.',
      requestFields: ['expectedDecisionId', 'profileId', 'scopeRef'],
      requestHeaders: [...customerRequestHeaders, 'idempotency-key'],
      responseFields: ['consent', 'outcome'],
      routeKey: 'retail-consent.withdraw',
    },
    changeResolutionRoute({
      audience: retail,
      ownerOperations: [
        CURRENT_APPLICATION,
        `${CUSTOMER_CONTEXT}.api.customer-change-commit`,
        'privacy.core.api.own-change-commit',
      ],
      path: '/storefront/v1/retail-profiles/:profileId/change-resolutions',
      requestFields: ['change', 'idempotencyKey', 'profileId'],
      routeKey: 'retail-change-resolution.resolve',
    }),
    changeResolutionRoute({
      audience: counterparty,
      ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.api.customer-change-commit`],
      path: `${COUNTERPARTY_PROFILE_PATH}/change-resolutions`,
      requestFields: ['change', 'counterpartyId', 'idempotencyKey', 'profileId'],
      routeKey: 'counterparty-change-resolution.profile',
    }),
    changeResolutionRoute({
      audience: counterparty,
      ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.api.customer-change-commit`],
      path: `${COUNTERPARTY_PATH}/access/change-resolutions`,
      requestFields: ['change', 'counterpartyId', 'idempotencyKey'],
      routeKey: 'counterparty-change-resolution.access',
    }),
  ],
  version: '1',
} as const satisfies { readonly routes: readonly StorefrontRouteInventoryEntry[]; readonly version: string };
