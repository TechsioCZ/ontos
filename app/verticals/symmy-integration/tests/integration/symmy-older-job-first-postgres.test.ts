import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope, OutboxWorkerHandlerContext, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  OutboxWorkerDeferred,
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
} from '@app/core-runtime/outbox/worker';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionOutcome, SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { SymmyJobNotification } from '../../src/services/symmy-job-notification.service.ts';
import { symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import {
  SymmyEffectAdapters,
  SymmyJobExecutionPersistence,
  SymmyWorkerIdentity,
  makeSymmyJobWorker,
} from '../../src/services/symmy-job-worker.service.ts';
import type { SymmyEffectAdapter } from '../../src/services/symmy-job-worker.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** What Core writes on the attempt of a job that only waited. */
const deferred = 'Outbox Worker deferred until its durable due time';
const failed = 'The Outbox Worker handler returned a declared failure';
const fixtureId = 'internal-older-job-first';
const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const membership = {
  entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
};
/** One plan per route: the customer it names and the contact that is a source record of its own. */
const plans = {
  customersBatch: ['customer-1', 'contact-1-new'],
  /** Another customer. */
  priceListsBatchUpsert: ['customer-2', 'contact-2'],
  productsBatch: ['customer-1', 'contact-1-old'],
} as const;
type PlannedRoute = keyof typeof plans;
const party = (entrypointKey: string) => ({ entrypointKey, moduleId: 'party.registry', schemaVersion: '1' });
const createParty = party('party.registry.create-party');
const updateParty = party('party.registry.update-party');
const addContact = party('party.registry.add-contact-point');
const customerSource = (sourceRecordId: string) => ({
  entityKind: 'CUSTOMER',
  issuerId: 'internal-issuer',
  sourceNamespace: 'internal-fixtures',
  sourceRecordId,
});
/** One customer as an import plans it: the Party, its name, and a contact that is a record of its own. */
const customerPlan = {
  items: [
    {
      effects: [{ effectKey: 'party', operation: createParty }],
      itemKey: 'customer',
      source: customerSource('customer-1'),
    },
    {
      effects: [
        { dependsOn: [{ effectKey: 'party', itemKey: 'customer' }], effectKey: 'name', operation: updateParty },
      ],
      itemKey: 'name',
      source: customerSource('customer-1'),
    },
    {
      effects: [
        { dependsOn: [{ effectKey: 'party', itemKey: 'customer' }], effectKey: 'contact', operation: addContact },
      ],
      itemKey: 'contact',
      source: customerSource('contact-1'),
    },
  ],
};

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

const makeFixture = Effect.fn('OlderJobFirstFixture.make')(function* makeFixture(customers?: typeof customerPlan) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const principalId = crypto.randomUUID();
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:internal-older-job-first',
      authMethod: 'api_key',
      principalId,
      tenantId,
    })),
    audience: 'symmy-integration',
    correlationId: 'internal-older-job-first-test',
  };
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobEffects)
      .where(eq(symmyJobEffects.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.andThen(
          admin.transaction((transaction) =>
            Effect.gen(function* removeDeliveries() {
              yield* transaction.execute(sql`set local session_replication_role = replica`);
              yield* transaction.execute(sql`with messages as (
                  delete from core.outbox_messages where tenant_id = ${tenantId}::uuid returning outbox_message_id
                ), deliveries as (
                  delete from core.outbox_deliveries where outbox_message_id in (select outbox_message_id from messages)
                  returning outbox_delivery_id
                )
                delete from core.outbox_attempts where outbox_delivery_id in (select outbox_delivery_id from deliveries)`);
              yield* transaction.execute(sql`delete from core.domain_events where tenant_id = ${tenantId}::uuid`);
            }),
          ),
        ),
        Effect.orDie,
      ),
  );
  for (const routeKey of ['productsBatch', 'customersBatch', 'priceListsBatchUpsert'] as const) {
    yield* admin.insert(symmyJobRoutes).values({
      active: true,
      fixtureIds: [fixtureId],
      fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(
        customers !== undefined && routeKey === 'customersBatch'
          ? customers
          : {
              items: plans[routeKey].map((sourceRecordId, index) => ({
                effects: [{ effectKey: 'write', operation }],
                itemKey: `item-${index}`,
                source: customerSource(sourceRecordId),
              })),
            },
      ),
      mappingVersion: 'mapping-1',
      principalId,
      routeId: crypto.randomUUID(),
      routeKey,
      routeRevision: 'route-1',
      tenantId,
    });
  }
  const run = <A, E, R>(use: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E, R>) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(use)),
    );
  return {
    admin,
    admit: (routeKey: PlannedRoute, idempotencyKey: string) =>
      run((executor) =>
        symmyJobStoreFactory(executor, scope).pipe(
          Effect.flatMap((store) => store.admit({ fixtureId, idempotencyKey, routeKey })),
          Effect.map(({ jobId }) => jobId),
        ),
      ),
    /** The delivery of a job with its attempts, each so many hours old. Only the rows the guard reads are written. */
    delivered: (jobId: string, status: string, attempts: readonly (readonly [hoursAgo: number, error: string])[]) =>
      admin.transaction((transaction) =>
        Effect.gen(function* delivered() {
          const [eventId, messageId, deliveryId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
          yield* transaction.execute(sql`set local session_replication_role = replica`);
          yield* transaction.execute(sql`insert into core.domain_events (domain_event_id, tenant_id, action_invocation_id,
              producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
            values (${eventId}::uuid, ${tenantId}::uuid, ${crypto.randomUUID()}::uuid, 'integration.symmy',
              'integration.symmy.job-admitted.v1', 'integration.symmy', 'integration.symmy.import-job', ${jobId})`);
          yield* transaction.execute(sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id,
              producer_module_key, topic, matched_at)
            values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, 'integration.symmy',
              'integration.symmy.job-admitted.v1', now())`);
          yield* transaction.execute(sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id,
              worker_key, consumer_module_key, status)
            values (${deliveryId}::uuid, ${messageId}::uuid, 'integration.symmy.execute-symmy-job',
              'integration.symmy', ${status})`);
          for (const [hoursAgo, error] of attempts) {
            yield* transaction.execute(sql`insert into core.outbox_attempts (outbox_delivery_id, started_at, finished_at,
                error_message)
              select ${deliveryId}::uuid, at, at, ${error}
              from (select now() - ${hoursAgo}::int * interval '1 hour' as at) attempt`);
          }
        }),
      ),
    principalId,
    run,
    settle: (jobId: string, recordId: string) =>
      admin
        .update(symmyJobEffects)
        .set({
          outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
          state: 'settled',
        })
        .where(
          sql`${symmyJobEffects.jobId} = ${jobId}::uuid
            and ${symmyJobEffects.effect} #>> '{ref,occurrence,record,sourceRecordId}' = ${recordId}`,
        ),
    tenantId,
    waits: (jobId: string) => run((executor) => symmyJobExecutionStore(executor).waitsForOlder(jobId)),
  };
});
type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

