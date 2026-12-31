import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Layer } from 'effect';

/** The host's staff writers where a test's command never reaches one: a write would be a defect of the test. */
export const unusedStaffWriters = Layer.succeed(CoreSearchStaffWriters, {
  forTransaction: () => Effect.die('This test writes no staff search entry'),
});

/** The rest of bound command services beside `apply`: no planned import, and nothing indexed changes. */
export const noStaffWrites = {
  importWritesNothing: false,
  staffIds: Effect.succeed({ orderIds: [], productIds: [] }),
  writeStaffEntries: () => Effect.void,
};
