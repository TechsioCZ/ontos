import {
  GuestDiscoverySliceBasisRequestSchema,
  guestDiscoverySliceBasisOperation,
} from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { executeGuestDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis/client';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Context, DateTime, Effect, Exit, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApi } from 'effect/http-api';
import { expect, it } from 'effect-rstest';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import {
  guestDiscoverySliceBasisRead,
  runGuestDiscoverySliceBasis,
} from '../../src/api/guest-discovery-slice-basis.read.ts';
import { GuestProjectionOwnerFactsUnavailable } from '../../src/integrations/guest-projection-owner-calls.ts';
import type { GuestProjectionRequestedTuple } from '../../src/services/guest-projection-basis.ts';

const search = 'commerce.search.discovery-projection';
const assortment = 'commerce.assortment.discovery-build-facts';
const searchApp = 'commerce-search';
const assortmentApp = 'assortment';
const jobKey = 'commerce.search.run-search-projection-work';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const seller = '44444444-4444-4444-8444-444444444444';
const otherSeller = '88888888-8888-4888-8888-888888888888';
const runReference = '55555555-5555-4555-8555-555555555555';
const notApplicable = 'NOT_APPLICABLE';
const storefrontApplicationId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const scope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-guest-discovery-slice',
  legalEntityId: seller,
  principalId,
  tenantId,
};
const request = {
  channel: 'B2C',
  languageTag: 'cs-CZ',
  marketId: '30000000-0000-4000-8000-000000000001',
  storefrontAppId: 'shop-cz',
} as const;

interface VerifiedOverrides {
  /** Claim fields to replace; a `workerKey` of `null` removes the worker from the claim. */
  readonly claim?: {
    readonly legalEntityScope?: 'optional' | 'required';
    readonly workerKey?: string | null;
  };
  readonly scope?: Partial<OperationalScope>;
}

const verified = (
  workloadKey: typeof search | typeof assortment,
  sourceAppId: string,
  overrides: VerifiedOverrides = {},
) => {
  const claim = {
    admissionInvocationId: '33333333-3333-4333-8333-333333333333',
    bindingIncarnation: seller,
    declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
    entrypointKey: 'commerce.customer-context.api.guest-discovery-slice-basis',
    jobKey,
    legalEntityId: seller,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
    originalPrincipalId: principalId,
    originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
    originalWorkloadKey: search,
    runReference,
    schemaVersion: '1',
    sourceAppId,
    sourceBuildMarker: 'test-build',
    sourceMode: 'worker',
    workerKey: jobKey,
    workloadKey,
    ...overrides.claim,
  };
  return trustVerifiedGatewayPrincipalContext(
    { ...scope, ...overrides.scope },
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
      Object.fromEntries(Object.entries(claim).filter(([, value]) => value !== null)),
    ),
  );
};

const ownerFacts = (caller: OperationalScope, tuple: GuestProjectionRequestedTuple) =>
  Effect.sync(() => {
    const effectiveAt = DateTime.makeUnsafe('2026-12-04T12:00:00Z');
    expect(caller.legalEntityId).toBe(seller);
    expect(tuple).toEqual({ ...request, sellingLegalEntityId: seller, tenantId });
    return {
      evaluatedAt: effectiveAt,
      market: {
        ...tuple,
        associationId: 'market-association-cz',
        associationRevision: 7,
        effectiveAt,
        kind: 'ELIGIBLE',
        marketDefinitionRevisionId: 'revision-cz',
        supportedLocales: ['cs-CZ'],
      },
      registry: {
        ...tuple,
        effectiveAt,
        kind: 'CURRENT',
        ownerRevision: 'storefront-revision-cz',
        storefrontApplicationId: storefrontApplicationId.toUpperCase(),
      },
      tuple,
    } as const;
  });

const ownerFactsNeverRead = () => Effect.die('The owner facts must not be read');

const isPermissionDenied = Schema.is(ReadPermissionDenied);

