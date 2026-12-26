import { DateTime, Effect, Schema } from 'effect';

import { AvailabilityCartAssortmentAnswerSchema } from '../../shared/domain/availability-cart-assortment-evidence.ts';
import type {
  AvailabilityCartAssortmentAnswer,
  AvailabilityCartAssortmentSubject,
} from '../../shared/domain/availability-cart-assortment-evidence.ts';
import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type { AvailabilityAttestationRequest } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { AvailabilitySubjectSchema } from '../../shared/domain/availability-subject.ts';
import type {
  CartEvidenceBinding,
  StoredCartPreparation,
} from '../../shared/domain/availability-cart-evidence-binding.ts';
import { ownerFailures } from './availability-owner-failures.ts';

/**
 * Assortment's own verification of the PURCHASE evidence reference it issued for a Cart, as the answer Availability
 * requires. The reference alone is asked about: no customer is relayed through Availability to Assortment.
 */
export type AvailabilityCartAssortmentRead = (
  evidenceRef: string,
) => Effect.Effect<AvailabilityCartAssortmentAnswer, AvailabilityOwnerFailure>;

const { unverifiable } = ownerFailures('ASSORTMENT');

const sameSelection = Schema.toEquivalence(AvailabilitySubjectSchema.fields.selection);

const sameSubject = (left: AvailabilityCartAssortmentSubject, right: AvailabilityCartAssortmentSubject) => {
  if (left.kind === 'GUEST') {
    return right.kind === 'GUEST' && left.guestEvidenceRef === right.guestEvidenceRef;
  }
  if (left.kind === 'RETAIL_PROFILE') {
    return right.kind === 'RETAIL_PROFILE' && left.profileRef === right.profileRef;
  }
  return right.kind === 'COUNTERPARTY' && left.counterpartyRef === right.counterpartyRef;
};

/**
 * Assortment of one Cart preparation: the PURCHASE decision of the exact Selection and subject the evidence reference
 * was issued for. The subject is the holder Customer Context verified for the purchase-purpose context, never one read
 * from a display context. It is Current for this use only when the owner says so now and every binding matches; a decision for
 * another subject, Selection or purpose, a stale one, or no answer at all attests nothing, and a known INELIGIBLE is not
 * an outage. The quantity is not Assortment's to bind: Availability checks the summed demand against stock itself.
 */
export const availabilityCartAssortmentOwnerService = (
  evidenceRef: string,
  readDecision: AvailabilityCartAssortmentRead,
  purchaser: AvailabilityCartAssortmentSubject,
): AvailabilityAssortmentOwner => ({
  attest: Effect.fn('AvailabilityCartAssortmentOwner.attest')(function* attest(
    input: AvailabilityAttestationRequest,
  ): Effect.fn.Return<Effect.Success<ReturnType<AvailabilityAssortmentOwner['attest']>>, AvailabilityOwnerFailure> {
    const { subject, useBoundary } = input;
    if (useBoundary.kind !== 'CART_PREPARATION' && useBoundary.kind !== 'CHECKOUT_SUBMISSION') {
      return yield* unverifiable('Assortment evidence of a Cart answers only its preparation and checkout submission');
    }
    const stated = yield* readDecision(evidenceRef);
    const answer = yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilityCartAssortmentAnswerSchema))(
      stated,
    ).pipe(Effect.mapError(unverifiable));
    if (
      answer.evidenceRef !== evidenceRef ||
      answer.currentness !== 'CURRENT' ||
      !sameSubject(answer.subject, purchaser) ||
      !sameSelection(answer.selection, subject.selection)
    ) {
      return yield* unverifiable('The Assortment decision is not Current for this exact use');
    }
    if (answer.outcome === 'INDETERMINATE') {
      return yield* unverifiable(answer.outcome);
    }
    if (answer.outcome === 'INELIGIBLE') {
      return { _tag: 'NOT_CURRENT' as const, reason: 'ASSORTMENT_INELIGIBLE' };
    }
    return {
      _tag: 'CURRENT' as const,
      materialEvidence: {
        businessAt: useBoundary.requiredAt,
        // The stored Decision Evidence record itself: no contract that publishes its verification exists yet.
        contractRef: 'commerce.assortment.decision-evidence',
        evidenceRef: answer.evidenceRef,
        invalidationConditions: [
          'ASSORTMENT_CONFIGURATION_CHANGED',
          'CATALOG_CLASSIFICATION_CHANGED',
          'CATALOG_SELECTION_CHANGED',
          'CUSTOMER_GROUP_MEMBERSHIP_CHANGED',
        ],
        observedAt: answer.decidedAt,
        owner: 'ASSORTMENT' as const,
        sourceRevisionRefs: answer.sourceRevisionRefs,
        validFrom: useBoundary.requiredAt,
      },
    };
  }),
});

/**
 * Assortment's decision as Availability itself kept it at issuance: the Cart verifies the Assortment reference with its
 * owner, so a verification of Availability's own binding does not ask Assortment again. The stored reference, the exact
 * Selection and the holder of the binding are the answer; its validity is the binding's.
 */
export const storedCartAssortmentRead =
  (
    stored: StoredCartPreparation['preparation'],
    binding: CartEvidenceBinding,
    purchaser: AvailabilityCartAssortmentSubject,
  ): AvailabilityCartAssortmentRead =>
  () =>
    Effect.succeed({
      currentness: 'CURRENT' as const,
      decidedAt: DateTime.formatIso(binding.issuedAt),
      evidenceRef: stored.assortmentEvidenceRef,
      outcome: 'ELIGIBLE' as const,
      purpose: 'PURCHASE' as const,
      selection: stored.selection,
      sourceRevisionRefs: [`availability:cart-binding:${binding.contextDigest}`],
      subject: purchaser,
    });
