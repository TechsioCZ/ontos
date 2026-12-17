import { B2bDiscoverySliceBasisRequestSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { b2bDiscoverySliceBasisRead, runB2bDiscoverySliceBasis } from '../../src/api/b2b-discovery-slice-basis.read.ts';
import { readB2bProjectionOwnerFacts } from '../../src/integrations/b2b-projection-owner-calls.ts';
import { GuestProjectionSourceRefused } from '../../src/integrations/guest-projection-owner-calls.ts';
import type { B2bProjectionOwnerPorts } from '../../src/integrations/b2b-projection-owner-calls.ts';
import {
  b2bProjectionBasisEntrypoint,
  b2bProjectionOperationRequirements,
  guestProjectionJobKey,
} from '../../src/integrations/guest-projection-requirements.ts';
import {
  assessB2bDiscoveryBasis,
  assessGuestProjectionBasis,
  guestMaterialBasisKey,
} from '../../src/services/guest-projection-basis.ts';
import type { GuestProjectionBasisFacts } from '../../src/services/guest-projection-basis.ts';

const search = 'commerce.search.discovery-projection';
const assortment = 'commerce.assortment.discovery-build-facts';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const seller = '44444444-4444-4444-8444-444444444444';
const runReference = '55555555-5555-4555-8555-555555555555';
const storefrontApplicationId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const compositionRevision = 'c'.repeat(64);
const request = {
  channel: 'B2B',
  languageTag: 'cs-CZ',
  marketId: '30000000-0000-4000-8000-000000000001',
  storefrontAppId: 'b2b-shop',
} as const;
const tuple = { ...request, sellingLegalEntityId: seller, tenantId } as const;
const scope: OperationalScope = {
  authContextRef: `job:${guestProjectionJobKey}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-b2b-discovery-slice',
  legalEntityId: seller,
  principalId,
  tenantId,
};

const verified = (overrides: { readonly declarationKey?: string; readonly entrypointKey?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    scope,
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '33333333-3333-4333-8333-333333333333',
      bindingIncarnation: seller,
      declarationKey: overrides.declarationKey ?? 'commerce.customer-context.b2b-discovery-slice-basis.read',
      entrypointKey: overrides.entrypointKey ?? b2bProjectionBasisEntrypoint,
      jobKey: guestProjectionJobKey,
      legalEntityId: seller,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
      originalWorkloadKey: search,
      runReference,
      schemaVersion: '1',
      sourceAppId: 'commerce-search',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: guestProjectionJobKey,
      workloadKey: search,
    }),
  );

const at = DateTime.makeUnsafe('2099-01-01T00:00:00.000Z');
const eligibleFacts = (channel: 'B2B' | 'B2C', marketChannel = channel): GuestProjectionBasisFacts => ({
  evaluatedAt: at,
  market: {
    associationId: 'association-b2b',
    associationRevision: 4,
    channel: marketChannel,
    effectiveAt: at,
    kind: 'ELIGIBLE',
    marketDefinitionRevisionId: 'definition-revision-2',
    marketId: request.marketId,
    sellingLegalEntityId: seller,
    storefrontAppId: request.storefrontAppId,
    supportedLocales: ['cs-CZ'],
    tenantId,
    unchangedUntil: DateTime.makeUnsafe('2099-02-01T00:00:00.000Z'),
  },
  registry: {
    channel,
    effectiveAt: at,
    kind: 'CURRENT',
    ownerRevision: 'registry-revision-9',
    storefrontAppId: request.storefrontAppId,
    storefrontApplicationId,
    tenantId,
  },
  tuple: { ...tuple, channel },
});

it.effect('issues a B2B basis only for owner facts of the exact B2B tuple, keyed apart from the Guest slice', () =>
  Effect.gen(function* evaluator() {
    const eligible = yield* assessB2bDiscoveryBasis(eligibleFacts('B2B'));
    expect(eligible).toMatchObject({
      basis: {
        interval: { validUntil: DateTime.makeUnsafe('2099-02-01T00:00:00.000Z') },
        storefrontApplicationId,
        tuple,
      },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    });
    const guest = yield* assessGuestProjectionBasis(eligibleFacts('B2C'));
    expect(guest.outcome).toBe('ELIGIBLE_PROJECTION_BASIS');
    if (eligible.outcome === 'ELIGIBLE_PROJECTION_BASIS' && guest.outcome === 'ELIGIBLE_PROJECTION_BASIS') {
      expect(eligible.basis.basisKey).toBe(yield* guestMaterialBasisKey(eligible.basis));
      expect(eligible.basis.basisKey).not.toBe(guest.basis.basisKey);
    }
    // A B2C tuple is never a B2B slice, and a B2C Market or Registry answer never attests a B2B one.
    expect(yield* assessB2bDiscoveryBasis(eligibleFacts('B2C'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    expect(yield* assessB2bDiscoveryBasis(eligibleFacts('B2B', 'B2C'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    expect(yield* assessGuestProjectionBasis(eligibleFacts('B2B'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    const facts = eligibleFacts('B2B');
    expect(yield* assessB2bDiscoveryBasis({ ...facts, registry: { kind: 'NOT_APPLICABLE' } })).toEqual({
      outcome: 'NOT_APPLICABLE',
    });
    expect(yield* assessB2bDiscoveryBasis({ ...facts, market: { kind: 'UNAVAILABLE' } })).toEqual({
      outcome: 'UNAVAILABLE',
      retryable: true,
    });
    expect(yield* assessB2bDiscoveryBasis({ ...facts, registry: { kind: 'UNAVAILABLE' } })).toEqual({
      outcome: 'UNAVAILABLE',
      retryable: true,
    });
  }),
);

const RegistryOutcomeSchema = Schema.Literals(['CHANNEL_NOT_ALLOWED', 'CURRENT', 'NOT_FOUND', 'UNAVAILABLE']);
type RegistryOutcome = typeof RegistryOutcomeSchema.Type;

const registryHarness = (outcome: RegistryOutcome) => {
  const requests: unknown[] = [];
  const assertions: unknown[] = [];
  const ports: B2bProjectionOwnerPorts = {
    acquire: (assertion) =>
      Effect.sync(() => {
        assertions.push(assertion);
        return {
          apiBaseUrl: 'https://storefront-registry.example',
          authorization: 'Bearer assertion-1' as const,
          compositionRevision,
          expiresAt: 4_102_444_800,
        };
      }),
    registry: (payload) =>
      Effect.sync(() => {
        requests.push(payload);
        const common = { ...payload, ownerRevision: 'registry-revision-9' };
        const answers = {
          CHANNEL_NOT_ALLOWED: {
            ...common,
            allowedChannels: ['B2C'],
            outcome: 'CHANNEL_NOT_ALLOWED',
            reason: 'Storefront does not allow the requested channel',
          },
          CURRENT: {
            ...common,
            allowedChannels: ['B2B'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: '1970-01-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            observedAt: payload.effectiveAt,
            outcome: 'CURRENT',
            storefrontApplicationId,
          },
          NOT_FOUND: { ...payload, outcome: 'NOT_FOUND', reason: 'Storefront is not registered' },
          UNAVAILABLE: { ...payload, outcome: 'UNAVAILABLE', reason: 'Registry is down', retryable: true },
        } as const;
        return Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)(answers[outcome]);
      }),
  };
  return { assertions, ports, requests };
};

const runWith = (outcome: RegistryOutcome) => {
  const harness = registryHarness(outcome);
  return runB2bDiscoverySliceBasis(request, { scope: verified() }, (caller, requested) =>
    readB2bProjectionOwnerFacts(caller, requested, harness.ports),
  ).pipe(Effect.map(({ result }) => ({ ...harness, result })));
};

it.effect('refuses the basis for a storefront the Registry does not enrol for B2B', () =>
  Effect.gen(function* notEnrolled() {
    for (const outcome of ['CHANNEL_NOT_ALLOWED', 'NOT_FOUND'] as const) {
      const { requests, result } = yield* runWith(outcome);
      expect(result).toEqual({ outcome: 'NOT_APPLICABLE' });
      expect(requests).toEqual([
        expect.objectContaining({ requestedChannel: 'B2B', storefrontAppId: request.storefrontAppId, tenantId }),
      ]);
    }
  }),
);

it.effect('stays unavailable for an enrolled B2B storefront until Market attests the B2B tuple', () =>
  Effect.gen(function* enrolled() {
    const current = yield* runWith('CURRENT');
    expect(current.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    // Only the Registry is asked, under the B2B basis requirement; no Guest Market tuple stands in for B2B.
    expect(current.assertions).toEqual([
      expect.objectContaining({
        audience: 'storefront-registry',
        subject: expect.objectContaining({
          operationRequirementKey: 'commerce.customer-context.requirement.b2b-projection-storefront',
        }),
      }),
    ]);
    expect((yield* runWith('UNAVAILABLE')).result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
  }),
);

const neverRead = () => Effect.die('The owner facts must not be read');

it.effect('answers only a seller-scoped discovery build worker admitted for the B2B basis', () =>
  Effect.gen(function* callers() {
    expect(b2bDiscoverySliceBasisRead.descriptor.accessWorkload?.workloads).toEqual([search, assortment]);
    for (const caller of [
      scope,
      verified({ declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read' }),
    ]) {
      const failure = yield* Effect.flip(runB2bDiscoverySliceBasis(request, { scope: caller }, neverRead));
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
    }
    // The B2B owner calls check the source again: a Guest basis caller never reaches the Registry.
    const guestCaller = verified({
      declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
      entrypointKey: 'commerce.customer-context.api.guest-discovery-slice-basis',
    });
    const harness = registryHarness('CURRENT');
    const refused = yield* Effect.flip(readB2bProjectionOwnerFacts(guestCaller, tuple, harness.ports));
    expect(Schema.is(GuestProjectionSourceRefused)(refused)).toBe(true);
    expect(harness.requests).toEqual([]);
  }),
);

it('takes only the B2B storefront tuple on the wire and declares only a Registry requirement', () => {
  const decode = Schema.decodeUnknownOption(B2bDiscoverySliceBasisRequestSchema, { onExcessProperty: 'error' });
  expect(Option.getOrUndefined(decode(request))).toEqual(request);
  for (const invalid of [
    { ...request, channel: 'B2C' },
    { ...request, tenantId },
    { ...request, sellingLegalEntityId: seller },
    { ...request, counterpartyId: principalId },
    { ...request, marketId: null },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
  }
  expect(
    b2bProjectionOperationRequirements.map(({ entrypointKey, key, provider }) => [
      entrypointKey,
      key,
      provider.moduleId,
    ]),
  ).toEqual([
    [
      'commerce.customer-context.api.b2b-discovery-slice-basis',
      'commerce.customer-context.requirement.b2b-projection-storefront',
      'commerce.storefront-registry',
    ],
  ]);
});
