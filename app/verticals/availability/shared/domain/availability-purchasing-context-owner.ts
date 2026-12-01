import type { OperationalScope } from '@app/core-runtime';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';
import type { AvailabilitySubject } from './availability-subject.ts';

/**
 * Commerce Customer Context. `resolve` turns the caller's opaque reference into the Commerce-verified purchasing
 * context of the trusted scope; the reference itself proves nothing.
 */
export class AvailabilityPurchasingContextOwner extends Context.Service<
  AvailabilityPurchasingContextOwner,
  {
    readonly attest: (
      input: AvailabilityAttestationRequest,
    ) => Effect.Effect<AvailabilityOwnerAttestation, AvailabilityOwnerFailure>;
    readonly resolve: (input: {
      readonly contextResolutionRef: string;
      readonly scope: OperationalScope;
    }) => Effect.Effect<AvailabilitySubject['purchasingContext'], AvailabilityOwnerFailure>;
  }
>()('@app/availability/shared/domain/availability-purchasing-context-owner/AvailabilityPurchasingContextOwner') {}
