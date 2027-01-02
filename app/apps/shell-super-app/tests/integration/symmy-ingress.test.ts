import { SecureRandom } from 'effect/crypto';
import { ActiveApplicationCompositionUnavailableError } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { FAIR_TURN_MS } from '@app/core-runtime/runtime/fair-turn';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import {
  GatewayAuthenticationRequiredProblemSchema,
  GatewayForbiddenProblemSchema,
  GatewayRateLimitedProblemSchema,
} from '@app/shared-contracts';
import {
  decodeSymmyItemOutcome,
  SYMMY_FIXTURE_ROUTES,
  SYMMY_REST_PREFIX,
  SYMMY_ROUTES,
  SymmyItemOutcomeSchema,
  symmyRefusedItems,
} from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome, SymmyPartRefusal } from '@app/shared-contracts/symmy';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { DEFAULT_DATA_BATCH_ENDPOINT } from '@modern-js/bff-effect/data-platform';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { dispatchEffectBffRequest, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import {
  Array as EffectArray,
  Cause,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Match,
  Option,
  Queue,
  Redacted,
  Schema,
} from 'effect';
import type { Tracer } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import {
  PriceGroupDefinitionRequestSchema,
  PriceGroupDefinitionResponseSchema,
} from '@app/price-group-catalog-contracts/price-group-definition';
import { PriceGroupSourceAssociationsRequestSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import {
  SymmyRouteContextRequestSchema,
  SymmyRouteContextResponseSchema,
} from '@app/symmy-integration/api/symmy-route-context';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { AdmitSymmySyncPayloadSchema } from '@app/symmy-integration/api/admit-symmy-sync-action';
import { CustomerGroupDefinitionSourceRequestSchema } from '@app/commerce-customer-context/api/customer-group-definition-source';
import { SourceStockPositionResolutionRequestSchema } from '@app/inventory/api/source-stock-position-resolution';
import { assert, expect, it } from 'effect-rstest';

import { besideNeighbour } from '../../../../packages/core-runtime/tests/support/neighbour-turns.ts';
import { SymmyIngressAuthenticationLive, SymmyIngressDefectLive } from '../../api/index.ts';
import {
  SymmyClientIdempotencyKeySchema,
  SymmyFixtureJobIdSchema,
  symmyFixtureIntentConflictProblem,
  symmyFixtureJobNotFoundProblem,
  symmyInvalidProblem,
  symmyRouteDeniedProblem,
  SymmyStockInputProblemSchema,
  symmyUnavailableProblem,
} from '../../api/symmy/contract.ts';
import { forwardSymmyOwnerRelease, makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import {
  SymmyHostMountLive,
  SymmyIngress,
  SymmyIngressHandlersLive,
  SymmyIngressTransportLive,
  SymmyIngressSchemaErrorLive,
} from '../../api/symmy/transport.ts';
import type { SymmyIngressAdmission, SymmyIngressRequest } from '../../api/symmy/transport.ts';
import { symmyDigestOf } from '../../api/symmy/unit-rows.ts';
import { ShellAuthenticationApi } from '../../shared/api.ts';
import {
  SYMMY_ADMISSION_UNIT_ITEMS,
  SYMMY_PRODUCT_UNIT_ITEMS,
  symmyAdmissionUnitKey,
  symmyAdmissionUnits,
  symmyProductPlanItems,
} from '@app/symmy-integration/symmy-admission-units';
import { SymmyProductRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { encodeSymmySourceSelector } from '@app/symmy-integration/symmy-source-selector';
import { SymmyPriceListsResponseSchema } from '../../api/symmy/price-lists-public-contract.ts';
import {
  SymmyInternalCustomersProjectionSchema,
  SymmyInternalPriceListsProjectionSchema,
  SymmyInternalProductsProjectionSchema,
} from '../../api/symmy/read-projection-contracts.ts';
import { SymmyInternalRegionsProjectionSchema } from '../../api/symmy/regions-projection-contract.ts';

const host = 'https://shell.example.test';
const shellPrefix = '/shell-super-app-api';
const fixtureId = 'internal-c14-fixture';
const groupCode = 'fixture-group';
const jobId = '10000000-0000-4000-8000-000000000001';
const regionsMarketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.market-catalog.market',
  tenantId: '11111111-1111-4111-8111-111111111111',
} as const;
const regionsProjection = Schema.decodeUnknownSync(SymmyInternalRegionsProjectionSchema)({
  contractVersion: 'INTERNAL_C14',
  count: 2,
  limit: 50,
  offset: 0,
  projection: 'regions',
  regions: [
    {
      country_codes: ['CZ'],
      currency_code: 'CZK',
      id: `~c14r1.${'a'.repeat(43)}`,
      market_code: 'CZ_NATIVE',
      marketRef: regionsMarketRef,
      source_record_id: 'source-region-a',
    },
  ],
  unsupported_fields: ['name', 'tax_rate', 'tax_included', 'payment_providers'],
});
const priceListsProjection = Schema.decodeUnknownSync(SymmyInternalPriceListsProjectionSchema)({
  contractVersion: 'INTERNAL_C14',
  count: 1,
  limit: 50,
  offset: 0,
  price_lists: [
    {
      description: 'Wholesale prices',
      id: `~c14s1.${'a'.repeat(43)}.${regionsMarketRef.resourceId}`,
      name: 'CZ wholesale',
      priceGroupRef: {
        moduleId: 'pricing.price-group-catalog',
        resourceId: regionsMarketRef.resourceId,
        resourceType: 'pricing.price-group-catalog.price-group',
        tenantId: regionsMarketRef.tenantId,
      },
      source_record_id: 'CZ wholesale',
      starts_at: '2026-01-01T00:00:00.000Z',
    },
  ],
  projection: 'price_lists',
  unsupported_fields: ['prices'],
});
const publicPriceListsBody = {
  count: 1,
  limit: 50,
  offset: 0,
  priceLists: [
    {
      code: 'CZ wholesale',
      description: 'Wholesale prices',
      name: 'CZ wholesale',
      priceGroupRef: {
        moduleId: 'pricing.price-group-catalog',
        resourceId: regionsMarketRef.resourceId,
        resourceType: 'pricing.price-group-catalog.price-group',
        tenantId: regionsMarketRef.tenantId,
      },
      startsAt: '2026-01-01T00:00:00.000Z',
    },
  ],
};
const productsRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product',
  tenantId: regionsMarketRef.tenantId,
} as const;
const productsVariantId = '44444444-4444-4444-8444-444444444444';
const productsNative = {
  catalogReady: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lifecycle: 'DRAFT',
  name: 'Native chair',
  productRef: productsRef,
  revision: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
  variants: [
    {
      lifecycle: 'WORK_IN_PROGRESS',
      productRef: productsRef,
      variantId: productsVariantId,
      variantRef: {
        moduleId: 'commerce.catalog',
        resourceId: productsVariantId,
        resourceType: 'commerce.catalog.variant',
        tenantId: regionsMarketRef.tenantId,
      },
    },
  ],
} as const;
const productsProjection = Schema.decodeUnknownSync(SymmyInternalProductsProjectionSchema)({
  contractVersion: 'INTERNAL_C14',
  count: 2,
  limit: 50,
  offset: 0,
  products: [
    {
      id: `~c14r1.${'p'.repeat(43)}`,
      localizedDescriptions: [],
      localizedNames: [],
      product: productsNative,
      source_record_id: 'source-product-a',
      variantSources: [
        { id: `~c14r1.${'v'.repeat(43)}`, source_record_id: 'source-variant-a', variantId: productsVariantId },
      ],
    },
  ],
  projection: 'products',
  unsupported_fields: ['tax', 'assortment', 'prices', 'stock'],
});
const publicProductsReadBody = {
  count: 2,
  limit: 50,
  offset: 0,
  products: [
    {
      id: `~c14r1.${'p'.repeat(43)}`,
      product: productsNative,
      sourceRecordId: 'source-product-a',
      variantSources: [
        { id: `~c14r1.${'v'.repeat(43)}`, sourceRecordId: 'source-variant-a', variantId: productsVariantId },
      ],
    },
  ],
};
const customersTenantId = regionsMarketRef.tenantId;
const customersPartyRef = {
  moduleId: 'party.registry',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'party.registry.party',
  tenantId: customersTenantId,
} as const;
const customersProfile = {
  profileRef: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: customersTenantId,
  },
  revision: 1,
  state: 'ACTIVE',
  subject: {
    kind: 'RETAIL',
    partyRef: customersPartyRef,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: '22222222-2222-4222-8222-222222222222',
      resourceType: 'core.identity.legal-entity',
      tenantId: customersTenantId,
    },
  },
} as const;
const customersProjection = Schema.decodeUnknownSync(SymmyInternalCustomersProjectionSchema)({
  contractVersion: 'INTERNAL_C14',
  count: 2,
  customers: [
    {
      ico: { _tag: 'ABSENT' },
      id: `~c14r1.${'c'.repeat(43)}`,
      partyRef: customersPartyRef,
      profile: customersProfile,
      source_record_id: 'source-customer-a',
    },
  ],
  limit: 50,
  offset: 0,
  projection: 'customers',
  unsupported_fields: ['addresses', 'groups', 'name', 'contacts'],
});
const publicCustomersReadBody = {
  count: 2,
  customers: [
    {
      ico: { _tag: 'ABSENT' },
      id: `~c14r1.${'c'.repeat(43)}`,
      partyRef: customersPartyRef,
      profile: customersProfile,
      sourceRecordId: 'source-customer-a',
    },
  ],
  limit: 50,
  offset: 0,
};
const customerExportPage = { customers: [], hasMore: false, limit: 50, offset: 0 };
const readFixture = (route: string, references: readonly string[]) => {
  if (route === 'adminCustomerExport') {
    return customerExportPage;
  }
  if (route === 'adminCustomers') {
    return customersProjection;
  }
  if (route === 'adminRegions') {
    return regionsProjection;
  }
  if (route === 'adminProducts') {
    return productsProjection;
  }
  return route === 'priceLists' ? priceListsProjection : references;
};
const publicRegionsBody = {
  count: 2,
  limit: 50,
  offset: 0,
  regions: [
    {
      countryCodes: ['CZ'],
      currencyCode: 'CZK',
      id: `~c14r1.${'a'.repeat(43)}`,
      marketCode: 'CZ_NATIVE',
      marketRef: regionsMarketRef,
      sourceRecordId: 'source-region-a',
    },
  ],
};
const publicReadBody = (path: string, references: readonly string[]) => {
  if (path === SYMMY_ROUTES.adminCustomerExport.path) {
    return customerExportPage;
  }
  if (path === SYMMY_ROUTES.adminCustomers.path) {
    return publicCustomersReadBody;
  }
  if (path === SYMMY_ROUTES.adminRegions.path) {
    return publicRegionsBody;
  }
  if (path === SYMMY_ROUTES.adminProducts.path) {
    return publicProductsReadBody;
  }
  return path === SYMMY_ROUTES.priceLists.path ? publicPriceListsBody : { references };
};
const idempotencyKey = 'fixture-job-attempt';
const validKey = 'fedcba9876543210fedcba9876543210';
const wrongKindKey = 'synthetic-other-kind-key';
const rateLimitedKey = 'synthetic-rate-limited-key';
const unavailableKey = 'synthetic-unavailable-key';
const revision = 'fixture-approved-revision';
const apiBaseUrl = moduleReleaseApiBaseUrl('symmy-integration', 'fixture-build');
const releasePath = '/module-api/symmy-integration/fixture-build/symmy-integration-api';

const invalid = GatewayAuthenticationRequiredProblemSchema.make({
  detail: 'A valid API key is required.',
  status: 401,
  title: 'Gateway authentication required',
  type: 'https://ontos.dev/problems/gateway-authentication-required',
});
const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The authenticated principal cannot use the requested gateway context.',
  status: 403,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});
const rateLimited = GatewayRateLimitedProblemSchema.make({
  detail: 'Too many gateway requests.',
  retryAfterSeconds: 30,
  status: 429,
  title: 'Gateway rate limited',
  type: 'https://ontos.dev/problems/gateway-rate-limited',
});

const fixtureApi = HttpApi.make(ShellAuthenticationApi.identifier)
  .add(ShellAuthenticationApi.groups.symmy)
  .add(
    HttpApiGroup.make('normalShell').add(
      HttpApiEndpoint.post('auth', '/auth/api-key/gateway-context', {
        success: Schema.Struct({ ok: Schema.Literal(true) }),
      }),
      HttpApiEndpoint.get('session', '/auth/session', {
        success: Schema.Struct({ ok: Schema.Literal(true) }),
      }),
    ),
  );

const start = ({
  acquireOwnerAssertion,
  acquireRouteAssertion,
  clock,
  defect,
  dispatch,
  enableBatch = false,
  observe,
  ownerFetch = globalThis.fetch,
}: {
  readonly acquireOwnerAssertion?: NonNullable<SymmyIngressAdmission['acquireOwnerAssertion']>;
  readonly acquireRouteAssertion?: NonNullable<SymmyIngressAdmission['acquireRouteAssertion']>;
  readonly clock?: Clock.Clock | undefined;
  readonly defect?: Cause.Cause<never>;
  readonly dispatch?: typeof SymmyIngress.Service.dispatch;
  readonly enableBatch?: boolean;
  readonly observe?: (request: SymmyIngressRequest) => void;
  readonly ownerFetch?: typeof fetch;
} = {}) => {
  const authAttempts: string[] = [];
  const admissionRoutes: string[] = [];
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const logger = Logger.layer([
    Logger.make((options) => {
      logs.push(Logger.formatStructured.log(options));
    }),
  ]);
  let shellCalls = 0;
  let assertions = 0;
  const observeFixture = <Result, Problem>(
    input: { readonly admission: SymmyIngressAdmission; readonly request: SymmyIngressRequest },
    result: Effect.Effect<Result, Problem> | undefined,
  ) =>
    Effect.gen(function* observeFixtureDispatch() {
      const { admission, request } = input;
      expect(admission.compositionRevision).toBe(revision);
      expect(Redacted.value(admission.assertion)).toBe(`synthetic-assertion-${assertions}`);
      expect(admission).not.toHaveProperty('rawKey');
      observe?.(request);
      if (defect !== undefined) {
        return yield* Effect.failCause(defect);
      }
      return yield* result ?? Effect.fail(symmyUnavailableProblem);
    });
  const ingress = Layer.succeed(SymmyIngress, {
    admit: (key, _request, route) =>
      Effect.gen(function* authorizeFixture() {
        authAttempts.push(key);
        admissionRoutes.push(route);
        if (key === wrongKindKey) {
          return yield* Effect.fail(forbidden);
        }
        if (key === rateLimitedKey) {
          return yield* Effect.fail(rateLimited);
        }
        if (key === unavailableKey) {
          return yield* Effect.fail(symmyUnavailableProblem);
        }
        if (key !== validKey) {
          return yield* Effect.fail(invalid);
        }
        assertions += 1;
        const admission = {
          apiBaseUrl,
          assertion: Redacted.make(`synthetic-assertion-${assertions}`),
          compositionRevision: revision,
        };
        const withOwner = acquireOwnerAssertion === undefined ? admission : { ...admission, acquireOwnerAssertion };
        return acquireRouteAssertion === undefined ? withOwner : { ...withOwner, acquireRouteAssertion };
      }),
    dispatch: {
      apply: (input) => observeFixture(input, dispatch?.apply(input)),
      poll: (input) => observeFixture(input, dispatch?.poll(input)),
      read: (input) => observeFixture(input, dispatch?.read(input)),
      submit: (input) => observeFixture(input, dispatch?.submit(input)),
    },
  });
  const symmy = SymmyIngressHandlersLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        SymmyIngressAuthenticationLive.pipe(Layer.provideMerge(ingress)),
        SymmyIngressSchemaErrorLive,
        SymmyIngressDefectLive,
        logger,
        clock === undefined ? Layer.empty : Layer.succeed(Clock.Clock, clock),
        Layer.succeed(FetchHttpClient.Fetch, ownerFetch),
        SecureRandom.layerWebCrypto,
      ),
    ),
  );
  const normalShellResponse = Effect.sync(() => {
    shellCalls += 1;
    return { ok: true } as const;
  });
  const normalShell = HttpApiBuilder.group(fixtureApi, 'normalShell', (group) =>
    group.handle('auth', () => normalShellResponse).handle('session', () => normalShellResponse),
  );
  const runtime = assembleEffectBffRuntime({
    api: fixtureApi,
    handlers: Layer.mergeAll(normalShell, symmy),
    transport: SymmyIngressTransportLive.pipe(Layer.provide(SymmyHostMountLive)),
  }).createHandler({
    dataPlatform: { batch: { enabled: enableBatch }, enabled: enableBatch },
    openapi: { path: '/openapi.json' },
  });
  return {
    admissionRoutes,
    assertions: () => assertions,
    authAttempts,
    dispose: runtime.dispose,
    logs,
    request: (path: string, init: RequestInit, prefix = SYMMY_REST_PREFIX) =>
      dispatchEffectBffRequest((request) => runtime.handler(request), new Request(host + path, init), { prefix }),
    shellCalls: () => shellCalls,
  };
};

const fixtureJson = { body: '{"fixtureId":"internal-c14-fixture"}', headers: { 'content-type': 'application/json' } };
const membershipCustomers = [{ customerId: 'ERP-42' }];
const membershipJson = { body: JSON.stringify({ customers: membershipCustomers }), headers: fixtureJson.headers };
const customerGroupRow = (code: string) => ({
  businessCode: 'WHOLESALE_BUYERS',
  code,
  description: 'Customers the source classifies as wholesale buyers',
  meaningKey: 'symmy.wholesale-buyers',
  membershipCriteria: 'The source explicitly assigns each wholesale buyer',
  name: 'Wholesale buyers',
  purpose: 'Wholesale buyer classification',
});
const customerGroupsJson = (codes: readonly string[]) => ({
  body: JSON.stringify({ customerGroups: codes.map(customerGroupRow) }),
  headers: { 'content-type': 'application/json' },
});
const stockUnitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product-unit',
  tenantId: regionsMarketRef.tenantId,
};
const stockRow = (itemKey: string, observedAt = '2026-01-01T10:00:00Z') => ({
  businessObservedAt: observedAt,
  itemKey,
  locationKey: 'warehouse-1',
  quantity: { amount: '12.5', unitRef: stockUnitRef },
  revision: 'r1',
  sourceReference: `erp-${itemKey}`,
});
/** The decoder reads any ISO instant, the owner admission always receives the canonical form. */
const stockBatchJson = (rows: readonly ReturnType<typeof stockRow>[]) => ({
  body: JSON.stringify({ stock: rows }),
  headers: { 'content-type': 'application/json' },
});

const priceProductRef = { ...stockUnitRef, resourceType: 'commerce.catalog.product' };
const priceVariantRef = {
  ...stockUnitRef,
  resourceId: '33333333-3333-4333-8333-333333333334',
  resourceType: 'commerce.catalog.variant',
};
const priceRow = {
  amount: '25.50',
  commercialScope: { channelId: 'B2B', marketId: 'cz-market' },
  currencyCode: 'CZK',
  effectiveFrom: '2026-01-01T00:00:00Z',
  productRef: priceProductRef,
  unitBasis: { quantity: '1', unitRef: stockUnitRef },
  variantRef: priceVariantRef,
};
const priceListRow = {
  businessCode: 'CZ_WHOLESALE',
  code: 'cz-wholesale',
  description: 'Wholesale prices',
  effectiveFrom: '2026-01-01T00:00:00Z',
  name: 'CZ wholesale',
  prices: [priceRow],
  purpose: 'Wholesale customers',
};
/** The decoder reads any ISO instant, the owner admission always receives the canonical form. */
const priceListsBatchJson = (priceLists: readonly (typeof priceListRow)[]) => ({
  body: JSON.stringify({ priceLists }),
  headers: { 'content-type': 'application/json' },
});
const canonicalPriceList = {
  ...priceListRow,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  prices: [{ ...priceRow, effectiveFrom: '2026-01-01T00:00:00.000Z' }],
};

type SymmyIngressServer = ReturnType<typeof start>;
interface PublicPriceGroupRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
const definedAt = '2026-01-01T00:00:00.000Z';
const definePriceRow = { ...priceRow, operation: 'DEFINE' };
const revisePriceRow = {
  amount: '30',
  currencyCode: 'CZK',
  expectedRevision: { revision: 1, revisionId: '44444444-4444-4444-8444-444444444444' },
  operation: 'REVISE',
  priceRef: {
    moduleId: 'commerce.pricing',
    resourceId: '33333333-3333-4333-8333-333333333340',
    resourceType: 'commerce.pricing.price',
    tenantId: regionsMarketRef.tenantId,
  },
};
const priceGroupRefOfBatch = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId: '60000000-0000-4000-8000-000000000001',
};
const priceBatchJson = (prices: readonly unknown[]) => ({
  body: JSON.stringify({ priceGroupRef: priceGroupRefOfBatch, prices }),
  headers: { 'content-type': 'application/json' },
});

/** The public products body, and the rows the owner admission receives for it. */
const publicProduct = {
  identifier: { type: 'sku', value: 'SKU-1' },
  name: 'Public source product',
  variants: [
    {
      identifier: { type: 'sku', value: 'SKU-1-A' },
      localized: [{ locale: 'en', name: 'Variant name' }],
      prices: [{ amount: '10.5', currencyCode: 'CZK' }],
    },
  ],
};
const publicProductsBody = { products: [publicProduct] };
/** A minimal public product with its own identifiers, so many of them in one body stay distinct records. */
const namedProduct = (index: number, name: string, variant: Readonly<Record<string, Schema.Json>> = {}) => ({
  identifier: { type: 'erpId', value: `P-${index}` },
  name,
  variants: [{ identifier: { type: 'variantId', value: `P-${index}-V-0` }, ...variant }],
});
const publicProductRows = [
  {
    identifier: { type: 'sku', value: 'SKU-1' },
    name: 'Public source product',
    unsupported: [],
    variants: [
      {
        identifier: { type: 'sku', value: 'SKU-1-A' },
        localized: [{ locale: 'en', name: 'Variant name' }],
        prices: [{ amount: '10.5', currencyCode: 'CZK' }],
      },
    ],
  },
];

const publicCustomersBody = {
  customers: [
    { customerId: 'customer-1', firstName: ' Jana ', kind: 'PERSON', lastName: 'Nováková' },
    {
      addresses: [
        {
          label: 'Sídlo',
          postalAddress: { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
          purposes: ['BILLING'],
        },
      ],
      businessName: 'Firma s.r.o.',
      contacts: [{ preferred: true, type: 'EMAIL', value: 'office@example.test' }],
      customerId: 'customer-2',
      kind: 'ORGANIZATION',
      officialIdentifiers: [
        { type: 'ICO', value: '00000019' },
        { type: 'CZ_DIC', value: 'CZ00000019' },
      ],
    },
  ],
} satisfies Schema.Json;
const publicCustomerRows = [
  {
    addresses: [],
    contacts: [],
    customerId: 'customer-1',
    firstName: 'Jana',
    kind: 'PERSON',
    lastName: 'Nováková',
    officialIdentifiers: [],
  },
  {
    addresses: [
      {
        label: 'Sídlo',
        postalAddress: { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
        purposes: ['BILLING'],
      },
    ],
    businessName: 'Firma s.r.o.',
    contacts: [{ preferred: true, type: 'EMAIL', value: 'office@example.test' }],
    customerId: 'customer-2',
    kind: 'ORGANIZATION',
    officialIdentifiers: [
      { identifierType: 'ICO', value: '00000019' },
      { identifierType: 'CZ_DIC', value: 'CZ00000019' },
    ],
  },
];
const customersJson = (body: Schema.Json = publicCustomersBody) => ({
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

/** Texts in distinct locales Catalog can store: aa, ab, … ba, bb, … */
const texts = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    locale: String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26)),
    name: 'N',
  }));
const productsJson = (body: Schema.Json = publicProductsBody) => ({
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

/** The body each durable or synchronous POST route accepts: the public body, or an operator fixture identity. */
const routeBody = (path: string) => {
  if (path === SYMMY_ROUTES.inventoryStockBatch.path) {
    return stockBatchJson([stockRow('item-1'), stockRow('item-2')]);
  }
  if (path === SYMMY_ROUTES.priceListPricesBatch.path) {
    return priceBatchJson([definePriceRow, revisePriceRow]);
  }
  if (path === SYMMY_ROUTES.productsBatch.path) {
    return productsJson();
  }
  if (path === SYMMY_ROUTES.customersBatch.path) {
    return customersJson();
  }
  if (path === SYMMY_ROUTES.customerGroupCustomersBatch.path.replace('{code}', groupCode)) {
    return membershipJson;
  }
  if (path === SYMMY_ROUTES.customerGroupsBatch.path) {
    return customerGroupsJson(['group-1', 'group-2']);
  }
  return path === SYMMY_ROUTES.priceListsBatchUpsert.path ? priceListsBatchJson([priceListRow]) : fixtureJson;
};

const internalProductInput = {
  contractVersion: 'INTERNAL_C14',
  plan: {
    items: [
      {
        effects: [
          {
            effectKey: 'create-product',
            intent: { _tag: 'CatalogCreateProduct', payload: { name: 'Internal source product' } },
            operation: {
              entrypointKey: 'commerce.catalog.create-product',
              moduleId: 'commerce.catalog',
              schemaVersion: '1',
            },
          },
        ],
        itemKey: 'product-record',
        source: {
          entityKind: 'PRODUCT',
          issuerId: 'internal-issuer',
          sourceNamespace: 'internal-products',
          sourceRecordId: 'opaque-source-product',
        },
        sourceOccurrenceId: 'internal-product-occurrence',
      },
    ],
  },
} as const;

it.effect('accepts the public products body and forwards the rows with their identity and no contract version', () =>
  Effect.gen(function* versionedBusinessRequest() {
    const recoveryRoutes: string[] = [];
    const copyStarted = yield* Deferred.make<true>();
    const forwarded: SymmyIngressRequest[] = [];
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireRouteAssertion: ({ routeKey }) => {
            recoveryRoutes.push(routeKey);
            return Deferred.succeed(copyStarted, true).pipe(Effect.andThen(Effect.never));
          },
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.succeed(admittedJobId),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const refused = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        ...productsJson(),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': wrongKindKey },
        method: 'POST',
      }),
    );
    expect(refused.status).toBe(403);
    expect(recoveryRoutes).toEqual([]);
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        ...productsJson(),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId, status: 'queued' });
    // The copy into the shop starts behind the answer, which never waits for it.
    yield* Deferred.await(copyStarted);
    expect(recoveryRoutes).toEqual(['productsBatch']);
    expect(forwarded).toEqual([{ idempotencyKey, products: publicProductRows, route: 'productsBatch' }]);
  }),
);

