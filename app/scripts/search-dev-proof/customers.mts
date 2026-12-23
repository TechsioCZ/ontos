import { Effect, Option, Schema } from 'effect';

import { COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH } from '../../verticals/commerce-customer-context/shared/deployment-paths.ts';
import { StorefrontClientFileSchema, readJson } from './config.mts';
import { ProofRunIdSchema, check, needOnDev, record } from './report.mts';

/*
 * The signed-in customers the storefront checks act as on DEV (#1626, #1645, #1691, #1696, #1705): one Retail shopper
 * of the registered B2C storefront, and for business buyers a B2B storefront with its own Storefront Client and
 * one isolated buyer per company. Customers are Commerce Portal people: the proof cannot
 * create their accounts or passwords through an owner, so the operator provisions them once and lists them in
 * `~/.config/ontos-dev/storefront-customers.json` (mode 600). Passwords and the client secret only live as `Redacted`.
 */

const PHASE = 'config';
const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

/** One Commerce Portal person: the email and password it signs in with, and the Principal the portal holds for it. */
export const PortalPersonSchema = Schema.Struct({
  email: nonEmpty,
  password: Schema.RedactedFromValue(nonEmpty),
  principalId: uuid.pipe(Schema.brand('PortalPrincipalId')),
});
export type PortalPerson = typeof PortalPersonSchema.Type;

const httpsUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) => (url.protocol === 'https:' && url.search === '') || 'Expected an https URL without query'),
);

const buyers = Schema.Struct({
  /** Setup output only. Never read or used by the business proof. */
  administrator: PortalPersonSchema,
  /** Acts for company A, which gets a private Product. */
  buyerA: PortalPersonSchema,
  /** Acts for company B, which must never learn of A's private Product. */
  buyerB: PortalPersonSchema,
  /** The B2B storefront's Storefront Client and the B2B-eligible Market it is associated with. */
  client: StorefrontClientFileSchema,
  /** The language of the company indexes (the Search slice), also the language the buyers ask in. */
  languageTag: nonEmpty,
});
export const StorefrontCustomersFileSchema = Schema.Struct({
  b2b: Schema.optionalKey(buyers),
  /** Commerce Portal authentication of DEV: the `/api/portal-auth` base and the trusted origin it requires. */
  portal: Schema.Struct({ authBaseUrl: httpsUrl, trustedOrigin: httpsUrl }),
  /** A Retail shopper of the registered B2C storefront (the Storefront Client of `--storefront-client`). */
  retail: Schema.optionalKey(
    Schema.Struct({
      /** A word that finds, for this shopper, at least two Demo Products, one with a released one-unit price. */
      pricedQuery: nonEmpty,
      retailProfileId: uuid.pipe(Schema.brand('ProofRetailProfileId')),
      shopper: Schema.Struct({ email: nonEmpty, password: Schema.RedactedFromValue(nonEmpty) }),
    }),
  ),
  schemaVersion: Schema.Literal(1),
});
const login = Schema.Struct({ email: nonEmpty, password: Schema.RedactedFromValue(nonEmpty) });
const company = uuid.pipe(Schema.brand('ProofCounterpartyId'));
export const BusinessPairSchema = Schema.Struct({
  assortmentKey: Schema.RedactedFromValue(nonEmpty),
  buyerA: login,
  buyerB: login,
  client: StorefrontClientFileSchema,
  companyA: company,
  companyB: company,
  languageTag: nonEmpty,
});
// Setup and proof have separate inputs: setup cannot assert a buyer's authority.
const suppliedCustomers = Schema.Struct({
  ...StorefrontCustomersFileSchema.fields,
  b2b: Schema.optionalKey(
    Schema.Struct({
      assortmentKey: Schema.optionalKey(BusinessPairSchema.fields.assortmentKey),
      buyerA: Schema.optionalKey(login),
      buyerB: Schema.optionalKey(login),
      client: Schema.optionalKey(StorefrontClientFileSchema),
      companyA: Schema.optionalKey(company),
      companyB: Schema.optionalKey(company),
      languageTag: Schema.optionalKey(nonEmpty),
      provision: Schema.optionalKey(
        Schema.Struct({
          administrator: login,
          resolveKey: Schema.RedactedFromValue(nonEmpty),
          runId: ProofRunIdSchema,
          validFrom: nonEmpty,
        }),
      ),
    }),
  ),
});
export type StorefrontCustomers = typeof suppliedCustomers.Type;
export type BusinessCustomers = typeof BusinessPairSchema.Type;
export type RetailCustomer = NonNullable<StorefrontCustomers['retail']>;

/** Where the portal answers and which origin it trusts, as plain strings without a trailing slash. */
export interface PortalEndpoint {
  readonly authBaseUrl: string;
  readonly trustedOrigin: string;
}

export const portalEndpoint = (customers: StorefrontCustomers): PortalEndpoint => ({
  authBaseUrl: customers.portal.authBaseUrl.href.replace(/\/$/u, ''),
  trustedOrigin: customers.portal.trustedOrigin.origin,
});

