import type {
  MarketAffectedUseAssessmentRequest,
  MarketAffectedUseAssessmentResponse,
  MarketAffectedUseSourceEvidence,
} from '@app/customer-market-retirement-contracts';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { makeMarketRetirementImpactAuthority } from '../../src/integrations/market-retirement-impact.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const marketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.market-catalog.market',
  tenantId,
} as const;
const effectiveAt = '2026-12-01T00:00:00.000Z';
const observedAt = '2026-11-30T23:59:59.000Z';
const nextApplicabilityBoundary = '2027-01-01T00:00:00.000Z';
const assessmentDigest = 'a'.repeat(64);
const reservationToken = '99999999-9999-4999-8999-999999999999';
const input = {
  actionInvocationId: '33333333-3333-4333-8333-333333333333',
  compositionRevision: 'a'.repeat(64),
  effectiveAt,
  expectedMarketRevision: 3,
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  marketRef,
} as const;
const request: MarketAffectedUseAssessmentRequest = {
  evaluatedAt: effectiveAt,
  marketRef,
  marketRevision: 3,
  tenantId,
};
const sourceEvidence: MarketAffectedUseSourceEvidence = {
  completenessEvidence: {
    nextApplicabilityBoundary: DateTime.makeUnsafe(nextApplicabilityBoundary),
    observedAt: DateTime.makeUnsafe(observedAt),
    ownerRevision: 'customer-context:revision:17',
    scope: {
      kind: 'EXACT_PREDICATE' as const,
      predicateRef: `market-retirement:${tenantId}:${marketRef.resourceId}:3`,
    },
  },
  currentness: 'CURRENT' as const,
  digest: 'b'.repeat(64),
  generation: 'customer-context:g17',
  ownerRevision: 'customer-context:revision:17',
  sourceId: 'commerce.customer-context.market-bootstrap-policy',
};
const verified: Extract<MarketAffectedUseAssessmentResponse, { readonly outcome: 'VERIFIED' }> = {
  assessmentDigest,
  evaluatedAt: effectiveAt,
  liveBlockingReferences: {
    bootstrapDefaults: [],
    currentProposals: [],
  },
  marketRef,
  marketRevision: 3,
  nextApplicabilityBoundary,
  observedAt,
  outcome: 'VERIFIED',
  retainedHistoryReferences: [
    {
      kind: 'RETAINED_HISTORY',
      marketRef,
      marketRevision: 3,
      ownerResourceRef: {
        moduleId: 'commerce.customer-context',
        resourceId: '44444444-4444-4444-8444-444444444444',
        resourceType: 'commerce.customer-context.purchase-proposal-revision',
        tenantId,
      },
      ownerResourceRevision: 'proposal:revision:4',
    },
  ],
  sourceEvidence: [sourceEvidence],
  tenantId,
};

