/**
 * Demo divergence (demo/sales-crm only): what a demo storefront reads of its shopper's own Commerce Portal account, each
 * at the Commerce Portal realm with the shopper's portal session (`portal-realm.ts`). The changes are
 * `portal-account-changes`.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { StorefrontCustomerEnrollmentStateSchema } from './customer-enrollments.ts';
import { publicRead } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { StorefrontCurrencyCodeSchema } from './price.ts';
import { portalAnswer, portalOperations, portalReadCodes, portalRoutesTest, portalShopper } from './portal-realm.ts';
import { storefrontProblemSchemas } from './problems.ts';

const text = (maximum: number) => Schema.String.check(Schema.isMaxLength(maximum));
/** Identifiers of the realm and of its owners, as the storefront echoes them back and never interprets them. */
const idText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const uuidText = Schema.String.check(Schema.isUUID());
const portalSubjectId = Schema.toEncoded(idText.pipe(Schema.brand('PortalSubjectId')));
const partyId = Schema.toEncoded(idText.pipe(Schema.brand('PartyId')));
const counterpartyId = Schema.toEncoded(idText.pipe(Schema.brand('CounterpartyId')));
const purchasingProfileId = Schema.toEncoded(idText.pipe(Schema.brand('PurchasingProfileId')));
const tenantId = Schema.toEncoded(idText.pipe(Schema.brand('TenantId')));
const marketId = Schema.toEncoded(idText.pipe(Schema.brand('MarketId')));
const priceGroupId = Schema.toEncoded(idText.pipe(Schema.brand('PriceGroupId')));
const productId = Schema.toEncoded(uuidText.pipe(Schema.brand('CatalogProductId')));
const unitId = Schema.toEncoded(uuidText.pipe(Schema.brand('CatalogUnitId')));
const variantId = Schema.toEncoded(uuidText.pipe(Schema.brand('CatalogVariantId')));
export const StorefrontPortalAddressIdSchema = Schema.toEncoded(idText.pipe(Schema.brand('SavedAddressId')));
const line = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** A postal address as the customer states it. */
export const StorefrontPortalPostalAddressSchema = Schema.Struct({
  addressLine1: line,
  addressLine2: Schema.optionalKey(line),
  city: line,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: line,
  region: Schema.optionalKey(line),
});
export const StorefrontPortalAddressPurposesSchema = Schema.Array(Schema.Literals(['BILLING', 'DELIVERY'])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
);

/**
 * One saved address of the customer's own address book. `source` says where it is kept: `PARTY` addresses are the
 * customer's Party contact points, whose postal text the book does not repeat; `STOREFRONT` ones carry it.
 */
export const StorefrontPortalAddressSchema = Schema.Struct({
  addressId: StorefrontPortalAddressIdSchema,
  label: Schema.optionalKey(line),
  postalAddress: Schema.optionalKey(StorefrontPortalPostalAddressSchema),
  purposes: StorefrontPortalAddressPurposesSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  source: Schema.Literals(['PARTY', 'STOREFRONT']),
});
export const StorefrontPortalAddressBookSchema = Schema.Struct({
  addresses: Schema.Array(StorefrontPortalAddressSchema),
  defaults: Schema.Struct({
    billing: Schema.optionalKey(StorefrontPortalAddressIdSchema),
    delivery: Schema.optionalKey(StorefrontPortalAddressIdSchema),
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
});
export type StorefrontPortalAddressBook = typeof StorefrontPortalAddressBookSchema.Type;
/** The notice a consent is given under, as the realm names its version. */
export const StorefrontPortalNoticeVersionIdSchema = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).pipe(Schema.brand('NoticeVersionId')),
);

/**
 * The one company the account buys for, as the realm decides it: `ACTIVE` with the Party its ERP customer is, or
 * `UNAVAILABLE` when the account's companies name no single usable one, and then no price of its own can be stated.
 */
export const StorefrontPortalCompanySchema = Schema.Union([
  Schema.Struct({
    /** The company's registration number (IČO). */
    companyId: Schema.optionalKey(text(64)),
    counterpartyId,
    name: text(300),
    partyId,
    permissions: Schema.Array(text(200)),
    profileId: purchasingProfileId,
    state: Schema.Literal('ACTIVE'),
  }),
  Schema.Struct({ state: Schema.Literal('UNAVAILABLE') }),
]);