it.effect('rejects the internal plan, authority overrides and credentials nested in the public products', () =>
  Effect.gen(function* publicProductBoundaries() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start()),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const submit = (payload: Schema.Json, query = '') =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.productsBatch.path}${query}`, {
          body: JSON.stringify(payload),
          headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const product = publicProduct;
    expect((yield* submit(internalProductInput)).status).toBe(400);
    expect((yield* submit({ fixtureId: 'internal-c14-fixture' })).status).toBe(400);
    expect((yield* submit({ ...publicProductsBody, contractVersion: 'INTERNAL_C14' })).status).toBe(400);
    expect((yield* submit({ ...publicProductsBody, tenantId: '90000000-0000-4000-8000-000000000001' })).status).toBe(
      400,
    );
    expect((yield* submit({ products: [{ ...product, prices: [{ amount: '1', currencyCode: 'CZK' }] }] })).status).toBe(
      400,
    );
    expect((yield* submit({ products: [{ ...product, unknownField: true }] })).status).toBe(400);
    expect((yield* submit({ products: [{ identifier: product.identifier, variants: product.variants }] })).status).toBe(
      400,
    );
    expect((yield* submit({ products: [{ ...product, variants: [] }] })).status).toBe(400);
    const { identifier: _identifier, ...unnamed } = product;
    expect((yield* submit({ products: [unnamed] })).status).toBe(400);
    expect((yield* submit({ products: [product, product] })).status).toBe(400);
    expect((yield* submit({ products: [] })).status).toBe(400);
    expect((yield* submit(publicProductsBody, '?contractVersion=INTERNAL_C14')).status).toBe(400);
    const reflected = yield* submit({ products: [{ ...product, name: `Private ${validKey}` }] });
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
    expect(server.authAttempts).toEqual(Array.from({ length: 13 }, () => validKey));
  }),
);

/** A server whose dispatch admits every request, so a body that passes the decoder answers 202. */
const acceptingServer = () =>
  Effect.gen(function* acceptingServerFixture() {
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.succeed(admittedJobId),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
  });

it.effect('accepts the public customers body and forwards the rows with their identity and no contract version', () =>
  Effect.gen(function* publicCustomers() {
    const forwarded: SymmyIngressRequest[] = [];
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.succeed(admittedJobId),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customersBatch.path, {
        ...customersJson(),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId, status: 'queued' });
    expect(forwarded).toEqual([{ customers: publicCustomerRows, idempotencyKey, route: 'customersBatch' }]);
  }),
);

it.effect('rejects the internal plan, groups, metadata and credentials nested in the public customers', () =>
  Effect.gen(function* publicCustomerBoundaries() {
    const server = yield* acceptingServer();
    const submit = (payload: Schema.Json, query = '', headers: Record<string, string> = {}) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.customersBatch.path}${query}`, {
          body: JSON.stringify(payload),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
            'x-api-key': validKey,
            ...headers,
          },
          method: 'POST',
        }),
      );
    const person = { customerId: 'c-1', firstName: 'Jana', kind: 'PERSON', lastName: 'Nováková' };
    const organization = { businessName: 'Firma', customerId: 'c-2', kind: 'ORGANIZATION' };
    const postalAddress = { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
    const address = { postalAddress, purposes: ['BILLING'] };
    expect((yield* submit(publicCustomersBody)).status).toBe(202);
    expect((yield* submit(internalProductInput)).status).toBe(400);
    expect((yield* submit({ fixtureId: 'internal-c14-fixture' })).status).toBe(400);
    expect((yield* submit({ ...publicCustomersBody, contractVersion: 'INTERNAL_C14' })).status).toBe(400);
    expect((yield* submit({ ...publicCustomersBody, tenantId: '90000000-0000-4000-8000-000000000001' })).status).toBe(
      400,
    );
    expect((yield* submit({ customers: [{ ...person, customerGroupCodes: ['g'] }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ ...person, metadata: {} }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ ...person, contractVersion: 'INTERNAL_C14' }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ ...person, unknownField: true }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ customerId: 'c-1', kind: 'PERSON', lastName: 'N' }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ ...person, businessName: 'Firma' }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ ...organization, firstName: 'Jana' }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ customerId: 'c-1', kind: 'ORGANIZATION' }] })).status).toBe(400);
    expect((yield* submit({ customers: [{ firstName: 'Jana', kind: 'PERSON', lastName: 'N' }] })).status).toBe(400);
    expect(
      (yield* submit({ customers: [{ ...person, officialIdentifiers: [{ type: 'ICO', value: '00000018' }] }] })).status,
    ).toBe(202);
    expect(
      (yield* submit({
        customers: [{ ...person, contacts: [{ preferred: false, type: 'PHONE', value: '123456789' }] }],
      })).status,
    ).toBe(400);
    expect(
      (yield* submit({
        customers: [{ ...organization, addresses: [{ ...address, postalAddress: { city: 'Praha' } }] }],
      })).status,
    ).toBe(400);
    expect((yield* submit({ customers: [] })).status).toBe(400);
    expect((yield* submit({})).status).toBe(400);
    expect(
      (yield* submit({
        customers: [
          {
            ...organization,
            contacts: Array.from({ length: 11 }, () => ({ preferred: false, type: 'EMAIL', value: 'a@b.cz' })),
          },
        ],
      })).status,
    ).toBe(400);
    expect(
      (yield* submit({ customers: [{ ...organization, addresses: Array.from({ length: 11 }, () => address) }] }))
        .status,
    ).toBe(400);
    expect((yield* submit(publicCustomersBody, '?contractVersion=INTERNAL_C14')).status).toBe(400);
    expect((yield* submit(publicCustomersBody, '', { 'idempotency-key': 'not valid!' })).status).toBe(400);
    const reflected = yield* submit({ customers: [{ ...person, firstName: `Private ${validKey}` }] });
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
  }),
);

/** The hex SHA-256 of the two caller keys, written out: a changed derivation would import a retried request twice. */
const idempotencyKeyDigest = '52b6dfd75823e7c4b9afb4b6004a8d0fa8e035675cfda00560386faf6c12457f';
const otherIdempotencyKey = 'fixture-other-attempt';
const otherIdempotencyKeyDigest = '8fa9b43564559cd3bbdd0e6fa50a3b56e2e7aa8577a3e6043dc677395b9a61bb';
const unitJobId = (index: number) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
const unitIndexOf = (request: SymmyIngressRequest): number =>
  'idempotencyKey' in request
    ? Number(/^u(?<index>\d+)-/u.exec(String(request.idempotencyKey))?.groups?.['index'] ?? 0)
    : 0;
type UnitPart = NonNullable<Extract<SymmyIngressRequest, { readonly requestPart?: unknown }>['requestPart']>;
/** A part without the digest of its body, which a test of its own covers. */
const namedPart = ({ index, of, requestKey }: UnitPart) => ({ index, of, requestKey });
/** The digests of the body the units of one request name: a single one, however the request is cut. */
const bodyDigests = (requests: readonly SymmyIngressRequest[]) => [
  ...new Set(
    requests.flatMap((request) =>
      'requestPart' in request && request.requestPart !== undefined ? [request.requestPart.bodyDigest] : [],
    ),
  ),
];
/** The key and the request part of every admission, in the order they were dispatched. */
const admittedUnits = (requests: readonly SymmyIngressRequest[]) =>
  requests.map((request) => ({
    key: 'idempotencyKey' in request ? request.idempotencyKey : null,
    part: 'requestPart' in request && request.requestPart !== undefined ? namedPart(request.requestPart) : null,
  }));
const expectedUnits = (count: number, requestKey = idempotencyKey, digest = idempotencyKeyDigest) =>
  Array.from({ length: count }, (_, index) => ({
    key: `u${index}-${count}-${digest}`,
    part: { index, of: count, requestKey },
  }));
const stockOutcome = (row: { readonly itemKey: string }) => {
  const id = row.itemKey.replace('item-', '').padStart(12, '0');
  return decodeSymmyItemOutcome({
    effects: [{ effectId: `20000000-0000-4000-8000-${id}`, owner: 'commerce.inventory', status: 'accepted_change' }],
    itemId: `30000000-0000-4000-8000-${id}`,
  }).pipe(Effect.orDie);
};

const refusalOf = (request: SymmyIngressRequest): SymmyPartRefusal | undefined =>
  'refusal' in request ? request.refusal : undefined;
type UnitSubmit = Parameters<typeof SymmyIngress.Service.dispatch.submit>[0]['request'];
type UnitApply = Parameters<typeof SymmyIngress.Service.dispatch.apply>[0]['request'];
type UnitProblem = Effect.Error<ReturnType<typeof SymmyIngress.Service.dispatch.apply>>;
/**
 * A server that records every unit it is asked to admit and how many were in flight at once. Each unit answers a job
 * of its own; `before` runs inside the dispatch, so a test can hold or fail one unit. The record of a refused unit
 * answers a job too: `record` runs instead of `before` for it.
 */
