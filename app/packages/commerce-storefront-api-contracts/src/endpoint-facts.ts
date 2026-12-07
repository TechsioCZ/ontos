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
 * and only used through `storefrontEndpoint` on an endpoint.
 */

/** The refusals every endpoint of a signed-in customer can answer before its owner is asked. */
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

export const customerReadCodes = [
  ...customerBoundaryCodes,
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_DATA_UNAVAILABLE',
  'CUSTOMER_SESSION_REQUIRED',
  'OWNER_SERVICE_TIMEOUT',
  'PROFILE_RECONCILIATION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

/** The refusals of the anonymous Product endpoints. */
export const anonymousProductCodes = [
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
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

/** Every saved address change is one owner Action, so all of them can answer the same refusals. */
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
const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';
export const PRODUCT_LISTING = 'commerce.assortment.api.storefront-product-listing';
export const PRODUCT_VISIBILITY = 'commerce.assortment.api.storefront-product-visibility';
export const CATALOG_PRODUCT_PAGE = 'commerce.catalog.api.customer-product-page';
export const CATALOG_PRODUCT_DETAIL = 'commerce.catalog.api.customer-product-detail';
export const CURRENT_AVAILABILITY = 'commerce.availability.api.current-availability';
export const STOREFRONT_PURCHASING_CONTEXT = 'commerce.customer-context.api.storefront-purchasing-context';
export const CUSTOMER_PURCHASING_CONTEXT = 'commerce.customer-context.api.customer-purchasing-context';
export const QUANTITY_PREPARATION = 'commerce.catalog.api.quantity-preparation';
export const PRICING_DECISION = 'commerce.pricing.api.current-pricing-decision';

/** The storefront workload, delegated through the edge; no customer permission is involved. */
const STOREFRONT_WORKLOAD_PERMISSION = 'commerce.storefront-client workload admitted by each owner accessActor';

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
const counterpartyChangeTests = [counterpartyTest('ACT-01', 'ACT-04')];

/** Retail customers act on `B2C` only and Counterparty representatives on `B2B` only. */
export const retail = { actors: ['retail'], channels: ['B2C'] } as const satisfies StorefrontAudienceFacts;
export const counterparty = { actors: ['b2b'], channels: ['B2B'] } as const satisfies StorefrontAudienceFacts;
/** An anonymous visitor of a B2C storefront. */
export const anonymousVisitor = { actors: ['guest'], channels: ['B2C'] } as const satisfies StorefrontAudienceFacts;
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

/** One public read of the storefront's own credential, without a customer session. */
export const publicRead = (entry: {
  readonly audience: StorefrontAudienceFacts;
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly ownerOperations: readonly string[];
  readonly positive: readonly StorefrontAcceptanceTest[];
  readonly purpose: string;
  readonly waitingComponents?: readonly StorefrontWaitingComponent[];
}): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(false), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes,
  ownerIssues: [],
  ownerOperations: [CURRENT_APPLICATION, ...entry.ownerOperations],
  permission: STOREFRONT_WORKLOAD_PERMISSION,
  purpose: entry.purpose,
  waitingComponents: entry.waitingComponents ?? [],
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

/** One change of the signed-in customer, forwarded once with the storefront's idempotency key. */
const customerChange = (
  entry: CustomerEndpoint & {
    /** The owner's Action key without the module prefix. */
    readonly action: string;
    readonly errorCodes: readonly StorefrontProblemCode[];
    readonly profile: boolean;
  },
): StorefrontEndpointFacts => ({
  acceptance: { negative: refusals(true), positive: entry.positive },
  audience: entry.audience,
  errorCodes: entry.errorCodes,
  ownerIssues: gatesOf(entry.audience, entry.profile),
  ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.${entry.action}`],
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
}) =>
  customerChange({
    ...entry,
    errorCodes: addressChangeCodes,
    permission:
      entry.audience === retail
        ? `${CUSTOMER_CONTEXT}.${entry.accessKey}; Retail grant retail.address_book.manage on the bound profile`
        : `${CUSTOMER_CONTEXT}.${entry.accessKey}; Counterparty-wide permission counterparty.address_book.manage on the named Counterparty`,
    positive: entry.audience === retail ? retailChangeTests : counterpartyChangeTests,
    profile: true,
  });

/** One change of a Counterparty’s access grants. */
export const counterpartyAccessChange = (entry: {
  readonly action: string;
  readonly permission: string;
  readonly purpose: string;
}) =>
  customerChange({
    ...entry,
    audience: counterparty,
    errorCodes: accessChangeCodes,
    positive: [counterpartyTest('ACT-03', 'ACT-04')],
    profile: false,
  });

/** What happened to a change already sent; the owner alone finds it, and nothing is sent to an Action. */
export const changeResolution = (entry: {
  readonly audience: CustomerAudience;
  readonly positive: readonly StorefrontAcceptanceTest[];
  readonly profile: boolean;
}) =>
  customerRead({
    ...entry,
    ownerOperations: [`${CUSTOMER_CONTEXT}.api.customer-change-commit`],
    permission:
      'the portal role’s change lookup capability (commerce.customer-context.customer-change-commit.read); the signed-in customer’s own invocation only (same Tenant, company, Principal, Action and content), also after the change’s own Permission was revoked',
    purpose:
      'States whether a change sent under an Idempotency-Key is committed, still open or rejected. The caller states the change again; anything else under that key answers like not found. Only an open change may be sent again.',
  });

export const waitingProductComponents = [
  { component: 'availability', ownerIssues: [INVENTORY_AVAILABILITY_INTEGRATION] },
  { component: 'price', ownerIssues: [PRICING_STOREFRONT_API_ADOPTION] },
] as const satisfies readonly StorefrontWaitingComponent[];