const unused = () => Effect.die('Not part of this test');
const accepted = (
  { ref }: SymmyPinnedEffect,
  status: 'accepted_change' | 'accepted_no_change' = 'accepted_change',
): SymmyExecutionOutcome => ({ effectId: ref.effectId, owner: ref.operation.moduleId, status });
const noInvocation = () => Effect.succeedNone;
const eligible = () => Effect.succeed(true);
const scopeFailed = () =>
  new OutboxWorkerTenantScopeError({
    code: 'outbox_worker_tenant_scope_unavailable',
    reason: 'The fixture transaction failed',
    retryable: true,
  });

/** The genuine worker over the real ledger, its owner a register that keeps the last value of each customer. */
const makeDelivery = Effect.fn('OlderJobFirstFixture.delivery')(function* makeDelivery(
  { principalId, run, tenantId }: Fixture,
  owners?: (jobId: string) => readonly SymmyEffectAdapter[],
) {
  const register = new Map<string, string>();
  const writes: string[] = [];
  const jobNames = new Map<string, string>();
  let down = false;
  const adapterFor = (jobId: string): SymmyEffectAdapter => ({
    execute: ({ effect }) =>
      Effect.suspend(() => {
        const { sourceRecordId } = effect.ref.occurrence.record;
        if (down) {
          return Effect.fail(symmyJobWorkerUnavailable());
        }
        const name = jobNames.get(jobId) ?? jobId;
        // Every record of a customer counts for what the customer holds in the end.
        register.set(sourceRecordId.startsWith('contact-1') ? 'contact' : sourceRecordId, name);
        writes.push(`${name}:${sourceRecordId}`);
        return Effect.succeed(accepted(effect));
      }),
    operation,
    recover: () => Effect.succeed({ status: 'not_committed' }),
  });
  const tenantScope: OutboxWorkerTenantScope['Service'] = {
    run: (_context, observe) =>
      run((executor) =>
        observe({
          completionPublisher: { publish: unused },
          readOriginalActionInvocation: noInvocation,
          readWorkloadPrincipalEligibility: eligible,
          routineInvoker: executor,
          tenantId,
        }),
      ).pipe(Effect.mapError(scopeFailed), Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  };
  const platform = yield* Layer.build(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer));
  const deliver = (jobId: string) => {
    const context: OutboxWorkerHandlerContext = attestOutboxWorkerHandlerContext({
      actorPrincipalId: principalId,
      attemptNumber: 1,
      claimId: 'owner:claim',
      compositionRevision: 'a'.repeat(64),
      consumerModuleKey: 'integration.symmy',
      deliveryId: crypto.randomUUID(),
      domainEventId: crypto.randomUUID(),
      legalEntityScope: 'forbidden',
      messageId: crypto.randomUUID(),
      originatorInvocationId: crypto.randomUUID(),
      producerModuleKey: 'integration.symmy',
      tenantId,
      tenantSequenceNo: 1n,
      topic: 'integration.symmy.job-admitted.v1',
      workerKey: 'integration.symmy.execute-symmy-job',
    });
    return makeSymmyJobWorker.pipe(
      Effect.flatMap((worker) => worker.execute({ jobId }, context)),
      Effect.provideService(SymmyEffectAdapters, { adapters: owners?.(jobId) ?? [adapterFor(jobId)] }),
      Effect.provideService(SymmyWorkerIdentity, {
        resolve: () =>
          Effect.succeed(
            trustResolvedSystemPrincipalContext({
              authContextRef: 'job:fixture:run:1',
              authMethod: 'system',
              principalId,
              tenantId,
            }),
          ),
      }),
      Effect.provideService(SymmyJobExecutionPersistence, {
        refreshStaffFor: () => Effect.void,
        storeFor: symmyJobExecutionStore,
      }),
      Effect.provideService(OutboxWorkerTenantScope, tenantScope),
      Effect.provideService(SymmyJobNotification, { deliver: unused }),
      Effect.provideService(SymmyJobNotificationStore, { claim: unused, settle: unused }),
      Effect.provideContext(platform),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    );
  };
  return {
    deliver,
    down: (value: boolean) => {
      down = value;
    },
    name: (jobId: string, name: string) => {
      jobNames.set(jobId, name);
    },
    register,
    writes,
  };
});

