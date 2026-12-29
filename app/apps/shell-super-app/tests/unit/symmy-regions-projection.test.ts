import {
  CurrentMarketCatalogRequestSchema,
  CurrentMarketCatalogResponseSchema,
} from '@app/commerce-market-catalog/api/client';
import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesSuccessSchema,
} from '@app/pricing-contracts/current-supported-currencies';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { SymmyInternalRegionsProjectionSchema } from '../../api/symmy/regions-projection-contract.ts';
import {
  projectSymmyRegions,
  SymmyRegionsProjectionConfigurationSchema,
  SymmyRegionsProjectionError,
  SymmyRegionsProjectionScopeSchema,
} from '../../api/symmy/regions-projection.ts';
import type { AcquireSymmyRegionOwnerAssertion } from '../../api/symmy/regions-projection.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const marketId = '33333333-3333-4333-8333-333333333333';
const revisionId = '44444444-4444-4444-8444-444444444444';
const supportRootId = '55555555-5555-4555-8555-555555555555';
const supportRevisionId = '66666666-6666-4666-8666-666666666666';
const compositionRevision = 'a'.repeat(64);
const scope = Schema.decodeUnknownSync(SymmyRegionsProjectionScopeSchema)({
  issuerId: 'internal-source-a',
  legalEntityId,
  route: { integrationRouteId: 'internal-route-a', tenantId },
  sourceNamespace: 'fixture-cz',
});
const marketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: marketId,
  resourceType: 'commerce.market-catalog.market',
  tenantId,
} as const;
const configuration = Schema.decodeUnknownSync(SymmyRegionsProjectionConfigurationSchema)({
  routes: [
    {
      ...scope,
      regions: [
        { currencyCode: 'CZK', marketRef, sourceRegionId: 'source-region-b' },
        { currencyCode: 'CZK', marketRef, sourceRegionId: 'source-region-a' },
      ],
    },
    {
      ...scope,
      issuerId: 'internal-source-b',
      regions: [{ currencyCode: 'CZK', marketRef, sourceRegionId: 'source-region-a' }],
    },
  ],
  schemaVersion: 1,
});

const ModeSchema = Schema.Literals([
  'current',
  'currency_absent',
  'currency_unavailable',
  'foreign_tenant',
  'market_missing',
  'regional',
  'forbidden',
]);
type Mode = typeof ModeSchema.Type;

const marketResponse = (at: string, mode: Mode) =>
  Schema.encodeSync(CurrentMarketCatalogResponseSchema)(
    Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
      associations: [],
      completenessEvidence: {
        observedAt: at,
        ownerRevision: 'current-market-catalog:r7',
        scope: { kind: 'EXACT_PREDICATE', predicateRef: `markets:${tenantId}:${legalEntityId}` },
      },
      markets:
        mode === 'market_missing'
          ? []
          : [
              {
                channels: ['B2C'],
                definitionRevisionRef: {
                  moduleId: 'commerce.market-catalog',
                  resourceId: revisionId,
                  resourceType: 'commerce.market-catalog.market-definition-revision',
                  tenantId,
                },
                effectivePeriod: { startsAt: at },
                jurisdictions: [{ code: 'CZ', kind: mode === 'regional' ? 'REGION' : 'COUNTRY' }],
                lifecycle: 'ACTIVE',
                marketCode: 'CZ_NATIVE',
                marketRef,
                purpose: 'Explicit native Market purpose; never used as a display name.',
                revision: 7,
                sellingLegalEntityRef: {
                  moduleId: 'core.identity',
                  resourceId: legalEntityId,
                  resourceType: 'core.identity.legal-entity',
                  tenantId,
                },
                supportedLocales: ['cs-CZ'],
              },
            ],
      observedAt: at,
    }),
  );

