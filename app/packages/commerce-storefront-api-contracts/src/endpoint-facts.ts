import type {
  StorefrontAcceptanceTest,
  StorefrontAudienceFacts,
  StorefrontEndpointFacts,
  StorefrontWaitingComponent,
} from './annotations.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';

/*
 * The shared vocabulary the endpoint annotations of the group contracts are written in: the refusal sets of each
 * endpoint form, the owner operations, the open owner issues and the composed tests. Each fact is stated here once
 * and only used through `storefrontEndpoints` on a group.
 */

/** The refusals every endpoint of a signed-in customer can answer before its owner is asked. */
const customerBoundaryCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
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

export const customerReadCodes = [
  ...customerBoundaryCodes,
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_DATA_UNAVAILABLE',
  'CUSTOMER_SESSION_REQUIRED',
  'OWNER_SERVICE_TIMEOUT',
  'PROFILE_RECONCILIATION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

export {
  STOREFRONT_PRODUCT_VISIBILITY as PRODUCT_VISIBILITY,
  STOREFRONT_PURCHASING_CONTEXT,
} from './request-headers.ts';

/** The refusals of the anonymous Product endpoints. */
export const anonymousProductCodes = [
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'MARKET_SELECTION_REQUIRED',
  'MARKET_UNAVAILABLE_FOR_SELECTION',
  'ORIGIN_NOT_ALLOWED',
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

/** The refusals of the Search questions of an anonymous visitor: the public read boundary, then Commerce Search. */
export const anonymousSearchCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'OWNER_SERVICE_TIMEOUT',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'SEARCH_UNAVAILABLE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

/**
 * Every saved address change is one owner Action after Customer Context's record of it, so all of them can answer the
 * same refusals; a change of a versioned resource also refuses a missing `If-Match`.
 */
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
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'CUSTOMER_DATA_NOT_FOUND',
  'SAVED_ADDRESS_RECONCILIATION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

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

export const CUSTOMER_CONTEXT = 'commerce.customer-context';
export const COMMERCE_CART = 'commerce.cart';
export const PROMOTION = 'commerce.promotion';
const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';
export const PRODUCT_LISTING = 'commerce.assortment.api.storefront-product-listing';
export const CATALOG_PRODUCT_PAGE = 'commerce.catalog.api.customer-product-page';
export const CATALOG_PRODUCT_DETAIL = 'commerce.catalog.api.customer-product-detail';
export const CURRENT_AVAILABILITY = 'commerce.availability.api.current-availability';
export const PUBLICATION_AVAILABILITY = 'commerce.availability.api.publication-availability';
export const CURRENT_AVAILABILITY_SET = 'commerce.availability.api.current-availability-set';
export const CUSTOMER_PURCHASING_CONTEXT = 'commerce.customer-context.api.customer-purchasing-context';
export const QUANTITY_PREPARATION = 'commerce.catalog.api.quantity-preparation';
export const PRICING_ALTERNATIVES = 'commerce.pricing.api.current-pricing-alternatives';
export const PRICING_DECISION = 'commerce.pricing.api.current-pricing-decision';
/** The first-hop owner operations of one Cart candidate (ADR-0041): each owner issues evidence bound to the candidate digest. */
export const ASSORTMENT_ISSUE_PURCHASE = 'commerce.assortment.api.issue-purchase-eligibility';
export const PRICING_PURCHASE = 'commerce.pricing.api.purchase-purpose-pricing';
/** The customer's own entry at each owner that decides for the signed-in customer (E29 Q2): one admission Read per owner. */
export const PURCHASE_ADMISSIONS = [
  'commerce.assortment.api.admit-purchase-candidate',
  'commerce.availability.api.admit-purchase-candidate',
  'commerce.pricing.api.admit-purchase-candidate',
  'commerce.tax.api.admit-purchase-candidate',
] as const;
/** Promotion's own entry of a signed-in customer's Voucher choice, and the workload's confirmation of it (E29, #1957). */
export const VOUCHER_CHOICE_ADMISSION = 'commerce.promotion.api.admit-purchase-candidate';
export const VOUCHER_CHOICE_CONFIRMATION = 'commerce.promotion.api.confirm-voucher-choices';
/** TAX's GROSS basis of the goods of a candidate that holds a Voucher choice, asked between its two Pricing hops (E29, #1957). */
export const TAX_GROSS_BASIS = 'commerce.tax.api.purchase-purpose-gross-basis';
export const CART_VERIFY_CANDIDATE = 'commerce.cart.api.verify-purchase-candidate';
export const CATALOG_TAX_CATEGORY = 'commerce.catalog.api.catalog-tax-category';
export const PUBLIC_OFFER_PRICE = 'commerce.pricing.api.public-offer-price';
export const PUBLIC_GROSS_PRICE = 'commerce.tax.api.public-gross-price';
export const STOREFRONT_PRODUCT_SEARCH = 'commerce.search.api.storefront-product-search';
export const STOREFRONT_SEARCH = 'commerce.search.api.storefront-search';
export const STOREFRONT_SEARCH_SUGGESTIONS = 'commerce.search.api.storefront-search-suggestions';
export const GUEST_PREVIEW = 'commerce.search.api.guest-preview';

/** The storefront workload, delegated through the edge; no customer permission is involved. */
export const STOREFRONT_WORKLOAD_PERMISSION = 'commerce.storefront-client workload admitted by each owner accessActor';

/** The open owner issues an endpoint can wait on; each is read from GitHub, never decided here. */
export const RETAIL_PORTAL_PROFILE_BINDING = 325;
const COMMERCE_CUSTOMER_PROFILE_RECONCILIATION = 327;
export const COUNTERPARTY_PERMISSION_CATALOG = 328;
const RETAIL_PORTAL_PERMISSION_CATALOG = 332;
const INVENTORY_AVAILABILITY_INTEGRATION = 874;
export const PRICING_STOREFRONT_API_ADOPTION = 895;

export const retailGates = [RETAIL_PORTAL_PROFILE_BINDING, RETAIL_PORTAL_PERMISSION_CATALOG] as const;
const retailProfileGates = [
  RETAIL_PORTAL_PROFILE_BINDING,
  COMMERCE_CUSTOMER_PROFILE_RECONCILIATION,
  RETAIL_PORTAL_PERMISSION_CATALOG,
] as const;
const counterpartyProfileGates = [COMMERCE_CUSTOMER_PROFILE_RECONCILIATION, COUNTERPARTY_PERMISSION_CATALOG] as const;
const counterpartyGates = [COUNTERPARTY_PERMISSION_CATALOG] as const;

/** One composed test of the Shell integration suite and the #1427 rows it asserts. */
export const composed = (name: string, ...rows: readonly string[]): StorefrontAcceptanceTest => ({
  file: `apps/shell-super-app/tests/integration/commerce-storefront-${name}.test.ts`,
  rows,
});
export const apiContextTest = (...rows: readonly string[]) => composed('api-context', ...rows);
/** One test of the edge itself with its owners answered by the test: it proves the edge's half of a route. */
export const edgeTest = (name: string, ...rows: readonly string[]): StorefrontAcceptanceTest => ({
  file: `verticals/commerce-storefront-api/tests/unit/${name}.test.ts`,
  rows,
});
export const counterpartyTest = (...rows: readonly string[]) => composed('counterparty', ...rows);
export const PROFILE_READ_ROW = 'RD-06';

/** The refusals suite runs every endpoint without its token, Channel, session (when signed), key or subject. */
const refusals = (signed: boolean): readonly StorefrontAcceptanceTest[] => [
  composed('refusals', 'ID-03', ...(signed ? ['ID-04'] : []), 'RD-08'),
];

const retailProfileTests = [
  apiContextTest(PROFILE_READ_ROW),
  composed('diagnostics', PROFILE_READ_ROW),
  composed('permission-context', 'ID-07'),
];
const retailChangeTests = [composed('actions', 'ACT-01', 'ACT-04', 'ACT-05')];
const counterpartyReadTests = [counterpartyTest('ID-08', PROFILE_READ_ROW)];
const counterpartyChangeTests = [counterpartyTest('ACT-01', 'ACT-04', 'ACT-05')];

/**
 * Retail customers act on `B2C` only. A Counterparty representative acts on either Channel: a shop that serves both
 * kinds of customer keeps one Channel, and the customer's own Counterparty access decides, never the Channel.
 */
export const retail = { actors: ['retail'], channels: ['B2C'] } as const satisfies StorefrontAudienceFacts;
export const counterparty = { actors: ['b2b'], channels: ['B2C', 'B2B'] } as const satisfies StorefrontAudienceFacts;
/** An anonymous visitor of a B2C storefront. */
export const anonymousVisitor = { actors: ['guest'], channels: ['B2C'] } as const satisfies StorefrontAudienceFacts;
/** An anonymous visitor of a B2B storefront whose application states that Channel public. */
export const publicB2bVisitor = { actors: ['guest'], channels: ['B2B'] } as const satisfies StorefrontAudienceFacts;
type CustomerAudience = typeof counterparty | typeof retail;

/** The owner issues a customer endpoint of this audience waits on, by whether it names a purchasing profile. */
const gatesOf = (audience: StorefrontAudienceFacts, profile: boolean): readonly number[] => {
  if (audience.actors.includes('retail')) {
    return profile ? retailProfileGates : retailGates;
  }
  return profile ? counterpartyProfileGates : counterpartyGates;
};

/** A signed-in endpoint stated by its author: what it is for, the permission and the composed tests proving it. */
interface CustomerEndpoint {
  readonly audience: CustomerAudience;
  readonly permission: string;
  readonly positive: readonly StorefrontAcceptanceTest[];
  readonly purpose: string;
}

/** A public read uses the storefront workload. A signed-in selection also needs its owner's permission. */
export const publicRead = (entry: {
  readonly audience: StorefrontAudienceFacts;
  readonly errorCodes: readonly StorefrontProblemCode[];
  /** Demo divergence: a demo route's refusals are proven by its own edge test, not the composed refusal suite. */
  readonly negative?: readonly StorefrontAcceptanceTest[];
  readonly ownerOperations: readonly string[];
  readonly permission?: string;
  readonly positive: readonly StorefrontAcceptanceTest[];
  readonly purpose: string;
  readonly waitingComponents?: readonly StorefrontWaitingComponent[];
}): StorefrontEndpointFacts => ({
  acceptance: { negative: entry.negative ?? refusals(false), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes,
  ownerIssues: [],
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: entry.permission ?? STOREFRONT_WORKLOAD_PERMISSION,
  purpose: entry.purpose,
  waitingComponents: entry.waitingComponents ?? [],
});

/**
 * One change of an anonymous visitor, made with the storefront's own credential and no customer session. The
 * storefront states an Idempotency-Key, and the owner answers a repeat itself.
 */
export const publicAction = (entry: {
  readonly audience: StorefrontAudienceFacts;
  readonly errorCodes: readonly StorefrontProblemCode[];
  /** Demo divergence: a demo route's refusals are proven by its own edge test, not the composed refusal suite. */
  readonly negative?: readonly StorefrontAcceptanceTest[];
  readonly ownerOperations: readonly string[];
  readonly permission: string;
  readonly positive: readonly StorefrontAcceptanceTest[];
  readonly purpose: string;
}): StorefrontEndpointFacts => ({
  acceptance: { negative: entry.negative ?? refusals(false), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes,
  ownerIssues: [],
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: entry.permission,
  purpose: entry.purpose,
  waitingComponents: [],
});

/** One owner read of the signed-in customer. */
export const customerRead = (
  entry: Omit<CustomerEndpoint, 'audience'> & {
    readonly audience: StorefrontAudienceFacts;
    readonly errorCodes?: readonly StorefrontProblemCode[];
    readonly ownerIssues?: readonly number[];
    /** The owner operations after the Current application, in call order. */
    readonly ownerOperations: readonly string[];
    /** Whether the endpoint names a purchasing profile, which waits on its reconciliation too. */
    readonly profile: boolean;
  },
): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes ?? customerReadCodes,
  ownerIssues: entry.ownerIssues ?? gatesOf(entry.audience, entry.profile),
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: entry.permission,
  purpose: entry.purpose,
  waitingComponents: [],
});

/** One Customer Context read of a purchasing profile of the signed-in customer. */
export const profileRead = (
  entry: Omit<CustomerEndpoint, 'positive'> & { readonly positive?: readonly StorefrontAcceptanceTest[]; read: string },
) =>
  customerRead({
    ...entry,
    ownerOperations: [`${CUSTOMER_CONTEXT}.api.${entry.read}`],
    positive: entry.positive ?? (entry.audience === retail ? retailProfileTests : counterpartyReadTests),
    profile: true,
  });

/** One read of a profile's current payment terms: its owner as the customer, then the catalog's names. */
export const paymentTermsRead = (entry: Omit<CustomerEndpoint, 'positive'>) =>
  customerRead({
    ...entry,
    ownerOperations: [
      `${CUSTOMER_CONTEXT}.api.customer-payment-term-entitlement-read`,
      'payment.term-catalog.api.current-payment-terms',
    ],
    permission: `${entry.permission}; then the commerce.storefront-client workload admitted by Payment Term Catalog`,
    positive: [composed('payment-terms', PROFILE_READ_ROW)],
    profile: true,
  });

/**
 * Customer Context's record of a change sent under the storefront's Idempotency-Key, asked before the change: a repeat
 * of a recorded change is answered from it (ADR-0037, decision 4).
 */
export const CUSTOMER_CHANGE_COMMIT = `${CUSTOMER_CONTEXT}.api.customer-change-commit`;

/**
 * One change of the signed-in customer, forwarded once with the storefront's idempotency key after Customer Context
 * answered that it holds no record of it under that key; `reads` are the owner reads that state the change first.
 */
const customerChange = (
  entry: CustomerEndpoint & {
    /** The owner's Action key without the module prefix. */
    readonly action: string;
    readonly errorCodes: readonly StorefrontProblemCode[];
    readonly profile: boolean;
    readonly reads?: readonly string[];
  },
): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes,
  ownerIssues: gatesOf(entry.audience, entry.profile),
  ownerOperations: [
    CURRENT_APPLICATION,
    ...(entry.reads ?? []),
    CUSTOMER_CHANGE_COMMIT,
    `${CUSTOMER_CONTEXT}.${entry.action}`,
  ],
  permission: entry.permission,
  purpose: entry.purpose,
  waitingComponents: [],
});

