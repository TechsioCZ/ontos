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

/** One Retail read of the signed-in customer. */
const retailRead = <const RouteKey extends string, const Path extends StorefrontRouteInventoryEntry['path']>(entry: {
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly path: Path;
  readonly permission: string;
  readonly purpose: string;
  readonly read: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  actors: ['retail'] as const,
  channels: ['B2C'] as const,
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
const CATALOG_PRODUCT_DETAIL = 'commerce.catalog.api.customer-product-detail';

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

/** One saved address change of the signed-in customer, forwarded once with the storefront's idempotency key. */
const retailAddressChange = <
  const RouteKey extends string,
  const Path extends StorefrontRouteInventoryEntry['path'],
>(entry: {
  /** The owner's Action key and declared access key, without the module prefix. */
  readonly accessKey: string;
  readonly action: string;
  readonly method: 'POST' | 'PUT';
  readonly path: Path;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: RouteKey;
}) => ({
  actors: ['retail'] as const,
  channels: ['B2C'] as const,
  errorCodes: [...addressChangeCodes].toSorted(),
  method: entry.method,
  ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.${entry.action}`],
  path: entry.path,
  permission: `${CUSTOMER_CONTEXT}.${entry.accessKey}; Retail grant retail.address_book.manage on the bound profile`,
  purpose: entry.purpose,
  requestFields: entry.requestFields,
  requestHeaders: [...customerRequestHeaders, 'idempotency-key'],
  responseFields: entry.responseFields,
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
        'One Product an anonymous visitor of the storefront may see. A hidden and an absent Product answer the same refusal.',
      reads: [PRODUCT_VISIBILITY, CATALOG_PRODUCT_DETAIL],
      requestFields: ['locale', 'marketId', 'productId'],
      responseFields: [
        'channel',
        'description',
        'locale',
        'name',
        'notices',
        'productId',
        'variants',
        'visibilityContext',
      ],
      routeKey: 'products.detail',
    }),
    retailRead({
      errorCodes: [...customerReadCodes, 'PROFILE_RECONCILIATION_REQUIRED'],
      path: '/storefront/v1/me',
      permission: `${CUSTOMER_CONTEXT}.portal-access-subjects.read; a profile is listed only with the customer’s own Active binding and Retail grant retail.profile.read on it`,
      purpose:
        'The Retail profiles the signed-in customer may currently use in the Selling Legal Entity of the token. An empty list is a customer admitted to the company with no such profile; no Party or binding fact is published.',
      read: 'portal-access-subjects',
      requestFields: [],
      responseFields: ['retailProfiles'],
      routeKey: 'me.read',
    }),
    retailRead({
      errorCodes: [...customerReadCodes, 'PROFILE_RECONCILIATION_REQUIRED'],
      path: '/storefront/v1/retail-profiles/:profileId',
      permission: `${CUSTOMER_CONTEXT}.customer-profile.read; Retail grant retail.profile.read on the bound profile`,
      purpose: 'The state of the signed-in customer’s own Retail profile. No Party fact is published.',
      read: 'customer-profile-read',
      requestFields: ['profileId'],
      responseFields: ['completeness', 'profileId', 'revision', 'state', 'unavailableSections'],
      routeKey: 'retail-profile.read',
    }),
    retailRead({
      errorCodes: customerReadCodes,
      path: '/storefront/v1/retail-profiles/:profileId/addresses',
      permission: `${CUSTOMER_CONTEXT}.saved-address.list and ${CUSTOMER_CONTEXT}.saved-address-list.personal.read; Retail grant retail.address_book.use on the bound profile`,
      purpose: 'The saved addresses of the signed-in customer’s own Retail profile.',
      read: 'saved-address-list',
      requestFields: ['profileId'],
      responseFields: ['addresses'],
      routeKey: 'retail-profile.address.list',
    }),
    retailRead({
      errorCodes: customerReadCodes,
      path: '/storefront/v1/retail-profiles/:profileId/addresses/:addressId',
      permission: `${CUSTOMER_CONTEXT}.saved-address.read and ${CUSTOMER_CONTEXT}.saved-address-detail.personal.read; Retail grant retail.address_book.use on the bound profile`,
      purpose: 'One saved address of the signed-in customer’s own Retail profile.',
      read: 'saved-address-detail',
      requestFields: ['addressId', 'profileId'],
      responseFields: ['address'],
      routeKey: 'retail-profile.address.read',
    }),
    retailRead({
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
  ],
  version: '1',
} as const satisfies { readonly routes: readonly StorefrontRouteInventoryEntry[]; readonly version: string };
