import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobNotificationPolicySchema } from '../../shared/domain/symmy-job-notification.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobNotifications,
  symmyJobRoutes,
} from '../../src/db/schema.ts';
import { projectSymmyRequest, symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { symmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const lifecyclePolicy = { notificationRequested: true, policyId: 'internal-callback', revision: 'v1' };
const requestKey = 'internal-callback-key';

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

const makeFixture = Effect.fn('RequestCallbackFixture.make')(function* makeFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const principalId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:internal-request-callback',
      authMethod: 'api_key',
      principalId,
      tenantId,
    })),
    audience: 'symmy-integration',
    correlationId: 'internal-request-callback-test',
  };
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobNotifications)
      .where(eq(symmyJobNotifications.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  const operation = {
    entrypointKey: 'integration.symmy.fixture-effect',
    moduleId: 'integration.symmy',
    schemaVersion: '1',
  };
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['internal-callback'],
    fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: ['customer-0', 'customer-1'].map((itemKey) => ({
        effects: [{ effectKey: 'write', operation }],
        itemKey,
        source: {
          entityKind: 'customer',
          issuerId: 'internal-issuer',
          sourceNamespace: 'internal-fixtures',
          sourceRecordId: itemKey,
        },
      })),
    }),
    lifecyclePolicy,
    mappingVersion: 'mapping-1',
    principalId,
    routeId,
    routeKey: 'productsBatch',
    routeRevision: 'route-1',
    tenantId,
  });
  const run = <A, E>(use: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(use)),
    );
  return {
    admin,
    admit: (index: number, of: number) =>
      run((executor) =>
        symmyJobStoreFactory(executor, scope).pipe(
          Effect.flatMap((store) =>
            store.admit({
              fixtureId: 'internal-callback',
              idempotencyKey: `u${index}-${of}-${requestKey}`,
              requestPart: { bodyDigest: 'b'.repeat(64), index, of, requestKey },
              routeKey: 'productsBatch',
            }),
          ),
          Effect.map(({ jobId }) => jobId),
        ),
      ),
    claim: (jobId: string) =>
      run((executor) =>
        symmyJobNotificationStore(executor).claim({
          claimToken: crypto.randomUUID(),
          destinationDigest: 'a'.repeat(64),
          jobId,
          payloadDigest: 'b'.repeat(64),
          policy: Schema.decodeUnknownSync(SymmyJobNotificationPolicySchema)({
            ...lifecyclePolicy,
            authorization: 'internal-notification-secret',
            initialBackoffMs: 1000,
            maxAttempts: 3,
            maxBackoffMs: 10_000,
            recipientId: 'internal-recipient',
            recipientUrl: 'https://callbacks.internal.test/imports',
            routeId,
            tenantId,
            timeoutMs: 1000,
          }),
        }),
      ),
    poll: (jobId: string) =>
      run((executor) =>
        symmyJobStoreFactory(executor, scope).pipe(
          Effect.flatMap((store) => store.poll(jobId)),
          Effect.map(Option.getOrThrow),
        ),
      ),
    requestOf: (jobId: string) => run((executor) => symmyJobExecutionStore(executor).readRequest(jobId)),
    run,
    settle: (jobId: string) =>
      admin
        .update(symmyJobEffects)
        .set({
          outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
          state: 'settled',
        })
        .where(eq(symmyJobEffects.jobId, jobId)),
  };
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('gives the callback of a request to its handle, once, when every part settled or was refused', () =>
    Effect.gen(function* verifyRequestCallback() {
      const { admin, admit, claim, poll, requestOf, run, settle } = yield* makeFixture();
      const [handle, second, refused] = yield* Effect.all([admit(0, 4), admit(1, 4), admit(3, 4)], { concurrency: 1 });

      // Settled in no particular order: open while a recorded part is, incomplete while one is missing.
      yield* settle(second);
      expect(yield* requestOf(second)).toEqual({ state: 'OPEN' });
      yield* settle(handle);
      yield* admin.delete(symmyJobEffects).where(eq(symmyJobEffects.jobId, refused));
      yield* admin
        .update(symmyImportJobs)
        .set({ executionPlan: null, refusal: { status: 'invalid' }, refusedItems: 3 })
        .where(eq(symmyImportJobs.jobId, refused));
      expect(yield* requestOf(handle)).toMatchObject({ state: 'INCOMPLETE' });
      expect(yield* poll(handle)).toEqual({ items: [], jobId: handle, phase: 'running' });
      const last = yield* admit(2, 4);
      expect(yield* requestOf(second)).toEqual({ state: 'OPEN' });
      expect(yield* claim(handle)).toMatchObject({ mode: 'CONFLICT' });

      yield* settle(last);
      const request = yield* requestOf(last);
      expect(request).toMatchObject({ partJobIds: [handle, second, last, refused], state: 'SETTLED' });
      if (request.state !== 'SETTLED') {
        return;
      }
      const parts = yield* run((executor) =>
        Effect.forEach(request.partJobIds, symmyJobExecutionStore(executor).readOutcomes, { concurrency: 1 }),
      );
      const reported = projectSymmyRequest(request.partJobIds[0], parts);
      expect(reported).toMatchObject({ jobId: handle, phase: 'completed_partial' });
      expect(reported.items).toHaveLength(9);
      expect(reported).toEqual(yield* poll(handle));

      // Only the handle has a callback, and of two claims at once one sends it.
      expect(yield* claim(second)).toMatchObject({ mode: 'CONFLICT' });
      const claims = yield* Effect.all([claim(handle), claim(handle)], { concurrency: 2 });
      expect(claims.map(({ mode }) => mode).toSorted()).toEqual(['BUSY', 'CLAIMED']);
      expect(yield* requestOf(second)).toMatchObject({ state: 'SETTLED' });
      yield* admin
        .update(symmyJobNotifications)
        .set({ claimToken: null, leaseUntil: null, state: 'delivered' })
        .where(eq(symmyJobNotifications.jobId, handle));
      expect(yield* requestOf(last)).toEqual({ state: 'NOTIFIED' });
      expect(yield* claim(handle)).toMatchObject({ mode: 'DELIVERED' });
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );
});