const unitServer = Effect.fn('SymmyIngressTest.unitServer')(function* unitServerFixture(
  before: (index: number, request: UnitSubmit | UnitApply) => Effect.Effect<unknown, UnitProblem> = () => Effect.void,
  acquireRouteAssertion?: NonNullable<SymmyIngressAdmission['acquireRouteAssertion']>,
  record: () => Effect.Effect<unknown, UnitProblem> = () => Effect.void,
  clock?: Clock.Clock,
) {
  const dispatched: SymmyIngressRequest[] = [];
  const flight = { active: 0, peak: 0 };
  const inFlight = <Result, Problem>(result: Effect.Effect<Result, Problem>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        flight.active += 1;
        flight.peak = Math.max(flight.peak, flight.active);
      }),
      // Gives every other unit admitted beside this one its turn to start.
      () => Effect.replicateEffect(Effect.yieldNow, 20, { concurrency: 1, discard: true }).pipe(Effect.andThen(result)),
      () =>
        Effect.sync(() => {
          flight.active -= 1;
        }),
    );
  const submit = (request: UnitSubmit) =>
    inFlight(
      (refusalOf(request) === undefined ? before(unitIndexOf(request), request) : record()).pipe(
        Effect.catchTag('SymmyIdempotencyRequiredProblem', () => Effect.die('A durable unit always has a key')),
        Effect.andThen(
          Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(unitJobId(unitIndexOf(request))).pipe(Effect.orDie),
        ),
      ),
    );
  const apply = (request: UnitApply) =>
    inFlight(
      before(unitIndexOf(request), request).pipe(
        Effect.andThen(
          'stock' in request
            ? Effect.forEach(request.stock, stockOutcome, { concurrency: 1 })
            : Effect.forEach(request.customerGroups, ({ code }) => stockOutcome({ itemKey: code }), { concurrency: 1 }),
        ),
      ),
    );
  const options = {
    clock,
    dispatch: {
      apply: ({ request }: { readonly request: UnitApply }) => apply(request),
      poll: () => Effect.fail(symmyUnavailableProblem),
      read: () => Effect.fail(symmyUnavailableProblem),
      submit: ({ request }: { readonly request: UnitSubmit }) => submit(request),
    },
    observe: (request: SymmyIngressRequest) => {
      dispatched.push(request);
    },
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => start(acquireRouteAssertion === undefined ? options : { ...options, acquireRouteAssertion })),
    (fixture) => Effect.promise(fixture.dispose),
  );
  const post = (path: string, payload: Schema.Json, key = idempotencyKey) =>
    Effect.promise(() =>
      server.request(path, {
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
  return { dispatched, flight, post };
});
const pricedList = (code: string, prices: number) => ({
  ...priceListRow,
  code,
  prices: Array.from({ length: prices }, () => priceRow),
});
const distinctPrices = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...definePriceRow,
    variantRef: { ...priceVariantRef, resourceId: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}` },
  }));
const manyProducts = (count: number) => ({
  products: Array.from({ length: count }, (_, index) => namedProduct(index, `Product ${index}`)),
});
const productCodes = (request: SymmyIngressRequest | undefined) =>
  request !== undefined && 'products' in request ? request.products.map(({ identifier }) => identifier.value) : [];

it.effect('cuts a 500-product request into units in request order and answers the job of the first one', () =>
  Effect.gen(function* cutsProducts() {
    const lastAnswered = yield* Deferred.make<true>();
    // The first unit answers after the last one, so the answer cannot be the job that happened to finish first.
    const { dispatched, flight, post } = yield* unitServer((index) => {
      if (index === 0) {
        return Deferred.await(lastAnswered);
      }
      return index === 3 ? Deferred.succeed(lastAnswered, true) : Effect.void;
    });
    const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(4));
    expect(dispatched.map((request) => productCodes(request).length)).toEqual([128, 128, 128, 116]);
    expect(dispatched.flatMap(productCodes)).toEqual(Array.from({ length: 500 }, (_, index) => `P-${index}`));
    expect(flight.peak).toBeGreaterThan(1);

    // A retry of the same body under the same key is cut into the same units under the same keys.
    const first = [...dispatched];
    dispatched.length = 0;
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500))).status).toBe(202);
    expect(dispatched).toEqual(first);

    // Another key shares no unit key with it.
    dispatched.length = 0;
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500), otherIdempotencyKey)).status).toBe(202);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(4, otherIdempotencyKey, otherIdempotencyKeyDigest));
  }),
);

it.effect('admits at most six units of one request at once', () =>
  Effect.gen(function* boundsUnits() {
    const { dispatched, flight, post } = yield* unitServer();
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(1300))).status).toBe(202);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(11));
    expect(flight.peak).toBe(6);
  }),
);

it.live('lets the other requests of the Shell run while it reads a large products request', () =>
  Effect.gen(function* sharesTheLoop() {
    // Each product takes one millisecond to read and one more to write, on a clock of the test's own.
    const { elapsed, longestHold, value } = yield* besideNeighbour(1, (clock) =>
      Effect.gen(function* largeRequest() {
        const { dispatched, post } = yield* unitServer(undefined, undefined, undefined, clock);
        const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(800));
        return { dispatched, status: response.status };
      }),
    );
    expect(value.status).toBe(202);
    expect(elapsed).toBeGreaterThanOrEqual(2 * 800);
    // The body is read in one loop and written in another, so the end of one turn and the start of the next can meet.
    expect(longestHold).toBeLessThanOrEqual(2 * (FAIR_TURN_MS + 1));
    // Saved admissions name this digest: another one would refuse a repeated request as a different body.
    expect(bodyDigests(value.dispatched)).toEqual(['89734bd3b6f13ecc0c25ab4beec118f033ba7742f31df489fc8bd2df71d71ca7']);
  }),
);

it.effect('admits a request of one unit under the key of the caller and names no request part', () =>
  Effect.gen(function* keepsOneUnit() {
    const { dispatched, post } = yield* unitServer();
    const address = {
      postalAddress: { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
      purposes: ['BILLING'],
    };
    const person = (index: number, addresses: number) => ({
      addresses: Array.from({ length: addresses }, () => address),
      customerId: `c-${index}`,
      firstName: 'Jana',
      kind: 'PERSON',
      lastName: 'Nováková',
    });
    const requests: readonly (readonly [string, string, Schema.Json])[] = [
      ['a full unit of products', SYMMY_ROUTES.productsBatch.path, manyProducts(128)],
      [
        'a product of thirty-three texts',
        SYMMY_ROUTES.productsBatch.path,
        { products: [namedProduct(0, 'P', { localized: texts(33) })] },
      ],
      [
        'nine priced products',
        SYMMY_ROUTES.productsBatch.path,
        {
          products: Array.from({ length: 9 }, (_, index) =>
            namedProduct(index, 'P', { prices: [{ amount: '1', currencyCode: 'CZK' }] }),
          ),
        },
      ],
      [
        'sixteen customers',
        SYMMY_ROUTES.customersBatch.path,
        { customers: Array.from({ length: 16 }, (_, index) => person(index, 0)) },
      ],
      [
        'two customers of fourteen addresses',
        SYMMY_ROUTES.customersBatch.path,
        { customers: [person(0, 10), person(1, 4)] },
      ],
      [
        'ten lists of ten prices',
        SYMMY_ROUTES.priceListsBatchUpsert.path,
        { priceLists: Array.from({ length: 10 }, (_, index) => pricedList(`list-${index}`, 10)) },
      ],
      [
        'seventeen prices',
        SYMMY_ROUTES.priceListPricesBatch.path,
        { priceGroupRef: priceGroupRefOfBatch, prices: distinctPrices(17) },
      ],
    ];
    for (const [name, path, payload] of requests) {
      dispatched.length = 0;
      expect((yield* post(path, payload)).status, name).toBe(202);
      expect(dispatched, name).toHaveLength(1);
      expect(dispatched[0], name).toMatchObject({ idempotencyKey });
      expect(dispatched[0], name).not.toHaveProperty('requestPart');
    }
  }),
);

it.effect('makes a product heavier than a whole unit a unit of its own', () =>
  Effect.gen(function* isolatesHeavyProduct() {
    const { dispatched, post } = yield* unitServer();
    const heavy = {
      ...namedProduct(1, 'Heavy'),
      variants: Array.from({ length: 200 }, (_, index) => ({
        identifier: { type: 'variantId', value: `P-1-V-${index}` },
      })),
    };
    const response = yield* post(SYMMY_ROUTES.productsBatch.path, {
      products: [namedProduct(0, 'Before'), heavy, namedProduct(2, 'After')],
    });
    expect(response.status).toBe(202);
    expect(dispatched.map(productCodes)).toEqual([['P-0'], ['P-1'], ['P-2']]);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(3));

    // Alone it is the whole request, so it keeps the caller's key.
    dispatched.length = 0;
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, { products: [heavy] })).status).toBe(202);
    expect(admittedUnits(dispatched)).toEqual([{ key: idempotencyKey, part: null }]);
  }),
);

it.effect('cuts customers, prices and price lists too, each unit with the fields of its request', () =>
  Effect.gen(function* cutsOtherRoutes() {
    const { dispatched, post } = yield* unitServer();
    // A customer item weighs eight, so a unit holds sixteen people.
    const people = Array.from({ length: 17 }, (_, index) => ({
      customerId: `c-${index}`,
      firstName: 'Jana',
      kind: 'PERSON',
      lastName: 'Nováková',
    }));
    expect((yield* post(SYMMY_ROUTES.customersBatch.path, { customers: people })).status).toBe(202);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(2));
    expect(
      dispatched.flatMap((request) =>
        'customers' in request ? request.customers.map(({ customerId }) => customerId) : [],
      ),
    ).toEqual(people.map(({ customerId }) => customerId));

    dispatched.length = 0;
    const prices = distinctPrices(129);
    const priceBatch = { priceGroupRef: priceGroupRefOfBatch, prices };
    expect((yield* post(SYMMY_ROUTES.priceListPricesBatch.path, priceBatch)).status).toBe(202);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(2));
    expect(dispatched.map((request) => ('priceBatch' in request ? request.priceBatch : undefined))).toEqual(
      [prices.slice(0, 128), prices.slice(128)].map((unit) => ({
        priceGroupRef: priceGroupRefOfBatch,
        prices: unit.map((price) => ({ ...price, effectiveFrom: definedAt })),
      })),
    );

    // A price list weighs itself and its prices: two of a hundred prices do not share a unit.
    dispatched.length = 0;
    expect(
      (yield* post(SYMMY_ROUTES.priceListsBatchUpsert.path, {
        priceLists: [pricedList('a', 100), pricedList('b', 100)],
      })).status,
    ).toBe(202);
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(2));
    expect(
      dispatched.map((request) => ('priceLists' in request ? request.priceLists.map(({ code }) => code) : [])),
    ).toEqual([['a'], ['b']]);
  }),
);

it.effect('admits the customers of a group one unit after another, in request order', () =>
  Effect.gen(function* ordersMemberships() {
    const { dispatched, flight, post } = yield* unitServer();
    const customers = Array.from({ length: 300 }, (_, index) => ({ customerId: `ERP-${index}` }));
    const response = yield* post(SYMMY_ROUTES.customerGroupCustomersBatch.path.replace('{code}', groupCode), {
      customers,
    });
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(3));
    expect(dispatched.flatMap((request) => ('groupCustomers' in request ? request.groupCustomers : []))).toEqual(
      customers,
    );
    expect(dispatched.every((request) => 'code' in request && request.code === groupCode)).toBe(true);
    expect(flight.peak).toBe(1);
  }),
);

const privacyRefusedProblem = symmyRouteDeniedProblem('privacy_use_refused');
const privacyRefused: SymmyPartRefusal = { reason: 'privacy_use_refused', status: 'denied' };
const forbiddenUnit = GatewayForbiddenProblemSchema.make({
  detail: 'The current principal cannot use this integration operation.',
  status: 403,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});
const isRecord = (request: SymmyIngressRequest) => refusalOf(request) !== undefined;

it.effect('names the whole body in every part, so that any change of it reaches every unit', () =>
  Effect.gen(function* digestsBody() {
    const { dispatched, post } = yield* unitServer();
    const digestsOf = Effect.fnUntraced(function* digestsOf(path: string, payload: Schema.Json) {
      dispatched.length = 0;
      yield* post(path, payload);
      expect(dispatched.length).toBeGreaterThan(1);
      return bodyDigests(dispatched);
    });
    const products = SYMMY_ROUTES.productsBatch.path;
    const sent = yield* digestsOf(products, manyProducts(300));
    expect(sent).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)]);
    expect(yield* digestsOf(products, manyProducts(300))).toEqual(sent);
    // Only the last of three units has another row, and only one more row makes no other unit: both are other bodies.
    const lastRow = [...manyProducts(299).products, namedProduct(299, 'Another name')];
    expect(yield* digestsOf(products, { products: lastRow })).not.toEqual(sent);
    expect(yield* digestsOf(products, manyProducts(301))).not.toEqual(sent);

    const stock = SYMMY_ROUTES.inventoryStockBatch.path;
    const rows = Array.from({ length: 200 }, (_, index) => stockRow(`item-${index}`));
    const counted = yield* digestsOf(stock, { stock: rows });
    expect(counted).toHaveLength(1);
    expect(yield* digestsOf(stock, { stock: rows })).toEqual(counted);
    expect(yield* digestsOf(stock, { stock: [...rows.slice(0, -1), stockRow('item-other')] })).not.toEqual(counted);
  }),
);

it.effect('answers 409 when every unit of a request conflicts, on a durable and on a synchronous route', () =>
  Effect.gen(function* conflictsWhole() {
    const { dispatched, post } = yield* unitServer(() => Effect.fail(symmyFixtureIntentConflictProblem));
    const stock = Array.from({ length: 200 }, (_, index) => stockRow(`item-${index}`));
    for (const [path, payload] of [
      [SYMMY_ROUTES.productsBatch.path, manyProducts(200)],
      [SYMMY_ROUTES.inventoryStockBatch.path, { stock }],
    ] as const) {
      dispatched.length = 0;
      const response = yield* post(path, payload);
      expect(response.status).toBe(409);
      expect(yield* Effect.promise(() => response.json())).toEqual(symmyFixtureIntentConflictProblem);
      expect(dispatched).toHaveLength(2);
    }
  }),
);

it.effect('answers the handle of an admitted first unit although a later refusal could not be recorded', () =>
  Effect.gen(function* answersHandle() {
    // The route is retired between the units, or the key of the unit already names other rows.
    for (const problem of [symmyRouteDeniedProblem('route_not_enrolled'), symmyFixtureIntentConflictProblem]) {
      const { dispatched, post } = yield* unitServer(
        (index) => (index === 2 ? Effect.fail(problem) : Effect.void),
        undefined,
        () => Effect.fail(problem),
      );
      const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
      expect(response.status).toBe(202);
      expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
      expect(admittedUnits(dispatched.filter(isRecord))).toEqual(expectedUnits(4).slice(2, 3));
    }
  }),
);

it.effect('answers why the first unit was refused when its refusal could not be recorded', () =>
  Effect.gen(function* answersRefusal() {
    const { post } = yield* unitServer(
      (index) => (index === 0 ? Effect.fail(privacyRefusedProblem) : Effect.void),
      undefined,
      () => Effect.fail(symmyRouteDeniedProblem('route_not_enrolled')),
    );
    const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(response.status).toBe(403);
    expect(yield* Effect.promise(() => response.json())).toEqual(privacyRefusedProblem);
  }),
);

it.effect('fails with the retryable problem of a record, so that a repeat records the refusal', () =>
  Effect.gen(function* retriesRecord() {
    let reachable = false;
    const { post } = yield* unitServer(
      (index) => (index === 1 ? Effect.fail(privacyRefusedProblem) : Effect.void),
      undefined,
      () => (reachable ? Effect.void : Effect.fail(symmyUnavailableProblem)),
    );
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500))).status).toBe(503);
    reachable = true;
    expect((yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500))).status).toBe(202);
  }),
);

it.effect('refuses a caller key of the shape OntOS names its units by, on every write route', () =>
  Effect.gen(function* refusesDerivedKeys() {
    const { dispatched, post } = yield* unitServer();
    const derived = `u0-2-${idempotencyKeyDigest}`;
    const writes = Object.values({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES }).filter(
      ({ method }) => method === 'POST',
    );
    expect(writes).toHaveLength(9);
    for (const definition of writes) {
      const path = definition.path.replace('{code}', groupCode);
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(routeBody(path).body);
      const refused = yield* post(path, payload, derived);
      expect(refused.status, path).toBe(400);
      expect(yield* Effect.promise(() => refused.json()), path).toEqual({
        ...symmyInvalidProblem,
        detail: `${symmyInvalidProblem.detail} Failing fields: headers idempotency-key: expected a key without the shape of a key OntOS derives.`,
      });
      expect(dispatched, path).toEqual([]);
      // The same body reaches its owner under a key that only resembles it.
      yield* post(path, payload, `${derived}0`);
      expect(admittedUnits(dispatched), path).toEqual([{ key: `${derived}0`, part: null }]);
      dispatched.length = 0;
    }
    // Every other write endpoint, the demo exchanges included, declares the same header.
    const endpoints = Object.values(ShellAuthenticationApi.groups.symmy.endpoints).filter(
      ({ method }) => method === 'POST',
    );
    expect(endpoints.length).toBeGreaterThan(writes.length);
    for (const { headers, name } of endpoints) {
      assert.isDefined(headers);
      const accepts = (key: string) =>
        Option.isSome(Schema.decodeUnknownOption(Schema.toEncoded(headers))({ 'idempotency-key': key })) &&
        Schema.is(headers)({ 'idempotency-key': key });
      expect([accepts(derived), accepts(idempotencyKey)], name).toEqual([false, true]);
    }
  }),
);

it.effect('fails the whole request with the retryable problem of the unit that failed', () =>
  Effect.gen(function* failsWithUnit() {
    const unavailable = yield* unitServer((index) =>
      index === 1 ? Effect.fail(symmyUnavailableProblem) : Effect.void,
    );
    const stock = Array.from({ length: 200 }, (_, index) => stockRow(`item-${index}`));
    const response = yield* unavailable.post(SYMMY_ROUTES.inventoryStockBatch.path, { stock });
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.json())).not.toHaveProperty('items');
  }),
);

it.effect('accepts a request some units of which are refused, and records each refusal under its unit', () =>
  Effect.gen(function* acceptsMixed() {
    const refused = new Map<number, UnitProblem>([
      [1, privacyRefusedProblem],
      [2, symmyInvalidProblem],
    ]);
    const { dispatched, post } = yield* unitServer((index) => {
      const problem = refused.get(index);
      return problem === undefined ? Effect.void : Effect.fail(problem);
    });
    const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    // Every unit is attempted whatever the others answer, and only then the refused ones are recorded.
    expect(admittedUnits(dispatched.slice(0, 4))).toEqual(expectedUnits(4));
    const records = dispatched.slice(4);
    expect(admittedUnits(records)).toEqual(expectedUnits(4).slice(1, 3));
    expect(records.map(refusalOf)).toEqual([privacyRefused, { status: 'invalid' }]);
    expect(records.map(productCodes)).toEqual(dispatched.slice(1, 3).map(productCodes));

    // The repeated request is refused and recorded under the same keys, and answers the same handle.
    const first = [...dispatched];
    dispatched.length = 0;
    const repeated = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(yield* Effect.promise(() => repeated.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    expect(dispatched).toEqual(first);
  }),
);

it.effect('answers the record of a refused first unit as the handle of the request', () =>
  Effect.gen(function* refusedHandle() {
    const { dispatched, post } = yield* unitServer((index) =>
      index === 0 ? Effect.fail(privacyRefusedProblem) : Effect.void,
    );
    const customers = Array.from({ length: 300 }, (_, index) => ({ customerId: `ERP-${index}` }));
    const path = SYMMY_ROUTES.customerGroupCustomersBatch.path.replace('{code}', groupCode);
    const response = yield* post(path, { customers });
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    expect(admittedUnits(dispatched.filter(isRecord))).toEqual(expectedUnits(3).slice(0, 1));
  }),
);

it.effect('answers the first refusal when every unit is refused, and records nothing', () =>
  Effect.gen(function* refusesAll() {
    const { dispatched, post } = yield* unitServer((index) =>
      Effect.fail(index === 0 ? privacyRefusedProblem : symmyInvalidProblem),
    );
    for (const count of [500, 1]) {
      dispatched.length = 0;
      const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(count));
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toEqual(privacyRefusedProblem);
      expect(dispatched).toHaveLength(count === 500 ? 4 : 1);
      expect(dispatched.some(isRecord)).toBe(false);
    }
  }),
);

it.effect('fails with the retryable problem once every unit was attempted, and a retry completes the request', () =>
  Effect.gen(function* retriesRequest() {
    let reachable = false;
    const { dispatched, post } = yield* unitServer((index) => {
      if (index === 0) {
        return Effect.fail(privacyRefusedProblem);
      }
      return index === 1 && !reachable ? Effect.fail(symmyUnavailableProblem) : Effect.void;
    });
    const failed = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(failed.status).toBe(503);
    expect(yield* Effect.promise(() => failed.json())).toEqual(symmyUnavailableProblem);
    // The refusal of the first unit is not recorded: the request was not accepted.
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(4));

    reachable = true;
    const attempted = [...dispatched];
    dispatched.length = 0;
    const retried = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
    expect(retried.status).toBe(202);
    expect(dispatched.slice(0, 4)).toEqual(attempted);
    expect(admittedUnits(dispatched.filter(isRecord))).toEqual(expectedUnits(4).slice(0, 1));

    // A rate limit passes too: it never refuses a unit for good.
    const limitedProblem = GatewayRateLimitedProblemSchema.make({
      detail: 'Too many requests.',
      retryAfterSeconds: 1,
      status: 429,
      title: 'Too many requests',
      type: 'https://ontos.dev/problems/gateway-rate-limited',
    });
    const limited = yield* unitServer((index) => (index === 1 ? Effect.fail(limitedProblem) : Effect.void));
    expect((yield* limited.post(SYMMY_ROUTES.productsBatch.path, manyProducts(500))).status).toBe(429);
    expect(limited.dispatched.some(isRecord)).toBe(false);
  }),
);

it.effect('answers the poll of a request with the rows of a refused unit in their place and with the reason', () =>
  Effect.gen(function* pollsMixed() {
    const accepted = yield* Effect.forEach(['item-1', 'item-2'], (itemKey) => stockOutcome({ itemKey }), {
      concurrency: 1,
    });
    const [before, after] = accepted;
    const refusedRows = symmyRefusedItems(unitJobId(1), 2, privacyRefused);
    const items = [before, ...refusedRows, after].filter((item): item is SymmyItemOutcome => item !== undefined);
    assert(EffectArray.isReadonlyArrayNonEmpty(items));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.succeed({ items, phase: 'completed' }),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.job.path.replace('{id}', unitJobId(0)), { headers: { 'x-api-key': validKey } }),
    );
    expect(response.status).toBe(200);
    const refusedItem = { effects: [{ owner: 'integration.symmy', ...privacyRefused }], outcome: 'not_accepted' };
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      items: [{ outcome: 'accepted' }, refusedItem, refusedItem, { outcome: 'accepted' }],
      jobId: unitJobId(0),
      status: 'completed_partial',
    });
  }),
);

it.effect('answers a synchronous request with the refused rows in their place when other units were applied', () =>
  Effect.gen(function* answersMixedStock() {
    const notEnrolled = yield* Schema.decodeUnknownEffect(SymmyStockInputProblemSchema)({
      _tag: 'SymmyStockInputProblem',
      detail: 'The stock location is not enrolled.',
      itemKey: stockRow('item-130').itemKey,
      locationKey: stockRow('item-130').locationKey,
      reason: 'LOCATION_NOT_ENROLLED',
      status: 422,
      title: 'Stock input not enrolled',
      type: 'https://ontos.dev/problems/symmy-stock-input',
    });
    const { dispatched, post } = yield* unitServer((index) => (index === 1 ? Effect.fail(notEnrolled) : Effect.void));
    const stock = Array.from({ length: 300 }, (_, index) => stockRow(`item-${index}`));
    const response = yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock });
    expect(response.status).toBe(200);
    const body = yield* Effect.promise(() => response.json());
    const accepted = yield* Effect.forEach(stock, stockOutcome, { concurrency: 1 });
    expect(body).toEqual({
      items: accepted.map((outcome, index) => ({
        ...(index >= 128 && index < 256
          ? {
              effects: [{ owner: 'integration.symmy', reason: 'LOCATION_NOT_ENROLLED', status: 'invalid' }],
              itemId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
              outcome: 'not_accepted',
            }
          : { ...outcome, outcome: 'accepted' }),
        itemKey: `item-${index}`,
        locationKey: 'warehouse-1',
      })),
    });
    // Nothing is recorded for a synchronous unit, and a repeat names the refused rows as before.
    expect(dispatched).toHaveLength(3);
    const repeated = yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock });
    expect(yield* Effect.promise(() => repeated.json())).toEqual(body);

    const groups = yield* unitServer((index) => (index === 0 ? Effect.fail(forbiddenUnit) : Effect.void));
    const codes = Array.from({ length: 130 }, (_, index) => `item-${index}`);
    const answered = yield* groups.post(SYMMY_ROUTES.customerGroupsBatch.path, {
      customerGroups: codes.map(customerGroupRow),
    });
    expect(answered.status).toBe(200);
    expect(yield* Effect.promise(() => answered.json())).toMatchObject({
      items: codes.map((code, index) => ({
        code,
        effects: [index < 128 ? { reason: 'principal_not_allowed', status: 'denied' } : { status: 'accepted_change' }],
        outcome: index < 128 ? 'not_accepted' : 'accepted',
      })),
    });
  }),
);

it.effect('answers the first refusal of a synchronous request no unit of which was applied', () =>
  Effect.gen(function* refusesAllStock() {
    const { dispatched, post } = yield* unitServer(() => Effect.fail(forbiddenUnit));
    const stock = Array.from({ length: 300 }, (_, index) => stockRow(`item-${index}`));
    const response = yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock });
    expect(response.status).toBe(403);
    expect(dispatched).toHaveLength(3);
  }),
);

it.effect('answers a 500-row stock request with one result per row in request order', () =>
  Effect.gen(function* answersStock() {
    const lastAnswered = yield* Deferred.make<true>();
    const { dispatched, flight, post } = yield* unitServer((index) => {
      if (index === 0) {
        return Deferred.await(lastAnswered);
      }
      return index === 3 ? Deferred.succeed(lastAnswered, true) : Effect.void;
    });
    const stock = Array.from({ length: 500 }, (_, index) => stockRow(`item-${index}`));
    const response = yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock });
    expect(response.status).toBe(200);
    const outcomes = yield* Effect.forEach(stock, stockOutcome, { concurrency: 1 });
    expect(yield* Effect.promise(() => response.json())).toEqual({
      items: outcomes.map((outcome, index) => ({
        ...outcome,
        itemKey: `item-${index}`,
        locationKey: 'warehouse-1',
        outcome: 'accepted',
      })),
    });
    // A synchronous unit names its part too: its owner keeps the caller's key to one body.
    expect(admittedUnits(dispatched)).toEqual(expectedUnits(4));
    expect(flight.peak).toBeGreaterThan(1);
  }),
);

it.effect('answers more customer groups than one unit holds in request order', () =>
  Effect.gen(function* answersGroups() {
    const { dispatched, post } = yield* unitServer();
    const codes = Array.from({ length: 130 }, (_, index) => `item-${index}`);
    const response = yield* post(SYMMY_ROUTES.customerGroupsBatch.path, {
      customerGroups: codes.map(customerGroupRow),
    });
    expect(response.status).toBe(200);
    const outcomes = yield* Effect.forEach(codes, (itemKey) => stockOutcome({ itemKey }), { concurrency: 1 });
    expect(yield* Effect.promise(() => response.json())).toEqual({
      items: outcomes.map((outcome, index) => ({ ...outcome, code: codes[index], outcome: 'accepted' })),
    });
    expect(admittedUnits(dispatched).map(({ key }) => key)).toEqual(expectedUnits(2).map(({ key }) => key));
  }),
);

it.effect('admits a stock request that repeats a row key one unit after another', () =>
  Effect.gen(function* ordersRepeatedStock() {
    const { dispatched, flight, post } = yield* unitServer();
    const rows = Array.from({ length: 400 }, (_, index) => stockRow(`item-${index}`));
    const repeated = [...rows, { ...stockRow('item-0', '2026-01-02T10:00:00Z'), revision: 'r2' }];
    expect((yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock: repeated })).status).toBe(200);
    expect(admittedUnits(dispatched).map(({ key }) => key)).toEqual(expectedUnits(4).map(({ key }) => key));
    expect(flight.peak).toBe(1);

    // The same item in another location is another key, so nothing needs an order.
    flight.peak = 0;
    const elsewhere = [...rows, { ...stockRow('item-0'), locationKey: 'warehouse-9' }];
    expect((yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock: elsewhere })).status).toBe(200);
    expect(flight.peak).toBeGreaterThan(1);
  }),
);

const internalRoute = {
  allowedOwnerOperations: [
    {
      entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
  ],
  issuerId: 'internal-issuer',
  legalEntityId: '80000000-0000-4000-8000-000000000001',
  mappingVersion: 'internal-map-v1',
  routeId: '70000000-0000-4000-8000-000000000001',
  routeRevision: 'internal-route-v1',
  sourceEntityKind: 'PRODUCT',
  sourceMappingVersion: 'internal-map-v1',
  sourceNamespace: 'internal-products',
  sourceRouteId: '70000000-0000-4000-8000-000000000001',
  sourceRouteRevision: 'internal-route-v1',
  tenantId: '60000000-0000-4000-8000-000000000001',
};

/** Whether the work was started inside the named step of a request. Detached work keeps the span it came from. */
const startedIn = (step: 'SymmyIngress.admitUnits' | 'SymmyIngress.applyInUnits') => {
  const inStep = (span: Tracer.AnySpan): boolean =>
    Match.value(span).pipe(
      Match.tag('Span', ({ name, parent }) => name === step || Option.exists(parent, inStep)),
      Match.tag('ExternalSpan', () => false),
      Match.exhaustive,
    );
  return inStep;
};

it.effect('copies the stock of an accepted unit to the shop although a later unit fails the request', () =>
  Effect.gen(function* copiesAcceptedStock() {
    /** The trace of the request each copy was started by, and the same as they start. */
    const copies: string[] = [];
    const started = yield* Queue.unbounded<string>();
    const failSecond = yield* Deferred.make<true>();
    const { dispatched, post } = yield* unitServer(
      (index) =>
        index === 1
          ? Deferred.await(failSecond).pipe(Effect.andThen(Effect.fail(symmyUnavailableProblem)))
          : Effect.void,
      ({ routeKey }) =>
        Effect.gen(function* answerRoute() {
          const span = yield* Effect.currentSpan;
          // The authentication of every request selects this route too, to catch up on interrupted copies.
          if (routeKey === 'productsBatch' && startedIn('SymmyIngress.applyInUnits')(span)) {
            copies.push(span.traceId);
            yield* Queue.offer(started, span.traceId);
          }
          // No import into the shop is enrolled, so a copy ends with its selection.
          return {
            apiBaseUrl: host,
            assertion: Redacted.make('scoped-assertion'),
            compositionRevision: revision,
            route: yield* Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)(internalRoute),
          };
        }).pipe(Effect.orDie),
    );
    const stock = Array.from({ length: 200 }, (_, index) => stockRow(`item-${index}`));
    // The wait for a copy ends in real time, well within the limit of a test.
    const nextCopy = Queue.take(started).pipe(Effect.timeoutOption('1 second'), TestClock.withLive);
    const sent = yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock }).pipe(Effect.forkScoped);
    // The second unit fails only after this wait, so a copy that waits for every unit cannot start in it.
    const first = yield* nextCopy;
    yield* Deferred.succeed(failSecond, true);
    const response = yield* Fiber.join(sent);
    expect(Option.isSome(first), 'the copy of the accepted stock started before the other unit failed').toBe(true);
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.json())).toEqual(symmyUnavailableProblem);
    expect(dispatched.map(unitIndexOf).toSorted((left, right) => left - right)).toEqual([0, 1]);

    // One copy of the unit that was applied and none of the unit that failed, also none that started late: the copy of
    // a request sent after it has started by now.
    const later = { stock: [stockRow('item-200')] };
    expect((yield* post(SYMMY_ROUTES.inventoryStockBatch.path, later, otherIdempotencyKey)).status).toBe(200);
    const second = yield* nextCopy;
    expect(Option.isSome(second), 'the copy of the later request started').toBe(true);
    expect(copies).toEqual([...Option.toArray(first), ...Option.toArray(second)]);
    expect(new Set(copies).size).toBe(2);
  }),
);

it.effect('refuses a credential in the last row of a large request before any unit is dispatched', () =>
  Effect.gen(function* refusesReflectedCredential() {
    const { dispatched, post } = yield* unitServer();
    const products = [...manyProducts(499).products, namedProduct(499, `Private ${validKey}`)];
    const response = yield* post(SYMMY_ROUTES.productsBatch.path, { products });
    expect(response.status).toBe(400);
    expect(yield* Effect.promise(() => response.text())).not.toContain(validKey);
    const stock = [
      ...Array.from({ length: 499 }, (_, index) => stockRow(`item-${index}`)),
      { ...stockRow('item-499'), revision: validKey },
    ];
    expect((yield* post(SYMMY_ROUTES.inventoryStockBatch.path, { stock })).status).toBe(400);
    expect(dispatched).toEqual([]);
  }),
);

it.effect('requires a replay key for versioned synchronous writes before any owner dispatch', () =>
  Effect.gen(function* synchronousReplayIdentity() {
    let calls = 0;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          observe: () => {
            calls += 1;
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customerGroupsBatch.path, {
        body: customerGroupsJson(['group-1']).body,
        headers: { 'content-type': 'application/json', 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(428);
    expect(yield* Effect.promise(() => response.json())).not.toHaveProperty('jobId');
    expect(calls).toBe(0);
  }),
);

it.effect('refuses internal plans, fixtures and bodies the owner cannot store on the customer groups route', () =>
  Effect.gen(function* publicGroupBodies() {
    let calls = 0;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          observe: () => {
            calls += 1;
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const group = customerGroupRow('group-1');
    const { meaningKey: _meaningKey, ...withoutMeaning } = group;
    for (const body of [
      internalProductInput,
      { fixtureId },
      { customerGroups: [] },
      { customerGroups: [{ code: 'group-1', name: 'Only a name' }] },
      { customerGroups: [withoutMeaning] },
      { customerGroups: [group, group] },
      { customerGroups: [{ ...group, priceListCode: 'wholesale' }] },
      { customerGroups: [{ ...group, discount: '10' }] },
      { customerGroups: [{ ...group, metadata: {} }] },
      { contractVersion: 'INTERNAL_C14', customerGroups: [group] },
    ]) {
      const response = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.customerGroupsBatch.path, {
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toBe(0);
  }),
);

const encodeIntentProducts = Schema.encodeSync(Schema.fromJsonString(SymmyProductRowsSchema));
it.effect('sends no admission for the units of a repeated request that have a job, whatever their number', () =>
  Effect.gen(function* repeatsMissingUnits() {
    const asked: (typeof SymmyRouteContextRequestSchema.Encoded)[] = [];
    let accepted: readonly number[] = [];
    let denied = false;
    const { dispatched, post } = yield* unitServer(undefined, (input) =>
      Effect.suspend(() => {
        // The copy of the products to the shop proves its routes the same way, beside the request.
        if (input.replayRequest !== undefined) {
          asked.push(input);
        }
        return denied
          ? Effect.fail(privacyRefusedProblem)
          : Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)({
              ...internalRoute,
              acceptedParts: accepted.map((index) => ({ index, jobId: unitJobId(index) })),
            }).pipe(
              Effect.orDie,
              Effect.map((route) => ({
                apiBaseUrl: host,
                assertion: Redacted.make('scoped-assertion'),
                compositionRevision: revision,
                route,
              })),
            );
      }),
    );
    const send = Effect.fnUntraced(function* send() {
      dispatched.length = 0;
      asked.length = 0;
      const response = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(500));
      expect(response.status).toBe(202);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ jobId: unitJobId(0) });
      expect(asked).toHaveLength(1);
      return dispatched.map(unitIndexOf).toSorted((left, right) => left - right);
    });

    expect(yield* send()).toEqual([0, 1, 2, 3]);
    // Each unit is asked for by the digest its own admission saves: the route, the contract and exactly its rows.
    const intents = dispatched
      .toSorted((left, right) => unitIndexOf(left) - unitIndexOf(right))
      .map((unit) =>
        symmyDigestOf(
          JSON.stringify([
            'productsBatch',
            null,
            'INTERNAL_C14',
            'products' in unit ? encodeIntentProducts(unit.products) : '',
          ]),
        ),
      );
    expect(asked[0]?.replayRequest).toEqual({
      bodyDigest: bodyDigests(dispatched)[0],
      intentDigests: intents,
      requestKey: idempotencyKey,
    });

    accepted = [0, 2];
    expect(yield* send()).toEqual([1, 3]);
    accepted = [0, 1, 2, 3];
    expect(yield* send()).toEqual([]);
    // A route that no longer reads for the caller answers nothing here: every unit asks its own admission.
    denied = true;
    expect(yield* send()).toEqual([0, 1, 2, 3]);
  }),
);

it.effect('starts the shop copy of an admitted products unit although another unit fails the request', () =>
  Effect.gen(function* copiesAdmittedProducts() {
    let accepted: readonly number[] = [];
    let failSecond = Option.some(yield* Deferred.make<true>());
    /** The trace of each request, by its one lookup of saved parts. */
    const requests: string[] = [];
    /** The trace of the request each copy of a unit was started by, and the same as they start. */
    const copies: string[] = [];
    const started = yield* Queue.unbounded<string>();
    const { dispatched, post } = yield* unitServer(
      (index) =>
        Effect.suspend(() =>
          index === 1 && Option.isSome(failSecond)
            ? Deferred.await(failSecond.value).pipe(Effect.andThen(Effect.fail(symmyUnavailableProblem)))
            : Effect.void,
        ),
      ({ replayRequest, routeKey }) =>
        Effect.gen(function* answerRoute() {
          const span = yield* Effect.currentSpan;
          // Every verified request also selects the products route to catch up on interrupted copies, whatever becomes
          // of its units. That selection comes from its authentication and is no copy of a unit.
          if (
            replayRequest === undefined &&
            routeKey === 'productsBatch' &&
            startedIn('SymmyIngress.admitUnits')(span)
          ) {
            copies.push(span.traceId);
            yield* Queue.offer(started, span.traceId);
          }
          if (replayRequest !== undefined) {
            requests.push(span.traceId);
          }
          // As the owner answers: saved parts to a lookup alone. No import into the shop is enrolled, so a copy ends
          // with its selection.
          const saved = {
            acceptedParts: accepted.map((index) => ({ index, jobId: unitJobId(index) })),
            ...(accepted.length > 0 && { savedParts: 2 }),
          };
          return yield* Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)(
            replayRequest === undefined ? internalRoute : { ...internalRoute, ...saved },
          );
        }).pipe(
          Effect.orDie,
          Effect.map((route) => ({
            apiBaseUrl: host,
            assertion: Redacted.make('scoped-assertion'),
            compositionRevision: revision,
            route,
          })),
        ),
    );
    /** Sends the request and waits until `expected` copies of its units started; only then may its second unit fail. */
    const send = Effect.fnUntraced(function* send(expected: number) {
      dispatched.length = 0;
      const sent = yield* post(SYMMY_ROUTES.productsBatch.path, manyProducts(200)).pipe(Effect.forkScoped);
      // A copy that waits for every unit cannot start in this wait. It ends in real time, well within the limit of a
      // test, and `copied` names what is missing.
      const copied = yield* Effect.replicateEffect(Queue.take(started), expected, { concurrency: 1 }).pipe(
        Effect.timeoutOption('1 second'),
        TestClock.withLive,
      );
      yield* Option.match(failSecond, {
        onNone: () => Effect.void,
        onSome: (held) => Deferred.succeed(held, true),
      });
      const response = yield* Fiber.join(sent);
      // Units are admitted side by side, so the order they are sent in says nothing.
      const units = dispatched.toSorted((left, right) => unitIndexOf(left) - unitIndexOf(right));
      const answer = { body: yield* Effect.promise(() => response.json()), status: response.status };
      return { answer, copied: Option.isSome(copied), units };
    });

    const failed = yield* send(1);
    expect(failed.copied, 'the copy of the admitted unit started before the other unit failed').toBe(true);
    expect(failed.answer).toEqual({ body: symmyUnavailableProblem, status: 503 });
    expect(admittedUnits(failed.units)).toEqual(expectedUnits(2));
    expect(failed.units.map((unit) => productCodes(unit).length)).toEqual([128, 72]);

    // A repeat asks for it again for the unit that has its job, without admitting that unit once more.
    accepted = [0];
    failSecond = Option.some(yield* Deferred.make<true>());
    const repeated = yield* send(1);
    expect(repeated.copied, 'the copy of the saved unit started before the other unit failed').toBe(true);
    expect(repeated.answer).toEqual({ body: symmyUnavailableProblem, status: 503 });
    expect(admittedUnits(repeated.units)).toEqual(expectedUnits(2).slice(1));

    failSecond = Option.none();
    const completed = yield* send(2);
    expect(completed.copied, 'the copies of the saved and of the admitted unit started').toBe(true);
    expect(completed.answer).toEqual({ body: { jobId: unitJobId(0), status: 'queued' }, status: 202 });
    expect(admittedUnits(completed.units)).toEqual(expectedUnits(2).slice(1));

    // Each copy counts for the request that started it, however late it did: one of each unit with a job, and none of
    // the unit that failed.
    expect(new Set(requests).size).toBe(3);
    expect(requests.map((request) => copies.filter((copy) => copy === request).length)).toEqual([1, 1, 2]);
    expect(copies).toHaveLength(4);
  }),
);

/** Products of a base price and three group prices: six plan items each, as the partner sends them. */
const pricedProducts = (count: number) => ({
  products: Array.from({ length: count }, (_, index) =>
    namedProduct(index, `Product ${index}`, {
      prices: [{}, { priceGroupCode: 'A' }, { priceGroupCode: 'B' }, { priceGroupCode: 'C' }].map((group) => ({
        amount: '1',
        currencyCode: 'CZK',
        ...group,
      })),
      sku: `S-${index}`,
    }),
  ),
});
const cutOf = (part: UnitPart | null) => (part === null ? 'whole' : `${part.of}:${part.bodyDigest}`);
interface SavedUnit {
  readonly intent: string;
  readonly part: UnitPart | null;
  readonly refused: boolean;
}
/**
 * An owner that keeps its admissions and answers by the rules `symmy-request-keys-postgres.test.ts` and
 * `symmy-refused-parts-postgres.test.ts` prove of the real one: a key belongs to one body in one cut, a unit replays
 * only with its own rows, and a refused part stays refused.
 */
const keepingOwner = Effect.fn('SymmyIngressTest.keepingOwner')(function* keepingOwnerFixture() {
  const saved = new Map<string, SavedUnit>();
  const asked: number[] = [];
  /** Runs once, after the next answer of the owner was read and before the Shell has it. */
  let afterAnswer = Effect.void;
  const save = (
    key: string,
    part: UnitPart | null,
    rows: typeof SymmyProductRowsSchema.Type,
    refused = false,
  ): Effect.Effect<void, UnitProblem> =>
    Effect.suspend((): Effect.Effect<void, UnitProblem> => {
      const intent = symmyDigestOf(JSON.stringify(['productsBatch', null, 'INTERNAL_C14', encodeIntentProducts(rows)]));
      const requestKey = part?.requestKey ?? key;
      const foreign = [...saved].some(
        ([heldKey, held]) => (held.part?.requestKey ?? heldKey) === requestKey && cutOf(held.part) !== cutOf(part),
      );
      const held = saved.get(key);
      if (foreign || (held !== undefined && held.intent !== intent)) {
        return Effect.fail(symmyFixtureIntentConflictProblem);
      }
      if (held?.refused === true) {
        return Effect.fail(privacyRefusedProblem);
      }
      saved.set(key, { intent, part, refused });
      return Effect.void;
    });
  const server = yield* unitServer(
    (_index, request) =>
      'products' in request
        ? save(String(request.idempotencyKey), request.requestPart ?? null, request.products)
        : Effect.void,
    ({ replayRequest }) =>
      Effect.gen(function* answer() {
        const held = [...saved].filter(([key, { part }]) => (part?.requestKey ?? key) === replayRequest?.requestKey);
        const [first] = held;
        const acceptedParts = held.flatMap(([, { intent, part, refused }]) =>
          part !== null &&
          !refused &&
          cutOf(part) === `${replayRequest?.intentDigests.length}:${replayRequest?.bodyDigest}` &&
          replayRequest?.intentDigests[part.index] === intent
            ? [{ index: part.index, jobId: unitJobId(part.index) }]
            : [],
        );
        const context = { ...internalRoute, acceptedParts };
        const route = yield* Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)(
          first === undefined ? context : { ...context, savedParts: first[1].part?.of ?? 1 },
        ).pipe(Effect.orDie);
        if (replayRequest !== undefined) {
          asked.push(replayRequest.intentDigests.length);
          const meanwhile = afterAnswer;
          afterAnswer = Effect.void;
          yield* meanwhile;
        }
        return {
          apiBaseUrl: host,
          assertion: Redacted.make('scoped-assertion'),
          compositionRevision: revision,
          route,
        };
      }),
  );
  const { path } = SYMMY_ROUTES.productsBatch;
  const post = Effect.fnUntraced(function* post(body: Schema.Json) {
    server.dispatched.length = 0;
    asked.length = 0;
    const response = yield* server.post(path, body);
    return { body: yield* Effect.promise(() => response.json()), status: response.status };
  });
  /** The units of a body in one cut, as a Shell that admits products in that cut sends them under the usual key. */
  const cut = Effect.fnUntraced(function* cut(body: Schema.Json, unitItems: number) {
    yield* server.post(path, body, 'other-key');
    const rows = server.dispatched
      .toSorted((left, right) => unitIndexOf(left) - unitIndexOf(right))
      .flatMap((request) => ('products' in request ? request.products : []));
    server.dispatched.length = 0;
    saved.clear();
    assert(EffectArray.isReadonlyArrayNonEmpty(rows));
    const bodyDigest = symmyDigestOf(encodeIntentProducts(rows));
    const requestKey = yield* Schema.decodeUnknownEffect(SymmyClientIdempotencyKeySchema)(idempotencyKey);
    const units = symmyAdmissionUnits(rows, symmyProductPlanItems, unitItems);
    return units.map(
      (unit, index) =>
        (refused = false) =>
          units.length === 1
            ? save(idempotencyKey, null, unit, refused)
            : save(
                symmyAdmissionUnitKey(idempotencyKeyDigest, index, units.length),
                { bodyDigest, index, of: units.length, requestKey },
                unit,
                refused,
              ),
    );
  });
  return {
    asked,
    cut,
    /** The saved units, each by its place in its cut. */
    cuts: () =>
      [...saved.values()].map(({ part }) => (part === null ? 'whole' : `${part.index}/${part.of}`)).toSorted(),
    dispatched: server.dispatched,
    meanwhile: (effect: Effect.Effect<void>) => {
      afterAnswer = effect;
    },
    post,
  };
});
const everyPart = (parts: number) => Array.from({ length: parts }, (_, index) => `${index}/${parts}`).toSorted();
const queued = { jobId: unitJobId(0), status: 'queued' };

it.effect('admits 150 products of four prices as eight units, and asks the owner once', () =>
  Effect.gen(function* admitsEightUnits() {
    const owner = yield* keepingOwner();
    expect(yield* owner.post(pricedProducts(150))).toEqual({ body: queued, status: 202 });
    expect(owner.asked).toEqual([8]);
    expect(owner.cuts()).toEqual(everyPart(8));
    expect(yield* owner.post(pricedProducts(150))).toEqual({ body: queued, status: 202 });
    expect(owner.asked).toEqual([8]);
    expect(owner.dispatched).toEqual([]);
  }),
);

it.effect('goes on with a saved products request in the cut it is saved in, and admits only what is missing', () =>
  Effect.gen(function* continuesSavedCut() {
    for (const [count, unitItems, present, parts, asked] of [
      [150, SYMMY_ADMISSION_UNIT_ITEMS, [0, 1, 4], 8, [8]],
      // A first part that is still missing is admitted too, and is the handle all the same.
      [150, SYMMY_ADMISSION_UNIT_ITEMS, [5], 8, [8]],
      [300, SYMMY_PRODUCT_UNIT_ITEMS, [0], 2, [15, 2]],
      [300, SYMMY_PRODUCT_UNIT_ITEMS, [1], 2, [15, 2]],
      [300, SYMMY_PRODUCT_UNIT_ITEMS, [0, 1], 2, [15, 2]],
    ] as const) {
      const owner = yield* keepingOwner();
      const units = yield* owner.cut(pricedProducts(count), unitItems);
      expect(units).toHaveLength(parts);
      yield* Effect.forEach(present, (index) => units[index]?.() ?? Effect.void, { concurrency: 1 });
      expect(yield* owner.post(pricedProducts(count))).toEqual({ body: queued, status: 202 });
      expect(owner.asked).toEqual(asked);
      expect(owner.dispatched).toHaveLength(parts - present.length);
      expect(owner.cuts()).toEqual(everyPart(parts));
    }
  }),
);

it.effect('repeats a products request saved as one larger unit whole, under the key of the caller', () =>
  Effect.gen(function* repeatsWhole() {
    const owner = yield* keepingOwner();
    const [whole] = yield* owner.cut(pricedProducts(150), SYMMY_PRODUCT_UNIT_ITEMS);
    assert(whole !== undefined);
    yield* whole();
    expect(yield* owner.post(pricedProducts(150))).toEqual({ body: queued, status: 202 });
    expect(owner.asked).toEqual([8]);
    expect(admittedUnits(owner.dispatched)).toEqual([{ key: idempotencyKey, part: null }]);
    expect(owner.cuts()).toEqual(['whole']);
  }),
);

it.effect('refuses another body under a saved key, whatever the cuts of the two', () =>
  Effect.gen(function* refusesOtherBody() {
    for (const unitItems of [SYMMY_ADMISSION_UNIT_ITEMS, SYMMY_PRODUCT_UNIT_ITEMS]) {
      for (const [count, other] of [
        [150, 149],
        [150, 300],
        [150, 1],
        [300, 301],
        [300, 150],
      ] as const) {
        const owner = yield* keepingOwner();
        const [first] = yield* owner.cut(pricedProducts(count), unitItems);
        assert(first !== undefined);
        yield* first();
        const cuts = owner.cuts();
        expect(yield* owner.post(pricedProducts(other)), `${count} ${other} ${unitItems}`).toEqual({
          body: symmyFixtureIntentConflictProblem,
          status: 409,
        });
        expect(owner.cuts()).toEqual(cuts);
      }
    }
  }),
);

it.effect('never answers a request whose every saved part was refused as accepted', () =>
  Effect.gen(function* keepsRefusals() {
    for (const [count, unitItems] of [
      [300, SYMMY_PRODUCT_UNIT_ITEMS],
      [150, SYMMY_ADMISSION_UNIT_ITEMS],
    ] as const) {
      const owner = yield* keepingOwner();
      const units = yield* owner.cut(pricedProducts(count), unitItems);
      yield* Effect.forEach(units, (saveUnit) => saveUnit(true), { concurrency: 1 });
      expect(yield* owner.post(pricedProducts(count))).toEqual({ body: privacyRefusedProblem, status: 403 });
      // Named as saved and not as accepted, each part is asked of its own admission, in its own cut.
      expect(owner.dispatched).toHaveLength(units.length);
      expect(owner.cuts()).toEqual(everyPart(units.length));
    }
  }),
);

it.effect('answers 409 when the other cut is saved after the owner was asked, and goes on in it when repeated', () =>
  Effect.gen(function* racesOtherCut() {
    for (const [count, cuts] of [
      [150, ['whole']],
      [300, ['0/2']],
    ] as const) {
      const owner = yield* keepingOwner();
      const [first] = yield* owner.cut(pricedProducts(count), SYMMY_PRODUCT_UNIT_ITEMS);
      assert(first !== undefined);
      owner.meanwhile(first().pipe(Effect.orDie));
      expect(yield* owner.post(pricedProducts(count))).toEqual({
        body: symmyFixtureIntentConflictProblem,
        status: 409,
      });
      expect(owner.cuts()).toEqual(cuts);
      expect(yield* owner.post(pricedProducts(count))).toEqual({ body: queued, status: 202 });
      expect(owner.cuts()).toEqual(count === 150 ? ['whole'] : everyPart(2));
    }
  }),
);

it.effect('keeps the smaller units where the larger ones would be as many', () =>
  Effect.gen(function* keepsEqualCuts() {
    // Of 1,000, 20 and 100 items: the larger units would be two as well, with the second product in the first one.
    const products = [1000, 20, 100].map((items, index) => ({
      ...namedProduct(index, 'P'),
      variants: Array.from({ length: items }, (_, variant) => ({
        identifier: { type: 'variantId', value: `P-${index}-V-${variant}` },
      })),
    }));
    const owner = yield* keepingOwner();
    const [first] = yield* owner.cut({ products }, SYMMY_ADMISSION_UNIT_ITEMS);
    assert(first !== undefined);
    yield* first();
    expect((yield* owner.post({ products })).status).toBe(202);
    expect(owner.dispatched.map(productCodes)).toEqual([['P-1', 'P-2']]);
    expect(owner.cuts()).toEqual(everyPart(2));
  }),
);

const nativePriceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId: internalRoute.tenantId,
} as const;
const nativeCustomerGroupRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '50000000-0000-4000-8000-000000000011',
  resourceType: 'commerce.customer-context.customer-group',
  tenantId: internalRoute.tenantId,
} as const;
const nativeGroupDefinition = (observedAt: string) => {
  const at = '1970-01-01T00:00:00.000Z';
  const period = { effectiveFrom: at, effectiveTo: null };
  const provenance = {
    actionInvocationId: '50000000-0000-4000-8000-000000000002',
    actorPrincipalId: '50000000-0000-4000-8000-000000000003',
    reason: 'Internal native owner fixture',
    trustedAt: at,
  };
  const definitionRevisionId = '50000000-0000-4000-8000-000000000004';
  const meaningFingerprint = 'b'.repeat(64);
  const result = Schema.decodeUnknownSync(PriceGroupDefinitionResponseSchema)({
    currentEvidence: {
      catalogRevision: 1,
      definitionEffectivePeriod: period,
      definitionRevisionId,
      definitionRevisionNumber: 1,
      meaningFingerprint,
      observedAt,
      priceGroupRef: nativePriceGroupRef,
    },
    definition: {
      acceptedCatalogRevision: 1,
      classificationPurpose: 'Explicit source group classification',
      compatibilityContracts: [{ contractId: 'symmy.internal.fixture', version: 1 }],
      created: provenance,
      definitionRevisionId,
      description: 'Native description',
      displayName: 'Native source group',
      effectivePeriod: period,
      meaningFingerprint,
      previousDefinitionRevisionId: null,
      priceGroupRef: nativePriceGroupRef,
      revisionNumber: 1,
      semanticContinuity: null,
    },
    identity: {
      businessCode: 'PG_INTERNAL',
      created: provenance,
      createdAtCatalogRevision: 1,
      lifecycle: { activeFrom: at, retiredAt: null, state: 'ACTIVE' },
      meaningFingerprint,
      priceGroupRef: nativePriceGroupRef,
    },
    observedAt,
    selection: 'CURRENT',
  });
  return Schema.encodeSync(PriceGroupDefinitionResponseSchema)(result);
};

it.effect('uses a privately acquired route assertion without falling back to human Legal Entity selection', () =>
  Effect.gen(function* sealedRouteIssuerCapability() {
    const rawCode = 'CZ wholesale';
    const source = {
      entityKind: 'CUSTOMER_GROUP',
      issuerId: internalRoute.issuerId,
      route: { integrationRouteId: internalRoute.sourceRouteId, tenantId: internalRoute.tenantId },
      sourceNamespace: 'source-customer-group-namespace',
      sourceRecordId: rawCode,
    };
    const route = yield* Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)({
      ...internalRoute,
      allowedOwnerOperations: [],
      replayIdempotencyDigest: 'b'.repeat(64),
      resolvedCode: rawCode,
      selector: { kind: 'CUSTOMER_GROUP', source, target: nativeCustomerGroupRef },
      sourceNamespace: 'distinct-price-row-namespace',
    });
    const code = encodeSymmySourceSelector(
      {
        issuerId: source.issuerId,
        routeId: source.route.integrationRouteId,
        selectorKind: 'CUSTOMER_GROUP',
        sourceNamespace: source.sourceNamespace,
        tenantId: source.route.tenantId,
      },
      rawCode,
      nativeCustomerGroupRef.resourceId,
    );
    const scopes: Parameters<NonNullable<SymmyIngressAdmission['acquireRouteAssertion']>>[0][] = [];
    const nativeCalls: string[] = [];
    let genericSelections = 0;
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      nativeCalls.push(new URL(request.url).pathname);
      expect(request.headers.get('authorization')).toBe('Bearer sealed-sle-assertion');
      expect(Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema)(await request.json()).code).toBe(rawCode);
      return Response.json({ jobId, phase: 'admitted' });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () => {
            genericSelections += 1;
            return Effect.fail(forbidden);
          },
          acquireRouteAssertion: (input) =>
            Effect.sync(() => {
              scopes.push(input);
              return {
                apiBaseUrl,
                assertion: Redacted.make('sealed-sle-assertion'),
                compositionRevision: revision,
                route,
              };
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('sealed-route-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customerGroupCustomersBatch.path.replace('{code}', code), {
        ...membershipJson,
        headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(scopes).toEqual([{ code, replayIdempotencyKey: idempotencyKey, routeKey: 'customerGroupCustomersBatch' }]);
    expect(genericSelections).toBe(0);
    expect(nativeCalls).toEqual([`${releasePath}/symmy-integration/actions/admit-symmy-job`]);
  }),
);

const priceBatchRoute = (logicalRouteId: string, namespace: string) => ({
  ...internalRoute,
  allowedOwnerOperations: [
    {
      entrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
      moduleId: 'pricing.price-group-catalog',
      schemaVersion: '1',
    },
  ],
  routeId: '72000000-0000-4000-8000-000000000001',
  sourceEntityKind: 'PRICE',
  sourceNamespace: namespace,
  sourceRouteId: logicalRouteId,
});

it.effect(
  'copies the priceGroupRef of GET Price Lists into POST Price Batch and refuses every other list with one answer',
  () =>
    Effect.gen(function* priceGroupRefRoundTrip() {
      let sequence = 0;
      for (const sourceRecordId of ['CZ wholesale', 'CZ/wholesale', 'Žluťoučký / 価格', 'x'.repeat(300)]) {
        sequence += 1;
        const logicalRouteId = '71000000-0000-4000-8000-000000000001';
        const priceGroupNamespace = 'internal-price-groups';
        const listRoute = {
          ...priceBatchRoute(logicalRouteId, priceGroupNamespace),
          allowedOwnerOperations: [
            ...priceBatchRoute(logicalRouteId, priceGroupNamespace).allowedOwnerOperations,
            {
              entrypointKey: 'pricing.price-group-catalog.api.price-group-definition',
              moduleId: 'pricing.price-group-catalog',
              schemaVersion: '1',
            },
          ],
          sourceEntityKind: 'PRICE_LIST',
        };
        const admitted: (typeof AdmitSymmyJobPayloadSchema.Type)[] = [];
        const associationPages: { readonly issuer: string; readonly offset: number }[] = [];
        const ownerFetchFor =
          (issuerId: string): typeof fetch =>
          async (input, init) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            if (path.endsWith('/reads/symmy-route-context')) {
              const payload = Schema.decodeUnknownSync(SymmyRouteContextRequestSchema)(await request.json());
              expect(payload.code).toBeUndefined();
              return Response.json(
                payload.routeKey === 'priceLists'
                  ? { ...listRoute, issuerId }
                  : { ...priceBatchRoute(logicalRouteId, priceGroupNamespace), issuerId },
              );
            }
            if (path.endsWith('/reads/price-group-source-associations')) {
              const payload = Schema.decodeUnknownSync(PriceGroupSourceAssociationsRequestSchema)(await request.json());
              expect(payload.routeId).toBe(logicalRouteId);
              expect(payload.namespace).toBe(priceGroupNamespace);
              associationPages.push({ issuer: payload.issuer, offset: payload.offset });
              // Only the issuer that created the list holds an association for it.
              const created = payload.issuer === internalRoute.issuerId;
              return Response.json({
                associations: created
                  ? [
                      {
                        priceGroupRef: nativePriceGroupRef,
                        sourceCorrelation: {
                          issuer: issuerId,
                          mappingVersion: internalRoute.sourceMappingVersion,
                          namespace: priceGroupNamespace,
                          recordKey: sourceRecordId,
                          routeId: logicalRouteId,
                        },
                      },
                    ]
                  : [],
                count: created ? 1 : 0,
                limit: payload.limit,
                offset: payload.offset,
              });
            }
            if (path.endsWith('/reads/price-group-definition')) {
              const payload = Schema.decodeUnknownSync(PriceGroupDefinitionRequestSchema)(await request.json());
              return Response.json(nativeGroupDefinition(payload.trustedOperationAt));
            }
            admitted.push(Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema)(await request.json()));
            return Response.json({ jobId, phase: 'admitted' });
          };
        const startIssuer = (issuerId: string) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              start({
                acquireOwnerAssertion: ({ audience }) =>
                  Effect.succeed({
                    apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
                    assertion: Redacted.make('fresh-owned-route-assertion'),
                    compositionRevision: revision,
                  }),
                dispatch: makeSymmyGovernedDispatch(Effect.succeed('roundtrip-correlation')),
                ownerFetch: ownerFetchFor(issuerId),
              }),
            ),
            (fixture) => Effect.promise(fixture.dispose),
          );
        const server = yield* startIssuer(internalRoute.issuerId);
        const get = yield* Effect.promise(() =>
          server.request(`${SYMMY_ROUTES.priceLists.path}?limit=1`, {
            headers: { 'x-api-key': validKey },
            method: 'GET',
          }),
        );
        expect(get.status).toBe(200);
        const publicBody = yield* Schema.decodeUnknownEffect(SymmyPriceListsResponseSchema, {
          onExcessProperty: 'error',
        })(yield* Effect.promise(() => get.json()));
        const [item] = publicBody.priceLists;
        expect(item?.code).toBe(sourceRecordId);
        assert.isOk(item);
        const post = (
          target: SymmyIngressServer,
          priceGroupRef: PublicPriceGroupRef,
          key: string,
          prices = [definePriceRow],
        ) =>
          Effect.promise(() =>
            target.request(SYMMY_ROUTES.priceListPricesBatch.path, {
              body: JSON.stringify({ priceGroupRef, prices }),
              headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-api-key': validKey },
              method: 'POST',
            }),
          );
        const accepted = yield* post(server, item.priceGroupRef, `roundtrip-${sequence}`);
        expect(accepted.status).toBe(202);
        expect(yield* Effect.promise(() => accepted.json())).toEqual({ jobId, status: 'queued' });
        expect(admitted).toHaveLength(1);
        const [payload] = admitted;
        expect(payload).toMatchObject({
          idempotencyKey: `roundtrip-${sequence}`,
          priceBatch: { priceGroupRef: nativePriceGroupRef, prices: [{ ...definePriceRow, effectiveFrom: definedAt }] },
          reviseFacts: [],
          routeKey: 'priceListPricesBatch',
        });
        for (const absent of ['code', 'contractVersion', 'fixtureId', 'plan', 'selector']) {
          expect(payload).not.toHaveProperty(absent);
        }

        // A list the key may not write to and a list that does not exist answer alike, before any admission.
        const otherList = { ...nativePriceGroupRef, resourceId: '50000000-0000-4000-8000-0000000000ff' };
        const unknownList = yield* post(server, otherList, `roundtrip-other-${sequence}`);
        expect(unknownList.status).toBe(403);
        const otherIssuer = yield* startIssuer('other-authorized-issuer');
        const crossIssuer = yield* post(otherIssuer, item.priceGroupRef, `roundtrip-cross-${sequence}`);
        expect(crossIssuer.status).toBe(403);
        expect(yield* Effect.promise(() => crossIssuer.json())).toEqual(
          yield* Effect.promise(() => unknownList.json()),
        );
        expect(admitted).toHaveLength(1);
        expect(associationPages.every(({ offset }) => offset === 0)).toBe(true);
      }
    }),
);

it.effect('refuses a REVISE item with 422 when the route has no price read source configured', () =>
  Effect.gen(function* reviseNeedsPriceSource() {
    const logicalRouteId = '71000000-0000-4000-8000-000000000001';
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith('/reads/symmy-route-context')) {
        return Response.json({
          ...priceBatchRoute(logicalRouteId, 'internal-price-groups'),
          allowedOwnerOperations: [
            ...priceBatchRoute(logicalRouteId, 'internal-price-groups').allowedOwnerOperations,
            { entrypointKey: 'commerce.pricing.api.price-schedule', moduleId: 'commerce.pricing', schemaVersion: '1' },
            {
              entrypointKey: 'commerce.pricing.api.price-group-source-prices',
              moduleId: 'commerce.pricing',
              schemaVersion: '1',
            },
          ],
        });
      }
      if (path.endsWith('/reads/price-group-source-associations')) {
        return Response.json({
          associations: [
            {
              priceGroupRef: nativePriceGroupRef,
              sourceCorrelation: {
                issuer: internalRoute.issuerId,
                mappingVersion: internalRoute.sourceMappingVersion,
                namespace: 'internal-price-groups',
                recordKey: 'CZ wholesale',
                routeId: logicalRouteId,
              },
            },
          ],
          count: 1,
          limit: 100,
          offset: 0,
        });
      }
      return Response.json({ jobId, phase: 'admitted' });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: ({ audience }) =>
            Effect.succeed({
              apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
              assertion: Redacted.make('fresh-owned-route-assertion'),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('revise-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.priceListPricesBatch.path, {
        body: JSON.stringify({ priceGroupRef: nativePriceGroupRef, prices: [revisePriceRow] }),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(422);
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ reason: 'projection_not_configured' });
  }),
);

it.effect('rejects foreign qualified codes and forged target hints before admitting a selected owner effect', () =>
  Effect.gen(function* selectedAliasScopeBoundary() {
    const rawCode = 'CZ wholesale';
    const logicalRouteId = '71000000-0000-4000-8000-000000000001';
    const selectorScope = {
      issuerId: internalRoute.issuerId,
      routeId: logicalRouteId,
      selectorKind: 'CUSTOMER_GROUP' as const,
      sourceNamespace: 'internal-customer-groups',
      tenantId: internalRoute.tenantId,
    };
    let routeReads = 0;
    let writes = 0;
    const ownerFetch: typeof fetch = (input, init) => {
      const path = new URL(new Request(input, init).url).pathname;
      if (path.endsWith('/reads/symmy-route-context')) {
        routeReads += 1;
        return Promise.resolve(
          Response.json({
            ...internalRoute,
            resolvedCode: rawCode,
            selector: {
              kind: 'CUSTOMER_GROUP',
              source: {
                entityKind: 'CUSTOMER_GROUP',
                issuerId: selectorScope.issuerId,
                route: { integrationRouteId: logicalRouteId, tenantId: internalRoute.tenantId },
                sourceNamespace: selectorScope.sourceNamespace,
                sourceRecordId: rawCode,
              },
              target: nativeCustomerGroupRef,
            },
          }),
        );
      }
      writes += 1;
      return Promise.resolve(Response.json({ jobId, phase: 'admitted' }));
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('fresh-selector-assertion'),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('selected-scope-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const submit = (code: string) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.customerGroupCustomersBatch.path.replace('{code}', code), {
          ...membershipJson,
          headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const foreign = encodeSymmySourceSelector(
      { ...selectorScope, issuerId: 'another-issuer' },
      rawCode,
      nativeCustomerGroupRef.resourceId,
    );
    expect((yield* submit(foreign)).status).toBe(403);
    const wrongKind = encodeSymmySourceSelector(
      { ...selectorScope, selectorKind: 'PRICE_GROUP' },
      rawCode,
      nativeCustomerGroupRef.resourceId,
    );
    expect((yield* submit(wrongKind)).status).toBe(403);
    expect(routeReads).toBe(2);
    expect(writes).toBe(0);
    const before = server.authAttempts.length;
    expect(
      (yield* submit(encodeSymmySourceSelector(selectorScope, validKey, nativeCustomerGroupRef.resourceId))).status,
    ).toBe(403);
    expect(server.authAttempts).toHaveLength(before + 1);
    expect(
      (yield* submit(encodeSymmySourceSelector(selectorScope, rawCode, '30000000-0000-4000-8000-00000000000b'))).status,
    ).toBe(403);
    expect(routeReads).toBe(4);
    expect(writes).toBe(0);
  }),
);

it.effect('admits the public customers through the governed route without a plan or a contract version', () =>
  Effect.gen(function* governedCustomerAdmission() {
    const bodies: Schema.Json[] = [];
    const paths: string[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      bodies.push(Schema.decodeUnknownSync(Schema.Json)(await request.json()));
      return Response.json(
        path.endsWith('/reads/symmy-route-context')
          ? { ...internalRoute, allowedOwnerOperations: [internalProductInput.plan.items[0].effects[0].operation] }
          : { jobId, phase: 'admitted' },
      );
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('fresh-scoped-job-assertion'),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-request-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customersBatch.path, {
        ...customersJson(),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId, status: 'queued' });
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      `${releasePath}/symmy-integration/actions/admit-symmy-job`,
    ]);
    expect(bodies).toEqual([
      { replayIdempotencyKey: idempotencyKey, routeKey: 'customersBatch' },
      { customers: publicCustomerRows, idempotencyKey, routeKey: 'customersBatch' },
    ]);
    expect(JSON.stringify(bodies)).not.toContain('INTERNAL_C14');
  }),
);

it.effect('admits every unit of a large request through the governed route with its part of the request', () =>
  Effect.gen(function* governedUnitAdmission() {
    const admitted: Schema.Json[] = [];
    const scopes: Schema.Json[] = [];
    let refuseLast = false;
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
      if (new URL(request.url).pathname.endsWith('/reads/symmy-route-context')) {
        scopes.push(body);
        return Response.json({
          ...internalRoute,
          allowedOwnerOperations: [internalProductInput.plan.items[0].effects[0].operation],
        });
      }
      admitted.push(body);
      // The payload the owner decodes: a unit is a valid admission of its own, and so is the record of a refused one.
      const { refusal, requestPart } = Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema, {
        onExcessProperty: 'error',
      })(body);
      if (refuseLast && refusal === undefined && requestPart?.index === 1) {
        return Response.json(
          {
            _tag: 'AdmitSymmyJobRouteDeniedProblem',
            code: 'symmy_job_route_denied',
            detail: 'This integration job is not authorized for the current route.',
            refusal: 'privacy_use_refused',
            status: 403,
            title: 'Integration route denied',
            type: 'https://ontos.dev/problems/symmy-job-route-denied',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 403 },
        );
      }
      return Response.json({ jobId: unitJobId(requestPart?.index ?? 0), phase: 'admitted' });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('fresh-scoped-job-assertion'),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-request-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const customers = Array.from({ length: 17 }, (_, index) => ({
      customerId: `c-${index}`,
      firstName: 'Jana',
      kind: 'PERSON',
      lastName: 'Nováková',
    }));
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customersBatch.path, {
        ...customersJson({ customers }),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(yield* Effect.promise(() => response.json())).toEqual({ jobId: unitJobId(0), status: 'queued' });
    const rows = customers.map((customer) => ({ ...customer, addresses: [], contacts: [], officialIdentifiers: [] }));
    const units = expectedUnits(2);
    expect(admitted).toHaveLength(2);
    expect(admitted).toEqual(
      expect.arrayContaining(
        [rows.slice(0, 16), rows.slice(16)].map((unit, index) => ({
          customers: unit,
          idempotencyKey: units[index]?.key,
          requestPart: { bodyDigest: expect.stringMatching(/^[0-9a-f]{64}$/u), ...units[index]?.part },
          routeKey: 'customersBatch',
        })),
      ),
    );
    // Each unit asks for the replay state of its own admission, never of the caller's key.
    expect(scopes).toEqual(
      expect.arrayContaining(units.map(({ key }) => ({ replayIdempotencyKey: key, routeKey: 'customersBatch' }))),
    );

    // The owner refuses the second unit: its refusal is recorded with the same rows, key and part.
    refuseLast = true;
    admitted.length = 0;
    const mixed = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customersBatch.path, {
        ...customersJson({ customers }),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(mixed.status).toBe(202);
    expect(admitted).toHaveLength(3);
    expect(admitted.at(-1)).toEqual({
      customers: rows.slice(16),
      idempotencyKey: units[1]?.key,
      refusal: privacyRefused,
      requestPart: { bodyDigest: expect.stringMatching(/^[0-9a-f]{64}$/u), ...units[1]?.part },
      routeKey: 'customersBatch',
    });
  }),
);

it.effect('derives async scope from the governed route and obtains a fresh scoped admission assertion', () =>
  Effect.gen(function* governedBusinessAdmission() {
    const scopes: { readonly audience: string; readonly legalEntityId?: string }[] = [];
    const paths: string[] = [];
    const tokens: string[] = [];
    const bodies: Schema.Json[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      tokens.push(request.headers.get('authorization') ?? '');
      bodies.push(Schema.decodeUnknownSync(Schema.Json)(await request.json()));
      return Response.json(
        path.endsWith('/reads/symmy-route-context')
          ? { ...internalRoute, allowedOwnerOperations: [internalProductInput.plan.items[0].effects[0].operation] }
          : { jobId, phase: 'admitted' },
      );
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: (scope) =>
            Effect.sync(() => {
              scopes.push(scope);
              return {
                apiBaseUrl,
                assertion: Redacted.make('fresh-scoped-job-assertion'),
                compositionRevision: revision,
              };
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-request-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        ...productsJson(),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(202);
    expect(scopes).toEqual([{ audience: 'symmy-integration', legalEntityId: internalRoute.legalEntityId }]);
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      `${releasePath}/symmy-integration/actions/admit-symmy-job`,
    ]);
    expect(tokens).toEqual(['Bearer synthetic-assertion-1', 'Bearer fresh-scoped-job-assertion']);
    expect(bodies).toEqual([
      { replayIdempotencyKey: idempotencyKey, routeKey: 'productsBatch' },
      { idempotencyKey, priceGroupFacts: [], products: publicProductRows, routeKey: 'productsBatch' },
    ]);
  }),
);

const groupOperation = (entrypointKey: string) => ({
  entrypointKey,
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
});
const groupItem = (index: number) =>
  decodeSymmyItemOutcome({
    effects: [
      {
        effectId: `20000000-0000-4000-8000-00000000000${index}`,
        owner: 'commerce.customer-context',
        status: 'accepted_change',
      },
    ],
    itemId: `30000000-0000-4000-8000-00000000000${index}`,
  });
const definitionPath =
  '/module-api/commerce-customer-context/fixture-build/commerce-customer-context-api/reads/customer-group-definition-source';

it.effect('fences the public customer groups on the owner definitions and returns one keyed result per group', () =>
  Effect.gen(function* governedSynchronousItems() {
    const results = [yield* groupItem(1), yield* groupItem(2)];
    const commerceBaseUrl = moduleReleaseApiBaseUrl('commerce-customer-context', 'fixture-build');
    const { legalEntityId: _company, ...companylessRoute } = internalRoute;
    let companyless = false;
    const groupRoute = (definitionRead: boolean) => ({
      ...(companyless ? companylessRoute : internalRoute),
      allowedOwnerOperations: [
        groupOperation('commerce.customer-context.create-customer-group'),
        groupOperation('commerce.customer-context.update-customer-group'),
        ...(definitionRead ? [groupOperation('commerce.customer-context.api.customer-group-definition-source')] : []),
      ],
      sourceEntityKind: 'CUSTOMER_GROUP',
      sourceNamespace: 'internal-groups',
    });
    const at = '2026-01-01T00:00:00.000Z';
    const boundGroup = {
      _tag: 'CURRENT',
      group: {
        businessCode: 'WHOLESALE_BUYERS',
        currentDefinition: {
          changeKind: 'CREATED',
          description: 'Customers the source classifies as wholesale buyers',
          membershipCriteria: 'The source explicitly assigns each wholesale buyer',
          name: 'Wholesale buyers',
          purpose: 'Wholesale buyer classification',
          reason: 'Qualified Symmy source explicitly defines this customer group',
          recordedAt: at,
          revision: 3,
        },
        currentState: 'ACTIVE',
        definitionHistory: [],
        groupRef: nativeCustomerGroupRef,
        lifecycleHistory: [{ activeFrom: at, archivedAt: null, reason: 'Created', recordedAt: at }],
        meaningKey: 'symmy.wholesale-buyers',
        revision: 3,
      },
      source: {
        definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'bound-group', revision: 'r-4' },
        effectId: 'original-effect',
        issuer: internalRoute.issuerId,
        mappingRevision: internalRoute.sourceMappingVersion,
        namespace: 'internal-groups',
        order: 4,
        recordId: 'bound-group',
        revision: 'r-4',
        route: { id: internalRoute.sourceRouteId, revision: internalRoute.sourceRouteRevision },
        sourceCode: 'bound-group',
      },
    };
    let definitionRead = true;
    const paths: string[] = [];
    const bodies: Schema.Json[] = [];
    const audiences: string[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
      bodies.push(body);
      if (path.endsWith('/reads/symmy-route-context')) {
        return Response.json(groupRoute(definitionRead));
      }
      if (path.endsWith('/reads/customer-group-definition-source')) {
        return Response.json({ ...boundGroup, furtherResults: [{ _tag: 'ABSENT' }] });
      }
      return Response.json({ items: results });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: ({ audience }) =>
            Effect.sync(() => {
              audiences.push(audience);
              return {
                apiBaseUrl: audience === 'commerce-customer-context' ? commerceBaseUrl : apiBaseUrl,
                assertion: Redacted.make(`fresh-${audience}-assertion`),
                compositionRevision: revision,
              };
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-sync-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = () =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.customerGroupsBatch.path, {
          body: customerGroupsJson(['bound-group', 'new-group']).body,
          headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const response = yield* post();
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.json())).toEqual({
      items: [
        { ...results[0], code: 'bound-group', outcome: 'accepted' },
        { ...results[1], code: 'new-group', outcome: 'accepted' },
      ],
    });
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      definitionPath,
      `${releasePath}/symmy-integration/actions/admit-symmy-sync`,
    ]);
    const authority = {
      issuer: internalRoute.issuerId,
      mappingRevision: internalRoute.sourceMappingVersion,
      mode: 'CURRENT',
      namespace: 'internal-groups',
      route: { id: internalRoute.sourceRouteId, revision: internalRoute.sourceRouteRevision },
    };
    expect(bodies.slice(1)).toEqual([
      { ...authority, furtherRecordIds: ['new-group'], recordId: 'bound-group' },
      {
        customerGroups: [customerGroupRow('bound-group'), customerGroupRow('new-group')],
        groupFacts: [
          {
            businessCode: 'WHOLESALE_BUYERS',
            code: 'bound-group',
            groupRef: nativeCustomerGroupRef,
            meaningKey: 'symmy.wholesale-buyers',
            revision: 3,
            sourceOrder: 4,
          },
        ],
        idempotencyKey,
        routeKey: 'customerGroupsBatch',
      },
    ]);
    expect(paths.some((path) => path.includes('admit-symmy-job'))).toBe(false);
    // A route that does not enroll the definition read cannot plan a revision fence: 403 and nothing is admitted.
    definitionRead = false;
    paths.length = 0;
    expect((yield* post()).status).toBe(403);
    expect(paths).toEqual([`${releasePath}/reads/symmy-route-context`]);
    // Commerce holds every group under one company: a route enrolled for none never asks for a Commerce assertion,
    // which would carry no route scope.
    definitionRead = true;
    companyless = true;
    paths.length = 0;
    audiences.length = 0;
    expect((yield* post()).status).toBe(403);
    expect(paths).toEqual([`${releasePath}/reads/symmy-route-context`]);
    expect(audiences).not.toContain('commerce-customer-context');
  }),
);

it.effect('admits every unit of a synchronous request through the governed route with its part of the request', () =>
  Effect.gen(function* governedSynchronousUnits() {
    const admitted: Schema.Json[] = [];
    const codes = Array.from({ length: 129 }, (_, index) => `group-${index}`);
    const outcomes = yield* Effect.forEach(
      codes,
      (code) => stockOutcome({ itemKey: code.replace('group-', 'item-') }).pipe(Effect.map((item) => ({ code, item }))),
      { concurrency: 1 },
    );
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
      if (new URL(request.url).pathname.endsWith('/reads/symmy-route-context')) {
        // The receipt of a saved admission: the owner facts of a new one are another test's.
        return Response.json({
          ...internalRoute,
          allowedOwnerOperations: [],
          replayIdempotencyDigest: 'c'.repeat(64),
          sourceEntityKind: 'CUSTOMER_GROUP',
          sourceNamespace: 'internal-groups',
        });
      }
      admitted.push(body);
      const { customerGroups = [] } = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema, {
        onExcessProperty: 'error',
      })(body);
      const unitCodes = new Set(customerGroups.map(({ code }) => code));
      return Response.json({ items: outcomes.flatMap(({ code, item }) => (unitCodes.has(code) ? [item] : [])) });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('fresh-scoped-sync-assertion'),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-sync-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.customerGroupsBatch.path, {
        body: customerGroupsJson(codes).body,
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(200);
    const units = expectedUnits(2);
    expect(admitted).toHaveLength(2);
    expect(admitted).toEqual(
      expect.arrayContaining(
        [codes.slice(0, 128), codes.slice(128)].map((unit, index) => ({
          customerGroups: unit.map(customerGroupRow),
          idempotencyKey: units[index]?.key,
          requestPart: { bodyDigest: expect.stringMatching(/^[0-9a-f]{64}$/u), ...units[index]?.part },
          routeKey: 'customerGroupsBatch',
        })),
      ),
    );
  }),
);

const inventoryRef = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.inventory',
  resourceId,
  resourceType: `commerce.inventory.${kind}`,
  tenantId: regionsMarketRef.tenantId,
});
const inventorySource = {
  customerConfigurationId: 'configuration',
  externalScope: 'erp-stock',
  issuer: { backendId: 'erp-backend', backendKind: 'external_business_system' },
  locations: [
    {
      locationKey: 'warehouse-1',
      stockLocationRef: inventoryRef('stock-location', '55555555-5555-4555-8555-555555555555'),
    },
  ],
  namespace: 'erp-items',
  policyRef: inventoryRef('source-provisioning-policy', '44444444-4444-4444-8444-444444444444'),
  unitRef: stockUnitRef,
};
const rowOwnerRoute = {
  ...internalRoute,
  allowedOwnerOperations: [
    {
      entrypointKey: 'commerce.inventory.api.source-stock-position-resolution',
      moduleId: 'commerce.inventory',
      schemaVersion: '1',
    },
    groupOperation('commerce.customer-context.api.customer-group-definition-source'),
  ],
  inventorySource,
  tenantId: regionsMarketRef.tenantId,
};
const ownerProblem = (tag: string, status: number, fields: Readonly<Record<string, boolean | string>> = {}) =>
  Response.json(
    {
      ...fields,
      _tag: tag,
      detail: 'Refused',
      status,
      title: 'Refused',
      type: 'https://ontos.dev/problems/test-owner',
    },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );
const SyncAnswersSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      effects: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
      itemId: SymmyItemOutcomeSchema.fields.itemId,
      outcome: Schema.String,
    }),
  ),
});
/** What a test changes between two requests: how Inventory answers, and whether the route takes new admissions. */
interface RowOwnersMode {
  inventory: 'answers' | 'away' | 'short';
  retired: boolean;
}
/**
 * The owners of a synchronous request, as they keep it: the integration saves an admission per key with the rows it was
 * sent and the ones it was told are unresolved, replays it for the same rows and refuses others. `held` are the item
 * keys Inventory cannot take and the group codes another route stored, each with the reason Inventory gives.
 */
const rowOwners = Effect.fn('SymmyIngressTest.rowOwners')(function* rowOwnersFixture() {
  const held = new Map<string, string>();
  const mode: RowOwnersMode = { inventory: 'answers', retired: false };
  const saved = new Map<string, { readonly intent: string; readonly unresolved: ReadonlySet<number> }>();
  const admissions: (typeof AdmitSymmySyncPayloadSchema.Type)[] = [];
  let applied = 0;
  const resolutionOf = (itemKey: string) => {
    const reason = held.get(itemKey);
    return reason === undefined
      ? {
          _tag: 'RESOLVED',
          policyRef: inventorySource.policyRef,
          positionRef: inventoryRef('stock-position', '88888888-8888-4888-8888-888888888888'),
          stockItemRef: inventoryRef('stock-item', '77777777-7777-4777-8777-777777777777'),
          stockLocationRef: inventorySource.locations[0]?.stockLocationRef,
          unitRef: stockUnitRef,
        }
      : { _tag: 'UNRESOLVED', reason };
  };
  const resolve = (body: Schema.Json) => {
    if (mode.inventory === 'away') {
      return ownerProblem('SourceStockPositionResolutionUnavailableProblem', 503, { retryable: true });
    }
    const { furtherRows = [], itemKey } = Schema.decodeUnknownSync(SourceStockPositionResolutionRequestSchema)(body);
    return Response.json(
      mode.inventory === 'short'
        ? resolutionOf(itemKey)
        : { ...resolutionOf(itemKey), furtherResolutions: furtherRows.map((row) => resolutionOf(row.itemKey)) },
    );
  };
  const define = (body: Schema.Json) => {
    const { furtherRecordIds = [], recordId } = Schema.decodeUnknownSync(
      CustomerGroupDefinitionSourceRequestSchema.members[0],
    )(body);
    return held.has(recordId)
      ? ownerProblem('CustomerGroupDefinitionSourceForbiddenProblem', 403)
      : Response.json({
          _tag: 'ABSENT',
          furtherResults: furtherRecordIds.map((code) => ({ _tag: held.has(code) ? 'DENIED' : 'ABSENT' })),
        });
  };
  const admit = (body: Schema.Json) => {
    const payload = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema, { onExcessProperty: 'error' })(body);
    admissions.push(payload);
    const rows = payload.stock ?? payload.customerGroups ?? [];
    const intent = JSON.stringify([rows, payload.requestPart ?? null]);
    const known = saved.get(payload.idempotencyKey);
    if (known !== undefined && known.intent !== intent) {
      return ownerProblem('AdmitSymmySyncActionConflictProblem', 409, { code: 'symmy_sync_intent_conflict' });
    }
    const admission = known ?? { intent, unresolved: new Set<number>(payload.unresolvedRows) };
    saved.set(payload.idempotencyKey, admission);
    applied += known === undefined ? rows.length - admission.unresolved.size : 0;
    const [owner, branchKind] =
      payload.stock === undefined
        ? ['commerce.customer-context', 'CustomerHint']
        : ['commerce.inventory', 'StockProvisioningHint'];
    const idOf = (family: string, index: number) =>
      `${family.repeat(8)}-0000-4000-8000-${[...saved.keys()].indexOf(payload.idempotencyKey).toString(16).padStart(4, '0')}${index.toString(16).padStart(8, '0')}`;
    return Response.json({
      items: rows.map((_row, index) => ({
        effects: [
          admission.unresolved.has(index)
            ? { branchId: idOf('4', index), branchKind, owner, reason: 'missing_context', status: 'unsupported' }
            : {
                effectId: idOf('2', index),
                owner,
                ...(known === undefined
                  ? { status: 'accepted_change' }
                  : { originalStatus: 'accepted_change', status: 'duplicate' }),
              },
        ],
        itemId: idOf('3', index),
      })),
    });
  };
  const ownerFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
    if (path.endsWith('/reads/symmy-route-context')) {
      const { replayIdempotencyKey = '', routeKey } = Schema.decodeUnknownSync(SymmyRouteContextRequestSchema)(body);
      const route = {
        ...rowOwnerRoute,
        sourceEntityKind: routeKey === 'customerGroupsBatch' ? 'CUSTOMER_GROUP' : 'STOCK',
      };
      if (saved.has(replayIdempotencyKey)) {
        return Response.json({ ...route, allowedOwnerOperations: [], replayIdempotencyDigest: 'c'.repeat(64) });
      }
      return mode.retired ? ownerProblem('SymmyRouteContextForbiddenProblem', 403) : Response.json(route);
    }
    if (path.endsWith('/reads/source-stock-position-resolution')) {
      return resolve(body);
    }
    return path.endsWith('/reads/customer-group-definition-source') ? define(body) : admit(body);
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      start({
        acquireOwnerAssertion: ({ audience }) =>
          Effect.succeed({
            apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
            assertion: Redacted.make(`fresh-${audience}-assertion`),
            compositionRevision: revision,
          }),
        dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-sync-correlation')),
        ownerFetch,
      }),
    ),
    (fixture) => Effect.promise(fixture.dispose),
  );
  const post = (path: string, payload: Schema.Json) =>
    Effect.promise(() =>
      server.request(path, {
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
  /** The items of a request that is answered, by their row. */
  const answer = (path: string, payload: Schema.Json) =>
    post(path, payload).pipe(
      Effect.tap(({ status }) => Effect.sync(() => expect(status).toBe(200))),
      Effect.flatMap((response) => Effect.promise(() => response.json())),
      Effect.flatMap(Schema.decodeUnknownEffect(SyncAnswersSchema)),
      Effect.map(({ items }) => items),
    );
  return { admissions, answer, applied: () => applied, held, mode, post };
});
const stockPath = SYMMY_ROUTES.inventoryStockBatch.path;
const stockRows = (count: number) => Array.from({ length: count }, (_, index) => stockRow(`item-${index}`));
const refusedRow = (reason: string, status: string) => ({
  effects: [{ owner: 'integration.symmy', reason, status }],
  outcome: 'not_accepted',
});
const withoutIndex = <Item>(items: readonly Item[], left: number) => items.filter((_item, index) => index !== left);

it.effect('applies 499 of 500 stock rows, names the unprovisioned one, and applies it once its product exists', () =>
  Effect.gen(function* oneUnprovisionedRow() {
    const { admissions, answer, applied, held, post } = yield* rowOwners();
    held.set('item-300', 'ITEM_NOT_PROVISIONED');
    const request = { stock: stockRows(500) };
    const first = yield* answer(stockPath, request);
    expect(first).toHaveLength(500);
    expect(first[300]).toMatchObject(refusedRow('ITEM_NOT_PROVISIONED', 'unresolved'));
    expect(withoutIndex(first, 300).every(({ outcome }) => outcome === 'accepted')).toBe(true);
    expect(applied()).toBe(499);
    // The unit keeps all its rows as the caller's intent and names the one it holds without an effect.
    expect(admissions.map(({ stock = [], unresolvedRows }) => [stock.length, unresolvedRows])).toEqual(
      expect.arrayContaining([
        [128, undefined],
        [128, [44]],
        [116, undefined],
      ]),
    );

    // Nothing changed: the row is refused again under the same item id, and no admission is added.
    admissions.length = 0;
    const waiting = yield* answer(stockPath, request);
    expect(waiting[300]).toEqual(first[300]);
    expect(admissions).toHaveLength(4);
    expect(applied()).toBe(499);

    held.clear();
    admissions.length = 0;
    const retried = yield* answer(stockPath, request);
    expect(retried[300]).toMatchObject({ effects: [{ status: 'accepted_change' }], outcome: 'accepted' });
    expect(withoutIndex(retried, 300).every(({ effects }) => effects[0]?.['status'] === 'duplicate')).toBe(true);
    expect(withoutIndex(retried, 300).map(({ itemId }) => itemId)).toEqual(
      withoutIndex(first, 300).map(({ itemId }) => itemId),
    );
    expect(applied()).toBe(500);
    // Four units replay without owner facts, and the row left is admitted alone under a key of its own.
    expect(admissions).toHaveLength(5);
    const added = admissions.filter(({ stockFacts }) => stockFacts !== undefined);
    expect(added.map(({ requestPart, stock = [] }) => [requestPart, stock.map(({ itemKey }) => itemKey)])).toEqual([
      [undefined, ['item-300']],
    ]);
    expect(added[0]?.idempotencyKey).toMatch(/^u0-1-[0-9a-f]{64}$/u);

    // Every later repeat is a replay of all of it.
    const replayed = yield* answer(stockPath, request);
    expect(replayed.every(({ effects }) => effects[0]?.['status'] === 'duplicate')).toBe(true);
    expect(replayed.map(({ itemId }) => itemId)).toEqual(retried.map(({ itemId }) => itemId));
    expect(applied()).toBe(500);

    // The key stays the one body's.
    const changed = { stock: [...stockRows(499), { ...stockRow('item-499'), revision: 'r2' }] };
    expect((yield* post(stockPath, changed)).status).toBe(409);
    expect(applied()).toBe(500);
  }),
);

it.effect('applies the rows of a small stock request as their products appear, one repeat after another', () =>
  Effect.gen(function* rowsAppear() {
    const { answer, applied, held } = yield* rowOwners();
    const request = { stock: stockRows(4) };
    for (const itemKey of ['item-0', 'item-2', 'item-3']) {
      held.set(itemKey, 'ITEM_NOT_PROVISIONED');
    }
    const outcomes = answer(stockPath, request).pipe(
      Effect.map((items) => items.map(({ effects }) => effects[0]?.['status'])),
    );
    expect(yield* outcomes).toEqual(['unresolved', 'accepted_change', 'unresolved', 'unresolved']);
    held.delete('item-2');
    expect(yield* outcomes).toEqual(['unresolved', 'duplicate', 'accepted_change', 'unresolved']);
    held.set('item-0', 'STOCK_ITEM_RETIRED');
    held.delete('item-3');
    expect(yield* outcomes).toEqual(['denied', 'duplicate', 'duplicate', 'accepted_change']);
    held.clear();
    expect(yield* outcomes).toEqual(['accepted_change', 'duplicate', 'duplicate', 'duplicate']);
    expect(yield* outcomes).toEqual(['duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(applied()).toBe(4);
  }),
);

it.effect('makes no admission for a unit of only unprovisioned stock rows', () =>
  Effect.gen(function* onlyUnprovisioned() {
    const { admissions, answer, applied, held } = yield* rowOwners();
    const stock = stockRows(130);
    for (const { itemKey } of stock.slice(0, 128)) {
      held.set(itemKey, 'ITEM_NOT_PROVISIONED');
    }
    const first = yield* answer(stockPath, { stock });
    expect(first.map(({ outcome }) => outcome)).toEqual(
      stock.map((_row, index) => (index < 128 ? 'not_accepted' : 'accepted')),
    );
    expect(admissions.map((admission) => admission.stock?.length)).toEqual([2]);
    // Only the unprovisioned rows: the request is answered row by row and nothing is saved under its key.
    const small = yield* rowOwners();
    small.held.set('item-0', 'ITEM_NOT_PROVISIONED');
    small.held.set('item-1', 'POSITION_NOT_FOUND');
    const refused = yield* small.answer(stockPath, { stock: stockRows(2) });
    expect(refused).toMatchObject([
      refusedRow('ITEM_NOT_PROVISIONED', 'unresolved'),
      refusedRow('POSITION_NOT_FOUND', 'unresolved'),
    ]);
    expect(yield* small.answer(stockPath, { stock: stockRows(2) })).toEqual(refused);
    expect(small.admissions).toEqual([]);

    held.clear();
    const retried = yield* answer(stockPath, { stock });
    expect(retried.every(({ outcome }) => outcome === 'accepted')).toBe(true);
    expect(applied()).toBe(130);
  }),
);

it.effect('fails the whole stock request when Inventory is away, answers short or has no policy for the source', () =>
  Effect.gen(function* requestProblems() {
    const { admissions, held, mode, post } = yield* rowOwners();
    const failure = post(stockPath, { stock: stockRows(130) }).pipe(
      Effect.flatMap((response) =>
        Effect.promise(() => response.json()).pipe(Effect.map((body) => ({ body, status: response.status }))),
      ),
    );
    mode.inventory = 'away';
    expect(yield* failure).toMatchObject({ body: { reason: 'OWNER_UNAVAILABLE', retryable: true }, status: 503 });
    mode.inventory = 'short';
    expect(yield* failure).toMatchObject({ body: { reason: 'OWNER_RESOLUTION_MISMATCH' }, status: 503 });
    mode.inventory = 'answers';
    held.set('item-0', 'POLICY_NOT_FOUND');
    expect(yield* failure).toMatchObject({ body: { reason: 'POLICY_NOT_FOUND' }, status: 503 });
    expect(admissions.every(({ stock = [] }) => stock.length === 2)).toBe(true);
  }),
);

it.effect('keeps the answer of the applied rows when the rows left are refused for good', () =>
  Effect.gen(function* restRefused() {
    const { answer, held, mode } = yield* rowOwners();
    held.set('item-1', 'ITEM_NOT_PROVISIONED');
    yield* answer(stockPath, { stock: stockRows(3) });
    // The route is retired: its saved admission still answers, and nothing new is admitted on it.
    mode.retired = true;
    expect((yield* answer(stockPath, { stock: stockRows(3) })).map(({ effects }) => effects)).toMatchObject([
      [{ status: 'duplicate' }],
      [{ reason: 'principal_not_allowed', status: 'denied' }],
      [{ status: 'duplicate' }],
    ]);
  }),
);

it.effect('refuses only the customer groups another route stored, wherever they stand in the request', () =>
  Effect.gen(function* foreignGroups() {
    const { path } = SYMMY_ROUTES.customerGroupsBatch;
    for (const foreign of [0, 1]) {
      const { admissions, answer, applied, held, post } = yield* rowOwners();
      const customerGroups = Array.from({ length: 128 }, (_, index) => customerGroupRow(`group-${index}`));
      held.set(`group-${foreign}`, 'DENIED');
      const first = yield* answer(path, { customerGroups });
      expect(first[foreign]).toMatchObject(refusedRow('GROUP_OF_ANOTHER_ROUTE', 'denied'));
      expect(withoutIndex(first, foreign).every(({ outcome }) => outcome === 'accepted')).toBe(true);
      expect(admissions.map(({ unresolvedRows }) => unresolvedRows)).toEqual([[foreign]]);
      expect((yield* answer(path, { customerGroups }))[foreign]).toEqual(first[foreign]);
      expect(applied()).toBe(127);
      held.clear();
      expect((yield* answer(path, { customerGroups }))[foreign]).toMatchObject({ outcome: 'accepted' });
      expect(applied()).toBe(128);
      expect((yield* post(path, { customerGroups: customerGroups.slice(1) })).status).toBe(409);
    }
  }),
);

it.effect('answers a saved group key from its admission on a still-configured route whose definition read fails', () =>
  Effect.gen(function* savedGroupAdmissionReplay() {
    const saved = [yield* groupItem(1)];
    // The route stays configured with the definition read, but the owner resolves a key it saved an admission for
    // only as the receipt of that admission: it enrolls no read at all. A new key gets the configured route.
    const configuredRoute = {
      ...internalRoute,
      allowedOwnerOperations: [
        groupOperation('commerce.customer-context.create-customer-group'),
        groupOperation('commerce.customer-context.api.customer-group-definition-source'),
      ],
      sourceEntityKind: 'CUSTOMER_GROUP',
      sourceNamespace: 'internal-groups',
    };
    const retainedRoute = { ...configuredRoute, allowedOwnerOperations: [], replayIdempotencyDigest: 'c'.repeat(64) };
    let sameBody = true;
    const paths: string[] = [];
    const bodies: Schema.Json[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      paths.push(path);
      const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
      bodies.push(body);
      if (path.endsWith('/reads/symmy-route-context')) {
        if (JSON.stringify(body).includes('"replayIdempotencyKey":"purged-group-key"')) {
          return Response.json(
            {
              _tag: 'SymmyRouteContextForbiddenProblem',
              detail: 'This integration route is not available to the current principal.',
              status: 403,
              title: 'Forbidden',
              type: 'https://ontos.dev/problems/test-route-context',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 403 },
          );
        }
        return Response.json(
          JSON.stringify(body).includes(`"replayIdempotencyKey":"${idempotencyKey}"`) ? retainedRoute : configuredRoute,
        );
      }
      if (path.endsWith('/reads/customer-group-definition-source')) {
        return Response.json(
          {
            _tag: 'CustomerGroupDefinitionSourceUnavailableProblem',
            detail: 'The definitions are unavailable',
            retryable: true,
            status: 503,
            title: 'Unavailable',
            type: 'https://ontos.dev/problems/test-owner-read',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 503 },
        );
      }
      return sameBody
        ? Response.json({ items: saved })
        : Response.json(
            {
              _tag: 'AdmitSymmySyncActionConflictProblem',
              code: 'symmy_sync_intent_conflict',
              detail: 'The Action conflicts with current state.',
              status: 409,
              title: 'Action conflict',
              type: 'https://ontos.dev/problems/action-conflict',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 409 },
          );
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: ({ audience }) =>
            Effect.succeed({
              apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
              assertion: Redacted.make(`fresh-${audience}-assertion`),
              compositionRevision: revision,
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-sync-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = (codes: readonly string[], key = idempotencyKey) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.customerGroupsBatch.path, {
          body: customerGroupsJson(codes).body,
          headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const replay = yield* post(['bound-group']);
    expect(replay.status).toBe(200);
    expect(yield* Effect.promise(() => replay.json())).toEqual({
      items: [{ ...saved[0], code: 'bound-group', outcome: 'accepted' }],
    });
    // The groups go alone: no definition facts are read or sent, so the failing read never decides a replay.
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      `${releasePath}/symmy-integration/actions/admit-symmy-sync`,
    ]);
    expect(bodies).toEqual([
      { replayIdempotencyKey: idempotencyKey, routeKey: 'customerGroupsBatch' },
      { customerGroups: [customerGroupRow('bound-group')], idempotencyKey, routeKey: 'customerGroupsBatch' },
    ]);
    // The same key with a different body is still the owner's idempotency conflict.
    sameBody = false;
    paths.length = 0;
    const conflict = yield* post(['other-group']);
    expect(conflict.status).toBe(409);
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      `${releasePath}/symmy-integration/actions/admit-symmy-sync`,
    ]);
    expect(paths).not.toContain(definitionPath);
    // A new key is a new admission: it is fenced on the definition read, so the failing read answers 503.
    paths.length = 0;
    const fresh = yield* post(['bound-group'], 'fresh-group-key');
    expect(fresh.status).toBe(503);
    expect(paths).toEqual([`${releasePath}/reads/symmy-route-context`, definitionPath]);
    // The owner's route lookup refuses a key whose saved admission retention purged: 403 before any definition read.
    paths.length = 0;
    const purged = yield* post(['bound-group'], 'purged-group-key');
    expect(purged.status).toBe(403);
    expect(paths).toEqual([`${releasePath}/reads/symmy-route-context`]);
  }),
);

it.effect('looks up a native parent by variant SKU and requires a versioned, keyed edit over HTTP', () =>
  Effect.gen(function* nativeProductExchange() {
    const path = '/api/symmy/v1/catalog/products';
    const headers = { 'x-api-key': validKey };
    const updatedAt = '2026-12-01T10:00:00.000Z';
    const product = {
      active: true,
      archived: false,
      category: 'Parts',
      currentPriceMinor: 411,
      id: 'native',
      lowStockThreshold: 0,
      name: 'Group',
      sku: 'group',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      updatedAt,
      variants: [{ attributes: '', id: 'v1', name: 'M6', sku: '10905404080030' }],
    };
    const route = yield* Schema.decodeUnknownEffect(SymmyRouteContextResponseSchema)({
      ...internalRoute,
      allowedOwnerOperations: [
        { entrypointKey: 'demo.merchandise.import-source-catalog', moduleId: 'demo.merchandise', schemaVersion: '1' },
      ],
    });
    const requests: unknown[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(await request.json());
      return request.url.endsWith('/reads/demo-catalog-revision')
        ? Response.json({
            legalEntityId: route.legalEntityId,
            products: [product],
            revision: 3,
            tenantId: route.tenantId,
          })
        : Response.json({
            entityIds: [product.id],
            revision: 4,
            rows: [{ entityId: product.id, revision: 4, updatedAt: '2026-12-02T10:00:00.000Z' }],
          });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: ({ audience }) =>
            Effect.succeed({
              apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
              assertion: Redacted.make('native-owner'),
              compositionRevision: revision,
            }),
          acquireRouteAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('native-route'),
              compositionRevision: revision,
              route,
            }),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) => Effect.promise(() => server.request(`${path}?${query}`, { headers, method: 'GET' }));
    expect((yield* get('sku=bad&productId=native')).status).toBe(400);
    const lookup = yield* get('sku=10905404080030');
    expect(lookup.status).toBe(200);
    expect(yield* Effect.promise(() => lookup.json())).toMatchObject({ products: [product], revision: 3 });
    const patch = { name: 'Šrouby', variants: [{ id: 'v1', name: 'Šroub M6' }] };
    const post = (key: Record<string, string>) =>
      Effect.promise(() =>
        server.request(`${path}/update-batch`, {
          body: JSON.stringify({
            expectedRevision: 3,
            products: [{ expectedUpdatedAt: updatedAt, patch, productId: product.id }],
          }),
          headers: { ...headers, ...key, 'content-type': 'application/json' },
          method: 'POST',
        }),
      );
    expect((yield* post({})).status).toBe(428);
    const saved = yield* post({ 'idempotency-key': idempotencyKey });
    expect(saved.status).toBe(200);
    expect(yield* Effect.promise(() => saved.json())).toMatchObject({
      items: [{ entityId: product.id, outcome: 'APPLIED', updatedAt: '2026-12-02T10:00:00.000Z' }],
    });
    expect(requests).toMatchObject([
      { lookup: { sku: '10905404080030' } },
      {
        command: {
          _tag: 'ImportNativeRows',
          rows: [{ _tag: 'UpdateNativeProduct', expectedUpdatedAt: updatedAt, id: product.id, patch }],
        },
        expectedRevision: 3,
      },
    ]);
  }),
);

it.effect('uses the authorized source Product read through the normal owner release with tenant-only scope', () =>
  Effect.gen(function* governedSourceProductRead() {
    const scopes: { readonly audience: string; readonly legalEntityId?: string }[] = [];
    const paths: string[] = [];
    const ownerFetch: typeof fetch = async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname;
      paths.push(path);
      return Response.json(path.endsWith('/reads/symmy-route-context') ? internalRoute : { count: 0, items: [] });
    };
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: (scope) =>
            Effect.sync(() => {
              scopes.push(scope);
              return {
                apiBaseUrl: moduleReleaseApiBaseUrl('catalog', 'fixture-build'),
                assertion: Redacted.make('fresh-catalog-read-assertion'),
                compositionRevision: revision,
              };
            }),
          dispatch: makeSymmyGovernedDispatch(Effect.succeed('internal-read-correlation')),
          ownerFetch,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(`${SYMMY_ROUTES.adminProducts.path}?limit=2`, {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.json())).toEqual({ count: 0, limit: 2, offset: 0, products: [] });
    expect(scopes).toEqual([{ audience: 'catalog' }]);
    expect(paths).toEqual([
      `${releasePath}/reads/symmy-route-context`,
      '/module-api/catalog/fixture-build/catalog-api/reads/catalog-source-product-page',
    ]);
  }),
);

it.effect('only accepts an operator fixture ID on the policy fixture routes', () =>
  Effect.gen(function* fixtureRouteContracts() {
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.die('A fixture route cannot apply synchronous effects'),
            poll: () => Effect.die('A fixture route cannot poll jobs'),
            read: () => Effect.die('A fixture route cannot read owner data'),
            submit: () => Effect.succeed(admittedJobId),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const headers = { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey };
    for (const { path } of Object.values(SYMMY_FIXTURE_ROUTES)) {
      const admitted = yield* Effect.promise(() => server.request(path, { ...fixtureJson, headers, method: 'POST' }));
      expect(admitted.status).toBe(202);
      const extra = yield* Effect.promise(() =>
        server.request(path, {
          body: JSON.stringify({ fixtureId, plan: {} }),
          headers,
          method: 'POST',
        }),
      );
      expect(extra.status).toBe(400);
    }
  }),
);

it.effect('uses each approved route’s declared success status for internal fixtures', () =>
  Effect.gen(function* routesAllApprovedPaths() {
    const forwarded: SymmyIngressRequest[] = [];
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const accepted = {
      effectId: '20000000-0000-4000-8000-000000000001',
      owner: 'test.catalog',
      status: 'accepted_change',
    };
    const notActivated = { owner: 'test.tax', reason: 'owner_not_activated', status: 'unsupported' };
    const indeterminate = {
      effectId: '20000000-0000-4000-8000-000000000002',
      owner: 'test.pricing',
      status: 'indeterminate',
    };
    const mixed = yield* decodeSymmyItemOutcome({
      effects: [
        accepted,
        notActivated,
        indeterminate,
        { owner: 'commerce.tax', reasonCode: 'vat_source_not_authoritative', status: 'denied' },
      ],
      itemId: '30000000-0000-4000-8000-000000000001',
    });
    const unavailable = yield* decodeSymmyItemOutcome({
      effects: [{ owner: 'test.inventory', status: 'unavailable' }],
      itemId: '30000000-0000-4000-8000-000000000002',
    });
    const items = [
      {
        ...mixed,
        effects: [{ ...mixed.effects[0], ownerPrivateDetail: 'private fixture data' }, ...mixed.effects.slice(1)],
        ownerPrivateDetail: 'private fixture data',
      },
      unavailable,
    ] as const;
    const expectedItems = [
      { ...mixed, outcome: 'partial' },
      { ...unavailable, outcome: 'not_accepted' },
    ];
    const references = ['40000000-0000-4000-8000-000000000001'];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.succeed(items),
            poll: ({ request }) =>
              request.id === admittedJobId
                ? Effect.succeed({ items, phase: 'completed' })
                : Effect.fail(symmyFixtureJobNotFoundProblem),
            read: ({ request }) => Effect.succeed(readFixture(request.route, references)),
            submit: () => Effect.succeed(admittedJobId),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    for (const definition of Object.values(SYMMY_ROUTES)) {
      const path = definition.path.replace('{code}', groupCode).replace('{id}', jobId);
      const isStock = path === SYMMY_ROUTES.inventoryStockBatch.path;
      const isGroups = path === SYMMY_ROUTES.customerGroupsBatch.path;
      const postBody = routeBody(path);
      const init =
        definition.method === 'POST'
          ? {
              ...postBody,
              headers:
                definition.mode === 'durable_job' || isStock || isGroups
                  ? { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey }
                  : { ...fixtureJson.headers, 'x-api-key': validKey },
              method: definition.method,
            }
          : { headers: { 'x-api-key': validKey }, method: definition.method };
      const response = yield* Effect.promise(() => server.request(path, init));
      expect(response.status).toBe(definition.successStatus);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = yield* Effect.promise(() => response.json());
      const expectedBodies = {
        business_read: publicReadBody(path, references),
        durable_job: { jobId, status: 'queued' },
        item_results: {
          items: isStock
            ? expectedItems.map((item, index) => ({
                ...item,
                itemKey: `item-${index + 1}`,
                locationKey: 'warehouse-1',
              }))
            : expectedItems.map((item, index) => ({ ...item, code: `group-${index + 1}` })),
        },
        job_read: { items: expectedItems, jobId, status: 'indeterminate' },
      };
      expect(body).toEqual(expectedBodies[definition.mode]);
    }
    expect(server.authAttempts).toHaveLength(13);
    expect(server.assertions()).toBe(13);
    expect(forwarded).toEqual([
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminCustomerExport' },
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminCustomers' },
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminProducts' },
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminRegions' },
      { code: groupCode, groupCustomers: membershipCustomers, idempotencyKey, route: 'customerGroupCustomersBatch' },
      {
        customerGroups: [customerGroupRow('group-1'), customerGroupRow('group-2')],
        idempotencyKey,
        route: 'customerGroupsBatch',
      },
      { customers: publicCustomerRows, idempotencyKey, route: 'customersBatch' },
      {
        idempotencyKey,
        route: 'inventoryStockBatch',
        stock: [stockRow('item-1', '2026-01-01T10:00:00.000Z'), stockRow('item-2', '2026-01-01T10:00:00.000Z')],
      },
      { id: jobId, route: 'job' },
      {
        idempotencyKey,
        priceBatch: {
          priceGroupRef: priceGroupRefOfBatch,
          prices: [{ ...definePriceRow, effectiveFrom: definedAt }, revisePriceRow],
        },
        route: 'priceListPricesBatch',
      },
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'priceLists' },
      { idempotencyKey, priceLists: [canonicalPriceList], route: 'priceListsBatchUpsert' },
      { idempotencyKey, products: publicProductRows, route: 'productsBatch' },
    ]);
  }),
);

it.effect('serves the public stock batch route with one keyed result per row and no internal contract', () =>
  Effect.gen(function* servesPublicStock() {
    const forwarded: SymmyIngressRequest[] = [];
    const accepted = yield* decodeSymmyItemOutcome({
      effects: [
        { effectId: '20000000-0000-4000-8000-000000000001', owner: 'commerce.inventory', status: 'accepted_change' },
      ],
      itemId: '30000000-0000-4000-8000-000000000001',
    });
    const stale = yield* decodeSymmyItemOutcome({
      effects: [{ effectId: '20000000-0000-4000-8000-000000000002', owner: 'commerce.inventory', status: 'stale' }],
      itemId: '30000000-0000-4000-8000-000000000002',
    });
    let results: readonly [typeof accepted, ...(typeof accepted)[]] = [accepted, stale];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.succeed(results),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = (init: { readonly body: string }, headers: Record<string, string>) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.inventoryStockBatch.path, {
          ...init,
          headers: { 'content-type': 'application/json', ...headers },
          method: 'POST',
        }),
      );
    const authorized = { 'idempotency-key': idempotencyKey, 'x-api-key': validKey };
    const rows = [stockRow('item-2'), { ...stockRow('item-1'), locationKey: 'warehouse-9' }];
    const response = yield* post(stockBatchJson(rows), authorized);
    expect(response.status).toBe(200);
    const body = yield* Effect.promise(() => response.json());
    expect(body).toEqual({
      items: [
        { ...accepted, itemKey: 'item-2', locationKey: 'warehouse-1', outcome: 'accepted' },
        { ...stale, itemKey: 'item-1', locationKey: 'warehouse-9', outcome: 'not_accepted' },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('contractVersion');
    expect(forwarded).toEqual([
      {
        idempotencyKey,
        route: 'inventoryStockBatch',
        stock: [
          stockRow('item-2', '2026-01-01T10:00:00.000Z'),
          { ...stockRow('item-1', '2026-01-01T10:00:00.000Z'), locationKey: 'warehouse-9' },
        ],
      },
    ]);
    expect(forwarded[0]).not.toHaveProperty('contractVersion');
    expect(forwarded[0]).not.toHaveProperty('plan');
    // A replayed answer carries no extra or missing result: the pairing is by position, so a count mismatch is a defect.
    results = [accepted];
    expect((yield* post(stockBatchJson(rows), authorized)).status).toBe(500);
  }),
);

it.effect('answers the public stock batch route with 428 without a key and 400 for every body rule broken', () =>
  Effect.gen(function* rejectsStock() {
    let calls = 0;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: () => {
            calls += 1;
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = (body: string, headers: Record<string, string>, query = '') =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.inventoryStockBatch.path}${query}`, {
          body,
          headers: { 'content-type': 'application/json', ...headers },
          method: 'POST',
        }),
      );
    const authorized = { 'idempotency-key': idempotencyKey, 'x-api-key': validKey };
    const valid = stockBatchJson([stockRow('item-1')]).body;
    const withoutKey = yield* post(valid, { 'x-api-key': validKey });
    expect(withoutKey.status).toBe(428);
    expect(withoutKey.headers.get('content-type')).toContain('application/problem+json');
    expect(calls).toBe(0);
    expect((yield* post(valid, { 'idempotency-key': idempotencyKey })).status).toBe(401);
    const [row] = [stockRow('item-1')];
    const { quantity: _quantity, ...withoutQuantity } = row;
    const bodies = [
      ['a quantity unit that is not an object', { stock: [{ ...row, quantity: { amount: '1', unitRef: 'u' } }] }],
      ['a row without quantity', { stock: [withoutQuantity] }],
      ['a row with a null field', { stock: [{ ...row, revision: null }] }],
      ['a contractVersion property', { contractVersion: 'INTERNAL_C14', stock: [row] }],
      ['a fixture identity', { fixtureId: 'internal-c14-fixture' }],
      ['a non-canonical amount', { stock: [{ ...row, quantity: { amount: '12.50', unitRef: stockUnitRef } }] }],
      ['a numeric amount', { stock: [{ ...row, quantity: { amount: 12, unitRef: stockUnitRef } }] }],
      ['a reservedQuantity property', { stock: [{ ...row, reservedQuantity: '1' }] }],
      ['an internal plan', { contractVersion: 'INTERNAL_C14', plan: { items: [] } }],
      ['an unknown property', { stock: [row], unknown: true }],
      ['an unknown row property', { stock: [{ ...row, sku: 'a' }] }],
      ['an empty stock list', { stock: [] }],
      ['no stock list', {}],
    ] as const;
    for (const [name, body] of bodies) {
      expect((yield* post(JSON.stringify(body), authorized)).status, name).toBe(400);
    }
    expect((yield* post(valid, authorized, '?contractVersion=INTERNAL_C14')).status).toBe(400);
    expect((yield* post(valid, authorized, '?limit=1')).status).toBe(400);
    expect((yield* post(valid, { ...authorized, 'idempotency-key': 'not a key' })).status).toBe(400);
    const reflected = yield* post(JSON.stringify({ stock: [{ ...row, itemKey: validKey }] }), authorized);
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
    expect(calls).toBe(0);
  }),
);

