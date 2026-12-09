import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWritersService } from '@app/core-runtime/search/foundation/contracts';
import { Effect } from 'effect';

/**
 * The Party staff writers every Party-changing Action requires. Unit tests whose persistence is
 * stubbed substitute the owner persistence itself, so no staff entry is ever written through them.
 */
export const stubbedPersistenceStaffWriters: CoreSearchStaffWritersService = {
  forTransaction: () => Effect.die('The stubbed Party persistence writes no OntOS Search staff entry'),
};

/** Provide the stubbed-persistence staff writers to an Action handler run. */
export const withStubbedPersistenceStaffWriters = Effect.provideService(
  CoreSearchStaffWriters,
  stubbedPersistenceStaffWriters,
);
