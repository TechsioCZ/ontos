import { OwnerReadAccess } from '@app/core-runtime/search/owner-coverage/access';
import type { OwnerReadOutcome } from '@app/core-runtime/search/owner-coverage/contract';
import { makeOwnerCoverageReader } from '@app/core-runtime/search/owner-coverage/runtime';
import type { OwnerReadPageInput } from '@app/core-runtime/search/owner-coverage/runtime';
import { Effect } from 'effect';

const unsupported: OwnerReadOutcome = Object.freeze({ kind: 'unavailable', reason: 'unsupported' });

/** No approved internal owner complete-read operation is installed. */
export const ontosCompleteReadRegistry = Object.freeze({
  readPage: (_input: OwnerReadPageInput) => Effect.succeed(unsupported),
});

/** An adopter keeps one native Scope for the entire paginated session. */
export const makeOntosCompleteReadRegistry = Effect.fn('OntosSearch.completeReadRegistry')(
  function* completeReadRegistry() {
    const reader = yield* makeOwnerCoverageReader();
    const readPage = Effect.fn('OntosSearch.readCompletePage')(function* readPage(input: OwnerReadPageInput) {
      const { context } = yield* OwnerReadAccess;
      if (context.consumer !== 'ontos-search') {
        return unsupported;
      }
      return yield* reader.readPage(input);
    });
    return Object.freeze({ readPage });
  },
);