it.effect('serves the public price lists batch route with 202 queued and no internal contract', () =>
  Effect.gen(function* servesPublicPriceListsBatch() {
    const forwarded: SymmyIngressRequest[] = [];
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.succeed(admittedJobId),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = (body: string, headers: Record<string, string>, query = '') =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.priceListsBatchUpsert.path}${query}`, {
          body,
          headers: { 'content-type': 'application/json', ...headers },
          method: 'POST',
        }),
      );
    const authorized = { 'idempotency-key': idempotencyKey, 'x-api-key': validKey };
    const valid = priceListsBatchJson([priceListRow]).body;
    const accepted = yield* post(valid, authorized);
    expect(accepted.status).toBe(202);
    const body = yield* Effect.promise(() => accepted.json());
    expect(body).toEqual({ jobId, status: 'queued' });
    expect(JSON.stringify(body)).not.toContain('contractVersion');
    expect(forwarded).toEqual([{ idempotencyKey, priceLists: [canonicalPriceList], route: 'priceListsBatchUpsert' }]);
    expect(JSON.stringify(forwarded)).not.toContain('contractVersion');
    const { prices: _prices, ...withoutPriceRows } = priceListRow;
    const withoutPrices = yield* post(JSON.stringify({ priceLists: [withoutPriceRows] }), authorized);
    expect(withoutPrices.status).toBe(202);

    const before = forwarded.length;
    expect((yield* post(valid, { 'x-api-key': validKey })).status).toBe(400);
    expect((yield* post(valid, { 'idempotency-key': idempotencyKey })).status).toBe(401);
    expect((yield* post(valid, { ...authorized, 'idempotency-key': 'not a key' })).status).toBe(400);
    expect((yield* post(valid, authorized, '?limit=1')).status).toBe(400);
    const { code: _code, ...withoutCode } = priceListRow;
    const { commercialScope: _scope, ...withoutScope } = priceRow;
    const { unitBasis: _basis, ...withoutBasis } = priceRow;
    const rejected = [
      ['an internal plan', { contractVersion: 'INTERNAL_C14', plan: { items: [] } }],
      ['a fixture identity', { fixtureId: 'internal-c14-fixture' }],
      ['a contractVersion property', { contractVersion: 'INTERNAL_C14', priceLists: [priceListRow] }],
      ['no price lists', {}],
      ['an empty price list array', { priceLists: [] }],
      ['a list without a code', { priceLists: [withoutCode] }],
      ['a lower-case business code', { priceLists: [{ ...priceListRow, businessCode: 'cz_wholesale' }] }],
      ['an effectiveTo', { priceLists: [{ ...priceListRow, effectiveTo: '2027-01-01T00:00:00Z' }] }],
      ['an endsAt', { priceLists: [{ ...priceListRow, endsAt: '2027-01-01T00:00:00Z' }] }],
      ['a type', { priceLists: [{ ...priceListRow, type: 'standard' }] }],
      ['a status', { priceLists: [{ ...priceListRow, status: 'active' }] }],
      ['a customerGroupCode', { priceLists: [{ ...priceListRow, customerGroupCode: 'g' }] }],
      ['a metadata property', { priceLists: [{ ...priceListRow, metadata: {} }] }],
      ['a negative amount', { priceLists: [{ ...priceListRow, prices: [{ ...priceRow, amount: '-1' }] }] }],
      ['a price without a scope', { priceLists: [{ ...priceListRow, prices: [withoutScope] }] }],
      ['a price without a unit basis', { priceLists: [{ ...priceListRow, prices: [withoutBasis] }] }],
      [
        'a scope without a market',
        { priceLists: [{ ...priceListRow, prices: [{ ...priceRow, commercialScope: { channelId: 'B2B' } }] }] },
      ],
      ['an unknown property', { priceLists: [priceListRow], unknown: true }],
    ] as const;
    for (const [name, rejectedBody] of rejected) {
      expect((yield* post(JSON.stringify(rejectedBody), authorized)).status, name).toBe(400);
    }
    const reflected = yield* post(JSON.stringify({ priceLists: [{ ...priceListRow, name: validKey }] }), authorized);
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
    expect(forwarded).toHaveLength(before);
  }),
);

it.effect('serves the public price batch route at its own path with 202 queued and no internal contract', () =>
  Effect.gen(function* servesPublicPriceBatch() {
    const forwarded: SymmyIngressRequest[] = [];
    const admittedJobId = yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(jobId);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.succeed(admittedJobId),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const post = (
      body: string,
      headers: Record<string, string>,
      query = '',
      path: string = SYMMY_ROUTES.priceListPricesBatch.path,
    ) =>
      Effect.promise(() =>
        server.request(`${path}${query}`, {
          body,
          headers: { 'content-type': 'application/json', ...headers },
          method: 'POST',
        }),
      );
    const authorized = { 'idempotency-key': idempotencyKey, 'x-api-key': validKey };
    const batch = (prices: readonly Schema.Json[], extra: Readonly<Record<string, Schema.Json>> = {}) =>
      JSON.stringify({ priceGroupRef: priceGroupRefOfBatch, prices, ...extra });
    const accepted = yield* post(batch([definePriceRow, revisePriceRow]), authorized);
    expect(accepted.status).toBe(202);
    const body = yield* Effect.promise(() => accepted.json());
    expect(body).toEqual({ jobId, status: 'queued' });
    for (const hidden of ['contractVersion', 'selector']) {
      expect(JSON.stringify(body)).not.toContain(hidden);
      expect(JSON.stringify(forwarded)).not.toContain(hidden);
    }
    expect(forwarded).toEqual([
      {
        idempotencyKey,
        priceBatch: {
          priceGroupRef: priceGroupRefOfBatch,
          prices: [{ ...definePriceRow, effectiveFrom: definedAt }, revisePriceRow],
        },
        route: 'priceListPricesBatch',
      },
    ]);
    // The old path with a code segment finds no route.
    const oldPath = `${SYMMY_REST_PREFIX}/price-lists/some-code/prices/batch`;
    expect((yield* post(batch([definePriceRow]), authorized, '', oldPath)).status).toBe(404);

    const { unitBasis: _basis, ...withoutBasis } = definePriceRow;
    // The enrolled sales unit is resolved by the owner, not synthesized by Shell.
    expect((yield* post(batch([withoutBasis]), authorized)).status).toBe(202);
    expect(forwarded.at(-1)).toEqual({
      idempotencyKey,
      priceBatch: { priceGroupRef: priceGroupRefOfBatch, prices: [{ ...withoutBasis, effectiveFrom: definedAt }] },
      route: 'priceListPricesBatch',
    });
    const before = forwarded.length;
    const valid = batch([definePriceRow]);
    expect((yield* post(valid, { 'x-api-key': validKey })).status).toBe(400);
    expect((yield* post(valid, { 'idempotency-key': idempotencyKey })).status).toBe(401);
    expect((yield* post(valid, { ...authorized, 'idempotency-key': 'not a key' })).status).toBe(400);
    expect((yield* post(valid, authorized, '?limit=1')).status).toBe(400);
    const { commercialScope: _scope, ...withoutScope } = definePriceRow;
    const { operation: _operation, ...withoutOperation } = definePriceRow;
    const { priceRef: _priceRef, ...reviseWithoutRef } = revisePriceRow;
    const { expectedRevision: _revision, ...reviseWithoutRevision } = revisePriceRow;
    const { priceGroupRef: _group, ...withoutGroup } = JSON.parse(valid);
    const rejected = [
      ['an internal plan', { contractVersion: 'INTERNAL_C14', plan: { items: [] } }],
      ['a fixture identity', { fixtureId: 'internal-c14-fixture' }],
      ['a contractVersion property', JSON.parse(batch([definePriceRow], { contractVersion: 'INTERNAL_C14' }))],
      ['no priceGroupRef', withoutGroup],
      [
        'a price ref as the priceGroupRef',
        JSON.parse(batch([definePriceRow], { priceGroupRef: revisePriceRow.priceRef })),
      ],
      ['a priceListCode', JSON.parse(batch([definePriceRow], { priceListCode: 'cz' }))],
      ['a code', JSON.parse(batch([definePriceRow], { code: 'cz' }))],
      ['a reason', JSON.parse(batch([{ ...definePriceRow, reason: 'free text' }]))],
      ['a sourceAssertion', JSON.parse(batch([{ ...definePriceRow, sourceAssertion: {} }]))],
      ['no prices', { priceGroupRef: priceGroupRefOfBatch }],
      ['an empty prices array', JSON.parse(batch([]))],
      ['no operation', JSON.parse(batch([withoutOperation]))],
      ['another operation', JSON.parse(batch([{ ...definePriceRow, operation: 'RETIRE' }]))],
      ['a DEFINE without a scope', JSON.parse(batch([withoutScope]))],
      ['a DEFINE with a priceRef', JSON.parse(batch([{ ...definePriceRow, priceRef: revisePriceRow.priceRef }]))],
      ['a REVISE without a priceRef', JSON.parse(batch([reviseWithoutRef]))],
      ['a REVISE without an expectedRevision', JSON.parse(batch([reviseWithoutRevision]))],
      [
        'a REVISE with a commercialScope',
        JSON.parse(batch([{ ...revisePriceRow, commercialScope: definePriceRow.commercialScope }])),
      ],
      ['a negative amount', JSON.parse(batch([{ ...definePriceRow, amount: '-1' }]))],
      ['a numeric amount', JSON.parse(batch([{ ...definePriceRow, amount: 25 }]))],
      ['a lower-case currency', JSON.parse(batch([{ ...definePriceRow, currencyCode: 'czk' }]))],
      ['a variant ref as the productRef', JSON.parse(batch([{ ...definePriceRow, productRef: priceVariantRef }]))],
      ['two items for the same price', JSON.parse(batch([definePriceRow, definePriceRow]))],
      ['two REVISE items for the same price', JSON.parse(batch([revisePriceRow, revisePriceRow]))],
      ['an unknown property', JSON.parse(batch([definePriceRow], { unknown: true }))],
    ] as const;
    for (const [name, rejectedBody] of rejected) {
      expect((yield* post(JSON.stringify(rejectedBody), authorized)).status, name).toBe(400);
    }
    const reflected = yield* post(batch([{ ...definePriceRow, amount: validKey }]), authorized);
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
    expect(forwarded).toHaveLength(before);
  }),
);

it.effect('serves the public regions body from its own query', () =>
  Effect.gen(function* servesPublicRegions() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(regionsProjection),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.adminRegions.path}${query}`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
    const [region] = publicRegionsBody.regions;
    const rejected = [
      'code=a',
      'sourceRecordId=a',
      'afterRecordId=a',
      'priceLimit=1',
      'priceOffset=0',
      'contractVersion=INTERNAL_C14',
      'order=name',
      'unknown=1',
      'limit=0',
      'limit=101',
      'limit=abc',
      'offset=-1',
      'offset=abc',
      'q=',
      'q=%20%20',
      `q=${'a'.repeat(201)}`,
      'fields=nope',
      'fields=marketCode,',
      'fields=%2BmarketCode',
      'fields=',
      'fields=marketCode,%20id',
    ];
    for (const query of rejected) {
      const response = yield* get(`?${query}`);
      expect(response.status, query).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
    }
    expect(forwarded).toEqual([]);

    const plain = yield* get('');
    expect(plain.status).toBe(200);
    expect(yield* Effect.promise(() => plain.json())).toEqual(publicRegionsBody);
    const paged = yield* get('?limit=1&offset=1&q=%20cz%20');
    expect(paged.status).toBe(200);
    expect(forwarded).toEqual([
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminRegions' },
      { query: { contractVersion: 'INTERNAL_C14', limit: 1, offset: 1, q: 'cz' }, route: 'adminRegions' },
    ]);

    const selected = yield* get('?fields=marketCode,marketCode,id');
    expect(selected.status).toBe(200);
    expect(yield* Effect.promise(() => selected.json())).toEqual({
      count: 2,
      limit: 50,
      offset: 0,
      regions: [{ id: region?.id, marketCode: 'CZ_NATIVE' }],
    });
    expect(forwarded.at(-1)).toEqual({ query: { contractVersion: 'INTERNAL_C14' }, route: 'adminRegions' });

    const reflected = yield* get(`?q=${validKey}`);
    expect(reflected.status).toBe(400);
  }),
);

