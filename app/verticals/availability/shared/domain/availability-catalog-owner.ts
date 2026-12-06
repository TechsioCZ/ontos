import type { CatalogToStockBindingResolutionRequest } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { AvailabilityAttestationRequest, AvailabilityOwnerAttestation } from './availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from './availability-owner-ports.ts';

/** Catalog's opaque identity of what exactly is selected. Inventory binds Stock Items to it; nobody may derive it. */
export type AvailabilityExactSelectionMeaning =
  CatalogToStockBindingResolutionRequest['demand']['exactSelectionMeaning'];

/** Catalog: the exact selection meaning of the requested Selection and Unit, and their Currentness. */
export class AvailabilityCatalogOwner extends Context.Service<
  AvailabilityCatalogOwner,
  {
    readonly attest: (
      input: AvailabilityAttestationRequest,
    ) => Effect.Effect<AvailabilityOwnerAttestation, AvailabilityOwnerFailure>;
    readonly resolveStockMeaning: (
      input: Pick<AvailabilityAttestationRequest, 'scope' | 'subject'>,
    ) => Effect.Effect<AvailabilityExactSelectionMeaning, AvailabilityOwnerFailure>;
  }
>()('@app/availability/shared/domain/availability-catalog-owner/AvailabilityCatalogOwner') {}
