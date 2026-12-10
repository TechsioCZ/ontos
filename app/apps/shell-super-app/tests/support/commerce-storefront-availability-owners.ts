/*
 * Stand-ins for the two owners that publish nothing Availability may call (#874): Catalog and Assortment. Customer
 * Context's resolution and every Inventory read are real.
 */
import { Effect, Layer, Schema } from 'effect';

import { AvailabilityAssortmentOwner } from '../../../../verticals/availability/shared/domain/availability-assortment-owner.ts';
import { AvailabilityCatalogOwner } from '../../../../verticals/availability/shared/domain/availability-catalog-owner.ts';
import type { AvailabilityAttestationRequest } from '../../../../verticals/availability/shared/domain/availability-owner-attestation.ts';
import { ExactCatalogSelectionMeaningSchema } from '../../../../verticals/inventory/shared/domain/stock-item.ts';

const materialEvidence = (owner: 'ASSORTMENT' | 'CATALOG', { useBoundary }: AvailabilityAttestationRequest) => ({
  _tag: 'CURRENT' as const,
  materialEvidence: {
    businessAt: useBoundary.requiredAt,
    contractRef: `controlled.${owner.toLowerCase()}@1`,
    evidenceRef: `controlled-${owner.toLowerCase()}`,
    invalidationConditions: ['CONTROLLED_OWNER_CHANGED'],
    observedAt: useBoundary.requiredAt,
    owner,
    sourceRevisionRefs: ['controlled-1'],
    validFrom: useBoundary.requiredAt,
  },
});

/** The exact selection meaning the controlled Catalog states for a Variant. */
export const meaningOf = (variantId: string) => `meaning:${variantId}`;

/** Stand-ins for Catalog and Assortment only. */
export const controlledEvidenceOwners = Layer.mergeAll(
  Layer.succeed(AvailabilityCatalogOwner, {
    attest: (question) => Effect.succeed(materialEvidence('CATALOG', question)),
    resolveStockMeaning: ({ subject }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(ExactCatalogSelectionMeaningSchema)({
          id: meaningOf(subject.selection.variantRef.resourceId),
          kind: 'PRODUCT_VARIANT',
        }),
      ),
  }),
  Layer.succeed(AvailabilityAssortmentOwner, {
    attest: (question) => Effect.succeed(materialEvidence('ASSORTMENT', question)),
  }),
);
