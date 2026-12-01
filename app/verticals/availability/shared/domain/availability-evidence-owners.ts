import { Effect, Layer } from 'effect';

import { AvailabilityAssortmentOwner } from './availability-assortment-owner.ts';
import { AvailabilityCatalogOwner } from './availability-catalog-owner.ts';
import { AvailabilityOwnerEvidenceUnavailable } from './availability-owner-ports.ts';

/*
 * Catalog and Assortment facts one Availability decision rests on, besides Inventory's and Customer Context's
 * published reads. Availability states what it needs from each and decides none of it.
 */
const noCatalog = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'CATALOG' }));
const noAssortment = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'ASSORTMENT' }));

/**
 * Production composition today: both fail closed and no outcome is ever invented. Missing owner operations (#874):
 * - Catalog publishes no operation that states the exact selection meaning of a Selection, nor admits Availability;
 * - Assortment's PURCHASE evaluation has no production decision source and admits no Availability call.
 */
export const availabilityEvidenceOwnersUnavailableLive = Layer.mergeAll(
  Layer.succeed(AvailabilityCatalogOwner, { attest: noCatalog, resolveStockMeaning: noCatalog }),
  Layer.succeed(AvailabilityAssortmentOwner, { attest: noAssortment }),
);