/** The portal account the presented session proves, and whether the realm admits it as a customer of this Tenant. */
export const StorefrontPortalAccountSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('anonymous') }),
  Schema.Struct({
    account: Schema.Struct({
      /** Absent for a customer who buys for themselves. */
      company: Schema.optionalKey(StorefrontPortalCompanySchema),
      email: text(320),
      /** The realm's own subject of the account; never a credential. */
      id: portalSubjectId,
      name: text(300),
      partyId,
      tenantId,
    }),
    /**
     * Present exactly while a staff member acts as this customer: the storefront says so on every page. The session ends
     * at `expiresAt` and is never renewed.
     */
    impersonation: Schema.optionalKey(
      Schema.Struct({
        expiresAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
        staffName: text(300),
        testOrders: Schema.Boolean,
      }),
    ),
    state: Schema.Literal('authenticated'),
  }),
]);
export type StorefrontPortalAccount = typeof StorefrontPortalAccountSchema.Type;

/** Where the account's own enrollment stands; its Attempt, Party and provider identifiers stay with the realm. */
export const StorefrontPortalEnrollmentSchema = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: StorefrontCustomerEnrollmentStateSchema,
});
export type StorefrontPortalEnrollment = typeof StorefrontPortalEnrollmentSchema.Type;

/** The customer's own contact profile; `version` is the realm's digest a change names. */
export const StorefrontPortalProfileSchema = Schema.Struct({
  contactEmail: text(320),
  displayName: text(300),
  phone: text(100),
  version: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type StorefrontPortalProfile = typeof StorefrontPortalProfileSchema.Type;

/** The customer's own marketing consent and the notice it is given or withdrawn under. */
export const StorefrontPortalConsentSchema = Schema.Struct({
  decision: Schema.Literals(['ABSENT', 'GRANTED', 'WITHDRAWN']),
  notice: Schema.Struct({
    language: text(35),
    noticeVersionId: StorefrontPortalNoticeVersionIdSchema,
    wording: text(4000),
  }),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type StorefrontPortalConsent = typeof StorefrontPortalConsentSchema.Type;

/** A page of Catalog variants to price for the signed-in customer, in one Market, currency and Unit basis. */
export const StorefrontPortalPriceQuestionSchema = Schema.Struct({
  currencyCode: StorefrontCurrencyCodeSchema,
  marketId,
  unit: Schema.Struct({
    quantity: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/u)),
    unitId,
  }),
  // Pricing's own page (`CATALOG_PAGE_VARIANTS`); a full one stays within the 64 kB body ceiling.
  variants: Schema.Array(Schema.Struct({ productId, variantId })).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export type StorefrontPortalPriceQuestion = typeof StorefrontPortalPriceQuestionSchema.Type;

/**
 * Each asked variant's price for the customer, in question order: the Price of the customer's own Price Group
 * (`priceGroupId`; absent for the no-group Price), its PRE_TAX amount in the currency's major unit; or why there is none.
 */
export const StorefrontPortalPriceSchema = Schema.Union([
  Schema.Struct({
    currencyCode: StorefrontCurrencyCodeSchema,
    netAmount: Schema.String.check(Schema.isPattern(/^\d{1,18}(?:\.\d{1,18})?$/u)),
    outcome: Schema.Literal('PRICE_FOUND'),
    priceGroupId: Schema.optionalKey(priceGroupId),
    variantId,
  }),
  Schema.Struct({
    outcome: Schema.Literals([
      'NO_APPLICABLE_PRICE',
      'PRICING_CONFIGURATION_ERROR',
      'PRICING_CONFLICT',
      'PRICING_INDETERMINATE',
    ]),
    variantId,
  }),
]);
export const StorefrontPortalPricesSchema = Schema.Union([
  Schema.Struct({
    dealerDiscountBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 0 }))),
    outcome: Schema.Literal('PRICED'),
    prices: Schema.Array(StorefrontPortalPriceSchema),
  }),
  /** The Tenant's currency support is not Current: nothing on the page can be priced now. */
  Schema.Struct({ outcome: Schema.Literal('CURRENCY_NOT_CURRENT') }),
]);
export type StorefrontPortalPrices = typeof StorefrontPortalPricesSchema.Type;

const enrollmentCodes = [
  ...portalReadCodes,
  'CUSTOMER_ENROLLMENT_NOT_FOUND',
] as const satisfies readonly StorefrontProblemCode[];

