import { Context, Effect, Layer, Option } from 'effect';

import { CoreSearchStaffWriters } from '../search/foundation/contracts.ts';
import type { CoreSearchStaffWritersService } from '../search/foundation/contracts.ts';

/** Staff writers that accept every staff write of a business transaction and record it nowhere. */
const unrecordedStaffWriters: CoreSearchStaffWritersService = {
  forTransaction: () =>
    Effect.succeed({
      alias: () => Effect.succeed({ complete: true }),
      changeEpoch: () => Effect.die('a business transaction changes no staff epoch'),
      write: () => Effect.succeed({ applied: true }),
    }),
};

/**
 * Runs a fixture's owner write with the staff writers its caller provides, or with unrecorded ones: a
 * fixture tenant has no OntOS Search staff corpus unless its test provisions one, and a test that proves
 * staff search provides its own writers.
 */
export const withFixtureStaffWriters = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Exclude<Requirements, CoreSearchStaffWriters>> =>
  Effect.serviceOption(CoreSearchStaffWriters).pipe(
    Effect.flatMap((provided) =>
      effect.pipe(
        Effect.provideService(
          CoreSearchStaffWriters,
          Option.getOrElse(provided, () => unrecordedStaffWriters),
        ),
      ),
    ),
  );

/**
 * Unrecorded staff writers for a test that runs an owner's Actions outside a provisioned staff corpus: every staff
 * write the Actions make is accepted and recorded nowhere. A test that proves staff search provides its own writers.
 */
export const unrecordedStaffContext = Context.make(CoreSearchStaffWriters, unrecordedStaffWriters);
export const UnrecordedStaffWritersLive = Layer.succeedContext(unrecordedStaffContext);
