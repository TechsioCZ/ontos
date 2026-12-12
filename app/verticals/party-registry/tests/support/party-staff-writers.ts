import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWritersService } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Layer } from 'effect';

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

/**
 * The Party staff writers of an integration suite whose fixture tenant has no provisioned OntOS Search
 * staff corpus: every staff write of a Party change is accepted and recorded nowhere, as the suite
 * proves other facts of the change.
 */
export const UnrecordedPartyStaffWritersLive = Layer.succeed(CoreSearchStaffWriters, {
  forTransaction: () =>
    Effect.succeed({
      alias: () => Effect.succeed({ complete: true }),
      changeEpoch: () => Effect.die('a business transaction changes no staff epoch'),
      write: () => Effect.succeed({ applied: true }),
    }),
});
