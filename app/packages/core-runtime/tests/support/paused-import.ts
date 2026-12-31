/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- A test-owned composition of the real Action runtime; expires: 2027-03-31. */
import { eq, sql } from 'drizzle-orm';
import { Deferred, Effect, Fiber, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { allowOwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { defineAction } from '../../src/actions/definition.ts';
import type { ActionTenantLockPreparation } from '../../src/actions/definition.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { trustResolvedSystemPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { tenants } from '../../src/db/schema.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import type { CoreDatabaseExecutor } from '../../src/db/types.ts';
import { makeModuleEntrypointGateway } from '../../src/modules/module-entrypoint-gateway.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeModuleStateGate } from '../../src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../src/modules/tenant-module-state-service.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { allowTenantPermissions, makeTestOperationOwner, openActionRuntimeOptions } from './action-runtime-options.ts';

/** The module the import writes for; the Tenant must have it active. */
export const PAUSED_IMPORT_MODULE = 'commerce.inventory';
const ACTION_KEY = `${PAUSED_IMPORT_MODULE}.paused-import`;

interface PausedServices {
  readonly transaction: Pick<ScopedTransactionExecutor, 'select'>;
}

/**
 * A company's bulk import through the real Action runtime, its queue and the production module state gate, stopped
 * either while it prepares or while it holds the Tenant row. An owner's suite runs its own Actions beside it.
 */
export const startPausedImport = Effect.fn('PausedImport.start')(function* startPausedImport(input: {
  readonly executor: CoreDatabaseExecutor;
  readonly pausedAt: 'preparation' | 'tenant row';
  readonly principalId: string;
  readonly tenantId: string;
}) {
  const { executor, pausedAt, principalId, tenantId } = input;
  const crypto = yield* SecureRandom.SecureRandom;
  const reached = yield* Deferred.make<number>();
  const release = yield* Deferred.make<null>();
  const pause = Effect.fn('PausedImport.pause')(function* pause({ select }: PausedServices['transaction']) {
    const [row] = yield* select({ pid: sql<number>`pg_backend_pid()` })
      .from(tenants)
      .where(eq(tenants.tenantId, tenantId))
      .pipe(Effect.orDie);
    yield* Deferred.succeed(reached, row?.pid ?? 0);
    yield* Deferred.await(release);
  });
  const services = (transaction: ScopedTransactionExecutor) => Effect.succeed<PausedServices>({ transaction });
  const beforeTenantLock: ActionTenantLockPreparation<PausedServices> = (reader) =>
    (pausedAt === 'preparation' ? pause(reader) : Effect.void).pipe(Effect.as(services));
  const registration = defineAction(
    {
      accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${ACTION_KEY}.v1` },
      accessWorkload: { reason: 'One machine imports here', workloads: ['commerce.inventory.source-write'] },
      actionKey: ACTION_KEY,
      auditProfile: 'standard',
      domainErrorSchema: Schema.Never,
      domainEvents: {},
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: { kind: 'protected' },
        entrypointKey: ACTION_KEY,
        moduleKey: PAUSED_IMPORT_MODULE,
        role: 'action',
      }),
      idempotency: 'required',
      legalEntityScope: 'optional',
      owningModuleKey: PAUSED_IMPORT_MODULE,
      payloadSchema: Schema.Struct({}),
      policies: [],
      resultSchema: Schema.Void,
      schemaVersion: '1',
    },
    (_payload, context) => (pausedAt === 'tenant row' ? pause(context.services.transaction) : Effect.void),
    services,
    { prepareServices: () => Effect.succeed(Object.assign(services, { beforeTenantLock })) },
  );
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));
  const importId = yield* crypto.uuidV4();
  const fiber = yield* makeActionRuntime(
    { executor },
    makeActionRepository(crypto),
    { checkActionPermission: () => Effect.succeed('allowed') },
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision: makeScriptedBoundAccessGate('allowed').bound,
      contextAccess: allowTenantPermissions,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: makeTestOperationOwner({ actions: [registration], moduleId: PAUSED_IMPORT_MODULE })
        .ownerRegistration,
    },
  )
    .runAction({
      payload: {},
      principal: trustResolvedSystemPrincipalContext(
        yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authContextRef: `job:paused-import:run:${importId}`,
          authMethod: 'system',
          principalId,
          tenantId,
        }),
      ),
      registration,
      transport: { correlationId: importId, idempotencyKey: importId },
    })
    .pipe(Effect.forkScoped);
  yield* Effect.addFinalizer(() => Deferred.succeed(release, null));
  // An import that fails before it pauses reports its failure instead of never being reached.
  const backendPid = yield* Effect.raceFirst(
    Deferred.await(reached),
    Fiber.join(fiber).pipe(Effect.andThen(Effect.die('The import ended before it paused'))),
  );
  return {
    /** The import's own PostgreSQL session. */
    backendPid,
    finish: Deferred.succeed(release, null).pipe(Effect.andThen(Fiber.join(fiber))),
    /** Whether the import is still where it was stopped. */
    paused: Effect.sync(() => fiber.pollUnsafe() === undefined),
  };
});

/** Waits until a session waits for a lock the session `backendPid` holds. */
export const awaitSessionBlockedBy = Effect.fn('PausedImport.awaitBlocked')(function* awaitSessionBlockedBy(
  observer: Pick<CoreDatabaseExecutor, 'execute'>,
  backendPid: number,
) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const [row] = yield* observer.execute<{ readonly waiting: number }>(
      sql`select count(*)::integer as waiting from pg_stat_activity
        where datname = current_database() and ${backendPid}::integer = any(pg_blocking_pids(pid))`,
      'objects',
    );
    if ((row?.waiting ?? 0) > 0) {
      return true;
    }
    // Without a pause the attempts end sooner than a busy machine takes a request to the lock.
    yield* Effect.sleep('2 millis');
  }
  return false;
});
