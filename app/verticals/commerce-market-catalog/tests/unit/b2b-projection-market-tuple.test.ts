import { ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  B2bProjectionMarketTupleExchangeSchema,
  B2bProjectionMarketTupleOutcomeSchema,
  B2bProjectionMarketTupleRequestSchema,
  B2bProjectionMarketTupleSchema,
} from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
import {
  GuestProjectionMarketTupleExchangeSchema,
  GuestProjectionMarketTupleRequestSchema,
} from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import type { EligibleMarketTuple, MarketLifecycle } from '../../shared/market-contracts.ts';
import {
  b2bProjectionMarketTupleRead,
  runB2bProjectionMarketTuple,
} from '../../src/api/b2b-projection-market-tuple.read.ts';
import { guestProjectionMarketTupleRead } from '../../src/api/guest-projection-market-tuple.read.ts';
import {
  b2bProjectionMarketSnapshotRequest,
  resolveB2bProjectionMarketTuple,
} from '../../src/services/b2b-projection-market-tuple.ts';
import { resolveGuestProjectionMarketTuple } from '../../src/services/guest-projection-market-tuple.ts';
import type { ProjectionMarketSnapshot } from '../../src/services/projection-market-tuple.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '22222222-2222-4222-8222-222222222222';
const sellerId = '00000000-0000-4000-8000-000000000001';
const storefrontRef = { appId: 'wholesale', tenantId } as const;
const ownerInstant = '2030-06-01T10:00:00.000Z';
const boundary = '2030-07-01T00:00:00.000Z';

const instant = (value: string) => Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(value);

const sellerRef = (tenant = tenantId) => ({
  moduleId: 'core.identity' as const,
  resourceId: sellerId,
  resourceType: 'core.identity.legal-entity' as const,
  tenantId: tenant,
});
const marketRef = (number: number, tenant = tenantId) => ({
  moduleId: 'commerce.market-catalog' as const,
  resourceId: `30000000-0000-4000-8000-00000000000${number}`,
  resourceType: 'commerce.market-catalog.market' as const,
  tenantId: tenant,
});

const tuple = (market: number, channel: 'B2B' | 'B2C'): EligibleMarketTuple => ({
  associationRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `10000000-0000-4000-8000-00000000000${market}`,
    resourceType: 'commerce.market-catalog.storefront-association',
    tenantId,
  },
  associationRevision: market + 2,
  channel,
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `20000000-0000-4000-8000-00000000000${market}`,
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  marketRef: marketRef(market),
  sellingLegalEntityRef: sellerRef(),
  supportedLocales: ['cs-CZ'],
});

const fact = (market: number, channel: 'B2B' | 'B2C', lifecycle: MarketLifecycle = 'ACTIVE') => ({
  lifecycle,
  tuple: tuple(market, channel),
});

/** The owner's atomic snapshot of the seller-restricted, subject-free predicate of `predicateChannel`. */
const snapshot = (
  facts: readonly ReturnType<typeof fact>[],
  predicateChannel: 'B2B' | 'B2C' = 'B2B',
): ProjectionMarketSnapshot => ({
  completenessEvidence: Schema.decodeUnknownSync(OwnerVerifiableSetCompletenessEvidenceSchema)({
    nextApplicabilityBoundary: boundary,
    observedAt: ownerInstant,
    ownerRevision: 'market-eligibility:v1:exact-predicate',
    scope: {
      kind: 'EXACT_PREDICATE',
      predicateRef: `market-eligibility:v1:${tenantId}:${storefrontRef.appId}:${predicateChannel}:${ownerInstant}:${sellerId}:guest-or-unrestricted:none:none`,
    },
  }),
  effectiveAt: instant(ownerInstant),
  evaluatedAt: instant(ownerInstant),
  facts,
  nextApplicabilityBoundary: instant(boundary),
  subjectRestrictionStatus: 'ALLOWED',
  timeBasis: 'DATABASE_STATEMENT',
});

const requestInput = {
  languageTag: 'cs-CZ',
  marketRef: marketRef(1),
  sellingLegalEntityRef: sellerRef(),
  storefrontRef,
};
const request = Schema.decodeUnknownSync(B2bProjectionMarketTupleRequestSchema)(requestInput);

