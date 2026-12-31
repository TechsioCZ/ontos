import { nativeHttpScenario } from './support/native-http-platform.mts';
import { Effect } from 'effect';
import { it } from 'effect-rstest';

import { syncConformance } from './support/symmy-c14-sync-world.spec.mts';

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) =>
  suite.effect(
    'INTERNAL_C14 unseen SKUs receive stock and source prices with or without Categories; only source-selected Categories are assigned',
    () => Effect.scoped(syncConformance()),
    360_000,
  ),
);