it('pins the two workload keys and rejects B2B, missing Market and caller-selected identity at the wire', () => {
  expect(guestDiscoverySliceBasisRead.descriptor.accessWorkload?.workloads).toEqual([search, assortment]);
  expect(Context.getOrUndefined(commerceCustomerContextApi.annotations, HttpApi.ParseOptions)).toEqual({
    onExcessProperty: 'error',
  });
  const decode = Schema.decodeUnknownOption(GuestDiscoverySliceBasisRequestSchema, { onExcessProperty: 'error' });
  expect(Option.getOrUndefined(decode(request))).toEqual(request);
  expect(Option.isNone(decode({ ...request, channel: 'B2B' }))).toBe(true);
  expect(Option.isNone(decode({ ...request, marketId: null }))).toBe(true);
  expect(Option.isNone(decode({ ...request, sellingLegalEntityId: principalId }))).toBe(true);
  expect(Option.isNone(decode({ ...request, principalId }))).toBe(true);
});

it.effect('decodes an eligible HTTP response and rejects excess fields at every level', () =>
  Effect.gen(function* verifyWireResponse() {
    const validUntil = '2026-12-05T12:00:00.000Z';
    const basis = {
      basisKey: `v1:${'a'.repeat(64)}`,
      interval: { validUntil },
      revisions: {
        marketAssociationId: 'market-association-cz',
        marketAssociationRevision: 7,
        marketDefinitionRevisionId: 'revision-cz',
        registryOwnerRevision: 'storefront-revision-cz',
      },
      storefrontApplicationId,
      tuple: { ...request, sellingLegalEntityId: seller, tenantId },
    };
    const { storefrontApplicationId: _omitted, ...basisWithoutApplication } = basis;
    const response = { basis, outcome: 'ELIGIBLE_PROJECTION_BASIS' };
    const authorization = 'Bearer test-assertion';
    const execute = <Body>(body: Body) =>
      executeGuestDiscoverySliceBasisWithAuthorization(request, authorization, scope.correlationId, {
        baseUrl: 'https://customer-context.example',
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
          expect(new Request(input, init).headers.get('authorization')).toBe(authorization);
          return Promise.resolve(Response.json(body));
        }),
      );
    expect(yield* execute(response)).toEqual({
      ...response,
      basis: { ...basis, interval: { validUntil: DateTime.makeUnsafe(validUntil) } },
    });
    const failures = yield* Effect.forEach(
      [
        { ...response, principalId },
        { ...response, basis: { ...basis, principalId } },
        { ...response, basis: { ...basis, interval: { ...basis.interval, principalId } } },
        { ...response, basis: { ...basis, revisions: { ...basis.revisions, principalId } } },
        { ...response, basis: { ...basis, tuple: { ...basis.tuple, principalId } } },
        { ...response, basis: basisWithoutApplication },
        { ...response, basis: { ...basis, storefrontApplicationId: storefrontApplicationId.toUpperCase() } },
        { ...response, basis: { ...basis, storefrontApplicationId: request.storefrontAppId } },
      ],
      (body) => Effect.exit(execute(body)),
    );
    expect(failures.map(Exit.isFailure)).toEqual([true, true, true, true, true, true, true, true]);
  }),
);

it('declares the read under the identity of the published operation', () => {
  const { descriptor } = guestDiscoverySliceBasisRead;
  const { provider } = guestDiscoverySliceBasisOperation;
  expect(descriptor.owningModuleKey).toBe(provider.moduleId);
  expect(descriptor.readKey).toBe(provider.entrypointKey);
  expect(descriptor.schemaVersion).toBe(provider.schemaVersion);
  expect(descriptor.entrypoint.entrypointKey).toBe(descriptor.readKey);
});

