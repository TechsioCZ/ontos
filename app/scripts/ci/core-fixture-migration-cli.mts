import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { matchesCoreSnapshotReceipt, requireOwnedLocalCoreFixture } from '../core-fixture-snapshot-proof.mts';
import {
  nativeFixturePhase,
  nativeFixturePhases,
  runOwnerMigrationConvergence,
} from '../migration-convergence-cli.mts';
import { migrationDatabaseLayer } from '../migration-convergence.mts';

const workspace = fileURLToPath(new URL('../../', import.meta.url));

const database = Layer.unwrap(
  Effect.gen(function* connectOwnedLocalCoreFixture() {
    yield* requireOwnedLocalCoreFixture;
    yield* nativeFixturePhase(yield* nativeFixturePhases, 'connect-postgres');
    return migrationDatabaseLayer('core').pipe(Layer.provide(Reactivity.layer));
  }),
);

NodeRuntime.runMain(
  Effect.scoped(runOwnerMigrationConvergence('core', { snapshotReceipt: matchesCoreSnapshotReceipt(workspace) })).pipe(
    Effect.provide(database.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)))),
  ),
);
