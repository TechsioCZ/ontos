import { Effect, Layer } from 'effect';

import { AvailabilityAssortmentOwner } from './availability-assortment-owner.ts';
import { AvailabilityOwnerEvidenceUnavailable } from './availability-owner-ports.ts';

/*
 * The one owner fact no published read supplies: Assortment's PURCHASE eligibility. Catalog, Customer Context and
 * Inventory are asked per execution through their published reads. Availability decides none of it.
 */
const noAssortment = () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'ASSORTMENT' }));

/**
 * Production composition today: Assortment fails closed and no outcome is ever invented. Missing owner operation
 * (#874): Assortment's PURCHASE evaluation has no production decision source and admits no Availability call.
 */
export const availabilityEvidenceOwnersUnavailableLive = Layer.succeed(AvailabilityAssortmentOwner, {
  attest: noAssortment,
});