const portalAccountEndpoints = [
  HttpApiEndpoint.get('session', '/storefront/v1/portal-account', {
    error: storefrontProblemSchemas,
    success: portalAnswer(StorefrontPortalAccountSchema),
  }),
  HttpApiEndpoint.get('enrollment', '/storefront/v1/portal-account/enrollment', {
    error: storefrontProblemSchemas,
    success: portalAnswer(StorefrontPortalEnrollmentSchema),
  }),
  HttpApiEndpoint.get('profile', '/storefront/v1/portal-account/profile', {
    error: storefrontProblemSchemas,
    success: portalAnswer(StorefrontPortalProfileSchema),
  }),
  HttpApiEndpoint.get('consent', '/storefront/v1/portal-account/consent', {
    error: storefrontProblemSchemas,
    success: portalAnswer(StorefrontPortalConsentSchema),
  }),
  HttpApiEndpoint.get('addresses', '/storefront/v1/portal-account/addresses', {
    error: storefrontProblemSchemas,
    success: portalAnswer(StorefrontPortalAddressBookSchema),
  }),
  HttpApiEndpoint.post('prices', '/storefront/v1/portal-account/catalog-page-prices', {
    error: storefrontProblemSchemas,
    payload: StorefrontPortalPriceQuestionSchema,
    success: portalAnswer(StorefrontPortalPricesSchema),
  }),
] as const;

const read = (entry: {
  readonly b2b?: boolean;
  readonly errorCodes?: readonly StorefrontProblemCode[];
  readonly operation: string;
  readonly purpose: string;
  readonly row: string;
}) =>
  publicRead({
    audience: entry.b2b === true ? { actors: ['portal'], channels: ['B2C', 'B2B'] } : portalShopper,
    errorCodes: entry.errorCodes ?? portalReadCodes,
    negative: [portalRoutesTest('ID-03', 'RD-08')],
    ownerOperations: [entry.operation],
    positive: [portalRoutesTest(entry.row)],
    purpose: `Demo storefronts only. ${entry.purpose} The realm proves the portal session of \`Ontos-Customer-Session\` itself${
      (entry.errorCodes ?? portalReadCodes).includes('CUSTOMER_SESSION_INVALID')
        ? ': without one, or with one it does not prove, the answer is `401` CUSTOMER_SESSION_INVALID (or CUSTOMER_SESSION_EXPIRED); a person the realm does not admit as a customer is `403` PROFILE_ACCESS_DENIED'
        : ''
    }. Cookies the realm renews come back in \`Ontos-Portal-Set-Cookies\`.`,
  });

export const PortalAccountChannelApi = HttpApi.make('PortalAccountChannelApi').add(
  HttpApiGroup.make('portal-account')
    .add(...portalAccountEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(portalAccountEndpoints, {
        addresses: read({
          operation: portalOperations.addressBookRead,
          purpose: "The customer's own address book: each saved address and the billing and delivery defaults.",
          row: 'RD-95',
        }),
        consent: read({
          operation: portalOperations.consentRead,
          purpose: "The customer's own marketing consent and the notice it is given under.",
          row: 'RD-94',
        }),
        enrollment: read({
          errorCodes: enrollmentCodes,
          operation: portalOperations.enrollmentCurrent,
          purpose:
            'Where the signed-in account’s own enrollment stands, its state and revision only; `404` CUSTOMER_ENROLLMENT_NOT_FOUND for an account without one.',
          row: 'RD-92',
        }),
        prices: read({
          b2b: true,
          operation: portalOperations.catalogPagePrices,
          purpose:
            'The prices of up to 100 Catalog variants for the signed-in customer: the Price of the customer’s own Price Group where it has one, the no-group Price otherwise. A question: the page is the body of a `POST`, answered `200`.',
          row: 'RD-96',
        }),
        profile: read({
          operation: portalOperations.profileRead,
          purpose: "The customer's own contact profile.",
          row: 'RD-93',
        }),
        session: read({
          b2b: true,
          errorCodes: portalReadCodes.filter((code) => !code.startsWith('CUSTOMER_SESSION_')),
          operation: portalOperations.customerAccount,
          purpose:
            'The portal account the presented session proves: `anonymous` without a session or with one the realm does not prove, or `authenticated` with the account the realm admits as a customer of the storefront’s Tenant. A session the realm proves for a person it does not admit is `403` PROFILE_ACCESS_DENIED: that person is still enrolling.',
          row: 'RD-91',
        }),
      }),
    ),
);