it.effect('serves the separate customer export GET without totals or source-inspection fallback', () =>
  Effect.gen(function* servesCustomerExport() {
    const forwarded: SymmyIngressRequest[] = [];
    let sourceInspection = false;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(sourceInspection ? customersProjection : customerExportPage),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.adminCustomerExport.path}${query}`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
    const response = yield* get('?limit=20&offset=1&q=Ada');
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.json())).toEqual(customerExportPage);
    expect(forwarded.at(-1)).toEqual({
      query: { contractVersion: 'INTERNAL_C14', limit: 20, offset: 1, q: 'Ada' },
      route: 'adminCustomerExport',
    });
    for (const query of [
      '?fields=party',
      '?code=source',
      '?contractVersion=INTERNAL_C14',
      '?limit=101',
      `?q=${validKey}`,
    ]) {
      expect((yield* get(query)).status).toBe(400);
    }
    sourceInspection = true;
    expect((yield* get('')).status).toBe(503);
  }),
);

it.effect(
  'routes the public customer export GET through the real governed dispatch with a server-side contract marker',
  () =>
    Effect.gen(function* governedCustomerExportGet() {
      const paths: string[] = [];
      const scopes: { readonly audience: string; readonly legalEntityId?: string }[] = [];
      const exported = { customers: [], hasMore: false, limit: 2, offset: 0 };
      const route = {
        ...internalRoute,
        allowedOwnerOperations: [
          {
            entrypointKey: 'commerce.customer-context.api.customer-profile-export-page',
            moduleId: 'commerce.customer-context',
            schemaVersion: '1',
          },
        ],
        sourceEntityKind: 'CUSTOMER',
      };
      const ownerFetch: typeof fetch = async (input, init) => {
        const path = new URL(new Request(input, init).url).pathname;
        paths.push(path);
        return Response.json(
          path.endsWith('/reads/symmy-route-context') ? route : { ...exported, profileExportValidUntil: null },
        );
      };
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          start({
            acquireOwnerAssertion: (scope) =>
              Effect.sync(() => {
                scopes.push(scope);
                return {
                  apiBaseUrl: moduleReleaseApiBaseUrl('commerce-customer-context', 'fixture-build'),
                  assertion: Redacted.make('fresh-company-customer-export-assertion'),
                  compositionRevision: revision,
                };
              }),
            dispatch: makeSymmyGovernedDispatch(Effect.succeed('customer-export-get-correlation')),
            ownerFetch,
          }),
        ),
        (fixture) => Effect.promise(fixture.dispose),
      );
      const response = yield* Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.adminCustomerExport.path}?limit=2`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual(exported);
      expect(scopes).toEqual([{ audience: 'commerce-customer-context', legalEntityId: internalRoute.legalEntityId }]);
      expect(paths).toEqual([
        `${releasePath}/reads/symmy-route-context`,
        '/module-api/commerce-customer-context/fixture-build/commerce-customer-context-api/reads/customer-profile-export-page',
      ]);
    }),
);