describe('Market retirement production authority', () => {
  it.live(
    'calls the Customer Context published client with exact Market scope and maps complete current evidence',
    () =>
      Effect.gen(function* completeEvidence() {
        const calls: unknown[] = [];
        const authority = makeMarketRetirementImpactAuthority((payload, context) => {
          calls.push({ context, payload });
          return Effect.succeed(verified);
        });

        const result = yield* authority.assessRetirementImpact(input);

        expect(calls).toEqual([
          {
            context: {
              compositionRevision: input.compositionRevision,
              legalEntityId: input.legalEntityId,
              requestCorrelation: input.actionInvocationId,
            },
            payload: request,
          },
        ]);
        expect(result).toEqual({
          assessedMarketRef: marketRef,
          assessedMarketRevision: 3,
          assessmentDigest,
          effectiveAt,
          providers: [
            {
              completenessEvidenceReference: `customer-context:market-affected-use:${assessmentDigest}`,
              currentnessEvidenceReference: `customer-context:market-affected-use:${observedAt}:${assessmentDigest}`,
              effectiveAt,
              liveBlockingReferences: {
                count: 0,
                evidenceReference: `customer-context:market-live-references:${assessmentDigest}`,
              },
              nextBoundaryAt: '2027-01-01T00:00:00.000Z',
              observedAt,
              ownerModuleKey: 'commerce.customer-context',
              ownerRevision: assessmentDigest,
              retainedHistoryEvidence: {
                count: 1,
                evidenceReference: `customer-context:market-retained-history:${assessmentDigest}`,
              },
              versionToken: assessmentDigest,
            },
          ],
          requiredProviderModuleKeys: ['commerce.customer-context'],
        });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('assesses a retirement effective later as of now and keeps its own effective instant', () =>
    Effect.gen(function* futureRetirement() {
      const now = '2026-11-30T23:59:59.500Z';
      yield* TestClock.setTime(Date.parse(now));
      const payloads: MarketAffectedUseAssessmentRequest[] = [];
      const authority = makeMarketRetirementImpactAuthority((payload) => {
        payloads.push(payload);
        return Effect.succeed({ ...verified, evaluatedAt: payload.evaluatedAt });
      });

      const result = yield* authority.assessRetirementImpact(input);

      // Customer Context refuses an evaluation instant it has not reached; the Market retires at its own instant.
      expect(payloads).toEqual([{ ...request, evaluatedAt: now }]);
      expect(result.effectiveAt).toBe(effectiveAt);
      expect(result.providers.map((provider) => provider.effectiveAt)).toEqual([effectiveAt]);
    }).pipe(withStandInDatabaseClock),
  );

  it.live('reserves exact fresh evidence and commits or releases with server-issued token and version', () =>
    Effect.gen(function* reservationLifecycle() {
      const calls: {
        readonly compositionRevision: string;
        readonly idempotencyKey: string;
        readonly legalEntityId: string;
        readonly payload: unknown;
        readonly requestCorrelation: string;
      }[] = [];
      const authority = makeMarketRetirementImpactAuthority(
        () => Effect.succeed(verified),
        (payload, context) => {
          calls.push({ ...context, payload });
          let lifecycle: 'COMMITTED' | 'RELEASED' | 'RESERVED';
          if (payload.operation === 'RESERVE') {
            lifecycle = 'RESERVED';
          } else if (payload.operation === 'COMMIT') {
            lifecycle = 'COMMITTED';
          } else {
            lifecycle = 'RELEASED';
          }
          return Effect.succeed({
            assessmentDigest,
            lifecycle,
            marketRef,
            marketRevision: 3,
            reservationToken,
            reservationVersion: payload.operation === 'RESERVE' ? 7 : payload.reservationVersion + 1,
            tenantId,
          });
        },
      );

      const reserved = yield* authority.reserveRetirementImpact({ ...input, reason: 'Retire replaced Market.' });
      expect(reserved).toMatchObject({
        assessmentDigest,
        reservation: { token: reservationToken, version: 7 },
      });
      expect(calls[0]).toEqual({
        compositionRevision: input.compositionRevision,
        idempotencyKey: `${input.actionInvocationId}:reserve`,
        legalEntityId: input.legalEntityId,
        payload: {
          assessmentDigest,
          evaluatedAt: effectiveAt,
          marketRef,
          marketRevision: 3,
          operation: 'RESERVE',
          reason: 'Retire replaced Market.',
          sourceEvidence: verified.sourceEvidence,
          tenantId,
        },
        requestCorrelation: input.actionInvocationId,
      });

      yield* authority.commitRetirementImpact({
        actionInvocationId: input.actionInvocationId,
        assessment: reserved,
        compositionRevision: input.compositionRevision,
        legalEntityId: input.legalEntityId,
        reason: 'Retire replaced Market.',
      });
      yield* authority.releaseRetirementImpact({
        actionInvocationId: input.actionInvocationId,
        assessment: reserved,
        compositionRevision: input.compositionRevision,
        legalEntityId: input.legalEntityId,
        reason: 'Retire replaced Market.',
      });
      expect(calls.map(({ compositionRevision, legalEntityId }) => ({ compositionRevision, legalEntityId }))).toEqual(
        Array.from({ length: 3 }, () => ({
          compositionRevision: input.compositionRevision,
          legalEntityId: input.legalEntityId,
        })),
      );
      expect(calls.slice(1).map(({ idempotencyKey, payload }) => ({ idempotencyKey, payload }))).toEqual([
        {
          idempotencyKey: `${input.actionInvocationId}:commit`,
          payload: {
            marketRef,
            marketRevision: 3,
            operation: 'COMMIT',
            reason: 'Retire replaced Market.',
            reservationToken,
            reservationVersion: 7,
            tenantId,
          },
        },
        {
          idempotencyKey: `${input.actionInvocationId}:release`,
          payload: {
            marketRef,
            marketRevision: 3,
            operation: 'RELEASE',
            reason: 'Retire replaced Market.',
            reservationToken,
            reservationVersion: 7,
            tenantId,
          },
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.live('fails closed when reservation evidence is unavailable or mismatched', () =>
    Effect.gen(function* reservationFailures() {
      const unavailableFailure = yield* makeMarketRetirementImpactAuthority(
        () => Effect.succeed(verified),
        () => Effect.fail({ code: 'gateway_offline', reason: 'offline' }),
      )
        .reserveRetirementImpact({ ...input, reason: 'Retire replaced Market.' })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(unavailableFailure, 'MarketRetirementImpactAssessmentUnavailable')).toBe(true);

      const mismatchedFailure = yield* makeMarketRetirementImpactAuthority(
        () => Effect.succeed(verified),
        () =>
          Effect.succeed({
            assessmentDigest: 'f'.repeat(64),
            lifecycle: 'RESERVED' as const,
            marketRef,
            marketRevision: 3,
            reservationToken,
            reservationVersion: 1,
            tenantId,
          }),
      )
        .reserveRetirementImpact({ ...input, reason: 'Retire replaced Market.' })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(mismatchedFailure, 'MarketRetirementImpactAssessmentStale')).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  it.live('keeps owner rejection, stale evidence, and owner unavailability distinct', () =>
    Effect.gen(function* typedFailures() {
      const outcomes: readonly [
        MarketAffectedUseAssessmentResponse,
        (
          | 'MarketRetirementImpactAssessmentRejected'
          | 'MarketRetirementImpactAssessmentStale'
          | 'MarketRetirementImpactAssessmentUnavailable'
        ),
      ][] = [
        [
          { ...request, code: 'live-reference', outcome: 'REJECTED', reason: 'A live reference exists' },
          'MarketRetirementImpactAssessmentRejected',
        ],
        [
          {
            ...request,
            code: 'stale-owner-evidence',
            observedAt,
            outcome: 'STALE',
            reason: 'Owner evidence changed',
            staleSourceIds: [sourceEvidence.sourceId],
          },
          'MarketRetirementImpactAssessmentStale',
        ],
        [
          {
            ...request,
            code: 'owner-unavailable',
            outcome: 'UNAVAILABLE',
            reason: 'Customer Context is unavailable',
            retryable: true,
          },
          'MarketRetirementImpactAssessmentUnavailable',
        ],
      ];

      for (const [response, expectedTag] of outcomes) {
        const failure = yield* makeMarketRetirementImpactAuthority(() => Effect.succeed(response))
          .assessRetirementImpact(input)
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, expectedTag)).toBe(true);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.live('fails closed on transport failure, mismatched scope, stale boundaries, and incomplete source evidence', () =>
    Effect.gen(function* invalidEvidence() {
      const cases = [
        {
          ...verified,
          marketRevision: 2,
        },
        {
          ...verified,
          nextApplicabilityBoundary: effectiveAt,
        },
        {
          ...verified,
          sourceEvidence: [],
        },
        {
          ...verified,
          sourceEvidence: [sourceEvidence, sourceEvidence],
        },
        {
          ...verified,
          sourceEvidence: [
            {
              ...sourceEvidence,
              completenessEvidence: {
                ...sourceEvidence.completenessEvidence,
                ownerRevision: 'customer-context:revision:older',
              },
            },
          ],
        },
      ] satisfies readonly MarketAffectedUseAssessmentResponse[];

      for (const response of cases) {
        const failure = yield* makeMarketRetirementImpactAuthority(() => Effect.succeed(response))
          .assessRetirementImpact(input)
          .pipe(Effect.flip);
        expect(
          Predicate.isTagged(failure, 'MarketRetirementImpactAssessmentStale') ||
            Predicate.isTagged(failure, 'MarketRetirementImpactAssessmentUnavailable'),
        ).toBe(true);
      }

      const transportFailure = yield* makeMarketRetirementImpactAuthority(() => Effect.fail('offline'))
        .assessRetirementImpact(input)
        .pipe(Effect.flip);
      expect(Predicate.isTagged(transportFailure, 'MarketRetirementImpactAssessmentUnavailable')).toBe(true);
    }),
  );

  it.live('refuses a parked reservation proposal instead of accepting or advancing reservation work', () =>
    Effect.gen(function* parkedReservationProposal() {
      const parkedProposal = yield* Schema.decodeEffect(ActionProposalAcceptedSchema)({
        _tag: 'ActionProposalAccepted',
        expiresAt: '2026-11-30T12:00:00.000Z',
        proposalId: '99999999-9999-4999-8999-999999999999',
      });
      const executedReservation = {
        assessmentDigest,
        lifecycle: 'RESERVED' as const,
        marketRef,
        marketRevision: 3,
        reservationToken,
        reservationVersion: 7,
        tenantId,
      };
      const authority = makeMarketRetirementImpactAuthority(
        () => Effect.succeed(verified),
        (payload) => Effect.succeed(payload.operation === 'RESERVE' ? executedReservation : parkedProposal),
      );

      const reservedFailure = yield* makeMarketRetirementImpactAuthority(
        () => Effect.succeed(verified),
        () => Effect.succeed(parkedProposal),
      )
        .reserveRetirementImpact({ ...input, reason: 'Retire replaced Market.' })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(reservedFailure, 'MarketRetirementImpactAssessmentUnavailable')).toBe(true);

      const reserved = yield* authority.reserveRetirementImpact({ ...input, reason: 'Retire replaced Market.' });
      const committedFailure = yield* authority
        .commitRetirementImpact({
          actionInvocationId: input.actionInvocationId,
          assessment: reserved,
          compositionRevision: input.compositionRevision,
          legalEntityId: input.legalEntityId,
          reason: 'Retire replaced Market.',
        })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(committedFailure, 'MarketRetirementImpactAssessmentUnavailable')).toBe(true);
      const releasedFailure = yield* authority
        .releaseRetirementImpact({
          actionInvocationId: input.actionInvocationId,
          assessment: reserved,
          compositionRevision: input.compositionRevision,
          legalEntityId: input.legalEntityId,
          reason: 'Cancel Market retirement.',
        })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(releasedFailure, 'MarketRetirementImpactAssessmentUnavailable')).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