const currencyResponse = (effectiveAt: string, mode: Mode) => {
  const currentTenant = mode === 'foreign_tenant' ? '77777777-7777-4777-8777-777777777777' : tenantId;
  const supportRootRef = {
    moduleId: 'commerce.pricing',
    resourceId: supportRootId,
    resourceType: 'commerce.pricing.currency-support',
    tenantId: currentTenant,
  };
  const supportRevisionRef = {
    moduleId: 'commerce.pricing',
    resourceId: supportRevisionId,
    resourceType: 'commerce.pricing.currency-support-revision',
    supportRootId,
    tenantId: currentTenant,
  };
  const verificationRef = 'internal-currency-proof:r1';
  return Schema.encodeSync(CurrentSupportedCurrenciesSuccessSchema)(
    Schema.decodeUnknownSync(CurrentSupportedCurrenciesSuccessSchema)({
      completenessEvidence: {
        observedAt: effectiveAt,
        ownerRevision: supportRevisionId,
        scope: { kind: 'EXACT_PREDICATE', predicateRef: `currencies:${currentTenant}` },
      },
      currentnessEvidence: {
        evaluatedAt: effectiveAt,
        evaluationMode: 'CURRENT_WITH_REVALIDATION',
        observedAt: effectiveAt,
        revalidatedAt: effectiveAt,
        scheduleRevision: 1,
        supportRevisionRef,
        supportRootRef,
      },
      effectiveAt,
      effectivePeriod: { effectiveFrom: effectiveAt, effectiveTo: null },
      factProofs: [{ factRef: supportRootId, factRevisionRef: supportRevisionId, verificationRef }],
      generation: 1,
      observedAt: effectiveAt,
      outcome: 'SUPPORTED_CURRENCIES_CURRENT',
      pricingRevision: 'pricing-r1',
      scheduleRevision: 1,
      supportedCurrencies: mode === 'currency_absent' ? ['EUR'] : ['CZK', 'EUR'],
      supportRevisionRef,
      supportRootRef,
      tenantId: currentTenant,
      verificationRef,
    }),
  );
};

const fixture = (mode: Mode = 'current') => {
  const requests: Request[] = [];
  const acquisitions: Parameters<AcquireSymmyRegionOwnerAssertion>[0][] = [];
  let randomSequence = 0;
  const crypto = SecureRandom.make((size) => {
    randomSequence += 1;
    return new Uint8Array(size).fill(randomSequence);
  });
  const acquire: AcquireSymmyRegionOwnerAssertion = (target) => {
    acquisitions.push(target);
    return Effect.succeed({
      apiBaseUrl: `https://owner.example.test/${target.audience}-api`,
      assertion: Redacted.make(`internal-owner-assertion-${acquisitions.length}`),
      compositionRevision,
    });
  };
  const fakeFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const at = '1970-01-01T00:00:00.000Z';
    if (new URL(request.url).pathname.endsWith('/reads/current-market-catalog')) {
      return Promise.resolve(
        mode === 'forbidden'
          ? Response.json(
              {
                _tag: 'CurrentMarketCatalogForbiddenProblem',
                detail: 'The owner refuses this operation.',
                status: 403,
                title: 'Forbidden',
                type: 'https://ontos.dev/problems/market-forbidden',
              },
              { headers: { 'content-type': 'application/problem+json' }, status: 403 },
            )
          : Response.json(marketResponse(at, mode)),
      );
    }
    return Promise.resolve(
      mode === 'currency_unavailable'
        ? Response.json({
            code: 'currency_support_unavailable',
            outcome: 'SUPPORTED_CURRENCIES_UNAVAILABLE',
            reason: 'Unavailable',
            retryable: true,
          })
        : Response.json(currencyResponse(at, mode)),
    );
  };
  return { acquire, acquisitions, crypto, fakeFetch, requests };
};

const runProjectionPage = (
  current: ReturnType<typeof fixture>,
  page: { readonly limit: number; readonly offset: number; readonly q?: string },
  selected = configuration,
  selectedScope = scope,
) =>
  TestClock.setTime(0).pipe(
    Effect.andThen(
      projectSymmyRegions(
        { compositionRevision, configuration: selected, page, scope: selectedScope },
        current.acquire,
      ),
    ),
    Effect.provideService(SecureRandom.SecureRandom, current.crypto),
    Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
  );
const runProjection = (current: ReturnType<typeof fixture>, selected = configuration, selectedScope = scope) =>
  runProjectionPage(current, { limit: 1, offset: 0 }, selected, selectedScope);
const searchRegions = (q: string, limit = 50, offset = 0, mode: Mode = 'current') =>
  runProjectionPage(fixture(mode), { limit, offset, q });