it.effect('serves the public customers body from its own query', () =>
  Effect.gen(function* servesPublicCustomers() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(customersProjection),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.adminCustomers.path}${query}`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
    const rejected = [
      'afterRecordId=a',
      'code=a',
      'sourceRecordId=a',
      'contractVersion=INTERNAL_C14',
      'priceLimit=1',
      'priceOffset=0',
      'order=name',
      'unknown=1',
      'limit=0',
      'limit=101',
      'limit=abc',
      'offset=-1',
      'offset=abc',
      'q=',
      'q=%20%20',
      `q=${'a'.repeat(301)}`,
      'fields=bogus',
      'fields=',
      'fields=party,',
      'fields=%2Bparty',
      'fields=party.firstName',
      'fields=party,%20ico',
      `fields=${'sourceRecordId,'.repeat(20)}`,
    ];
    for (const query of rejected) {
      const response = yield* get(`?${query}`);
      expect(response.status, query).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
    }
    expect(forwarded).toEqual([]);

    const plain = yield* get('');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('cache-control')).toBe('no-store');
    const plainBody = yield* Effect.promise(() => plain.text());
    expect(JSON.parse(plainBody)).toEqual(publicCustomersReadBody);
    for (const forbiddenKey of [
      'contractVersion',
      'projection',
      'unsupported_fields',
      'unsupportedFields',
      'nextRecordId',
      'source_record_id',
      'business_name',
    ]) {
      expect(plainBody).not.toContain(forbiddenKey);
    }
    const paged = yield* get('?limit=1&offset=1&q=%20ada%20');
    expect(paged.status).toBe(200);
    for (const fields of ['id', 'sourceRecordId', 'partyRef', 'profile', 'party', 'businessName', 'ico']) {
      expect((yield* get(`?fields=${fields}`)).status, fields).toBe(200);
    }
    expect((yield* get('?fields=ico,ico,party')).status).toBe(200);
    expect(forwarded).toEqual([
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminCustomers' },
      { query: { contractVersion: 'INTERNAL_C14', limit: 1, offset: 1, q: 'ada' }, route: 'adminCustomers' },
      ...['id', 'sourceRecordId', 'partyRef', 'profile', 'party', 'businessName', 'ico'].map((name) => ({
        query: { contractVersion: 'INTERNAL_C14', fields: [name] },
        route: 'adminCustomers',
      })),
      { query: { contractVersion: 'INTERNAL_C14', fields: ['ico', 'ico', 'party'] }, route: 'adminCustomers' },
    ]);

    const reflected = yield* get(`?q=${validKey}`);
    expect(reflected.status).toBe(400);
  }),
);

it.effect('never answers the customers read with anything but the public body', () =>
  Effect.gen(function* refusesNonCustomersProjection() {
    const privateReference = 'private fixture reference';
    for (const answer of [[privateReference], productsProjection]) {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          start({
            dispatch: {
              apply: () => Effect.fail(symmyUnavailableProblem),
              poll: () => Effect.fail(symmyUnavailableProblem),
              read: () => Effect.succeed(answer),
              submit: () => Effect.fail(symmyUnavailableProblem),
            },
          }),
        ),
        (fixture) => Effect.promise(fixture.dispose),
      );
      const response = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.adminCustomers.path, { headers: { 'x-api-key': validKey }, method: 'GET' }),
      );
      expect(response.status).toBe(503);
      const body = yield* Effect.promise(() => response.text());
      expect(body).not.toContain('references');
      expect(body).not.toContain(privateReference);
      expect(JSON.stringify(server.logs)).not.toContain(privateReference);
    }
  }),
);

it.effect('serves the public products body from its own query', () =>
  Effect.gen(function* servesPublicProducts() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(productsProjection),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.adminProducts.path}${query}`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
    const [product] = publicProductsReadBody.products;
    const rejected = [
      'afterRecordId=a',
      'code=a',
      'sourceRecordId=a',
      'contractVersion=INTERNAL_C14',
      'priceLimit=1',
      'priceOffset=0',
      'order=name',
      'sales_channel_id=sc',
      'price_list_id=pl',
      'status=ACTIVE',
      'id=a',
      'created_at%5B%24gte%5D=2026-01-01',
      'unknown=1',
      'limit=0',
      'limit=101',
      'limit=abc',
      'offset=-1',
      'offset=abc',
      'q=',
      'q=%20%20',
      `q=${'a'.repeat(201)}`,
      'fields=nope',
      'fields=id',
      'fields=product.name,',
      'fields=%2Bproduct.name',
      'fields=-product.name',
      'fields=variantSources.id',
      'fields=product.variants.variantId',
      'fields=product.name,%20sourceRecordId',
      'fields=',
      `fields=${'sourceRecordId,'.repeat(40)}`,
    ];
    for (const query of rejected) {
      const response = yield* get(`?${query}`);
      expect(response.status, query).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
    }
    expect(forwarded).toEqual([]);

    const plain = yield* get('');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('cache-control')).toBe('no-store');
    const plainBody = yield* Effect.promise(() => plain.text());
    expect(JSON.parse(plainBody)).toEqual(publicProductsReadBody);
    for (const forbiddenKey of [
      'contractVersion',
      'projection',
      'unsupported_fields',
      'unsupportedFields',
      'nextRecordId',
      'source_record_id',
    ]) {
      expect(plainBody).not.toContain(forbiddenKey);
    }
    const paged = yield* get('?limit=1&offset=1&q=%20chair%20');
    expect(paged.status).toBe(200);
    expect(forwarded).toEqual([
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'adminProducts' },
      { query: { contractVersion: 'INTERNAL_C14', limit: 1, offset: 1, q: 'chair' }, route: 'adminProducts' },
    ]);

    for (const fields of [
      'sourceRecordId',
      'product',
      'product.productRef',
      'product.revision',
      'product.lifecycle',
      'product.catalogReady',
      'product.name',
      'product.description',
      'product.createdAt',
      'product.updatedAt',
      'product.variants',
      'variantSources',
    ]) {
      expect((yield* get(`?fields=${fields}`)).status, fields).toBe(200);
    }
    const idOnly = yield* get('?fields=sourceRecordId');
    expect(yield* Effect.promise(() => idOnly.json())).toEqual({
      count: 2,
      limit: 50,
      offset: 0,
      products: [{ id: product?.id, sourceRecordId: 'source-product-a' }],
    });
    const nested = yield* get('?fields=product.name,variantSources,product.name,product.description');
    expect(yield* Effect.promise(() => nested.json())).toEqual({
      count: 2,
      limit: 50,
      offset: 0,
      products: [{ id: product?.id, product: { name: 'Native chair' }, variantSources: product?.variantSources }],
    });
    const parent = yield* get('?fields=product.name,product');
    expect(yield* Effect.promise(() => parent.json())).toEqual({
      count: 2,
      limit: 50,
      offset: 0,
      products: [{ id: product?.id, product: productsNative }],
    });
    expect(forwarded.at(-1)).toEqual({ query: { contractVersion: 'INTERNAL_C14' }, route: 'adminProducts' });

    const reflected = yield* get(`?q=${validKey}`);
    expect(reflected.status).toBe(400);
  }),
);

