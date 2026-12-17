import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { CoreDatabase, CoreDatabaseLive } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseConfigLive } from '../../packages/core-runtime/src/db/config.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../../packages/core-runtime/src/db/pool-configuration.ts';
import { installOperationalScope } from '../../packages/core-runtime/src/db/scoped-transaction.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { buildApplicationCompositionCatalog } from '../../packages/core-runtime/src/modules/application-composition-catalog.ts';
import { reconcileTenantStaffSearch } from '../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import { ProcessDatabasePoolsLive } from '../zerops/process-database-pools.mts';

/** The same idempotent Core reconciliation as module installation, for a preserved local tenant after migration. */
export const reconcileLocalStaffSearch = Effect.fn('LocalStaffSearch.reconcile')(function* reconcile(input: {
  readonly ownerPrincipalId: string;
  readonly tenantId: string;
}) {
  const scope = yield* stageScopeOf({ principalId: input.ownerPrincipalId, tenantId: input.tenantId });
  const active = yield* loadActiveApplicationComposition(yield* ActiveApplicationCompositionService);
  const catalog = yield* buildApplicationCompositionCatalog(active.composition);
  const { executor } = yield* CoreDatabase;
  const targets = yield* executor.transaction((transaction) =>
    installOperationalScope(transaction, scope, APP_DATABASE_IDENTITY_ENROLLMENT).pipe(
      Effect.flatMap((scoped) =>
        reconcileTenantStaffSearch(scoped, { composition: catalog, tenantId: input.tenantId }),
      ),
    ),
  );
  yield* Console.log({ pendingFirstBuilds: targets.length, staffSearchReconciled: true, tenantId: input.tenantId });
});

const database = CoreDatabaseLive.pipe(
  Layer.provide(DatabaseConfigLive),
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
);
const composition = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer))),
);
const runtime = Layer.mergeAll(database, composition, Reactivity.layer, NodeServices.layer).pipe(
  Layer.provide(ProcessDatabasePoolsLive),
);
const identity = (name: string) => Flag.String(name).pipe(Flag.withSchema(Schema.String.check(Schema.isUUID())));
const command = Command.make(
  'reconcile-local-staff-search',
  { ownerPrincipalId: identity('owner-principal-id'), tenantId: identity('tenant-id') },
  reconcileLocalStaffSearch,
);

if (import.meta.main) {
  NodeRuntime.runMain(Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(runtime), Effect.scoped));
}