describe('Symmy internal CZ region projection', () => {
  it.effect('uses fresh public owner assertions and stable issuer-scoped source identities with truthful paging', () =>
    Effect.gen(function* stableRegionProjection() {
      const current = fixture();
      const result = yield* runProjection(current);
      expect(Schema.is(Schema.toType(SymmyInternalRegionsProjectionSchema))(result)).toBe(true);
      expect(result.count).toBe(2);
      expect(result.regions).toMatchObject([
        {
          country_codes: ['CZ'],
          currency_code: 'CZK',
          market_code: 'CZ_NATIVE',
          marketRef,
          source_record_id: 'source-region-a',
        },
      ]);
      expect(result.regions[0]?.id).toMatch(/^~c14r1\.[\w-]{43}$/u);
      expect(result.unsupported_fields).toContain('payment_providers');
      expect(result.regions[0]).not.toHaveProperty('name');
      expect(result.regions[0]).not.toHaveProperty('tax_rate');
      const first = yield* Effect.fromNullishOr(current.requests[0]).pipe(Effect.orDie);
      const marketPayload = yield* Schema.decodeUnknownEffect(CurrentMarketCatalogRequestSchema)(
        yield* Effect.promise(() => first.clone().json()),
      );
      expect(DateTime.formatIso(marketPayload.at)).toBe('1970-01-01T00:00:00.000Z');
      const second = yield* Effect.fromNullishOr(current.requests[1]).pipe(Effect.orDie);
      const currencyPayload = yield* Schema.decodeUnknownEffect(CurrentSupportedCurrenciesRequestSchema)(
        yield* Effect.promise(() => second.clone().json()),
      );
      expect(currencyPayload).toEqual({ effectiveAt: '1970-01-01T00:00:00.000Z', tenantId });
      expect(current.acquisitions).toEqual([
        { audience: 'commerce-market-catalog', legalEntityId },
        { audience: 'pricing' },
      ]);
      expect(current.requests.map((request) => request.headers.get('authorization'))).toEqual([
        'Bearer internal-owner-assertion-1',
        'Bearer internal-owner-assertion-2',
      ]);
      expect(
        current.requests.every(
          (request) => request.headers.get('x-ontos-composition-revision') === compositionRevision,
        ),
      ).toBe(true);
      const next = yield* projectSymmyRegions(
        { compositionRevision, configuration, page: { limit: 1, offset: 1 }, scope },
        current.acquire,
      ).pipe(
        Effect.provideService(SecureRandom.SecureRandom, current.crypto),
        Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      );
      expect(next.count).toBe(2);
      expect(next.regions.map(({ source_record_id }) => source_record_id)).toEqual(['source-region-b']);
      expect(current.acquisitions).toHaveLength(4);
      expect(new Set(current.requests.map((request) => request.headers.get('x-correlation-id'))).size).toBe(4);
    }),
  );
  it.effect('separates equal Region literals from independently authorized source routes', () =>
    Effect.gen(function* qualifiedRegionIdentifiers() {
      const primary = yield* runProjection(fixture());
      const repeated = yield* runProjection(fixture());
      const secondary = yield* runProjection(
        fixture(),
        configuration,
        yield* Schema.decodeUnknownEffect(SymmyRegionsProjectionScopeSchema)({
          ...scope,
          issuerId: 'internal-source-b',
        }),
      );
      expect(primary.regions[0]?.id).toBe(repeated.regions[0]?.id);
      expect(primary.regions[0]?.id).not.toBe(secondary.regions[0]?.id);
      expect(primary.regions[0]).toHaveProperty('source_record_id', 'source-region-a');
      expect(secondary.regions[0]).toHaveProperty('source_record_id', 'source-region-a');
    }),
  );

  it.effect('keeps only the Regions whose source key, Market code or currency contains q, before paging', () =>
    Effect.gen(function* regionSearch() {
      const byKey = yield* searchRegions('region-b');
      expect(byKey.count).toBe(1);
      expect(byKey.regions.map(({ source_record_id }) => source_record_id)).toEqual(['source-region-b']);
      const otherCase = yield* searchRegions('SOURCE-REGION-A');
      expect(otherCase.regions.map(({ source_record_id }) => source_record_id)).toEqual(['source-region-a']);
      const byMarket = yield* searchRegions('cz_native', 1, 1);
      expect(byMarket.count).toBe(2);
      expect(byMarket.regions.map(({ source_record_id }) => source_record_id)).toEqual(['source-region-b']);
      const byCurrency = yield* searchRegions('czk');
      expect(byCurrency.count).toBe(2);
      const none = yield* searchRegions('no-such-region');
      expect(none.count).toBe(0);
      expect(none.regions).toEqual([]);
      const pastTheEnd = yield* searchRegions('region', 50, 2);
      expect(pastTheEnd.count).toBe(2);
      expect(pastTheEnd.regions).toEqual([]);
    }),
  );
  it.effect('treats q as a plain substring, not a pattern', () =>
    Effect.gen(function* regionSearchIsLiteral() {
      const result = yield* searchRegions('.*');
      expect(result.count).toBe(0);
    }),
  );
  it.effect('fails a broken mapping even when q would exclude it', () =>
    Effect.gen(function* regionSearchDoesNotHideMappingFailures() {
      const error = yield* searchRegions('no-such-region', 50, 0, 'market_missing').pipe(Effect.flip);
      expect(error).toMatchObject({ reason: 'market_missing' });
    }),
  );

  for (const [mode, reason] of [
    ['currency_absent', 'currency_absent'],
    ['currency_unavailable', 'owner_unavailable'],
    ['foreign_tenant', 'owner_unavailable'],
    ['market_missing', 'market_missing'],
    ['regional', 'unsupported_jurisdiction'],
    ['forbidden', 'owner_forbidden'],
  ] as const) {
    it.effect(`preserves ${mode} without inventing a Region or an empty success`, () =>
      Effect.gen(function* regionNegativeProof() {
        const current = fixture(mode);
        const error = yield* runProjection(current).pipe(Effect.flip);
        expect(error).toBeInstanceOf(SymmyRegionsProjectionError);
        expect(error).toMatchObject({ reason });
      }),
    );
  }

  it.effect('rejects foreign route configuration and ambiguous exact mappings before any owner call', () =>
    Effect.gen(function* routeConfigurationProof() {
      const current = fixture();
      const configured = yield* Effect.fromNullishOr(configuration.routes[0]).pipe(Effect.orDie);
      const foreign = yield* Schema.decodeUnknownEffect(SymmyRegionsProjectionConfigurationSchema)({
        routes: [{ ...configured, issuerId: 'internal-source-b' }],
        schemaVersion: 1,
      });
      const missing = yield* runProjection(current, foreign).pipe(Effect.flip);
      expect(missing).toMatchObject({ reason: 'source_scope_mismatch' });
      const ambiguous = yield* runProjection(current, { routes: [configured, configured], schemaVersion: 1 }).pipe(
        Effect.flip,
      );
      expect(ambiguous).toMatchObject({ reason: 'source_scope_mismatch' });
      expect(current.acquisitions).toHaveLength(0);
      expect(current.requests).toHaveLength(0);
    }),
  );

  it.effect('rejects cross-Tenant configured Market references before acquiring any credentials', () =>
    Effect.gen(function* foreignMarketConfiguration() {
      const current = fixture();
      const invalid = {
        ...configuration,
        routes: configuration.routes.map((configured) => ({
          ...configured,
          regions: configured.regions.map((region) => ({
            ...region,
            marketRef: { ...region.marketRef, tenantId: '77777777-7777-4777-8777-777777777777' },
          })),
        })),
      };
      const error = yield* runProjection(current, invalid).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: 'configuration_invalid' });
      expect(current.acquisitions).toHaveLength(0);
      expect(current.requests).toHaveLength(0);
    }),
  );

  it.effect('refuses a fresh assertion from a different release before forwarding it to an owner', () =>
    Effect.gen(function* releaseBoundRegions() {
      const current = fixture();
      const acquire: AcquireSymmyRegionOwnerAssertion = (target) =>
        current
          .acquire(target)
          .pipe(Effect.map((credential) => ({ ...credential, compositionRevision: 'b'.repeat(64) })));
      const error = yield* projectSymmyRegions(
        { compositionRevision, configuration, page: { limit: 1, offset: 0 }, scope },
        acquire,
      ).pipe(
        Effect.flip,
        Effect.provideService(SecureRandom.SecureRandom, current.crypto),
        Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      );
      expect(error).toMatchObject({ reason: 'owner_unavailable' });
      expect(current.acquisitions).toHaveLength(1);
      expect(current.requests).toHaveLength(0);
    }),
  );
});
