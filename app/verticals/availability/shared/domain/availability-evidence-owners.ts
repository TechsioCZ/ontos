import { Effect, Layer } from 'effect';

import { AvailabilityAssortmentOwner } from './availability-assortment-owner.ts';
import { AvailabilityCatalogOwner } from './availability-catalog-owner.ts';
import { AvailabilityOwnerEvidenceUnavailable } from './availability-owner-ports.ts';
import { AvailabilityPurchasingContextOwner } from './availability-purchasing-context-owner.ts';

/*
 * The owners besides Inventory whose facts one Availability decision rests on. Availability states what it needs from
 * each and decides none of it.
 */
const noContext = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'COMMERCE_PURCHASING_CONTEXT' }));
const noCatalog = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'CATALOG' }));
const noAssortment = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'ASSORTMENT' }));

/**
 * Production composition today: `resolve` fails closed and no outcome is ever invented. Missing owner operations (#874):
 * - Commerce Customer Context publishes no resolution of a storefront or buyer context reference for Availability;
 * - Catalog publishes no operation that states the exact selection meaning of a Selection, nor admits Availability;
 * - Assortment admits no Availability call of its PURCHASE evaluation.
 */
export const availabilityEvidenceOwnersUnavailableLive = Layer.mergeAll(
  Layer.succeed(AvailabilityPurchasingContextOwner, { attest: noContext, resolve: noContext }),
  Layer.succeed(AvailabilityCatalogOwner, { attest: noCatalog, resolveStockMeaning: noCatalog }),
  Layer.succeed(AvailabilityAssortmentOwner, { attest: noAssortment }),
);
