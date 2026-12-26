import type { AvailabilityPurchaseContext } from '@app/availability-contracts/current-availability-values';
import { DateTime, Effect, Option, Schema } from 'effect';

import { AssortmentPurchaseEvidenceRefSchema } from '@app/assortment-contracts/purchase-evidence-wire';
import type {
  VerifyPurchaseEvidenceRequest,
  VerifyPurchaseEvidenceResponse,
} from '@app/assortment-contracts/purchase-evidence-wire';
import { AvailabilityCartAssortmentAnswerSchema } from '../../shared/domain/availability-cart-assortment-evidence.ts';
import { ownerFailures } from './availability-owner-failures.ts';
import type { AvailabilityCartAssortmentRead } from './availability-cart-assortment-owner.service.ts';

const { unavailable, unverifiable } = ownerFailures('ASSORTMENT');

/** What Availability asks of Assortment's verification: one call, answered or not at all (an outage is no answer). */
export type AssortmentEvidenceCall = (
  request: VerifyPurchaseEvidenceRequest,
) => Effect.Effect<Option.Option<VerifyPurchaseEvidenceResponse>>;

const decodeAnswer = Schema.decodeUnknownEffect(AvailabilityCartAssortmentAnswerSchema);

/**
 * Assortment's selection model is wider than the Catalog one Availability decides over. Only an atomic Variant without a
 * configuration or a package has the same exact meaning in both; any other Selection is not mapped here, so no evidence
 * of it can be relied on (the owners' translation of Package Option, Configuration and Set is an open gap of #1954).
 */
const plainSelection = (selection: Extract<VerifyPurchaseEvidenceResponse, { status: 'CURRENT' }>['selection']) =>
  selection.variantKind === 'ATOMIC' && selection.configuration.kind === 'NONE' && selection.packageOption === undefined
    ? Option.some({ productRef: selection.productRef, variantRef: selection.variantRef })
    : Option.none();

/**
 * Assortment's verification of the issued PURCHASE evidence of one Cart candidate, as the answer Availability relies on.
 * The reference is asked about alone, together with the candidate and context it was issued for: no customer is relayed
 * through Availability. A stale, mismatched or unverifiable reference is never CURRENT; a missing answer is an outage.
 */
export const assortmentEvidenceReader = (
  call: AssortmentEvidenceCall,
  context: AvailabilityPurchaseContext,
): AvailabilityCartAssortmentRead =>
  Effect.fn('AvailabilityAssortmentEvidence.read')(function* read(evidenceRef: string) {
    const answered = yield* call({
      candidateDigest: context.claim.candidateDigest,
      claim: context.claim,
      contextRef: context.contextRef,
      evidenceRef: yield* Schema.decodeUnknownEffect(AssortmentPurchaseEvidenceRefSchema)(evidenceRef).pipe(
        Effect.mapError(unverifiable),
      ),
    });
    if (Option.isNone(answered)) {
      return yield* unavailable(answered);
    }
    const response = answered.value;
    if (response.status === 'UNAVAILABLE') {
      return yield* unavailable(response);
    }
    if (response.status !== 'CURRENT') {
      return yield* unverifiable(response);
    }
    const selection = plainSelection(response.selection);
    if (Option.isNone(selection)) {
      return yield* unverifiable('The Selection has no mapped meaning in Availability');
    }
    return yield* decodeAnswer({
      currentness: 'CURRENT',
      decidedAt: DateTime.formatIso(response.decidedAt),
      evidenceRef: response.evidenceRef,
      outcome: response.outcome,
      purpose: response.purpose,
      selection: selection.value,
      sourceRevisionRefs: response.sourceRevisionRefs,
      subject: response.subject,
    }).pipe(Effect.mapError(unverifiable));
  });