/**
 * Party holds the name A. The older import states B and fails at it; the newer one states A again, which Party answers
 * without any trace. `became` says what the older request of the name came to.
 */
const partyOwner = (principalId: string, older: string, became: 'lost' | 'unsent' | 'written') => {
  let name = 'A';
  let down = true;
  const calls: string[] = [];
  const pinned = { authContextRef: 'job:fixture:run:1', executorPrincipalId: principalId, requestHash: 'b'.repeat(64) };
  const fails = (
    owned: typeof createParty,
    recordOwnerRequest: Parameters<SymmyEffectAdapter['execute']>[0]['recordOwnerRequest'],
  ) =>
    (became !== 'unsent' && owned === updateParty ? recordOwnerRequest(pinned) : Effect.void).pipe(
      Effect.andThen(Effect.fail(symmyJobWorkerUnavailable())),
    );
  const writes = (job: 'newer' | 'older', owned: typeof createParty, effect: SymmyPinnedEffect) =>
    Effect.sync(() => {
      calls.push(`${job}:${effect.effectKey}`);
      const stated = job === 'older' ? 'B' : 'A';
      const unchanged = owned === updateParty && name === stated;
      name = owned === updateParty ? stated : name;
      return accepted(effect, unchanged ? 'accepted_no_change' : 'accepted_change');
    });
  return {
    adapters: (jobId: string): readonly SymmyEffectAdapter[] =>
      [createParty, updateParty, addContact].map((owned) => ({
        execute: ({ effect, recordOwnerRequest }) =>
          down && owned !== createParty
            ? fails(owned, recordOwnerRequest)
            : writes(jobId === older ? 'older' : 'newer', owned, effect),
        operation: owned,
        recover: ({ effect }) =>
          Effect.succeed(
            became === 'written' && owned === updateParty
              ? { outcome: accepted(effect), status: 'settled' }
              : { status: 'retry_original_key' },
          ),
      })),
    calls,
    name: () => name,
    up: () => {
      down = false;
    },
  };
};

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'keeps the newer values when an older job of the same customer failed and comes back behind a newer one',
    () =>
      Effect.gen(function* retriedOlderJob() {
        const fixture = yield* makeFixture();
        const older = yield* fixture.admit('productsBatch', 'older');
        const newer = yield* fixture.admit('customersBatch', 'newer');
        const other = yield* fixture.admit('priceListsBatchUpsert', 'other');
        const worker = yield* makeDelivery(fixture);
        worker.name(older, 'older');
        worker.name(newer, 'newer');
        worker.name(other, 'other');

        // The older job fails and goes back to the queue with a later time, so the newer one is claimed first.
        worker.down(true);
        yield* worker.deliver(older).pipe(Effect.flip);
        worker.down(false);
        const early = yield* Effect.result(worker.deliver(newer));
        // A job of another customer runs at once.
        yield* worker.deliver(other);

        yield* worker.deliver(older);
        yield* worker.deliver(newer);
        expect(Object.fromEntries(worker.register)).toEqual({
          contact: 'newer',
          'contact-2': 'other',
          'customer-1': 'newer',
          'customer-2': 'other',
        });
        expect(Result.isFailure(early) && Schema.is(OutboxWorkerDeferred)(early.failure)).toBe(true);
        // Each step was written once, a redelivery included.
        yield* worker.deliver(older);
        yield* worker.deliver(newer);
        expect(worker.writes).toHaveLength(6);
        expect(new Set(worker.writes).size).toBe(6);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
  );

  for (const { became, says } of [
    { became: 'unsent', says: 'keeps the name a newer import confirmed when an older one comes back' },
    { became: 'lost', says: 'keeps that name also when the older request was pinned but never reached its owner' },
    { became: 'written', says: 'still recovers the answer of an older request its owner had written' },
  ] as const) {
    suite.effect(says, () =>
      Effect.gen(function* overtakenOlderJob() {
        const fixture = yield* makeFixture(customerPlan);
        const older = yield* fixture.admit('customersBatch', 'older');
        const newer = yield* fixture.admit('customersBatch', 'newer');
        const owner = partyOwner(fixture.principalId, older, became);
        const worker = yield* makeDelivery(fixture, owner.adapters);
        yield* worker.deliver(older).pipe(Effect.flip);
        expect(yield* fixture.waits(newer)).toBe(true);
        yield* fixture.delivered(older, 'pending', [
          [7, failed],
          [1, failed],
        ]);
        owner.up();
        yield* worker.deliver(newer);
        yield* worker.deliver(older);
        expect(owner.name()).toBe('A');
        expect(owner.calls.toSorted()).toEqual(['newer:contact', 'newer:name', 'newer:party', 'older:party']);
        const steps = yield* fixture.admin
          .select({
            key: sql<string>`${symmyJobEffects.effect} ->> 'effectKey'`,
            state: symmyJobEffects.state,
            status: sql<string>`${symmyJobEffects.outcome} ->> 'status'`,
          })
          .from(symmyJobEffects)
          .where(eq(symmyJobEffects.jobId, older))
          .orderBy(sql`1`);
        expect(steps).toEqual([
          { key: 'contact', state: 'settled', status: 'stale' },
          { key: 'name', state: 'settled', status: became === 'written' ? 'accepted_change' : 'stale' },
          { key: 'party', state: 'settled', status: 'accepted_change' },
        ]);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );
  }

  suite.effect('holds a job for the whole older job of its record, and for no other', () =>
    Effect.gen(function* wholeOlderJob() {
      const fixture = yield* makeFixture();
      const { admin, admit, settle, waits } = fixture;
      const older = yield* admit('productsBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      const other = yield* admit('priceListsBatchUpsert', 'other');
      expect(yield* Effect.forEach([older, newer, other], waits, { concurrency: 1 })).toEqual([false, true, false]);

      // The shared record is written, but a contact of the same customer is a record only the older job names.
      yield* settle(older, 'customer-1');
      expect(yield* waits(newer)).toBe(true);
      // An uncertain step holds the newer job as a planned one does.
      yield* admin
        .update(symmyJobEffects)
        .set({ state: 'indeterminate' })
        .where(sql`job_id = ${older} and state = 'planned'`);
      expect(yield* waits(newer)).toBe(true);
      yield* settle(older, 'contact-1-old');
      expect(yield* waits(newer)).toBe(false);

      // Two parts of one request admitted at the same instant go in request order.
      const [first, second] = [yield* admit('productsBatch', 'first'), yield* admit('customersBatch', 'second')];
      yield* settle(newer, 'customer-1');
      yield* settle(newer, 'contact-1-new');
      for (const [jobId, requestPart] of [
        [first, 1],
        [second, 0],
      ] as const) {
        yield* admin
          .update(symmyImportJobs)
          .set({
            admittedAt: new Date('2026-12-31T10:00:00.000Z'),
            requestDigest: 'd'.repeat(64),
            requestPart,
            requestParts: 2,
          })
          .where(eq(symmyImportJobs.jobId, jobId));
      }
      expect(yield* Effect.forEach([first, second], waits, { concurrency: 1 })).toEqual([true, false]);

      // A membership has an order of its own, so it holds and waits for nobody here.
      yield* admin.execute(sql`update symmy_integration.job_effects set
        effect = jsonb_set(effect, '{ref,operation}', ${JSON.stringify(membership)}::jsonb) where job_id = ${second}::uuid`);
      expect(yield* waits(first)).toBe(false);

      // Nor does the open membership of an older job that also wrote the customer: only a newer order could settle it.
      yield* admin.execute(sql`update symmy_integration.job_effects set effect = jsonb_set(effect, '{ref,operation}',
        ${JSON.stringify(operation)}::jsonb) where job_id = ${second}::uuid and effect #>> '{ref,occurrence,record,sourceRecordId}' = 'customer-1'`);
      expect(yield* waits(first)).toBe(true);
      yield* settle(second, 'customer-1');
      expect(yield* waits(first)).toBe(false);

      expect(yield* waits(crypto.randomUUID())).toBe(false);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('lets a job that keeps failing hold the newer ones for six hours, and a released one not at all', () =>
    Effect.gen(function* boundedHold() {
      const cases = [
        { attempts: [], holds: true, status: 'pending' },
        // Waiting is no failure, however long it lasts.
        {
          attempts: [
            [30, deferred],
            [29, deferred],
          ],
          holds: true,
          status: 'pending',
        },
        {
          attempts: [
            [5, failed],
            [1, failed],
          ],
          holds: true,
          status: 'pending',
        },
        {
          attempts: [
            [7, failed],
            [1, failed],
          ],
          holds: false,
          status: 'pending',
        },
        // A long queue has not reached the second attempt yet, so the first failure says little.
        {
          attempts: [
            [7, failed],
            [1, deferred],
          ],
          holds: true,
          status: 'pending',
        },
        { attempts: [[25, failed]], holds: false, status: 'pending' },
        {
          attempts: [
            [7, failed],
            [6, failed],
          ],
          holds: false,
          status: 'dead',
        },
        { attempts: [[1, failed]], holds: false, status: 'released' },
      ] as const;
      for (const { attempts, holds, status } of cases) {
        yield* Effect.gen(function* oneCase() {
          const { admin, admit, delivered, waits } = yield* makeFixture();
          const older = yield* admit('productsBatch', 'older');
          const newer = yield* admit('customersBatch', 'newer');
          yield* delivered(older, status, attempts);
          yield* admin.update(symmyJobEffects).set({ state: 'indeterminate' }).where(eq(symmyJobEffects.jobId, older));
          expect({ holds: yield* waits(newer), of: attempts, status }).toEqual({ holds, of: attempts, status });
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('lets a job with a denied step hold nobody, whether its owner denied it or its route did', () =>
    Effect.gen(function* deniedStep() {
      const { admin, admit, waits } = yield* makeFixture();
      const older = yield* admit('productsBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      const denied = sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'denied')`;
      const isFirst = sql`job_id = ${older}::uuid and effect #>> '{ref,occurrence,record,sourceRecordId}' = 'customer-1'`;
      expect(yield* waits(newer)).toBe(true);
      // One stopped step ends the hold of the whole job: its other steps belong to the same withdrawn route.
      yield* admin.update(symmyJobEffects).set({ outcome: denied, state: 'blocked' }).where(isFirst);
      expect(yield* waits(newer)).toBe(false);
      // Running again, it holds again.
      yield* admin.update(symmyJobEffects).set({ outcome: null, state: 'planned' }).where(isFirst);
      expect(yield* waits(newer)).toBe(true);
      // Denied by its owner, each step is finished.
      yield* admin
        .update(symmyJobEffects)
        .set({ outcome: denied, state: 'settled' })
        .where(eq(symmyJobEffects.jobId, older));
      expect(yield* waits(newer)).toBe(false);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('lets a price or a product run beside an older customer job, even under the same record id', () =>
    Effect.gen(function* otherKinds() {
      const { admin, admit, waits } = yield* makeFixture();
      yield* admit('productsBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      expect(yield* waits(newer)).toBe(true);
      for (const kind of ['PRICE', 'PRODUCT', 'STOCK', 'VARIANT']) {
        yield* admin.execute(sql`update symmy_integration.job_effects set effect = jsonb_set(effect,
          '{ref,occurrence,record,entityKind}', to_jsonb(${kind}::text)) where job_id = ${newer}::uuid`);
        expect({ kind, waits: yield* waits(newer) }).toEqual({ kind, waits: false });
      }
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('lets a price that is not in force yet hold nobody', () =>
    Effect.gen(function* futurePrice() {
      const { admin, admit, settle, waits } = yield* makeFixture();
      const older = yield* admit('productsBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      yield* settle(older, 'customer-1');
      const priced = (effectiveFrom: string) =>
        admin.execute(sql`update symmy_integration.job_effects set effect = jsonb_set(
          jsonb_set(effect, '{ref,operation,entrypointKey}', '"commerce.pricing.define-price"'),
          '{intent}', ${JSON.stringify({
            _tag: 'PriceDefine',
            payload: { effectiveFrom, sourceAssertion: { lineage: { kind: 'INITIAL' } } },
          })}::jsonb) where job_id = ${older}::uuid and state = 'planned'`);
      yield* priced('2999-01-01T00:00:00.000Z');
      expect(yield* waits(newer)).toBe(false);
      yield* priced('2026-01-01T00:00:00.000Z');
      expect(yield* waits(newer)).toBe(true);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );
});
