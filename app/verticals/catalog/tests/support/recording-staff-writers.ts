import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { Effect, Layer } from 'effect';

/** Staff writers that record every staff write of a business transaction instead of calling Core. */
export const recordingStaffWriters = (writes: CoreSearchStaffEntryWriteInput[]): CoreSearchStaffWritersService => ({
  forTransaction: () =>
    Effect.succeed({
      alias: () => Effect.succeed({ complete: true }),
      changeEpoch: () => Effect.die('a business transaction changes no staff epoch'),
      write: (write) => {
        writes.push(write);
        return Effect.succeed({ applied: true });
      },
    }),
});

/** Runs a Catalog write whose staff search entries are recorded nowhere: the test proves other facts of the write. */
export const withUnrecordedStaffWrites = Effect.provideService(CoreSearchStaffWriters, recordingStaffWriters([]));

/** The staff writers of an HTTP test assembly whose Catalog writes record their staff entries nowhere. */
export const UnrecordedStaffWritersLive = Layer.succeed(CoreSearchStaffWriters, recordingStaffWriters([]));