it.effect('never answers the products read with anything but the public body', () =>
  Effect.gen(function* refusesNonProductsProjection() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(['10000000-0000-4000-8000-000000000001']),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.adminProducts.path, { headers: { 'x-api-key': validKey }, method: 'GET' }),
    );
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.text())).not.toContain('references');
  }),
);

it.effect('serves the public price lists body from its own query', () =>
  Effect.gen(function* servesPublicPriceLists() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(priceListsProjection),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (query: string) =>
      Effect.promise(() =>
        server.request(`${SYMMY_ROUTES.priceLists.path}${query}`, {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
    for (const query of [
      'code=a',
      'sourceRecordId=a',
      'afterRecordId=a',
      'contractVersion=INTERNAL_C14',
      'q=a',
      'fields=name',
      'unknown=1',
      'limit=0',
      'limit=101',
      'limit=abc',
      'offset=-1',
      'priceLimit=0',
      'priceLimit=101',
      'priceOffset=-1',
    ]) {
      const response = yield* get(`?${query}`);
      expect(response.status, query).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
    }
    expect(forwarded).toEqual([]);

    const plain = yield* get('');
    expect(plain.status).toBe(200);
    expect(yield* Effect.promise(() => plain.json())).toEqual(publicPriceListsBody);
    const paged = yield* get('?limit=1&offset=1&priceLimit=2&priceOffset=3');
    expect(paged.status).toBe(200);
    expect(forwarded).toEqual([
      { query: { contractVersion: 'INTERNAL_C14' }, route: 'priceLists' },
      {
        query: { contractVersion: 'INTERNAL_C14', limit: 1, offset: 1, priceLimit: 2, priceOffset: 3 },
        route: 'priceLists',
      },
    ]);
  }),
);

it.effect('never answers the price lists read with anything but the public body', () =>
  Effect.gen(function* refusesNonPriceListProjection() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(['10000000-0000-4000-8000-000000000001']),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.priceLists.path, { headers: { 'x-api-key': validKey }, method: 'GET' }),
    );
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.text())).not.toContain('references');
  }),
);

it.effect('never answers the regions read with anything but the public body', () =>
  Effect.gen(function* refusesNonProjection() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: () => Effect.fail(symmyUnavailableProblem),
            read: () => Effect.succeed(['10000000-0000-4000-8000-000000000001']),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.adminRegions.path, { headers: { 'x-api-key': validKey }, method: 'GET' }),
    );
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.text())).not.toContain('references');
  }),
);

it.effect('rejects missing, invalid and wrong-kind API keys before dispatch', () =>
  Effect.gen(function* rejectsInvalidCredentials() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (key?: string) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.adminProducts.path, {
          headers: key === undefined ? {} : { 'x-api-key': key },
          method: 'GET',
        }),
      );
    const missing = yield* get();
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('ApiKey');
    expect((yield* get('wrong-key')).status).toBe(401);
    expect((yield* get(wrongKindKey)).status).toBe(403);
    expect(server.authAttempts).toEqual(['wrong-key', wrongKindKey]);
    expect(forwarded).toEqual([]);
  }),
);

it.effect('maps a typed submit payload SchemaError to HTTP 400 after authenticating a valid batch', () =>
  Effect.gen(function* submitPayloadSchemaError() {
    let submits = 0;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.die('A submit regression cannot apply effects'),
            poll: () => Effect.die('A submit regression cannot poll jobs'),
            read: () => Effect.die('A submit regression cannot read owner data'),
            submit: () =>
              Effect.gen(function* invalidMappedPayload() {
                submits += 1;
                return yield* Schema.decodeUnknownEffect(SymmyFixtureJobIdSchema)(null);
              }),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        body: JSON.stringify({ products: [namedProduct(0, 'Schema boundary')] }),
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(submits).toBe(1);
    expect(server.authAttempts).toEqual([validKey]);
    expect(server.admissionRoutes).toEqual(['productsBatch']);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      status: 400,
      type: 'https://ontos.dev/problems/symmy-invalid',
    });
  }),
);

it.effect('authenticates and admits the caller of every route before decoding or mapping its request', () =>
  Effect.gen(function* authenticatesBeforeDecoding() {
    const forwarded: SymmyIngressRequest[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          observe: (request) => {
            forwarded.push(request);
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    /** A body, query or path id that the route decoders answer with 400 once the caller is admitted. */
    const send = (definition: { readonly method: string; readonly path: string }, key?: string) => {
      const credential = key === undefined ? {} : { 'x-api-key': key };
      const path = definition.path.replace(':code', groupCode).replace(':id', 'not-a-job-id');
      return Effect.promise(() =>
        definition.method === 'GET'
          ? server.request(`${path}?audience=outside-module`, { headers: credential, method: definition.method })
          : server.request(path, {
              body: '{"unexpected":true}',
              headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, ...credential },
              method: definition.method,
            }),
      );
    };
    // Every mounted Symmy endpoint, with its own method and path.
    const routes = Object.values(ShellAuthenticationApi.groups.symmy.endpoints).map(
      ({ identifier, method, path }) => [identifier, { method, path }] as const,
    );
    expect(routes.length).toBeGreaterThan(0);
    for (const [, definition] of routes) {
      for (const key of [undefined, 'wrong-key']) {
        const unauthenticated = yield* send(definition, key);
        expect(unauthenticated.status).toBe(401);
        expect(unauthenticated.headers.get('www-authenticate')).toContain('ApiKey');
        expect(unauthenticated.headers.get('cache-control')).toBe('no-store');
        expect(yield* Effect.promise(() => unauthenticated.json())).toEqual(invalid);
      }
      expect((yield* send(definition, wrongKindKey)).status).toBe(403);
      // Admission's own 429 and 503 answer the request before any validation problem.
      for (const [key, problem] of [
        [rateLimitedKey, rateLimited],
        [unavailableKey, symmyUnavailableProblem],
      ] as const) {
        const refused = yield* send(definition, key);
        expect(refused.status).toBe(problem.status);
        expect(refused.headers.get('cache-control')).toBe('no-store');
        expect(yield* Effect.promise(() => refused.json())).toEqual(problem);
      }
      const admitted = yield* send(definition, validKey);
      expect(admitted.status).toBe(400);
      expect(admitted.headers.get('cache-control')).toBe('no-store');
      expect(yield* Effect.promise(() => admitted.json())).toMatchObject({
        type: 'https://ontos.dev/problems/symmy-invalid',
      });
    }
    const attempts = ['wrong-key', wrongKindKey, rateLimitedKey, unavailableKey, validKey];
    expect(server.authAttempts).toEqual(routes.flatMap(() => attempts));
    // Each admission names the matched endpoint, whose workload it checks before decoding.
    expect(server.admissionRoutes).toEqual(routes.flatMap(([route]) => attempts.map(() => route)));
    expect(forwarded).toEqual([]);
  }),
);

it.effect('names the failing fields of a refused body in the log and the answer, and never a value', () =>
  Effect.gen(function* namesFailingFields() {
    const secret = 'Tajnovlasova';
    const person = { customerId: secret, firstName: secret, kind: 'PERSON', lastName: secret };
    const cases: readonly (readonly [Schema.Json, readonly string[]])[] = [
      [{ customers: [] }, ['customers: must not be empty']],
      [
        { customers: [person, { ...person, contacts: [{ preferred: true, type: 'EMAIL', value: { text: secret } }] }] },
        ['customers[1].contacts[0].value: expected '],
      ],
      [
        { customers: [{ ...person, contacts: [{ preferred: true, type: 'EMAIL', value: secret }] }] },
        ['customers[0].contacts[0].value: expected '],
      ],
      [
        { customers: [{ ...person, [`${secret} @ 1`]: secret }] },
        ['customers[0].(unknown field): is not allowed for kind "PERSON"'],
      ],
      // A name shaped like a field name may be personal data too, such as a surname or a tax number.
      [{ customers: [{ ...person, [secret]: 1 }] }, ['customers[0].(unknown field): is not allowed for kind "PERSON"']],
      [{ customers: [person], [secret]: [] }, ['(unknown field): is not a known field']],
      [
        { customers: [{ ...person, priceGroupCode: secret }] },
        ['customers[0].priceGroupCode: is not allowed for kind "PERSON"'],
      ],
      [{ customers: [{ ...person, kind: secret }] }, ['customers[0]: expected kind "PERSON" or kind "ORGANIZATION"']],
      [
        { customers: [{ ...person, officialIdentifiers: [{ type: 'CZ_DIC', value: secret }] }] },
        ['customers[0].officialIdentifiers[0]: expected a valid CZ_DIC value'],
      ],
      [
        { customers: [{ customerId: secret, kind: 'PERSON', lastName: secret }] },
        ['customers[0].firstName: is required'],
      ],
    ];
    const server = yield* acceptingServer();
    // A caller's key is free text, so it may hold a name or a customer number. The hashes are fixed: the first 12
    // hexadecimal characters of the SHA-256 of each key.
    const firstKey = { hash: '5351877e91ac', key: 'jan.novak-4711' };
    const secondKey = { hash: '1eec8e9f79fa', key: 'jan.novak-4712' };
    const send = (body: string, key: string) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.customersBatch.path, {
          body,
          headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const refusal = Effect.fn(function* refusal(body: string, { hash, key } = firstKey) {
      server.logs.length = 0;
      const response = yield* send(body, key);
      const answer = yield* Effect.promise(() => response.text());
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      const lines = server.logs.filter(({ level }) => level === 'WARN');
      expect(lines).toHaveLength(1);
      expect(lines[0]?.annotations).toMatchObject({
        idempotencyKeyHash: hash,
        route: 'POST /api/symmy/v1/customers/batch',
      });
      const problem = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ detail: Schema.String, status: Schema.Number, type: Schema.String })),
      )(answer);
      expect(problem).toMatchObject({ status: 400, type: 'https://ontos.dev/problems/symmy-invalid' });
      const failures = String(lines[0]?.annotations['failures']);
      expect(problem.detail).toContain(failures);
      for (const text of [answer, JSON.stringify(server.logs)]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(validKey);
        expect(text).not.toContain(key);
      }
      expect(answer).not.toContain(hash);
      return failures;
    });
    for (const [body, expected] of cases) {
      const failures = yield* refusal(JSON.stringify(body));
      for (const text of expected) {
        expect(failures).toContain(text);
      }
    }
    yield* refusal('{"customers":[]}', secondKey);
    const many = yield* refusal(
      JSON.stringify({ customers: Array.from({ length: 12 }, () => ({ ...person, lastName: 5 })) }),
    );
    expect(many.split('; ')).toHaveLength(11);
    expect(many).toContain('customers[9].lastName: expected ');
    expect(many).not.toContain('customers[10]');
    expect(many.endsWith('; more fields fail')).toBe(true);
  }),
);