/** One saved address change of a purchasing profile: a Retail profile's own, or a Counterparty's shared one. */
export const addressChange = (entry: {
  /** The owner's declared access key, without the module prefix. */
  readonly accessKey: string;
  readonly action: string;
  readonly audience: CustomerAudience;
  readonly purpose: string;
  /** Whether the change names the revision it changes in `If-Match`: every change but an addition. */
  readonly versioned: boolean;
}) =>
  customerChange({
    ...entry,
    errorCodes: entry.versioned ? [...addressChangeCodes, 'ACTION_REVISION_REQUIRED'] : addressChangeCodes,
    permission:
      entry.audience === retail
        ? `${CUSTOMER_CONTEXT}.${entry.accessKey}; Retail grant retail.address_book.manage on the bound profile`
        : `${CUSTOMER_CONTEXT}.${entry.accessKey}; Counterparty-wide permission counterparty.address_book.manage on the named Counterparty`,
    positive: entry.audience === retail ? retailChangeTests : counterpartyChangeTests,
    profile: true,
  });

/**
 * One change of a Counterparty’s access grants. `reads` are the owner reads that state the change before it is sent,
 * and `errorCodes` the refusals they and the owner's outcomes add.
 */
export const counterpartyAccessChange = (entry: {
  readonly action: string;
  readonly errorCodes?: readonly StorefrontProblemCode[];
  readonly permission: string;
  readonly purpose: string;
  readonly reads?: readonly string[];
}) =>
  customerChange({
    ...entry,
    audience: counterparty,
    errorCodes: [...accessChangeCodes, ...(entry.errorCodes ?? [])],
    positive: [counterpartyTest('ACT-03', 'ACT-04', 'ACT-05')],
    profile: false,
  });

