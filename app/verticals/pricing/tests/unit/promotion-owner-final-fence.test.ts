import {
  ActiveApplicationCompositionSnapshotSchema,
  ActiveApplicationCompositionUnavailableError,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import type { PricingOwnerMaterialEvidenceFenceGatewayRequest as PricingTypedOwnerFenceRequest } from '@app/pricing-contracts/domain/material-evidence';
import {
  PricingSetBackedMaterialEvidenceFenceSourceSchema,
  PricingMaterialEvidenceUnverifiableFailure,
} from '@app/pricing-contracts/domain/material-evidence';
import { VerifiedPromotionApplicationSetSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  makePricingMaterialEvidenceOwnerFinalFenceFromGateways,
  PricingOwnerMaterialEvidenceFenceGatewayRejected,
  PricingOwnerMaterialEvidenceFenceGatewayUnavailable,
} from '../../src/integrations/material-evidence-owner-final-fence.ts';
import type { PricingOwnerMaterialEvidenceFenceGatewayRequest } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import { makePricingPromotionOwnerFinalFenceGateway } from '../../src/integrations/promotion-owner-final-fence.ts';
import type { PricingPromotionOwnerForRequest } from '../../src/integrations/promotion-owner-final-fence.ts';
import { promotionOwnerMaterial } from '../../src/integrations/promotion-source-evidence.ts';
import {
  PricingPromotionUnavailable,
  PricingPromotionVoucherRejected,
} from '../../src/services/promotion-application.service.ts';
import { verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { makeIssue779Scenario } from './support/issue-779-line-value.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const revision = 'a'.repeat(64);
const observedAt = '2026-09-28T12:00:00.000Z';
const evaluatedAt = '2026-09-28T12:00:10.000Z';
const validUntil = '2026-09-28T12:01:00.000Z';

const promotionModule = {
  allowedContributions: [],
  backend: { baseUrl: 'https://promotion.example.test/', transport: 'node-http' as const },
  contract: { sha256: 'b'.repeat(64), url: 'https://promotion.example.test/contract.json' },
  contractDocument: '{}',
  dependencies: [],
  deployment: { appId: 'promotion', buildMarker: 'promotion-build-1' },
  federation: {
    execution: 'browser' as const,
    exposes: [],
    manifest: { sha256: 'c'.repeat(64), url: 'https://promotion.example.test/mf-manifest.json' },
    remoteName: 'promotion',
  },
  moduleId: 'commerce.promotion',
  publicContract: { id: 'commerce.promotion', sha256: 'd'.repeat(64), version: '1' },
  requiredCoreCapabilities: [],
  requiredShellAbi: { id: 'ontos.shell-contributions', version: '1' },
  sharedSingletons: [],
};

const snapshot = (
  modules: readonly (typeof promotionModule)[] = [],
  observed = observedAt,
  until = validUntil,
): ActiveApplicationCompositionSnapshot =>
  Schema.decodeSync(ActiveApplicationCompositionSnapshotSchema)({
    composition: {
      modules,
      revision,
      schemaVersion: '2',
      shell: {
        contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
        coreCapabilities: [],
        deployment: { appId: 'shell-super-app', buildMarker: 'shell-build-1' },
        federationManifest: {
          sha256: 'e'.repeat(64),
          url: 'https://shell.example.test/mf-manifest.json',
        },
        runtimeContract: {
          sha256: 'f'.repeat(64),
          url: 'https://shell.example.test/.well-known/ontos-shell-runtime.json',
        },
        sharedSingletons: [],
      },
    },
    observedAt: observed,
    validUntil: until,
  });

const subjectScope = verifiedTestScope({
  correlationId: 'promotion-absence-790',
  legalEntityId: '33333333-3333-4333-8333-333333333333',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId: '22222222-2222-4222-8222-222222222222',
});
const candidateRef = 'candidate:790:promotion-absence';
const selectedPromotionExpectation = {
  currentFacts: [],
  evidenceObservedAt: observedAt,
  evidenceVerificationRef: 'promotion-proof:790',
  family: 'PROMOTION' as const,
  ownerModuleId: 'commerce.promotion' as const,
  ownerRootRef: 'promotion-root:790',
  ownerSetRevisionRef: 'promotion-revision:790',
  predicateRef: 'promotion-predicate:790',
  tenantId: '10000000-0000-4000-8000-000000000001',
};

const absentGateway = (load: Parameters<typeof makePricingPromotionOwnerFinalFenceGateway>[0]) =>
  makePricingPromotionOwnerFinalFenceGateway(load, () => () => Effect.die('Absence never replays an owner proof'));

const verificationContext = (decision: PricingDecision): Omit<PricingTypedOwnerFenceRequest, 'sources'> => ({
  candidateRef,
  decision,
  effectiveAt: decision.operationTime,
  evaluatedAt,
  requestedAt: observedAt,
  subject: {
    guestEvidenceRef: 'guest-evidence:promotion-absence:790',
    guestSessionRef: 'guest-session:promotion-absence:790',
    kind: 'GUEST',
  },
});

const makeVerifyRequest = Effect.gen(function* makePromotionVerifyRequest() {
  yield* DateTime.makeUnsafe(evaluatedAt).pipe(DateTime.toEpochMillis, TestClock.setTime);
  const { compositionRequest } = yield* makeIssue779Scenario();
  return {
    candidateRef,
    compositionRevision: revision,
    scope: subjectScope,
    sources: [],
    verificationContext: verificationContext(compositionRequest.decision),
  } satisfies PricingOwnerMaterialEvidenceFenceGatewayRequest;
});

describe('Promotion owner final fence without selected material (#790)', () => {
  it.effect('proves only the source-free path against the governed active composition revision', () => {
    const gateway = absentGateway(Effect.succeed(snapshot()));
    return Effect.gen(function* provesAbsentModule() {
      const verifyRequest = yield* makeVerifyRequest;
      const verification = yield* gateway.verifyOpaqueProofsAgainstCurrentState(verifyRequest);
      expect(verification).toEqual({ completedAt: evaluatedAt, observations: [] });

      const generation = yield* gateway.confirmObservedGenerationsThrough({
        candidateRef: verifyRequest.candidateRef,
        compositionRevision: revision,
        observations: verification.observations,
        scope: subjectScope,
        through: evaluatedAt,
        typedSources: [],
      });
      expect(generation).toEqual({ confirmations: [], verifiedThrough: evaluatedAt });
    }).pipe(withStandInDatabaseClock);
  });

  it.effect('publishes a source-free price once the installed owner answers again that no offer reaches', () =>
    Effect.gen(function* publishesWithoutOffer() {
      let asked = 0;
      const gateway = makePricingPromotionOwnerFinalFenceGateway(
        Effect.succeed(snapshot([promotionModule])),
        () =>
          ({ pricingBasis }, decision) =>
            Effect.suspend(() => {
              asked += 1;
              expect(pricingBasis).toBeUndefined();
              return Effect.succeed({
                claim: 'NO_APPLICABLE_OFFER' as const,
                currentThrough: DateTime.makeUnsafe(validUntil),
                ownerModuleId: 'commerce.promotion' as const,
                ownerRevision: 'promotion-tenant-generation:7',
                tenantId: decision.tenantId,
                verifiedAt: DateTime.makeUnsafe(evaluatedAt),
              });
            }),
      );
      const verifyRequest = yield* makeVerifyRequest;
      const verification = yield* gateway.verifyOpaqueProofsAgainstCurrentState(verifyRequest);
      expect(verification).toEqual({ completedAt: evaluatedAt, observations: [] });
      const generation = yield* gateway.confirmObservedGenerationsThrough({
        candidateRef: verifyRequest.candidateRef,
        compositionRevision: revision,
        observations: [],
        scope: subjectScope,
        through: evaluatedAt,
        typedSources: [],
        verificationContext: verifyRequest.verificationContext,
      });
      expect(generation).toEqual({ confirmations: [], verifiedThrough: evaluatedAt });
      expect(asked).toBe(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never reclassifies selected Promotion material as a module-absence proof', () => {
    const gateway = absentGateway(Effect.succeed(snapshot()));
    return Effect.gen(function* rejectsSelectedMaterial() {
      const verifyRequest = yield* makeVerifyRequest;
      const failure = yield* gateway
        .verifyOpaqueProofsAgainstCurrentState({
          ...verifyRequest,
          sources: [selectedPromotionExpectation],
        })
        .pipe(Effect.flip);
      expect(failure.reason).toMatch(/exact typed Promotion authority/iu);
      expect(failure).not.toHaveProperty('completedAt');
    }).pipe(withStandInDatabaseClock);
  });

  it.effect('fails closed for unavailable, future-observed, and expired composition authority', () =>
    Effect.gen(function* rejectsUntrustedCompositionEvidence() {
      const verifyRequest = yield* makeVerifyRequest;
      const unavailableGateway = new ActiveApplicationCompositionUnavailableError({
        reason: 'Active revision source is unavailable',
      }).pipe(Effect.fail, absentGateway);
      const unavailableFailure = yield* unavailableGateway
        .verifyOpaqueProofsAgainstCurrentState(verifyRequest)
        .pipe(Effect.flip);
      expect(unavailableFailure.reason).toMatch(/authoritative.*unavailable/iu);

      for (const staleSnapshot of [
        snapshot([], '2026-09-28T12:00:11.000Z', validUntil),
        snapshot([], observedAt, evaluatedAt),
      ]) {
        const gateway = absentGateway(Effect.succeed(staleSnapshot));
        const failure = yield* gateway.verifyOpaqueProofsAgainstCurrentState(verifyRequest).pipe(Effect.flip);
        expect(failure.reason).toMatch(/authoritative.*unavailable/iu);
      }
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('rejects a different captured revision in both final-fence phases', () =>
    Effect.gen(function* rejectsCrossRevisionAbsence() {
      const gateway = absentGateway(Effect.succeed(snapshot()));
      const request = yield* makeVerifyRequest;
      const mismatchedRevision = 'e'.repeat(64);
      const first = yield* gateway
        .verifyOpaqueProofsAgainstCurrentState({
          ...request,
          compositionRevision: mismatchedRevision,
          scope: subjectScope,
        })
        .pipe(Effect.flip);
      const second = yield* gateway
        .confirmObservedGenerationsThrough({
          candidateRef,
          compositionRevision: mismatchedRevision,
          observations: [],
          scope: subjectScope,
          through: evaluatedAt,
        })
        .pipe(Effect.flip);
      expect(first.reason).toMatch(/different composition revision/u);
      expect(second.reason).toMatch(/different composition revision/u);
    }).pipe(withStandInDatabaseClock),
  );
});

const verifiedAt = '2026-09-28T12:00:00.000Z';
const confirmedAt = '2026-09-28T12:00:01.000Z';
const currentThrough = '2026-09-28T12:00:30.000Z';

const selectedMaterial = Effect.gen(function* selectedPromotionMaterial() {
  const { compositionRequest } = yield* makeIssue779Scenario({ promotionAmount: '-10' });
  const selection = compositionRequest.promotionComposition;
  if (selection.kind !== 'PROMOTION_SELECTED') {
    return yield* Effect.die('Expected a selected Promotion composition');
  }
  const { currentnessEvidence, decision, promotion } = selection.composition;
  const ownerAnswer = (input: { readonly at: string; readonly revision: string }) =>
    Schema.decodeUnknownEffect(VerifiedPromotionApplicationSetSchema)({
      applicationSet: promotion.applicationSet,
      claim: 'CURRENT',
      completenessEvidence: {
        nextApplicabilityBoundary: currentThrough,
        observedAt: input.at,
        ownerRevision: input.revision,
        scope: promotion.ownerEvidence.completenessEvidence.scope,
      },
      currentThrough,
      issuedAt: verifiedAt,
      ownerModuleId: 'commerce.promotion',
      ownerRevision: input.revision,
      proofId: currentnessEvidence.replay.proofId,
      verifiedAt: input.at,
    }).pipe(Effect.orDie);
  const calculated = yield* ownerAnswer({ at: verifiedAt, revision: promotion.ownerDecisionRevision });
  const material = promotionOwnerMaterial({
    application: promotion,
    currentness: currentnessEvidence,
    verified: calculated,
  });
  if (material === undefined) {
    return yield* Effect.die('Expected unchanged owner material');
  }
  const ownerScope = {
    ownerModuleId: 'commerce.promotion',
    ownerRootRef: material.ownerRootRef,
    predicateRef: material.predicateRef,
    tenantId: decision.tenantId,
  };
  const temporal = {
    effectiveAt: decision.operationTime,
    evaluatedAt: verifiedAt,
    evaluationMode: 'CURRENT_AT_OWNER_EVALUATION',
    nextMaterialBoundary: currentThrough,
    observedAt: verifiedAt,
    requestedAt: verifiedAt,
  };
  const source = yield* Schema.decodeUnknownEffect(PricingSetBackedMaterialEvidenceFenceSourceSchema)({
    sourceEvidence: {
      _tag: 'VERIFIED_PRESENT',
      completeness: {
        completenessEvidence: {
          nextApplicabilityBoundary: currentThrough,
          observedAt: verifiedAt,
          ownerRevision: calculated.ownerRevision,
          scope: promotion.ownerEvidence.completenessEvidence.scope,
        },
        family: 'PROMOTION',
        ownerScope,
        ownerSetRevisionRef: calculated.ownerRevision,
        temporal,
        verification: { kind: 'OWNER_VERIFIABLE_OPAQUE_REFERENCE', verificationRef: material.verificationRef },
      },
      currentFacts: material.currentFacts.map((fact) => ({
        effectivePeriod: { effectiveFrom: fact.effectiveFrom, effectiveTo: fact.effectiveTo },
        factRef: fact.factRef,
        factRevisionRef: fact.factRevisionRef,
        family: 'PROMOTION',
        ownerScope,
        temporal,
        verification: { kind: 'OWNER_VERIFIABLE_OPAQUE_REFERENCE', verificationRef: fact.verificationRef },
      })),
      request: { effectiveAt: decision.operationTime, family: 'PROMOTION', ownerScope, requestedAt: verifiedAt },
    },
    verificationMaterial: {
      application: promotion,
      currentness: currentnessEvidence,
      kind: 'PROMOTION_APPLICABILITY_AUTHORITY',
    },
  });
  const request = {
    candidateRef,
    compositionRevision: revision,
    scope: subjectScope,
    sources: [
      {
        currentFacts: material.currentFacts.map(({ factRef, factRevisionRef, verificationRef }) => ({
          factRef,
          factRevisionRef,
          verificationRef,
        })),
        evidenceObservedAt: verifiedAt,
        evidenceVerificationRef: material.verificationRef,
        family: 'PROMOTION' as const,
        ownerModuleId: 'commerce.promotion' as const,
        ownerRootRef: material.ownerRootRef,
        ownerSetRevisionRef: calculated.ownerRevision,
        predicateRef: material.predicateRef,
        tenantId: decision.tenantId,
      },
    ],
    typedSources: [source],
    verificationContext: verificationContext(decision),
  } satisfies PricingOwnerMaterialEvidenceFenceGatewayRequest;
  return { calculatedRevision: promotion.ownerDecisionRevision, ownerAnswer, request };
});

/** Answers the owner replays in order, so a change can land between the two fence phases. */
const replaying = (answers: readonly ReturnType<ReturnType<PricingPromotionOwnerForRequest>>[]) => {
  let next = 0;
  return () => () =>
    Effect.suspend(() => {
      const answer = answers[next] ?? Effect.die('Unexpected owner replay');
      next += 1;
      return answer;
    });
};

describe('Promotion owner final fence with selected material (#1808)', () => {
  const installed = Effect.succeed(snapshot([promotionModule]));

  it.effect('confirms the very material the price was calculated from in both phases', () =>
    Effect.gen(function* confirmsUnchangedMaterial() {
      const { calculatedRevision, ownerAnswer, request } = yield* selectedMaterial;
      const gateway = makePricingPromotionOwnerFinalFenceGateway(
        installed,
        replaying([
          ownerAnswer({ at: verifiedAt, revision: calculatedRevision }),
          ownerAnswer({ at: confirmedAt, revision: calculatedRevision }),
        ]),
      );
      const verification = yield* gateway.verifyOpaqueProofsAgainstCurrentState(request);
      expect(verification.observations).toMatchObject([
        {
          currentOwnerSetRevisionRef: calculatedRevision,
          evidenceVerificationRef: request.sources[0]?.evidenceVerificationRef,
          ownerModuleId: 'commerce.promotion',
        },
      ]);
      const generation = yield* gateway.confirmObservedGenerationsThrough({
        ...request,
        observations: verification.observations,
        through: verification.completedAt,
      });
      expect(generation).toMatchObject({
        confirmations: [{ currentOwnerSetRevisionRef: calculatedRevision }],
        verifiedThrough: confirmedAt,
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed when the installed owner cannot confirm that no offer reaches', () =>
    Effect.gen(function* rejectsUnconfirmedAbsence() {
      const verifyRequest = yield* makeVerifyRequest;
      const { ownerAnswer } = yield* selectedMaterial;
      for (const answer of [
        Effect.fail(new PricingPromotionUnavailable({ reason: 'owner down', retryable: true })),
        ownerAnswer({ at: evaluatedAt, revision: 'promotion-tenant-generation:8' }),
      ]) {
        const gateway = makePricingPromotionOwnerFinalFenceGateway(
          Effect.succeed(snapshot([promotionModule])),
          () => () => answer,
        );
        const failure = yield* gateway.verifyOpaqueProofsAgainstCurrentState(verifyRequest).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingOwnerMaterialEvidenceFenceGatewayUnavailable);
        expect(failure).not.toHaveProperty('observations');
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses publication when the owner changes before or between the fence reads', () =>
    Effect.gen(function* refusesChangedMaterial() {
      const { calculatedRevision, ownerAnswer, request } = yield* selectedMaterial;
      const changed = ownerAnswer({ at: confirmedAt, revision: 'promotion-tenant-generation:99' });
      const stale = Effect.fail(new PricingPromotionUnavailable({ reason: 'No longer Current', retryable: true }));
      for (const answer of [changed, stale]) {
        const gateway = makePricingPromotionOwnerFinalFenceGateway(installed, replaying([answer]));
        const failure = yield* gateway.verifyOpaqueProofsAgainstCurrentState(request).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingOwnerMaterialEvidenceFenceGatewayUnavailable);
      }
      const gateway = makePricingPromotionOwnerFinalFenceGateway(
        installed,
        replaying([ownerAnswer({ at: verifiedAt, revision: calculatedRevision }), changed]),
      );
      const verification = yield* gateway.verifyOpaqueProofsAgainstCurrentState(request);
      const failure = yield* gateway
        .confirmObservedGenerationsThrough({
          ...request,
          observations: verification.observations,
          through: verification.completedAt,
        })
        .pipe(Effect.flip);
      expect(failure.reason).toMatch(/changed after the price was calculated/u);
    }).pipe(withStandInDatabaseClock),
  );
});

const rejection = (reasonCode: 'INELIGIBLE_CHOICE' | 'INACTIVE_PROMOTION') =>
  new PricingPromotionVoucherRejected({
    reason: 'Promotion rejected a Voucher choice held by this purchase',
    reasonCode,
    retryable: false,
  });

describe('a known Promotion rejection at the final fence is not an outage (#1957)', () => {
  const installed = Effect.succeed(snapshot([promotionModule]));

  it.effect(
    'maps a rejected source-free ask to a non-retryable rejection with the code, and an outage stays retryable',
    () =>
      Effect.gen(function* distinguishesRejection() {
        const verifyRequest = yield* makeVerifyRequest;
        for (const reasonCode of ['INELIGIBLE_CHOICE', 'INACTIVE_PROMOTION'] as const) {
          const gateway = makePricingPromotionOwnerFinalFenceGateway(
            installed,
            () => () => Effect.fail(rejection(reasonCode)),
          );
          const failure = yield* gateway.verifyOpaqueProofsAgainstCurrentState(verifyRequest).pipe(Effect.flip);
          expect(failure).toBeInstanceOf(PricingOwnerMaterialEvidenceFenceGatewayRejected);
          expect(failure).toMatchObject({ ownerModuleId: 'commerce.promotion', reasonCode, retryable: false });
        }
        const outage = makePricingPromotionOwnerFinalFenceGateway(
          installed,
          () => () => Effect.fail(new PricingPromotionUnavailable({ reason: 'owner down', retryable: true })),
        );
        const failure = yield* outage.verifyOpaqueProofsAgainstCurrentState(verifyRequest).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingOwnerMaterialEvidenceFenceGatewayUnavailable);
        expect(failure).toMatchObject({ retryable: true });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('maps a rejected replay of retained material to a non-retryable rejection', () =>
    Effect.gen(function* rejectedReplay() {
      const { request } = yield* selectedMaterial;
      const gateway = makePricingPromotionOwnerFinalFenceGateway(
        installed,
        replaying([Effect.fail(rejection('INELIGIBLE_CHOICE'))]),
      );
      const failure = yield* gateway.verifyOpaqueProofsAgainstCurrentState(request).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(PricingOwnerMaterialEvidenceFenceGatewayRejected);
      expect(failure).toMatchObject({ reasonCode: 'INELIGIBLE_CHOICE', retryable: false });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a candidate that holds a Voucher choice before any owner call, as a rejection', () =>
    Effect.gen(function* refusesHeldChoice() {
      const verifyRequest = yield* makeVerifyRequest;
      const { decision } = verifyRequest.verificationContext;
      const held: PricingDecision = {
        ...decision,
        voucherChoices: {
          product: decision.lines
            .slice(0, 1)
            .map(({ occurrenceId }) => ({ occurrenceId, voucherId: '00000000-0000-4000-8000-0000000019a1' })),
        },
      };
      let asked = 0;
      const gateway = makePricingPromotionOwnerFinalFenceGateway(installed, () => () => {
        asked += 1;
        return Effect.die('A held Voucher choice must never reach the owner');
      });
      const failure = yield* gateway
        .verifyOpaqueProofsAgainstCurrentState({
          ...verifyRequest,
          verificationContext: { ...verifyRequest.verificationContext, decision: held },
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reasonCode: 'CHOICES_NOT_ADMITTED', retryable: false });
      expect(asked).toBe(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reaches the publication fence as a non-retryable unverifiable failure naming the code', () =>
    Effect.gen(function* nonRetryableAtTheFence() {
      const verifyRequest = yield* makeVerifyRequest;
      const rejected = Effect.fail(
        new PricingOwnerMaterialEvidenceFenceGatewayRejected({
          ownerModuleId: 'commerce.promotion',
          reason: 'Promotion rejected a Voucher choice held by this purchase',
          reasonCode: 'INACTIVE_PROMOTION',
          retryable: false,
        }),
      );
      const promotion = {
        confirmObservedGenerationsThrough: () => rejected,
        verifyOpaqueProofsAgainstCurrentState: () => rejected,
      };
      const unused = {
        confirmObservedGenerationsThrough: () => Effect.die('Unused owner'),
        verifyOpaqueProofsAgainstCurrentState: () => Effect.die('Unused owner'),
      };
      const fence = makePricingMaterialEvidenceOwnerFinalFenceFromGateways(
        {
          'commerce.catalog': unused,
          'commerce.customer-context': unused,
          'commerce.market-catalog': unused,
          'commerce.pricing': unused,
          'commerce.promotion': promotion,
        },
        revision,
      );
      const failure = yield* fence
        .verifyImmediatelyBeforePublication({
          candidateRef: verifyRequest.candidateRef,
          scope: subjectScope,
          sources: [],
        })
        .pipe(Effect.flip);
      expect(failure).toBeInstanceOf(PricingMaterialEvidenceUnverifiableFailure);
      expect(failure).toMatchObject({ retryable: false });
      expect(failure.reason).toContain('INACTIVE_PROMOTION');
    }).pipe(withStandInDatabaseClock),
  );
});