it.effect(
  'returns the seller’s material projection basis with the owner application UUID, not customer admission',
  () =>
    Effect.gen(function* verifyRead() {
      const direct = yield* runGuestDiscoverySliceBasis(request, { scope: verified(search, searchApp) }, ownerFacts);
      const delegated = yield* runGuestDiscoverySliceBasis(
        request,
        { scope: verified(assortment, assortmentApp) },
        ownerFacts,
      );
      expect(Object.keys(direct.result).toSorted()).toEqual(['basis', 'outcome']);
      expect(direct.result.outcome).toBe('ELIGIBLE_PROJECTION_BASIS');
      if (direct.result.outcome !== 'ELIGIBLE_PROJECTION_BASIS') {
        return;
      }
      expect(direct.result.basis.tuple).toEqual({ ...request, sellingLegalEntityId: seller, tenantId });
      expect(direct.result.basis.storefrontApplicationId).toBe(storefrontApplicationId);
      const forbiddenBasisKeys = new Set([
        'evaluatedAt',
        'guestEvidence',
        'subject',
        'sellingLegalEntityId',
        'tenantId',
      ]);
      expect(Object.keys(direct.result.basis).filter((key) => forbiddenBasisKeys.has(key))).toEqual([]);
      expect(direct.evidence.resultCount).toBe(1);
      expect(delegated.result).toEqual(direct.result);
    }),
);

it.effect('refuses verified workloads from the wrong source and unverified scopes', () =>
  Effect.gen(function* verifyRead() {
    const wrongSource = yield* Effect.flip(
      runGuestDiscoverySliceBasis(request, { scope: verified(assortment, searchApp) }, ownerFactsNeverRead),
    );
    const unverified = yield* Effect.flip(runGuestDiscoverySliceBasis(request, { scope }, ownerFactsNeverRead));
    expect(isPermissionDenied(wrongSource)).toBe(true);
    expect(isPermissionDenied(unverified)).toBe(true);
  }),
);

it.effect('takes the seller only from a claim that matches the scope and requires a seller-scoped claim', () =>
  Effect.gen(function* verifyRead() {
    const otherScopeSeller = yield* Effect.flip(
      runGuestDiscoverySliceBasis(
        request,
        { scope: verified(search, searchApp, { scope: { legalEntityId: otherSeller } }) },
        ownerFactsNeverRead,
      ),
    );
    const optionalScope = yield* Effect.flip(
      runGuestDiscoverySliceBasis(
        request,
        { scope: verified(search, searchApp, { claim: { legalEntityScope: 'optional' } }) },
        ownerFactsNeverRead,
      ),
    );
    expect(isPermissionDenied(otherScopeSeller)).toBe(true);
    expect(isPermissionDenied(optionalScope)).toBe(true);
  }),
);

it.effect('requires the originating Search worker in both admitted workload claims', () =>
  Effect.gen(function* verifyRead() {
    const denied = yield* Effect.forEach(
      [
        verified(search, searchApp, { claim: { workerKey: null } }),
        verified(search, searchApp, { claim: { workerKey: 'unrelated-worker' } }),
        verified(assortment, assortmentApp, { claim: { workerKey: null } }),
        verified(assortment, assortmentApp, { claim: { workerKey: 'unrelated-worker' } }),
      ],
      (verifiedScope) =>
        Effect.flip(runGuestDiscoverySliceBasis(request, { scope: verifiedScope }, ownerFactsNeverRead)),
    );
    expect(denied.map(isPermissionDenied)).toEqual([true, true, true, true]);
  }),
);

it.effect('maps unavailable and not applicable owner facts to outcomes without a result', () =>
  Effect.gen(function* verifyRead() {
    const unavailable = yield* runGuestDiscoverySliceBasis(request, { scope: verified(search, searchApp) }, () =>
      Effect.fail(new GuestProjectionOwnerFactsUnavailable({ reason: 'down' })),
    );
    const absent = yield* runGuestDiscoverySliceBasis(
      request,
      { scope: verified(search, searchApp) },
      (_caller: OperationalScope, tuple: GuestProjectionRequestedTuple) =>
        Effect.succeed({
          evaluatedAt: DateTime.makeUnsafe('2026-12-04T12:00:00Z'),
          market: { kind: notApplicable },
          registry: { kind: notApplicable },
          tuple,
        } as const),
    );
    expect(unavailable.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    expect(unavailable.evidence.resultCount).toBe(0);
    expect(absent.result).toEqual({ outcome: notApplicable });
    expect(absent.evidence.resultCount).toBe(0);
  }),
);