/** The optional answers about a Product that still wait on an owner, and answer a notice meanwhile. */
export const waitingProductComponents = {
  availability: { component: 'availability', ownerIssues: [INVENTORY_AVAILABILITY_INTEGRATION] },
  price: { component: 'price', ownerIssues: [PRICING_STOREFRONT_API_ADOPTION] },
} as const satisfies Record<StorefrontWaitingComponent['component'], StorefrontWaitingComponent>;

export const STOREFRONT_APPLICATION_HOSTS = 'commerce.storefront-registry.api.storefront-application-hosts';

/*
 * The Guest-or-customer form (ADR-0037, amendment of 19 December 2026): a route a signed-in customer and an anonymous
 * visitor both call. A presented customer session is proven and never downgraded to a Guest; without one the visitor is
 * served as a Guest of its Guest session, which the first change issues inside the request.
 */
export const guestOrCustomer = {
  actors: ['guest', 'retail', 'b2b'],
  channels: ['B2C', 'B2B'],
} as const satisfies StorefrontAudienceFacts;

/** The open owner issues the Cart operations wait on: Cart's customer operations, then each owner a candidate asks. */
export const CART_READ_ISSUES = [1971] as const;
export const CART_ADD_ISSUES = [1931, 1971, 1972] as const;
export const CART_CHANGE_ISSUES = [1972, 1973] as const;
export const CART_REMOVE_ISSUES = [1972] as const;
export const CART_RECONFIRM_ISSUES = [898, 1972] as const;
export const CART_CHOICE_ISSUES = [1957, 1960, 1972] as const;
export const CART_CHECKOUT_ENTRY_ISSUES = [1956, 1995] as const;
export const CART_TRANSFER_ISSUES = [1934, 1974] as const;
export const CART_REPEAT_ISSUES = [295, 1976, 1974] as const;

