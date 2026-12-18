import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';

/** Assortment of one governed execution: PURCHASE eligibility of the exact Selection for the purchasing subject. */
export interface AvailabilityAssortmentOwner {
  readonly attest: (
    input: AvailabilityAttestationRequest,
  ) => Effect.Effect<AvailabilityOwnerAttestation, AvailabilityOwnerFailure>;
}
