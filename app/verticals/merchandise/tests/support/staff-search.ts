import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Layer } from 'effect';

/** The host's staff writers where a test's command never reaches one: a write would be a defect of the test. */
export const unusedStaffWriters = Layer.succeed(CoreSearchStaffWriters, {
  forTransaction: () => Effect.die('This test writes no staff search entry'),
});

/** The staff search part of bound command services: a command that changes nothing indexed writes nothing. */
export const noStaffWrites = {
  staffIds: Effect.succeed({ orderIds: [], productIds: [] }),
  writeStaffEntries: () => Effect.void,
};
