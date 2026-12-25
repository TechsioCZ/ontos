import type { CatalogToStockBindingResolutionRequest } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';

/** Catalog's opaque identity of what exactly is selected. Inventory binds Stock Items to it; nobody may derive it. */
export type AvailabilityExactSelectionMeaning =
  CatalogToStockBindingResolutionRequest['demands'][number]['exactSelectionMeaning'];

type AvailabilityCatalogAttestation =
  | Extract<AvailabilityOwnerAttestation, { _tag: 'NOT_CURRENT' }>
  | (Extract<AvailabilityOwnerAttestation, { _tag: 'CURRENT' }> & {
      readonly exactSelectionMeaning: AvailabilityExactSelectionMeaning;
    });

/**
 * Catalog, asked per execution through its published selection stock meaning: the exact selection meaning of the
 * requested Selection, Unit and Quantity, and their Currentness.
 */
export interface AvailabilityCatalogOwner {
  readonly attest: (
    input: AvailabilityAttestationRequest,
  ) => Effect.Effect<AvailabilityCatalogAttestation, AvailabilityOwnerFailure>;
  readonly resolveStockMeaning: (
    input: Pick<AvailabilityAttestationRequest, 'subject'>,
  ) => Effect.Effect<AvailabilityExactSelectionMeaning, AvailabilityOwnerFailure>;
}
