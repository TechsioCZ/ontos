import { Context } from 'effect';
import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';

/** Assortment: PURCHASE eligibility of the exact Selection for the verified purchasing subject. */
export class AvailabilityAssortmentOwner extends Context.Service<
  AvailabilityAssortmentOwner,
  {
    readonly attest: (
      input: AvailabilityAttestationRequest,
    ) => Effect.Effect<AvailabilityOwnerAttestation, AvailabilityOwnerFailure>;
  }
>()('@app/availability/shared/domain/availability-assortment-owner/AvailabilityAssortmentOwner') {}
