/**
 * The Promotion owner final fence. A selected contribution is asked again at the owner and must be the
 * very material the price was calculated from. Without selected material, the publishable states are
 * governed evidence that Promotion is not in the active Application Composition, or the installed
 * owner answering again that no offer reaches the purchase.
 */
import type { ActiveApplicationCompositionLoad, ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { ActiveApplicationCompositionService, loadActiveApplicationComposition } from '@app/core-runtime';
import type { PricingMaterialEvidenceFenceSource } from '@app/pricing-contracts/domain/material-evidence';
import type { VerifiedPromotionApplicationSet } from '@app/pricing-contracts/domain/promotion-application-set';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type {
  PricingMaterialEvidenceFenceExpectation,
  PricingMaterialEvidenceFenceSourceObservation,
} from '../services/material-evidence-final-validation.service.ts';
import {
  PricingPromotionMaterialEvidenceFenceGateway,
  PricingOwnerMaterialEvidenceFenceGatewayRejected,
  PricingOwnerMaterialEvidenceFenceGatewayUnavailable,
} from './material-evidence-owner-final-fence.ts';
import type {
  PricingOwnerMaterialEvidenceFenceGateway,
  PricingOwnerMaterialEvidenceFenceGatewayRequest,
} from './material-evidence-owner-final-fence.ts';
import { pricingPromotionOwnerFor } from './promotion-owner.ts';
import type { PricingPromotionOwnerEnvironment } from './promotion-owner.ts';
import { promotionOwnerMaterial } from './promotion-source-evidence.ts';
import { PricingPromotionVoucherRejected } from '../services/pricing-promotion-voucher-rejected.ts';
import {
  pricingPromotionAbsenceIsCurrent,
  pricingPromotionOwnerRequest,
} from '../services/promotion-application.service.ts';
import type { PricingPromotionOwnerPort } from '../services/promotion-application.service.ts';

export const PROMOTION_MODULE_ID = 'commerce.promotion';

const unavailable = (reason: string, cause?: unknown) => {
  const failure = new PricingOwnerMaterialEvidenceFenceGatewayUnavailable({
    ownerModuleId: PROMOTION_MODULE_ID,
    reason,
    retryable: true,
  });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', { configurable: true, enumerable: false, value: cause });
};

/**
 * A Promotion answer that knowingly refuses a held Voucher choice is a rejection, non-retryable and distinct from
 * an outage (#1957). Every other failure of the owner question stays a retryable unavailability.
 */
const ownerAnswerFailure = (reason: string, cause: unknown) =>
  Schema.is(PricingPromotionVoucherRejected)(cause)
    ? new PricingOwnerMaterialEvidenceFenceGatewayRejected({
        ownerModuleId: PROMOTION_MODULE_ID,
        reason: cause.reason,
        reasonCode: cause.reasonCode,
        retryable: false,
      })
    : unavailable(reason, cause);

const assertCompositionCurrentAt = (
  snapshot: ActiveApplicationCompositionSnapshot,
  instant: string,
  compositionRevision: string,
): Effect.Effect<ActiveApplicationCompositionSnapshot, PricingOwnerMaterialEvidenceFenceGatewayUnavailable> => {
  if (snapshot.composition.revision !== compositionRevision) {
    return Effect.fail(unavailable('Promotion module-absence evidence belongs to a different composition revision'));
  }
  const checkedAt = DateTime.makeUnsafe(instant);
  if (
    DateTime.toEpochMillis(snapshot.observedAt) > DateTime.toEpochMillis(checkedAt) ||
    DateTime.toEpochMillis(checkedAt) >= DateTime.toEpochMillis(snapshot.validUntil)
  ) {
    return Effect.fail(
      unavailable('Active Application Composition evidence is not Current through the Promotion final-fence instant'),
    );
  }
  return Effect.succeed(snapshot);
};

const loadComposition = (load: ActiveApplicationCompositionLoad, instant: string, compositionRevision: string) =>
  load.pipe(
    Effect.mapError((cause) =>
      unavailable('Authoritative active Application Composition evidence for Promotion is unavailable', cause),
    ),
    Effect.flatMap((snapshot) => assertCompositionCurrentAt(snapshot, instant, compositionRevision)),
  );

export const installsPromotion = (snapshot: ActiveApplicationCompositionSnapshot): boolean =>
  snapshot.composition.modules.some(({ moduleId }) => moduleId === PROMOTION_MODULE_ID);

export type PricingPromotionOwnerForRequest = (
  environment: PricingPromotionOwnerEnvironment,
) => PricingPromotionOwnerPort['ask'];

interface ReplayedSource {
  readonly observation: PricingMaterialEvidenceFenceSourceObservation;
  readonly verified: VerifiedPromotionApplicationSet;
}

type SourceFreeRequest = Pick<
  PricingOwnerMaterialEvidenceFenceGatewayRequest,
  'compositionRevision' | 'scope' | 'verificationContext'
>;

/** An installed owner proves a source-free price only by answering again that no offer reaches it. */
const confirmNoApplicableOffer = Effect.fn('PricingPromotionOwnerFinalFence.confirmNoApplicableOffer')(
  function* confirmAbsence(replayFor: PricingPromotionOwnerForRequest, input: SourceFreeRequest) {
    const decision = input.verificationContext?.decision;
    if (decision === undefined) {
      return yield* unavailable('Exact candidate evaluation context is required to ask Promotion again');
    }
    const ask = replayFor({
      compositionRevision: input.compositionRevision,
      requestCorrelation: input.scope.correlationId,
      scope: input.scope,
    });
    const answer = yield* pricingPromotionOwnerRequest(decision).pipe(
      Effect.flatMap(({ ownerRequest }) => ask({ ownerRequest }, decision)),
      Effect.mapError((cause) =>
        ownerAnswerFailure('Promotion is installed and could not confirm that no offer reaches this purchase', cause),
      ),
    );
    if (answer.claim !== 'NO_APPLICABLE_OFFER' || !pricingPromotionAbsenceIsCurrent(answer, decision)) {
      return yield* unavailable('Promotion is installed and an offer may now reach this purchase');
    }
    return answer;
  },
);

type SelectedSources = Pick<
  PricingOwnerMaterialEvidenceFenceGatewayRequest,
  'candidateRef' | 'compositionRevision' | 'scope' | 'typedSources' | 'verificationContext'
> & { readonly expectations: readonly Pick<PricingMaterialEvidenceFenceExpectation, 'evidenceVerificationRef'>[] };

const replaySelected = (replayFor: PricingPromotionOwnerForRequest, input: SelectedSources) => {
  const typed = new Map<string, PricingMaterialEvidenceFenceSource>(
    (input.typedSources ?? []).flatMap((source) =>
      'sourceEvidence' in source
        ? [[source.sourceEvidence.completeness.verification.verificationRef, source] as const]
        : [],
    ),
  );
  const ask = replayFor({
    compositionRevision: input.compositionRevision,
    requestCorrelation: input.scope.correlationId,
    scope: input.scope,
  });
  const decision = input.verificationContext?.decision;
  return Effect.forEach(
    input.expectations,
    Effect.fnUntraced(function* replayOne(expected) {
      if (decision === undefined) {
        return yield* unavailable('Exact candidate evaluation context is required to replay Promotion material');
      }
      const source = typed.get(expected.evidenceVerificationRef);
      if (
        source === undefined ||
        !('sourceEvidence' in source) ||
        source.verificationMaterial.kind !== 'PROMOTION_APPLICABILITY_AUTHORITY'
      ) {
        return yield* unavailable('Exact typed Promotion authority is required for every retained proof');
      }
      const { application, currentness } = source.verificationMaterial;
      const verificationContext = source.sourceEvidence.request;
      const verified = yield* ask(currentness.replay, decision).pipe(
        Effect.mapError((cause) => ownerAnswerFailure('Promotion could not replay the retained proof', cause)),
      );
      if (verified.claim !== 'CURRENT') {
        return yield* unavailable('Promotion material changed after the price was calculated');
      }
      const current = promotionOwnerMaterial({ application, currentness, verified });
      if (current === undefined || verificationContext.ownerScope.predicateRef !== current.predicateRef) {
        return yield* unavailable('Promotion material changed after the price was calculated');
      }
      const observation: PricingMaterialEvidenceFenceSourceObservation = {
        currentFacts: current.currentFacts.map(({ factRef, factRevisionRef, verificationRef }) => ({
          factRef,
          factRevisionRef,
          verificationRef,
        })),
        currentInvalidationGenerationRef: verified.ownerRevision,
        currentOwnerSetRevisionRef: verified.ownerRevision,
        evidenceInvalidationGenerationRef: verified.ownerRevision,
        evidenceVerificationRef: current.verificationRef,
        family: 'PROMOTION',
        observedAt: DateTime.formatIso(verified.verifiedAt),
        ownerModuleId: PROMOTION_MODULE_ID,
        ownerRootRef: current.ownerRootRef,
        predicateRef: current.predicateRef,
        tenantId: verified.applicationSet.tenantId,
      };
      return { observation, verified } satisfies ReplayedSource;
    }),
    { concurrency: 1 },
  );
};

export const makePricingPromotionOwnerFinalFenceGateway = (
  load: ActiveApplicationCompositionLoad,
  replayFor: PricingPromotionOwnerForRequest,
): PricingOwnerMaterialEvidenceFenceGateway => ({
  confirmObservedGenerationsThrough: Effect.fn('PricingPromotionOwnerFinalFence.confirmObservedGenerationsThrough')(
    function* confirm(request) {
      const { compositionRevision, observations, through, typedSources } = request;
      if (observations.length === 0 && (typedSources === undefined || typedSources.length === 0)) {
        const snapshot = yield* loadComposition(load, through, compositionRevision);
        if (!installsPromotion(snapshot)) {
          return {
            confirmations: [],
            verifiedThrough: snapshot.validUntil.pipe(DateTime.subtract({ milliseconds: 1 }), DateTime.formatIso),
          };
        }
        const absence = yield* confirmNoApplicableOffer(replayFor, request);
        const absentThrough = DateTime.formatIso(absence.verifiedAt);
        if (absentThrough < through || DateTime.formatIso(absence.currentThrough) <= through) {
          return yield* unavailable('Promotion absence is not Current through the aggregate publication fence');
        }
        return { confirmations: [], verifiedThrough: absentThrough };
      }
      const replayed = yield* replaySelected(replayFor, { ...request, expectations: observations });
      const instants = replayed.map(({ verified }) => DateTime.formatIso(verified.verifiedAt)).toSorted();
      const [verifiedThrough] = instants;
      if (
        verifiedThrough === undefined ||
        verifiedThrough < through ||
        replayed.some(({ verified }) => DateTime.formatIso(verified.currentThrough) <= through)
      ) {
        return yield* unavailable('Promotion material is not Current through the aggregate publication fence');
      }
      return {
        confirmations: replayed.map(({ observation }) => ({
          currentFacts: observation.currentFacts,
          currentInvalidationGenerationRef: observation.currentInvalidationGenerationRef,
          currentOwnerSetRevisionRef: observation.currentOwnerSetRevisionRef,
          evidenceInvalidationGenerationRef: observation.evidenceInvalidationGenerationRef,
          evidenceVerificationRef: observation.evidenceVerificationRef,
        })),
        verifiedThrough,
      };
    },
  ),
  verifyOpaqueProofsAgainstCurrentState: Effect.fn(
    'PricingPromotionOwnerFinalFence.verifyOpaqueProofsAgainstCurrentState',
  )(function* verify(request) {
    const { compositionRevision, sources, typedSources, verificationContext } = request;
    if (sources.length === 0) {
      if (typedSources !== undefined && typedSources.length !== 0) {
        return yield* unavailable('Selected Promotion authority has no retained proof expectation');
      }
      if (verificationContext === undefined) {
        return yield* unavailable(
          'Exact candidate evaluation context is required for Promotion module-absence verification',
        );
      }
      const snapshot = yield* loadComposition(load, verificationContext.evaluatedAt, compositionRevision);
      if (!installsPromotion(snapshot)) {
        return { completedAt: DateTime.formatIso(snapshot.observedAt), observations: [] };
      }
      const absence = yield* confirmNoApplicableOffer(replayFor, request);
      return { completedAt: DateTime.formatIso(absence.verifiedAt), observations: [] };
    }
    const replayed = yield* replaySelected(replayFor, { ...request, expectations: sources });
    const observations = replayed.map(({ observation }) => observation);
    const now = DateTime.formatIso(yield* DateTime.now);
    return {
      completedAt: [now, ...observations.map(({ observedAt }) => observedAt)].toSorted().at(-1) ?? now,
      observations,
    };
  }),
});

export const pricingPromotionOwnerFinalFenceLive = Layer.effect(
  PricingPromotionMaterialEvidenceFenceGateway,
  Effect.gen(function* promotionOwnerFinalFence() {
    const composition = yield* ActiveApplicationCompositionService;
    const crypto = yield* SecureRandom.SecureRandom;
    return makePricingPromotionOwnerFinalFenceGateway(loadActiveApplicationComposition(composition), (environment) =>
      pricingPromotionOwnerFor(environment, crypto),
    );
  }),
);
