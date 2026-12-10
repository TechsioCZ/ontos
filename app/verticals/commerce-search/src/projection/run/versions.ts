import { CoreSearchProjectionInvalid, CoreSearchProjectionReplacementSchema } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { nextSliceVersion } from './run-state.ts';

export const DiscoveryProjectionVersionSchema = CoreSearchProjectionReplacementSchema.fields.rebuildVersion;

export const allocateDiscoveryProjectionVersion = Effect.fn('CommerceSearch.allocateDiscoveryProjectionVersion')(
  function* allocate(invoker: ScopedRoutineInvoker, input: { readonly sliceId: string }) {
    const rows = yield* nextSliceVersion(invoker, input);
    const version = rows[0]?.version;
    if (rows.length !== 1 || !Schema.is(DiscoveryProjectionVersionSchema)(version)) {
      return yield* new CoreSearchProjectionInvalid({
        code: 'core_search_projection_invalid',
        reason: 'Slice did not allocate one projection version',
      });
    }
    return version;
  },
);
