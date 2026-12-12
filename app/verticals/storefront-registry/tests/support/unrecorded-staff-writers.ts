import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWritersService } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Layer } from 'effect';

/** Staff writers that accept every staff write of a business transaction without calling Core. */
const unrecordedStaffWriters: CoreSearchStaffWritersService = {
  forTransaction: () =>
    Effect.succeed({
      alias: () => Effect.succeed({ complete: true }),
      changeEpoch: () => Effect.die('a business transaction changes no staff epoch'),
      write: () => Effect.succeed({ applied: true }),
    }),
};

/** Runs a Storefront Registry write whose staff search entry is recorded nowhere: the test proves other facts. */
export const withUnrecordedStaffWrites = Effect.provideService(CoreSearchStaffWriters, unrecordedStaffWriters);

/** The staff writers of a test assembly whose Storefront Registry writes record their staff entries nowhere. */
export const UnrecordedStaffWritersLive = Layer.succeed(CoreSearchStaffWriters, unrecordedStaffWriters);
