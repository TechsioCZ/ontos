import { CounterpartyCoverageSliceSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import { B2bDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  CoverageSliceAnswerSchema,
  GuestBuildOwnerUnavailable,
  counterpartyBuildOperationRequirements,
  counterpartyBuildOwnerCalls,
} from '../../src/adapters/guest-build-owner-calls.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const legalEntityId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a12';
const otherSellerId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a13';
const marketId = '018f8b4e-35a2-7b51-8d56-91a4f37d6f01';
const storefrontApplicationId = '018f8b4e-35a2-7b51-8d56-91a4f37d6f0a';
const counterpartyId = '018f8b4e-35a2-7b51-8d56-91a4f37d6e99';
const compositionRevision = 'c'.repeat(64);
const buildJob = 'commerce.search.run-search-projection-work';
const at = '2026-09-22T10:00:00.000Z';
const basisKey = `v1:${'b'.repeat(64)}`;

const scope: OperationalScope = {
  authContextRef: `job:${buildJob}:run:018f8b4e-35a2-7b51-8d56-91a4f37d6d01`,
  authMethod: 'system',
  correlationId: 'test-company-build',
  legalEntityId,
  principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d02',
  tenantId,
};

const verifiedScope = trustVerifiedGatewayPrincipalContext(
  { ...scope },
  compositionRevision,
  undefined,
  undefined,
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6e01',
    bindingIncarnation: legalEntityId,
    declarationKey: 'commerce.assortment.seal-counterparty-discovery-coverage.read',
    entrypointKey: 'commerce.assortment.api.seal-counterparty-discovery-coverage',
    jobKey: buildJob,
    legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e02',
    originalPrincipalId: scope.principalId,
    originalWorkloadBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e03',
    originalWorkloadKey: 'commerce.search.discovery-projection',
    runReference: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
    schemaVersion: '1',
    sourceAppId: 'commerce-search',
    sourceBuildMarker: 'test-build',
    sourceMode: 'worker',
    workerKey: buildJob,
    workloadKey: 'commerce.search.discovery-projection',
  }),
);

const companySlice = Schema.decodeUnknownSync(CounterpartyCoverageSliceSchema)({
  channel: 'B2B',
  counterpartyId,
  languageTag: 'cs-CZ',
  marketId,
  storefrontAppId: 'wholesale',
});

const eligibleBasis = (sellingLegalEntityId: string) => ({
  basis: {
    basisKey,
    interval: {},
    revisions: {
      marketAssociationId: 'association-1',
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: 'definition-1',
      registryOwnerRevision: 'registry-1',
    },
    storefrontApplicationId,
    tuple: {
      channel: 'B2B',
      languageTag: 'cs-CZ',
      marketId,
      sellingLegalEntityId,
      storefrontAppId: 'wholesale',
      tenantId,
    },
  },
  outcome: 'ELIGIBLE_PROJECTION_BASIS',
});

const wireAnswers = {
  ELIGIBLE: eligibleBasis(legalEntityId),
  NOT_APPLICABLE: { outcome: 'NOT_APPLICABLE' },
  OTHER_SELLER: eligibleBasis(otherSellerId),
  UNAVAILABLE: { outcome: 'UNAVAILABLE', retryable: true },
} as const;

/** Customer Context's B2B basis answer, decoded as the client decodes it. */
const b2bAnswer = (outcome: keyof typeof wireAnswers) =>
  Schema.decodeUnknownSync(B2bDiscoverySliceBasisResponseSchema)(wireAnswers[outcome]);

const isEligible = Schema.is(CoverageSliceAnswerSchema.members[0]);
const isNotApplicable = Schema.is(CoverageSliceAnswerSchema.members[1]);

const harness = (answer: Parameters<typeof b2bAnswer>[0]) => {
  const acquired: unknown[] = [];
  const asked: unknown[] = [];
  const owners = counterpartyBuildOwnerCalls(verifiedScope, {
    acquire: (request) =>
      Effect.sync(() => {
        acquired.push(request);
        return {
          apiBaseUrl: `https://${request.audience}.example`,
          authorization: `Bearer assertion-${acquired.length}` as const,
          compositionRevision,
          expiresAt: 4_102_444_800,
        };
      }),
    classifications: () => Effect.die('Catalog is not asked for a slice basis'),
    sliceBasis: (payload) =>
      Effect.sync(() => {
        asked.push(payload);
        return b2bAnswer(answer);
      }),
  });
  return { acquired, asked, owners };
};

it.effect(
  'seals a company build on Customer Context B2B basis of the storefront tuple, under its own requirement',
  () =>
    Effect.gen(function* eligible() {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
      const { acquired, asked, owners } = harness('ELIGIBLE');
      const answer = yield* owners.sliceBasis(companySlice);
      expect(isEligible(answer)).toBe(true);
      expect(answer).toMatchObject({
        basis: { basisKey, storefrontApplicationId, tuple: { channel: 'B2B', sellingLegalEntityId: legalEntityId } },
      });
      // The basis names no company: the request carries the storefront tuple only.
      expect(asked).toEqual([{ channel: 'B2B', languageTag: 'cs-CZ', marketId, storefrontAppId: 'wholesale' }]);
      expect(acquired).toEqual([
        expect.objectContaining({
          audience: 'commerce-customer-context',
          subject: expect.objectContaining({
            declarationKey: 'commerce.customer-context.b2b-discovery-slice-basis.read',
            operationRequirementKey: 'commerce.assortment.requirement.counterparty-build-slice-basis',
          }),
        }),
      ]);
    }),
);

it.effect('never takes a Guest slice, a basis of another seller or an unsure owner as a company basis', () =>
  Effect.gen(function* refusals() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const guest = harness('ELIGIBLE');
    const guestSlice = { channel: 'B2C', languageTag: 'cs-CZ', marketId, storefrontAppId: 'wholesale' } as const;
    expect(isNotApplicable(yield* guest.owners.sliceBasis(guestSlice))).toBe(true);
    expect(guest.asked).toEqual([]);
    expect(isNotApplicable(yield* harness('NOT_APPLICABLE').owners.sliceBasis(companySlice))).toBe(true);
    for (const answer of ['OTHER_SELLER', 'UNAVAILABLE'] as const) {
      const failure = yield* Effect.flip(harness(answer).owners.sliceBasis(companySlice));
      expect(Schema.is(GuestBuildOwnerUnavailable)(failure)).toBe(true);
    }
  }),
);

it('requires Catalog and the B2B basis for the company seal read, never the Guest basis', () => {
  expect(
    counterpartyBuildOperationRequirements.map(({ callers, entrypointKey, key }) => [
      entrypointKey,
      key,
      callers.map(({ declarationKey }) => declarationKey),
    ]),
  ).toEqual([
    [
      'commerce.assortment.api.seal-counterparty-discovery-coverage',
      'commerce.assortment.requirement.counterparty-build-classifications',
      ['commerce.catalog.discovery-classifications.read'],
    ],
    [
      'commerce.assortment.api.seal-counterparty-discovery-coverage',
      'commerce.assortment.requirement.counterparty-build-slice-basis',
      ['commerce.customer-context.b2b-discovery-slice-basis.read'],
    ],
  ]);
});