const cartBoundaryCodes = [
  ...customerBoundaryCodes,
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_DATA_UNAVAILABLE',
  'MARKET_UNAVAILABLE_FOR_SELECTION',
  'OWNER_SERVICE_TIMEOUT',
  'PROFILE_RECONCILIATION_REQUIRED',
  'SELECTION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

const cartChangeCodes = [
  ...cartBoundaryCodes,
  'ACTION_ALREADY_COMMITTED',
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

const cartTests = [edgeTest('carts', 'RD-08', 'ACT-01', 'ACT-04', 'ACT-05')];

/** One read of the caller's own Cart, as a signed-in customer or as a Guest. */
export const cartRead = (entry: {
  readonly ownerIssues: readonly number[];
  readonly ownerOperations: readonly string[];
  readonly purpose: string;
}): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: cartTests },
  audience: guestOrCustomer,
  errorCodes: cartBoundaryCodes,
  ownerIssues: entry.ownerIssues,
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: `${COMMERCE_CART}: the Cart of the caller's own purchasing context; a signed-in customer needs the Cart read permission of its profile or Counterparty, a Guest is held by Customer Context's own Guest session`,
  purpose: entry.purpose,
  waitingComponents: [],
});

/** One change of the caller's own Cart: one request, with the purchase-purpose context issued inside it. */
export const cartChange = (entry: {
  readonly ownerIssues: readonly number[];
  readonly ownerOperations: readonly string[];
  readonly purpose: string;
  readonly versioned: boolean;
}): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: cartTests },
  audience: guestOrCustomer,
  errorCodes: entry.versioned ? [...cartChangeCodes, 'ACTION_REVISION_REQUIRED'] : cartChangeCodes,
  ownerIssues: entry.ownerIssues,
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: `${COMMERCE_CART}: the Cart change permission of the customer's profile or Counterparty, or the Guest continuity Customer Context issues in the first change; Cart verifies the purchase-purpose context again at the change`,
  purpose: entry.purpose,
  waitingComponents: [],
});

