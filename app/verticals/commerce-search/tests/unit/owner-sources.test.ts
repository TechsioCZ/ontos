import { SealGuestDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/seal-guest-discovery-coverage';
import { CatalogSearchPricingRequestSchema } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSearchSelectionsRequestSchema } from '@app/catalog-selection-contracts/catalog-search-selections';
import { CatalogSearchSourceRequestSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import { GuestDiscoverySliceBasisRequestSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import type { GatewayDelegationRequest } from '@app/shared-contracts/gateway-context-server';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClientError } from 'effect/http';

import { makeDiscoveryBuildSources } from '../../src/projection/owner-sources/clients.ts';
import {
  discoveryBuildOperationRequirements,
  discoveryBuildWorkloadCalls,
} from '../../src/projection/owner-sources/requirements.ts';

const workerKey = 'commerce.search.run-search-projection-work';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const correlation = 'projection-correlation';
const correlationHeader = 'x-correlation-id';
const marketId = '30000000-0000-4000-8000-000000000001';
const tenantId = '10000000-0000-4000-8000-000000000001';
const slice = { channel: 'B2C', languageTag: 'cs-CZ', marketId, storefrontAppId: 'shop-cz' };
const delivery = {
  attemptNumber: 1,
  claimId: tenantId,
  compositionRevision: 'admitted-release',
  consumerModuleKey: 'commerce.search',
  deliveryId: marketId,
  domainEventId: legalEntityId,
  legalEntityScope: 'required',
  messageId: '40000000-0000-4000-8000-000000000001',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey,
} as const;
const context = attestOutboxWorkerHandlerContext({ ...delivery, correlationId: correlation });

const unavailable = { _tag: 'UNAVAILABLE' } as const;

const expected = [
  ['commerce-customer-context', 'commerce.customer-context', 'b2b-discovery-counterparties'],
  ['commerce-customer-context', 'commerce.customer-context', 'b2b-discovery-slice-basis'],
  ['catalog', 'commerce.catalog', 'catalog-search-source'],
  ['catalog', 'commerce.catalog', 'catalog-search-pricing'],
  ['catalog', 'commerce.catalog', 'catalog-search-selections'],
  ['assortment', 'commerce.assortment', 'seal-counterparty-discovery-coverage'],
  ['assortment', 'commerce.assortment', 'seal-guest-discovery-coverage'],
  ['commerce-customer-context', 'commerce.customer-context', 'guest-discovery-slice-basis'],
] as const;

it('registers exactly the seller-scoped owner reads of the Guest and company indexes for the Search worker', () => {
  expect(discoveryBuildWorkloadCalls).toEqual(
    expected.map(([audience, moduleId, read]) => ({
      audience,
      declarationKey: `${moduleId}.${read}.read`,
      entrypointKey: `${moduleId}.api.${read}`,
      jobKey: workerKey,
      legalEntityScope: 'required',
      schemaVersion: '1',
      workerKey,
      workloadKey: 'commerce.search.discovery-projection',
    })),
  );
  expect(discoveryBuildOperationRequirements).toEqual(
    expected.map(([, moduleId, read]) => ({
      callers: [{ declarationKey: `${moduleId}.${read}.read`, kind: 'workload', legalEntityScope: 'subject' }],
      condition: 'commerce.search.condition.discovery-projection-required',
      entrypointKey: workerKey,
      evidence: [`${moduleId}.evidence.${read}`],
      key: `commerce.search.requirement.${read}`,
      provider: { entrypointKey: `${moduleId}.api.${read}`, moduleId, schemaVersion: '1' },
    })),
  );
});

it.effect('acquires a fresh worker assertion for every execution and sends only that authority to the owner', () =>
  Effect.gen(function* exerciseOwnerSources() {
    const delegation: GatewayDelegationRequest[] = [];
    const requests: Request[] = [];
    const sources = makeDiscoveryBuildSources({ context, legalEntityId }, (request) =>
      Effect.sync(() => {
        const attempt = delegation.push(request);
        return {
          apiBaseUrl: `https://${request.audience}.example.test/owner-api`,
          authorization: `Bearer delegated-${attempt}` as const,
          compositionRevision: 'resolved-release',
          expiresAt: 1_800_000_000,
        };
      }),
    );
    const catalogInput = yield* Schema.decodeUnknownEffect(CatalogSearchSourceRequestSchema)({
      _tag: 'ROOT',
      limit: 2,
      locale: 'cs-CZ',
    });
    const batch = {
      expectedBasis: {
        incarnation: delivery.messageId,
        inventoryEpoch: '1',
        locale: 'cs-CZ',
        schemaVersion: '1',
        sourceEpoch: '2',
        tenantId,
      },
      productRefs: [
        { moduleId: 'commerce.catalog', resourceId: marketId, resourceType: 'commerce.catalog.product', tenantId },
      ],
    };
    const selectionsInput = yield* Schema.decodeUnknownEffect(CatalogSearchSelectionsRequestSchema)(batch);
    const pricingInput = yield* Schema.decodeUnknownEffect(CatalogSearchPricingRequestSchema)({
      ...batch,
      amount: '1',
    });
    const coverageInput = yield* Schema.decodeUnknownEffect(SealGuestDiscoveryCoverageRequestSchema)({
      seal: { digest: `v1-${'a'.repeat(64)}`, setId: tenantId },
      slice,
      step: 'STATUS',
    });
    const sliceInput = yield* Schema.decodeUnknownEffect(GuestDiscoverySliceBasisRequestSchema)(slice);
    const answers = [
      unavailable,
      { kind: 'incomplete' },
      { kind: 'unavailable' },
      { outcome: 'STALE', step: 'STATUS' },
      { outcome: 'NOT_APPLICABLE' },
    ];
    const fetch: typeof globalThis.fetch = (input, init) => {
      const attempt = requests.push(new Request(input, init));
      return Promise.resolve(Response.json(answers[(attempt - 1) % answers.length]));
    };
    const calls = Effect.all([
      sources.catalog(catalogInput),
      sources.catalogPricing(pricingInput),
      sources.catalogSelections(selectionsInput),
      sources.coverage(coverageInput),
      sources.sliceBasis(sliceInput),
    ]).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(yield* calls).toEqual(answers);
    expect(yield* calls).toEqual(answers);
    // The Guest build reads, in the order the sources were called.
    const guestReads = [
      'catalog-search-source',
      'catalog-search-pricing',
      'catalog-search-selections',
      'seal-guest-discovery-coverage',
      'guest-discovery-slice-basis',
    ];
    const guest = guestReads.flatMap((read) => expected.filter((entry) => entry[2] === read));
    const destinations = [...guest, ...guest];
    expect(delegation).toEqual(
      destinations.map(([audience, moduleId, read]) => ({
        audience,
        callingAppId: 'commerce-search',
        legalEntityScope: 'subject',
        requestCorrelation: correlation,
        subject: {
          _tag: 'RegisteredWorkload',
          context,
          declarationKey: `${moduleId}.${read}.read`,
          legalEntityId,
          operationRequirementKey: `commerce.search.requirement.${read}`,
        },
      })),
    );
    expect(
      requests.map(({ headers, url }) => ({
        authorization: headers.get('authorization'),
        correlation: headers.get(correlationHeader),
        revision: headers.get('x-ontos-composition-revision'),
        url,
      })),
    ).toEqual(
      destinations.map(([audience, , read], index) => ({
        authorization: `Bearer delegated-${index + 1}`,
        correlation,
        revision: 'resolved-release',
        url: `https://${audience}.example.test/owner-api/reads/${read}`,
      })),
    );
  }),
);

it.effect('uses the delivery message ID for both delegation and the owner read when correlation is omitted', () =>
  Effect.gen(function* exerciseMessageCorrelation() {
    const delegation: string[] = [];
    const requests: Request[] = [];
    const sources = makeDiscoveryBuildSources(
      { context: attestOutboxWorkerHandlerContext(delivery), legalEntityId },
      (request) =>
        Effect.sync(() => {
          delegation.push(request.requestCorrelation);
          return {
            apiBaseUrl: `https://${request.audience}.example.test/owner-api`,
            authorization: 'Bearer delegated-message' as const,
            compositionRevision: 'resolved-release',
            expiresAt: 1_800_000_000,
          };
        }),
    );
    const input = yield* Schema.decodeUnknownEffect(CatalogSearchSourceRequestSchema)({
      _tag: 'ROOT',
      limit: 2,
      locale: 'cs-CZ',
    });
    const fetch: typeof globalThis.fetch = (url, init) => {
      requests.push(new Request(url, init));
      return Promise.resolve(Response.json(unavailable));
    };
    yield* sources.catalog(input).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

    expect(delegation).toEqual([delivery.messageId]);
    expect(requests.map(({ headers }) => headers.get(correlationHeader))).toEqual([delivery.messageId]);
  }),
);

const problem = (status: number) => ({
  detail: 'owner detail',
  retryable: true,
  status,
  title: 'Owner problem',
  type: `https://owner.example.test/problems/${status}`,
});
const catalogSources = () =>
  makeDiscoveryBuildSources({ context, legalEntityId }, () =>
    Effect.succeed({
      apiBaseUrl: 'https://catalog.example.test/owner-api',
      authorization: 'Bearer delegated' as const,
      compositionRevision: 'resolved-release',
      expiresAt: 1_800_000_000,
    }),
  );
const failedCatalogRead = (fetch: typeof globalThis.fetch) =>
  Schema.decodeUnknownEffect(CatalogSearchSourceRequestSchema)({ _tag: 'ROOT', limit: 2, locale: 'cs-CZ' }).pipe(
    Effect.flatMap((input) => catalogSources().catalog(input)),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.flip,
  );

it.effect(
  'classifies every status an owner answers where its client returns it, and keeps that failure as the cause',
  () =>
    Effect.gen(function* classifyOwnerStatuses() {
      const classes = [
        [400, 'INVALID'],
        [401, 'REFUSED'],
        [403, 'REFUSED'],
        [404, 'NOT_FOUND'],
        [405, 'INVALID'],
        [409, 'CONFLICT'],
        [410, 'NOT_FOUND'],
        [411, 'INVALID'],
        [422, 'REFUSED'],
        [428, 'CONFLICT'],
        [429, 'UNAVAILABLE'],
        [500, 'INTERNAL'],
        [502, 'UNAVAILABLE'],
        [503, 'UNAVAILABLE'],
        [504, 'TIMEOUT'],
        [418, 'UNKNOWN'],
      ] as const;
      for (const [status, failure] of classes) {
        const answer = yield* failedCatalogRead(() =>
          Promise.resolve(
            Response.json(problem(status), { headers: { 'content-type': 'application/problem+json' }, status }),
          ),
        );
        expect(answer, String(status)).toMatchObject({
          code: 'core_search_projection_unavailable',
          failure,
          owner: 'catalog',
        });
        // The owner's own failure stays the cause: here the client's status error with the owner's response.
        expect(HttpClientError.isHttpClientError(answer.cause), String(status)).toBe(true);
      }
      const declared = yield* failedCatalogRead(() =>
        Promise.resolve(
          Response.json(
            { ...problem(503), _tag: 'CatalogSearchSourceUnavailableProblem' },
            { headers: { 'content-type': 'application/problem+json' }, status: 503 },
          ),
        ),
      );
      expect(declared.cause).toMatchObject(problem(503));
    }),
);

it.effect('classifies an owner that cannot be reached as unavailable and a malformed answer as invalid', () =>
  Effect.gen(function* classifyTransport() {
    const unreachable = yield* failedCatalogRead(() => Promise.reject(new TypeError('connection refused')));
    expect(unreachable).toMatchObject({ failure: 'UNAVAILABLE', owner: 'catalog' });
    expect(HttpClientError.isHttpClientError(unreachable.cause)).toBe(true);
    const malformed = yield* failedCatalogRead(() => Promise.resolve(Response.json({ unexpected: true })));
    expect(malformed).toMatchObject({ failure: 'INVALID', owner: 'catalog' });
  }),
);
