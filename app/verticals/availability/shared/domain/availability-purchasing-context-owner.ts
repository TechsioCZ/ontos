import type { OperationalScope } from '@app/core-runtime';
import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';
import type { AvailabilitySubject } from './availability-subject.ts';

/**
 * Commerce Customer Context, asked per execution through its published resolution. `resolve` turns the caller's opaque
 * reference into the Commerce-verified purchasing context of the trusted scope; the reference itself proves nothing.
 */
export interface AvailabilityPurchasingContextOwner {
  readonly attest: (
    input: AvailabilityAttestationRequest,
  ) => Effect.Effect<AvailabilityOwnerAttestation, AvailabilityOwnerFailure>;
  readonly resolve: (input: {
    readonly contextResolutionRef: string;
    readonly scope: OperationalScope;
  }) => Effect.Effect<AvailabilitySubject['purchasingContext'], AvailabilityOwnerFailure>;
}
