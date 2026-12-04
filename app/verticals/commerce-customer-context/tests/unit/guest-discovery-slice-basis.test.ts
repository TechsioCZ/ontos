import { GuestDiscoverySliceBasisRequestSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  guestDiscoverySliceBasisRead,
  runGuestDiscoverySliceBasis,
} from '../../src/api/guest-discovery-slice-basis.read.ts';
import type { GuestProjectionRequestedTuple } from '../../src/services/guest-projection-basis.ts';

const search = 'commerce.search.discovery-projection';
const assortment = 'commerce.assortment.discovery-build-facts';
const jobKey = 'commerce.search.run-search-projection-work';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const seller = '44444444-4444-4444-8444-444444444444';
const runReference = '55555555-5555-4555-8555-555555555555';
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

const verified = (workloadKey: typeof search | typeof assortment, sourceAppId: string) => {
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
    workloadKey,
  };
  return trustVerifiedGatewayPrincipalContext(
    { ...scope },
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
      workloadKey === search ? { ...claim, workerKey: jobKey } : claim,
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
      registry: { ...tuple, effectiveAt, kind: 'CURRENT', ownerRevision: 'storefront-revision-cz' },
      tuple,
    } as const;
  });

it('pins the two workload keys and rejects B2B, missing Market and caller-selected identity at the wire', () => {
  expect(guestDiscoverySliceBasisRead.descriptor.accessWorkload?.workloads).toEqual([search, assortment]);
  const decode = Schema.decodeUnknownOption(GuestDiscoverySliceBasisRequestSchema);
  expect(decode(request)).toMatchObject({ _tag: 'Some', value: request });
  expect(decode({ ...request, channel: 'B2B' })).toMatchObject({ _tag: 'None' });
  expect(decode({ ...request, marketId: null })).toMatchObject({ _tag: 'None' });
  expect(decode({ ...request, sellingLegalEntityId: principalId })).toMatchObject({ _tag: 'None' });
  expect(decode({ ...request, principalId })).toMatchObject({ _tag: 'None' });
});

it.effect('returns the seller’s material projection basis, not customer admission, for both build sources', () =>
  Effect.gen(function* verifyRead() {
    const direct = yield* runGuestDiscoverySliceBasis(
      request,
      { scope: verified(search, 'commerce-search') },
      ownerFacts,
    );
    const delegated = yield* runGuestDiscoverySliceBasis(
      request,
      { scope: verified(assortment, 'assortment') },
      ownerFacts,
    );
    expect(direct.result).toMatchObject({
      basis: { tuple: { ...request, sellingLegalEntityId: seller, tenantId } },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    });
    expect(delegated.result).toEqual(direct.result);
  }),
);

it.effect('refuses verified workloads from the wrong source and unverified scopes', () =>
  Effect.gen(function* verifyRead() {
    const wrongSource = yield* Effect.flip(
      runGuestDiscoverySliceBasis(request, { scope: verified(assortment, 'commerce-search') }, ownerFacts),
    );
    const unverified = yield* Effect.flip(runGuestDiscoverySliceBasis(request, { scope }, ownerFacts));
    expect(Schema.is(ReadPermissionDenied)(wrongSource)).toBe(true);
    expect(Schema.is(ReadPermissionDenied)(unverified)).toBe(true);
  }),
);