it.effect('challenges a caller before reporting a malformed job id or idempotency header', () =>
  Effect.gen(function* isolatesPathAndHeaderErrors() {
    const server = yield* acceptingServer();
    for (const [key, status] of [
      [undefined, 401],
      [validKey, 400],
    ] as const) {
      const headers: Record<string, string> = key === undefined ? {} : { 'x-api-key': key };
      const job = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.job.path.replace('{id}', 'not-a-uuid'), { headers, method: 'GET' }),
      );
      expect(job.status).toBe(status);
      const customers = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.customersBatch.path, {
          ...customersJson(),
          headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'not valid!' },
          method: 'POST',
        }),
      );
      expect(customers.status).toBe(status);
    }
  }),
);

it.effect('keeps job progress separate from whether completed items succeeded', () =>
  Effect.gen(function* distinguishesFixtureJobProgress() {
    const accepted = yield* decodeSymmyItemOutcome({
      effects: [
        {
          effectId: '20000000-0000-4000-8000-000000000001',
          originalStatus: 'accepted_no_change',
          owner: 'test.catalog',
          status: 'duplicate',
        },
      ],
      itemId: '30000000-0000-4000-8000-000000000001',
    });
    const denied = yield* decodeSymmyItemOutcome({
      effects: [{ owner: 'test.catalog', status: 'denied' }],
      itemId: '30000000-0000-4000-8000-000000000002',
    });
    const cases = [
      { body: { status: 'queued' }, id: jobId, state: { phase: 'admitted' } },
      {
        body: { status: 'running' },
        id: '10000000-0000-4000-8000-000000000002',
        state: { phase: 'running' },
      },
      {
        body: { items: [{ ...accepted, outcome: 'accepted' }], status: 'completed_all' },
        id: '10000000-0000-4000-8000-000000000003',
        state: { items: [accepted], phase: 'completed' },
      },
      {
        body: { items: [{ ...denied, outcome: 'not_accepted' }], status: 'completed_none' },
        id: '10000000-0000-4000-8000-000000000004',
        state: { items: [denied], phase: 'completed' },
      },
      {
        body: {
          items: [
            { ...denied, outcome: 'not_accepted' },
            { ...accepted, outcome: 'accepted' },
          ],
          status: 'completed_partial',
        },
        id: '10000000-0000-4000-8000-000000000006',
        state: { items: [denied, accepted], phase: 'completed' },
      },
    ] as const;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          dispatch: {
            apply: () => Effect.fail(symmyUnavailableProblem),
            poll: ({ request }) => {
              const job = cases.find(({ id }) => request.id === id);
              return job === undefined ? Effect.fail(symmyFixtureJobNotFoundProblem) : Effect.succeed(job.state);
            },
            read: () => Effect.fail(symmyUnavailableProblem),
            submit: () => Effect.fail(symmyUnavailableProblem),
          },
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    for (const { body, id } of cases) {
      const response = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.job.path.replace('{id}', id), {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({ ...body, jobId: id });
    }
    const missingJobId = '10000000-0000-4000-8000-000000000005';
    const missing = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.job.path.replace('{id}', missingJobId), {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    const missingBody = yield* Effect.promise(() => missing.text());
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/problem+json');
    expect(missingBody).toContain('SymmyFixtureJobNotFoundProblem');
    expect(missingBody).not.toContain(missingJobId);
    const malformedId = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.job.path.replace('{id}', 'not-a-uuid'), {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    expect(malformedId.status).toBe(400);
    const withQuery = yield* Effect.promise(() =>
      server.request(`${SYMMY_ROUTES.job.path.replace('{id}', jobId)}?x=1`, {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    expect(withQuery.status).toBe(400);
  }),
);

it.effect('does not dispatch wrong methods, unrecognized paths or cross-mounted endpoints', () =>
  Effect.gen(function* isolatesNativeMounts() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start({ enableBatch: true })),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const wrongMethod = yield* Effect.promise(() => server.request(SYMMY_ROUTES.productsBatch.path, { method: 'GET' }));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    const extension = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.adminProducts.path, { method: 'PROPFIND' }),
    );
    expect(extension.status).toBe(405);
    expect(extension.headers.get('allow')).toBe('GET');
    const head = yield* Effect.promise(() => server.request(SYMMY_ROUTES.adminProducts.path, { method: 'HEAD' }));
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('GET');
    const unknown = yield* Effect.promise(() =>
      server.request(`${SYMMY_REST_PREFIX}/admin/users/me`, { method: 'GET' }),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('content-type')).toContain('application/problem+json');
    const malformedPath = yield* Effect.promise(() =>
      server.request(`${SYMMY_REST_PREFIX}/admin//products`, { method: 'GET' }),
    );
    expect(malformedPath.status).toBe(404);
    const wrongMount = yield* Effect.promise(() =>
      server.request(`${shellPrefix}${SYMMY_ROUTES.adminProducts.path}`, { method: 'GET' }, shellPrefix),
    );
    expect(wrongMount.status).toBe(404);
    const encodedWrongMount = yield* Effect.promise(() =>
      server.request(`${shellPrefix}/%61pi/symmy/v1/admin/products`, { method: 'GET' }, shellPrefix),
    );
    expect(encodedWrongMount.status).toBe(404);
    const shellAlias = yield* Effect.promise(() =>
      server.request(`${SYMMY_REST_PREFIX}/auth/api-key/gateway-context`, { method: 'POST' }),
    );
    expect(shellAlias.status).toBe(404);
    expect(server.shellCalls()).toBe(0);
    const normalShell = yield* Effect.promise(() =>
      server.request(`${shellPrefix}/auth/api-key/gateway-context`, { method: 'POST' }, shellPrefix),
    );
    expect(normalShell.status).toBe(200);
    expect(server.shellCalls()).toBe(1);
    const batch = yield* Effect.promise(() =>
      server.request(
        `${shellPrefix}${DEFAULT_DATA_BATCH_ENDPOINT}`,
        {
          body: JSON.stringify({
            batchId: 'ordinary-shell',
            items: [{ id: 'session', method: 'GET', path: '/auth/session' }],
            protocolVersion: 2,
            sentAt: 0,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        },
        shellPrefix,
      ),
    );
    expect(batch.status).toBe(200);
    expect(yield* Effect.promise(() => batch.json())).toMatchObject({
      batchId: 'ordinary-shell',
      items: [{ id: 'session', status: 200 }],
      protocolVersion: 2,
    });
    expect(server.shellCalls()).toBe(2);
    const aliasOpenApi = yield* Effect.promise(() =>
      server.request(`${SYMMY_REST_PREFIX}/openapi.json`, { method: 'GET' }),
    );
    expect(aliasOpenApi.status).toBe(404);
    const normalOpenApi = yield* Effect.promise(() =>
      server.request(`${shellPrefix}/openapi.json`, { method: 'GET' }, shellPrefix),
    );
    expect(normalOpenApi.status).toBe(200);
    const normalOpenApiDocument = yield* Effect.promise(() => normalOpenApi.text());
    expect(normalOpenApiDocument).toContain('/auth/api-key/gateway-context');
    expect(normalOpenApiDocument).not.toContain(SYMMY_REST_PREFIX);
    expect(server.authAttempts).toEqual([]);
  }),
);

it.effect('fails closed by default and rejects caller-provided authority in fixture inputs', () =>
  Effect.gen(function* rejectsUnconfiguredAndUnverifiedInputs() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start()),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const response = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.adminRegions.path, { headers: { 'x-api-key': validKey }, method: 'GET' }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const noReceipt = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        ...productsJson(),
        headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(noReceipt.status).toBe(503);
    expect(yield* Effect.promise(() => noReceipt.json())).not.toHaveProperty('jobId');
    const noJobStatus = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.job.path.replace('{id}', jobId), {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    expect(noJobStatus.status).toBe(503);
    expect(yield* Effect.promise(() => noJobStatus.text())).toContain('SymmyUnavailableProblem');
    const invalidBody = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.productsBatch.path, {
        body: '{"fixtureId":"internal-c14-fixture","audience":"outside-module"}',
        headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
        method: 'POST',
      }),
    );
    expect(invalidBody.status).toBe(400);
    const invalidQuery = yield* Effect.promise(() =>
      server.request(`${SYMMY_ROUTES.adminProducts.path}?audience=outside-module`, {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    expect(invalidQuery.status).toBe(400);
    expect(server.authAttempts).toEqual([validKey, validKey, validKey, validKey, validKey]);
  }),
);

it.effect('requires an exact idempotency key and rejects reflected credentials before dispatch', () =>
  Effect.gen(function* rejectsInvalidDurableIdentity() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start()),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const submit = (headers: HeadersInit, body = productsJson().body) =>
      Effect.promise(() => server.request(SYMMY_ROUTES.productsBatch.path, { body, headers, method: 'POST' }));
    const common = { ...fixtureJson.headers, 'x-api-key': validKey };
    expect((yield* submit(common)).status).toBe(400);
    expect((yield* submit({ ...common, 'idempotency-key': 'first, second' })).status).toBe(400);
    expect((yield* submit({ ...common, 'idempotency-key': `job-${validKey}` })).status).toBe(400);
    const reflected = yield* submit(
      { ...common, 'idempotency-key': idempotencyKey },
      productsJson({ products: [namedProduct(0, validKey)] }).body,
    );
    expect(reflected.status).toBe(400);
    expect(yield* Effect.promise(() => reflected.text())).not.toContain(validKey);
    expect(server.authAttempts).toEqual([validKey, validKey, validKey, validKey]);
  }),
);

it.effect('uses the generated owner Action and Read with distinct fresh assertions and transport keys', () =>
  Effect.gen(function* usesExactGeneratedOperations() {
    const calls: { readonly headers: Record<string, string>; readonly path: string; readonly payload: Schema.Json }[] =
      [];
    const fetchOwner: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const payload = Schema.decodeUnknownSync(Schema.Json)(await request.json());
      calls.push({ headers: Object.fromEntries(request.headers), path: new URL(request.url).pathname, payload });
      return Response.json({ jobId, phase: 'admitted' });
    };
    let identifier = 0;
    const dispatch = makeSymmyGovernedDispatch(
      Effect.sync(() => {
        identifier += 1;
        return `fixture-identifier-${identifier}`;
      }),
    );
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireRouteAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make(`scoped-assertion-${identifier}`),
              compositionRevision: revision,
              route: Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)(internalRoute),
            }),
          dispatch,
          ownerFetch: fetchOwner,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const submit = () =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.customersBatch.path, {
          ...customersJson(),
          headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
      );
    const poll = yield* Effect.promise(() =>
      server.request(SYMMY_ROUTES.job.path.replace('{id}', jobId), {
        headers: { 'x-api-key': validKey },
        method: 'GET',
      }),
    );
    const first = yield* submit();
    const retry = yield* submit();
    expect([poll.status, first.status, retry.status]).toEqual([200, 202, 202]);
    expect(yield* Effect.promise(() => poll.json())).toEqual({ jobId, status: 'queued' });
    expect(yield* Effect.promise(() => first.json())).toEqual({ jobId, status: 'queued' });
    expect(yield* Effect.promise(() => retry.json())).toEqual({ jobId, status: 'queued' });
    expect(calls.map(({ path }) => path)).toEqual([
      `${releasePath}/reads/symmy-job-status`,
      `${releasePath}/symmy-integration/actions/admit-symmy-job`,
      `${releasePath}/symmy-integration/actions/admit-symmy-job`,
    ]);
    const intent = { customers: publicCustomerRows, idempotencyKey, routeKey: 'customersBatch' };
    expect(calls.map(({ payload }) => payload)).toEqual([{ jobId }, intent, intent]);
    expect(calls.map(({ headers }) => headers['idempotency-key'])).toEqual([
      undefined,
      'fixture-identifier-3',
      'fixture-identifier-5',
    ]);
    expect(calls.map(({ headers }) => headers['authorization'])).toEqual([
      'Bearer synthetic-assertion-1',
      'Bearer scoped-assertion-1',
      'Bearer scoped-assertion-3',
    ]);
    expect(calls.map(({ headers }) => headers['x-correlation-id'])).toEqual([
      'fixture-identifier-1',
      'fixture-identifier-2',
      'fixture-identifier-4',
    ]);
    expect(calls.every(({ headers }) => headers['x-ontos-composition-revision'] === revision)).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(validKey);
  }),
);

it.effect('preserves governed execution outcomes and pending recovery without owner details', () =>
  Effect.gen(function* projectsGovernedExecution() {
    const accepted = yield* decodeSymmyItemOutcome({
      effects: [
        {
          effectId: '20000000-0000-4000-8000-000000000001',
          owner: 'test.catalog',
          status: 'accepted_change',
        },
      ],
      itemId: '30000000-0000-4000-8000-000000000001',
    });
    const denied = yield* decodeSymmyItemOutcome({
      effects: [{ owner: 'test.pricing', status: 'denied' }],
      itemId: '30000000-0000-4000-8000-000000000002',
    });
    const uncertain = yield* decodeSymmyItemOutcome({
      effects: [
        {
          effectId: '20000000-0000-4000-8000-000000000003',
          owner: 'test.inventory',
          status: 'indeterminate',
        },
      ],
      itemId: '30000000-0000-4000-8000-000000000003',
    });
    const acceptedResult = { ...accepted, outcome: 'accepted' };
    const deniedResult = { ...denied, outcome: 'not_accepted' };
    const uncertainResult = { ...uncertain, outcome: 'not_accepted' };
    const cases = [
      { expected: { items: [], status: 'queued' }, items: [], phase: 'admitted' },
      { expected: { items: [acceptedResult], status: 'running' }, items: [accepted], phase: 'running' },
      {
        expected: { items: [acceptedResult, deniedResult], status: 'blocked' },
        items: [accepted, denied],
        phase: 'blocked',
      },
      {
        expected: { items: [acceptedResult, deniedResult], status: 'completed_partial' },
        items: [accepted, denied],
        phase: 'completed_all',
      },
      {
        expected: { items: [acceptedResult, uncertainResult], status: 'indeterminate' },
        items: [accepted, uncertain],
        phase: 'indeterminate',
      },
      { items: [], phase: 'completed_none' },
    ] as const;
    let ownerCase: (typeof cases)[number] = cases[0];
    const privateDetail = 'fixture-private-source-record';
    const fetchOwner: typeof fetch = () =>
      Promise.resolve(
        Response.json({
          items: ownerCase.items.map((item) => ({
            ...item,
            effects: item.effects.map((effect) => ({ ...effect, originalTarget: privateDetail })),
            sourceRecord: privateDetail,
          })),
          jobId,
          phase: ownerCase.phase,
          routeRevision: privateDetail,
        }),
      );
    const dispatch = makeSymmyGovernedDispatch(Effect.succeed('fresh-poll-key'));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start({ dispatch, ownerFetch: fetchOwner })),
      (fixture) => Effect.promise(fixture.dispose),
    );
    for (const entry of cases) {
      ownerCase = entry;
      const response = yield* Effect.promise(() =>
        server.request(SYMMY_ROUTES.job.path.replace('{id}', jobId), {
          headers: { 'x-api-key': validKey },
          method: 'GET',
        }),
      );
      expect(response.status).toBe('expected' in entry ? 200 : 503);
      const body = yield* Effect.promise(() => response.json());
      if ('expected' in entry) {
        expect(body).toEqual({ ...entry.expected, jobId });
      }
      expect(JSON.stringify(body)).not.toContain(privateDetail);
    }
  }),
);

it.effect('refuses unlisted owner targets before consulting release authority', () =>
  Effect.gen(function* refusesUnlistedReleaseTargets() {
    let lookups = 0;
    const authority = makeActiveApplicationCompositionService(
      Effect.sync(() => {
        lookups += 1;
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ActiveApplicationCompositionUnavailableError({
              reason: 'Fixture has no configured Symmy executable',
            }),
          ),
        ),
      ),
    );
    const relayOrigin = 'https://symmy-owner-relay.invalid';
    const denied = [
      `https://foreign.example.test${releasePath}/symmy-integration/actions/admit-symmy-job`,
      `${relayOrigin}${releasePath}/actions/unlisted-action`,
      `${relayOrigin}${releasePath}/reads/symmy-job-status?extra=true`,
      `${relayOrigin}${apiBaseUrl}/reads/symmy-job-status`,
      `${relayOrigin}/module-api/another-owner/fixture-build/another-owner-api/actions/admit-symmy-job`,
    ];
    for (const url of denied) {
      expect(
        yield* Effect.flip(
          forwardSymmyOwnerRelease(url, { method: 'POST' }).pipe(
            Effect.provideService(ActiveApplicationCompositionService, authority),
          ),
        ),
      ).toEqual(symmyUnavailableProblem);
    }
    expect(lookups).toBe(0);
    const configuredPath = yield* Effect.flip(
      forwardSymmyOwnerRelease(`${relayOrigin}${releasePath}/reads/symmy-job-status`, { method: 'POST' }).pipe(
        Effect.provideService(ActiveApplicationCompositionService, authority),
      ),
    );
    expect(configuredPath).toBeInstanceOf(ActiveApplicationCompositionUnavailableError);
    expect(lookups).toBe(1);
  }),
);

it.effect('projects owner admission and polling failures without owner details', () =>
  Effect.gen(function* projectsGovernedFailures() {
    const cases = [
      { expected: 401, ownerStatus: 401, tag: 'AdmitSymmyJobActionAuthenticationProblem' },
      { code: 'action_permission_denied', expected: 403, ownerStatus: 403, tag: 'AdmitSymmyJobActionForbiddenProblem' },
      {
        code: 'symmy_job_route_denied',
        expected: 403,
        ownerStatus: 403,
        reason: 'route_operation_not_enrolled',
        refusal: 'route_operation_not_enrolled',
        tag: 'AdmitSymmyJobRouteDeniedProblem',
      },
      {
        code: 'symmy_job_persistence_unavailable',
        expected: 503,
        ownerStatus: 503,
        reason: 'privacy_authority_not_current',
        refusal: 'privacy_authority_not_current',
        tag: 'AdmitSymmyJobPersistenceUnavailableProblem',
      },
      {
        code: 'symmy_job_intent_conflict',
        expected: 409,
        ownerStatus: 409,
        tag: 'AdmitSymmyJobIntentConflictProblem',
      },
      { expected: 503, ownerStatus: 502, tag: 'UnknownUpstreamFailure' },
      { expected: 404, ownerStatus: 404, poll: true, tag: 'SymmyJobStatusNotFoundProblem' },
      { expected: 403, ownerStatus: 403, poll: true, tag: 'SymmyJobStatusForbiddenProblem' },
      { expected: 503, ownerStatus: 503, poll: true, tag: 'SymmyJobStatusUnavailableProblem' },
    ] as const;
    const privateDetail = 'owner-only diagnostic';
    let ownerCase: (typeof cases)[number] = cases[0];
    const fetchOwner: typeof fetch = (input, init) =>
      Promise.resolve(
        new URL(new Request(input, init).url).pathname.endsWith('/reads/symmy-route-context')
          ? Response.json({
              ...internalRoute,
              allowedOwnerOperations: [internalProductInput.plan.items[0].effects[0].operation],
            })
          : Response.json(
              {
                _tag: ownerCase.tag,
                code: 'code' in ownerCase ? ownerCase.code : undefined,
                detail: privateDetail,
                refusal: 'refusal' in ownerCase ? ownerCase.refusal : undefined,
                retryable: ownerCase.ownerStatus === 503 ? true : undefined,
                status: ownerCase.ownerStatus,
                title: 'Private owner operation',
                type: 'https://ontos.dev/problems/test-owner-operation',
              },
              { headers: { 'content-type': 'application/problem+json' }, status: ownerCase.ownerStatus },
            ),
      );
    const dispatch = makeSymmyGovernedDispatch(Effect.succeed('fresh-action-key'));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        start({
          acquireOwnerAssertion: () =>
            Effect.succeed({
              apiBaseUrl,
              assertion: Redacted.make('fresh-scoped-job-assertion'),
              compositionRevision: revision,
            }),
          dispatch,
          ownerFetch: fetchOwner,
        }),
      ),
      (fixture) => Effect.promise(fixture.dispose),
    );
    for (const entry of cases) {
      ownerCase = entry;
      const response = yield* Effect.promise(() =>
        'poll' in entry
          ? server.request(SYMMY_ROUTES.job.path.replace('{id}', jobId), {
              headers: { 'x-api-key': validKey },
              method: 'GET',
            })
          : server.request(SYMMY_ROUTES.customersBatch.path, {
              ...customersJson(),
              headers: { ...fixtureJson.headers, 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
              method: 'POST',
            }),
      );
      expect(response.status).toBe(entry.expected);
      const body = yield* Effect.promise(() => response.text());
      expect(body).not.toContain(privateDetail);
      expect(body).not.toContain(jobId);
      expect(body).not.toContain(idempotencyKey);
      // The refusing gate is the caller's to read, as a fixed code.
      if ('reason' in entry) {
        expect(JSON.parse(body)).toMatchObject({ reason: entry.reason });
      }
      // A route refusal keeps the fields integrators parsed before the code was added.
      if (entry.expected === 403 && 'reason' in entry) {
        expect(JSON.parse(body)).toMatchObject({
          status: 403,
          type: 'https://ontos.dev/problems/symmy-route-denied',
        });
      }
      if (entry.expected === 401) {
        expect(response.headers.get('www-authenticate')).toContain('ApiKey');
      }
    }
  }),
);

it.effect('logs a correlated defect classification and sanitizes the gateway problem', () =>
  Effect.gen(function* sanitizesDefect() {
    const requestId = 'fixture-c14-request-id';
    const traceId = '0123456789abcdef0123456789abcdef';
    const defect = Cause.combine(Cause.die({ apiKey: validKey }), Cause.die('sensitive-dispatch-details'));
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => start({ defect })),
      (fixture) => Effect.promise(fixture.dispose),
    );
    const get = (correlationId: string, requestTraceId = traceId, edgeHeaders: Record<string, string> = {}) =>
      Effect.promise(() =>
        server.request(SYMMY_ROUTES.adminProducts.path, {
          headers: {
            ...edgeHeaders,
            traceparent: `00-${requestTraceId}-0123456789abcdef-01`,
            'x-api-key': validKey,
            'x-correlation-id': correlationId,
          },
          method: 'GET',
        }),
      );
    const response = yield* get(requestId);
    const text = yield* Effect.promise(() => response.text());
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(text).toContain('GatewayInternalProblem');
    expect(text).not.toContain(validKey);
    expect((yield* get(`before-${validKey}-after`)).status).toBe(500);
    expect((yield* get(validKey, validKey)).status).toBe(500);
    expect((yield* get(requestId, traceId, { 'cf-ray': 'edge-request-id' })).status).toBe(500);
    const errorLogs = server.logs.filter((log) => log.level === 'ERROR');
    expect(errorLogs).toMatchObject(
      [requestId, traceId, 'missing', 'edge-request-id'].map((correlationId) => ({
        annotations: { correlationId },
        message: [expect.any(String), { reasons: ['Die', 'Die'] }],
      })),
    );
    expect(JSON.stringify(server.logs)).not.toContain(validKey);
    expect(JSON.stringify(server.logs)).not.toContain('sensitive-dispatch-details');
  }),
);
