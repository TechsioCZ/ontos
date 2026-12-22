import { fileURLToPath } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';

import { CORE_MIGRATION_MANIFEST } from '../../packages/core-runtime/scripts/migration-equivalence.mts';
import { writeCoreSnapshotReceipt } from '../core-fixture-snapshot-proof.mts';
import { checkOwnerSnapshot } from '../migration-convergence-cli.mts';

const workspace = fileURLToPath(new URL('../../', import.meta.url));

NodeRuntime.runMain(
  writeCoreSnapshotReceipt(workspace, checkOwnerSnapshot('core', CORE_MIGRATION_MANIFEST)).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);