export const RETAIL_CUSTOMER_NEED =
  'A signed-in Retail shopper on DEV for the OntOS Demo tenant: a Commerce Portal account bound to a Retail Customer ' +
  'Profile of the registered B2C storefront with retail.profile.read, commerce.customer-context.customer-purchasing-' +
  'context.read and commerce.pricing.alternatives.read, a released one-unit price for at least one Product its ' +
  '`pricedQuery` finds, written to the `retail` member of ~/.config/ontos-dev/storefront-customers.json (600).';
export const BUSINESS_CUSTOMERS_NEED =
  'Business buyers on DEV for the OntOS Demo tenant: a registered storefront application allowing the B2B Channel, ' +
  'associated by Market Catalog with a B2B-eligible Market, with its own Storefront Client and a Commerce Search ' +
  'configuration for the B2B slice; b2b.buyerA and b2b.buyerB (email and password), each with only its own ACTIVE ' +
  'companyA or companyB Counterparty and counterparty.profile.read; languageTag and an existing demo-owner ' +
  'assortmentKey; the edge route limits giving search.full and search.suggestions 3 owner ' +
  'attempts (ONTOS_STOREFRONT_ROUTE_LIMITS); all written to the `b2b` member of ' +
  '~/.config/ontos-dev/storefront-customers.json (600).';

const devPortal = (shellOrigin: string, devConfig: string) =>
  Effect.gen(function* deploymentPortal() {
    const origin = Schema.String.check(
      Schema.makeFilter(
        (value) => URL.canParse(value) && value.startsWith('https://') && new URL(value).origin === value,
      ),
    );
    const deployment = yield* readJson(
      'DEV portal origins',
      devConfig,
      Schema.Struct({
        origins: Schema.Struct({ shell: Schema.Literal(shellOrigin), storefront: origin }),
      }),
      false,
    );
    if (deployment.reason !== 'read' || !Schema.is(origin)(shellOrigin)) {
      yield* record(
        check(PHASE, 'storefront customers', 'FAIL', { expected: 'canonical DEV Shell and storefront origins' }),
      );
      return Option.none<PortalEndpoint>();
    }
    // Compare the wire strings before URL parsing can erase userinfo, explicit ports or path segments.
    return Option.some({
      authBaseUrl: `${shellOrigin}${COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH}`,
      trustedOrigin: deployment.value.origins.storefront,
    });
  });

export const setupPortal = (shellOrigin: string, devConfig: string, flags: PortalEndpoint) =>
  devPortal(shellOrigin, devConfig).pipe(
    Effect.map(
      Option.filter(
        (expected) => expected.authBaseUrl === flags.authBaseUrl && expected.trustedOrigin === flags.trustedOrigin,
      ),
    ),
  );

/** Reads the customers file; each missing part is MISSING with what DEV lacks, never a failure of the run's inputs. */
export const loadCustomers = (path: string, shellOrigin: string, devConfig: string) =>
  Effect.gen(function* customers() {
    const step = 'storefront customers';
    const expected = yield* devPortal(shellOrigin, devConfig);
    if (Option.isNone(expected)) {
      return Option.none<StorefrontCustomers>();
    }
    const endpoint = Schema.Struct({
      authBaseUrl: Schema.Literal(expected.value.authBaseUrl),
      trustedOrigin: Schema.Literal(expected.value.trustedOrigin),
    });
    const read = yield* readJson(
      step,
      path,
      Schema.Struct({
        ...suppliedCustomers.fields,
        portal: endpoint.pipe(Schema.decodeTo(StorefrontCustomersFileSchema.fields.portal)),
      }),
      true,
    );
    if (read.reason === 'absent') {
      yield* record(check(PHASE, step, 'MISSING', { expected: 'the DEV storefront customers file', fields: { path } }));
      yield* needOnDev(RETAIL_CUSTOMER_NEED);
      yield* needOnDev(BUSINESS_CUSTOMERS_NEED);
    }
    if (read.reason !== 'read') {
      return Option.none<StorefrontCustomers>();
    }
    const { b2b, retail } = read.value;
    yield* record(
      check(PHASE, step, 'PASS', {
        fields: {
          b2bClientId: b2b?.client?.clientId ?? null,
          b2bStorefrontAppId: b2b?.client?.storefrontAppId ?? null,
          portal: portalEndpoint(read.value).trustedOrigin,
          retail: retail !== undefined,
        },
      }),
    );
    if (retail === undefined) {
      yield* record(check(PHASE, 'signed-in Retail shopper', 'MISSING', { expected: 'the `retail` member' }));
      yield* needOnDev(RETAIL_CUSTOMER_NEED);
    }
    if (b2b === undefined) {
      yield* record(check(PHASE, 'business buyers', 'MISSING', { expected: 'the `b2b` member' }));
      yield* needOnDev(BUSINESS_CUSTOMERS_NEED);
    }
    return Option.some(read.value);
  });
