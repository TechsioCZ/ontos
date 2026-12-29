import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { Effect } from 'effect';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

// Only the digest is invariant. Never share the snapshot's clock-bound validity window or a handler context.
let revision: string | undefined;
export const catalogCompositionRevision = Effect.gen(function* loadCatalogRevision() {
  if (revision === undefined) {
    const { composition } = yield* makeApplicationCompositionSnapshotFixture(
      ['catalog'],
      ultramodernApiMarker.buildMarker,
    );
    ({ revision } = composition);
  }
  return revision;
});
