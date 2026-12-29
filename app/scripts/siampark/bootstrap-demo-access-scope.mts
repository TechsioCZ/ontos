#!/usr/bin/env node
/**
 * The demo tenant's tenant-context access scope, written before the access catalog release is published.
 *
 * Publication reconciles every active tenant under its tenant-context fence. A demo database created before
 * Authorization v2 already holds the demo tenant, but without that scope, so publication refuses it, and the reset
 * that would bootstrap it runs only after the catalog its reviewed Roles compile against is published.
 * This writes the scope and its fence the tenant bootstrap writes (idempotent, conflict-free on a re-run); the
 * reset then bootstraps the rest. A database without the demo tenant has nothing to fence and is left untouched.
 */
import { CoreDatabasePool, DATABASE_POOLS } from '../../packages/core-runtime/src/db/pool-configuration.ts';
import { NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Config, Console, Effect, Exit, Layer, Redacted, Schema } from 'effect';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import {
  bootstrapScopesOf,
  writeBootstrapScopes,
} from '../../packages/core-runtime/src/access/bootstrap/persistence.ts';
import { CoreDatabase, CoreDatabaseLive } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseConfig, parseDatabaseConfig } from '../../packages/core-runtime/src/db/config.ts';
import { tenants } from '../../packages/core-runtime/src/db/schema.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { demoAccounts, demoTenantId } from './fixtures.mts';

class DemoAccessScopeError extends Schema.TaggedError<DemoAccessScopeError>()('DemoAccessScopeError', {
  reason: Schema.String,
}) {}

const DatabaseLive = Layer.unwrap(
  Effect.gen(function* databaseRuntime() {
    const url = yield* Config.Redacted('DATABASE_URL');
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: Redacted.value(url) });
    return CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
      Layer.provide(Layer.succeed(DatabaseConfig, configuration)),
    );
  }),
);

const bootstrapDemoAccessScope = Effect.gen(function* bootstrapDemoAccessScope() {
  const { executor } = yield* CoreDatabase;
  const tenantId = TenantIdSchema.make(demoTenantId);
  const existing = yield* executor
    .select({ tenantId: tenants.tenantId })
    .from(tenants)
    .where(eq(tenants.tenantId, tenantId));
  if (existing.length === 0) {
    return yield* Console.log('[demo-access-scope] no demo tenant yet; the reset bootstraps it whole');
  }
  const scope = yield* stageScopeOf({ principalId: demoAccounts[0].principalId, tenantId });
  yield* writeBootstrapScopes({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT, executor }, scope, {
    scopes: bootstrapScopesOf(tenantId, []),
    tenantId,
  });
  return yield* Console.log('[demo-access-scope] demo tenant context scope and fence present');
});

if (import.meta.main) {
  const bootstrap = Layer.effectDiscard(
    bootstrapDemoAccessScope.pipe(
      Effect.mapError(
        (cause) =>
          new DemoAccessScopeError({
            reason: Schema.is(Schema.Struct({ _tag: Schema.String }))(cause) ? cause._tag : 'unexpected failure',
          }),
      ),
      Effect.tapError((failure) => Console.error(`[demo-access-scope] failed (${failure.reason})`)),
    ),
  ).pipe(Layer.provide(DatabaseLive), Layer.provide(NodeServices.layer));
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(bootstrap)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
