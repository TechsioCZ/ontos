import { Effect } from 'effect';

import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  inMemoryCoreSearchCatchUpTransitions,
} from '../search/projection.ts';
import type { CoreSearchProjectionRegistration } from '../search/projection.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../search/structured/in-memory.ts';

/** Coordinate catch-up and structured indexing over the contextual in-memory projection owner. */
export const makeInMemoryCoreSearchCatchUp = Effect.fn('CoreSearchCatchUpStore.makeInMemory')(
  function* makeInMemoryCatchUp(registrations: readonly CoreSearchProjectionRegistration[]) {
    const owner = yield* CoreSearchProjectionStore;
    const transitions = inMemoryCoreSearchCatchUpTransitions(owner);
    if (transitions === undefined) {
      return yield* new CoreSearchProjectionInvalid({
        code: 'core_search_projection_invalid',
        reason: 'Core Search catch-up requires its in-memory projection owner',
      });
    }
    const { coordinateCatchUp, projectionStore, structuredStore } =
      yield* makeInMemoryCoreSearchStructuredSearch(registrations);
    return Object.freeze({
      catchUpStore: Object.freeze(coordinateCatchUp(transitions)),
      projectionStore,
      structuredStore,
    });
  },
);
