/*
 * A stand-in for the one owner that publishes nothing Availability may call (#874): Assortment has no production
 * PURCHASE decision source. Catalog's selection meaning, Customer Context's resolution and every Inventory read are
 * real.
 */
import { Effect, Layer } from 'effect';

import { AvailabilityAssortmentOwner } from '../../../../verticals/availability/shared/domain/availability-assortment-owner.ts';

/** A stand-in for Assortment only. */
export const controlledEvidenceOwners = Layer.succeed(AvailabilityAssortmentOwner, {
  attest: ({ useBoundary }) =>
    Effect.succeed({
      _tag: 'CURRENT' as const,
      materialEvidence: {
        businessAt: useBoundary.requiredAt,
        contractRef: 'controlled.assortment@1',
        evidenceRef: 'controlled-assortment',
        invalidationConditions: ['CONTROLLED_OWNER_CHANGED'],
        observedAt: useBoundary.requiredAt,
        owner: 'ASSORTMENT',
        sourceRevisionRefs: ['controlled-1'],
        validFrom: useBoundary.requiredAt,
      },
    }),
});
