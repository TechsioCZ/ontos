import { Effect, Predicate } from 'effect';

import { CoreSearchProjectionInvalid, CoreSearchProjectionStore } from '../search/projection.ts';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  makeInMemoryCoreSearchProjectionStore,
} from '../search/projection.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../search/structured/in-memory.ts';

type ProjectionOwner = Pick<CoreSearchProjectionStoreService, 'apply'>;
type CatchUpOwner = Pick<ReturnType<typeof makeInMemoryCoreSearchProjectionStore>, 'withCatchUpTransitions'>;
const supportsCatchUp = (owner: ProjectionOwner): owner is ProjectionOwner & CatchUpOwner =>
  'withCatchUpTransitions' in owner && Predicate.isFunction(owner.withCatchUpTransitions);

/** Coordinate catch-up and structured indexing over the contextual in-memory projection owner. */
export const makeInMemoryCoreSearchCatchUp = Effect.fn('CoreSearchCatchUpStore.makeInMemory')(
  function* makeInMemoryCatchUp(registrations: readonly CoreSearchProjectionRegistration[]) {
    const owner = yield* CoreSearchProjectionStore;
    if (!supportsCatchUp(owner)) {
      return yield* new CoreSearchProjectionInvalid({
        code: 'core_search_projection_invalid',
        reason: 'Core Search catch-up requires its in-memory projection owner',
      });
    }
    const { coordinateCatchUp, projectionStore, structuredStore } =
      yield* makeInMemoryCoreSearchStructuredSearch(registrations);
    return Object.freeze({
      catchUpStore: Object.freeze(owner.withCatchUpTransitions(coordinateCatchUp)),
      projectionStore,
      structuredStore,
    });
  },
);