describe('B2B projection Market tuple', () => {
  it('certifies the tuple of a Market the Storefront holds a Current B2B association for, with its revisions', () => {
    const result = resolveB2bProjectionMarketTuple(request, snapshot([fact(1, 'B2B')]));
    expect(result).toMatchObject({
      nextApplicabilityBoundary: instant(boundary),
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_CURRENT',
      tuple: {
        associationRef: tuple(1, 'B2B').associationRef,
        associationRevision: 3,
        channel: 'B2B',
        languageTag: 'cs-CZ',
        marketDefinitionRevisionRef: tuple(1, 'B2B').marketDefinitionRevisionRef,
        marketRef: marketRef(1),
        sellingLegalEntityRef: sellerRef(),
        storefrontRef,
      },
    });
    expect(Schema.is(B2bProjectionMarketTupleExchangeSchema)({ request, response: result })).toBe(true);
    expect(Schema.encodeSync(B2bProjectionMarketTupleOutcomeSchema)(result)).toMatchObject({
      effectiveAt: ownerInstant,
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_CURRENT',
    });
  });

  it('answers a Market associated only for B2C as missing, and a Suspended B2B Market by its lifecycle', () => {
    const b2cOnly = resolveB2bProjectionMarketTuple(request, snapshot([fact(1, 'B2C')]));
    expect(b2cOnly).toMatchObject({
      cause: 'ASSOCIATION_MISSING',
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
    });
    expect(Schema.is(B2bProjectionMarketTupleExchangeSchema)({ request, response: b2cOnly })).toBe(true);
    const suspended = resolveB2bProjectionMarketTuple(request, snapshot([fact(1, 'B2B', 'SUSPENDED')]));
    expect(suspended).toMatchObject({ cause: 'MARKET_SUSPENDED', marketLifecycle: 'SUSPENDED' });
  });

  it('asks the owner with the subject-free, seller-restricted B2B predicate', () => {
    expect(b2bProjectionMarketSnapshotRequest(request, instant(ownerInstant))).toEqual({
      channel: 'B2B',
      effectiveAt: instant(ownerInstant),
      sellingLegalEntityRestriction: sellerRef(),
      storefrontRef,
    });
  });

  it('never lets one Channel stand for the other', () => {
    const guestRequest = Schema.decodeUnknownSync(GuestProjectionMarketTupleRequestSchema)(requestInput);
    // B2C evidence proves nothing about B2B, and B2B evidence proves nothing about the Guest B2C tuple.
    expect(resolveB2bProjectionMarketTuple(request, snapshot([fact(1, 'B2B')], 'B2C'))).toEqual({
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
      reason: 'SNAPSHOT_NOT_FOR_REQUEST',
      retryable: true,
    });
    expect(resolveGuestProjectionMarketTuple(guestRequest, snapshot([fact(1, 'B2C'), fact(1, 'B2B')]))).toEqual({
      outcome: 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
      reason: 'SNAPSHOT_NOT_FOR_REQUEST',
      retryable: true,
    });
    const b2bAnswer = resolveB2bProjectionMarketTuple(request, snapshot([fact(1, 'B2B')]));
    expect(Schema.is(GuestProjectionMarketTupleExchangeSchema)({ request: guestRequest, response: b2bAnswer })).toBe(
      false,
    );
    const materialTuple = {
      associationRef: tuple(1, 'B2B').associationRef,
      associationRevision: 3,
      languageTag: 'cs-CZ',
      marketDefinitionRevisionRef: tuple(1, 'B2B').marketDefinitionRevisionRef,
      marketRef: marketRef(1),
      sellingLegalEntityRef: sellerRef(),
      storefrontRef,
    };
    expect(Schema.is(B2bProjectionMarketTupleSchema)({ ...materialTuple, channel: 'B2B' })).toBe(true);
    expect(Schema.is(B2bProjectionMarketTupleSchema)({ ...materialTuple, channel: 'B2C' })).toBe(false);
  });

  it('refuses a request that names another Tenant', () => {
    expect(
      Schema.is(B2bProjectionMarketTupleRequestSchema)({ ...requestInput, marketRef: marketRef(1, otherTenantId) }),
    ).toBe(false);
  });

  it.effect('is a read of its own, answered only for the Customer Context build admitted for it', () =>
    Effect.gen(function* verifyB2bBuildCaller() {
      const b2bDeclaration = b2bProjectionMarketTupleRead.descriptor.accessDeclaration?.key;
      expect(b2bDeclaration).toBe('commerce.market-catalog.b2b-projection-market-tuple.read');
      expect(b2bDeclaration).not.toBe(guestProjectionMarketTupleRead.descriptor.accessDeclaration?.key);
      expect(b2bProjectionMarketTupleRead.descriptor.accessWorkload?.workloads).toEqual([
        'commerce.customer-context.discovery-build-facts',
      ]);
      expect(b2bProjectionMarketTupleRead.descriptor.legalEntityScope).toBe('required');

      const jobKey = 'commerce.search.run-search-projection-work';
      const runReference = '77777777-7777-4777-8777-777777777777';
      const principalId = '44444444-4444-4444-8444-444444444444';
      const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
        admissionInvocationId: '55555555-5555-4555-8555-555555555555',
        bindingIncarnation: '66666666-6666-4666-8666-666666666666',
        declarationKey: b2bDeclaration,
        entrypointKey: b2bProjectionMarketTupleRead.descriptor.entrypoint.entrypointKey,
        jobKey,
        legalEntityId: sellerId,
        legalEntityScope: 'required',
        originalOwnerBindingIncarnation: '55555555-5555-4555-8555-555555555555',
        originalPrincipalId: principalId,
        originalWorkloadBindingIncarnation: '66666666-6666-4666-8666-666666666666',
        originalWorkloadKey: 'commerce.search.discovery-projection',
        runReference,
        schemaVersion: '1',
        sourceAppId: 'commerce-customer-context',
        sourceBuildMarker: 'b2b-projection-test',
        sourceMode: 'worker',
        workloadKey: 'commerce.customer-context.discovery-build-facts',
      });
      const verified = (assertion: typeof workload, legalEntityId = sellerId, tenant = tenantId) =>
        trustVerifiedGatewayPrincipalContext(
          {
            authContextRef: `job:${jobKey}:run:${runReference}`,
            authMethod: 'system' as const,
            correlationId: 'b2b-projection-test',
            legalEntityId,
            principalId,
            tenantId: tenant,
          },
          'c'.repeat(64),
          undefined,
          undefined,
          assertion,
        );
      let loads = 0;
      const owned = snapshot([fact(1, 'B2B')]);
      const transaction: Parameters<typeof runB2bProjectionMarketTuple>[1]['transaction'] = (run) =>
        run(
          {
            load: () =>
              Effect.sync(() => {
                loads += 1;
                return owned;
              }),
          },
          { operationAt: instant(ownerInstant), sequence: 1 },
        );
      const guestAssertion = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
        ...(yield* Schema.encodeEffect(RegisteredGatewayWorkloadSchema)(workload)),
        declarationKey: guestProjectionMarketTupleRead.descriptor.accessDeclaration?.key,
        entrypointKey: guestProjectionMarketTupleRead.descriptor.entrypoint.entrypointKey,
      });
      const denied = yield* Effect.forEach(
        [
          // An assertion admitted for the Guest B2C read never obtains B2B facts.
          verified(guestAssertion),
          verified(
            yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
              ...(yield* Schema.encodeEffect(RegisteredGatewayWorkloadSchema)(workload)),
              sourceAppId: 'commerce-search',
            }),
          ),
          verified(workload, otherTenantId),
          verified(workload, sellerId, otherTenantId),
        ],
        (caller) => runB2bProjectionMarketTuple(request, { scope: caller, transaction }).pipe(Effect.flip),
      );
      expect(denied.every((error) => Schema.is(ReadPermissionDenied)(error))).toBe(true);
      expect(loads).toBe(0);
      const answer = yield* runB2bProjectionMarketTuple(request, { scope: verified(workload), transaction });
      expect(answer.result).toEqual(resolveB2bProjectionMarketTuple(request, owned));
      expect(answer.result.outcome).toBe('B2B_PROJECTION_MARKET_TUPLE_CURRENT');
      expect(loads).toBe(1);
    }),
  );
});