// A public wire contract exists before a tenant can complete the purchase. Keep deployment
// readiness separate from tests of the edge with scripted owner replies (#2177).
const checkoutOwnerIssues = [341, 342, 343, 1147, 1476, 1966, 1989, 2177] as const;
const checkoutTests = [edgeTest('checkout', 'RD-08', 'ACT-01', 'ACT-04', 'ACT-05')];

/** One read of Checkout of the caller's own Cart or submission, as a signed-in customer or as a Guest. */
export const checkoutRead = (entry: {
  readonly ownerOperations: readonly string[];
  readonly purpose: string;
}): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: checkoutTests },
  audience: guestOrCustomer,
  errorCodes: cartBoundaryCodes,
  ownerIssues: checkoutOwnerIssues,
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: `${COMMERCE_CART}.checkout: the Cart or submission of the caller's own purchasing context; a signed-in customer needs Cart read and purchase preparation rights, plus submission rights for recovery. A Guest needs verified continuity for this purchase`,
  purpose: entry.purpose,
  waitingComponents: [],
});

/** One change of Checkout of the caller's own open Cart, versioned by its revision. */
export const checkoutChange = (entry: {
  readonly ownerOperations: readonly string[];
  readonly purpose: string;
}): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: checkoutTests },
  audience: guestOrCustomer,
  errorCodes: [...cartChangeCodes, 'ACTION_REVISION_REQUIRED'],
  ownerIssues: checkoutOwnerIssues,
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: `${COMMERCE_CART}.checkout: the Cart prepare permission of the customer's profile or Counterparty (the submit permission for a submission, counterparty.purchase.submit for a Buyer), or the Current Guest continuity of the Cart; the Cart verifies the purchase-purpose context and the Cart read proof again at the change`,
  purpose: entry.purpose,
  waitingComponents: [],
});
