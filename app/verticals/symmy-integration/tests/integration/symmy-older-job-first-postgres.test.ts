import { createHash } from 'node:crypto';

import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope, OutboxWorkerHandlerContext, ScopedTransactionExecutor } from '@app/core-runtime';
import type { OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  OutboxWake,
  OutboxWakeLive,
  OutboxWorkerDeferred,
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
} from '@app/core-runtime/outbox/worker';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Match, Option, Redacted, Result, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  SYMMY_EFFECT_ASSIGNED_AT_ADMISSION,
  SymmyCustomerRowsSchema,
} from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyOwnerCallSchema } from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyExecutionOutcome,
  SymmyFixtureExecutionPlan,
  SymmyPinnedEffect,
} from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import {
  assignPriceGroupOperation,
  buildSymmyCustomerPlan,
  counterpartyProfileOperation,
  symmyCustomerPlannedOperations,
} from '../../src/persistence/symmy-customer-plan.ts';
import {
  SymmyJobExecutionStoreError,
  symmyJobExecutionStore,
} from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { SymmyJobNotification } from '../../src/services/symmy-job-notification.service.ts';
import { symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from '../../src/services/symmy-job-worker-error.ts';
import {
  SymmyEffectAdapters,
  SymmyJobExecutionPersistence,
  SymmyWorkerIdentity,
  makeSymmyJobWorker,
} from '../../src/services/symmy-job-worker.service.ts';
import type { SymmyEffectAdapter, SymmyOriginalEffectRecovery } from '../../src/services/symmy-job-worker.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** What a release writes on the attempt of a job it cut off. */
const interrupted = 'Symmy import interrupted by demo release; queued for successor';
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
const customerItem = {
  effects: [{ effectKey: 'party', operation: createParty }],
  itemKey: 'customer',
  source: customerSource('customer-1'),
};
const nameItem = {
  effects: [{ dependsOn: [{ effectKey: 'party', itemKey: 'customer' }], effectKey: 'name', operation: updateParty }],
  itemKey: 'name',
  source: customerSource('customer-1'),
};
const contactItem = {
  effects: [{ dependsOn: [{ effectKey: 'party', itemKey: 'customer' }], effectKey: 'contact', operation: addContact }],
  itemKey: 'contact',
  source: customerSource('contact-1'),
};
/** One customer as an import plans it: the Party, its name, and a contact that is a record of its own. */
const customerPlan = {
  items: [customerItem, nameItem, contactItem],
};

const catalog = (entrypointKey: string) => ({ entrypointKey, moduleId: 'commerce.catalog', schemaVersion: '1' });
const assignSku = catalog('commerce.catalog.assign-sku');
const setText = catalog('commerce.catalog.set-variant-localized-facts');
const definePrice = {
  entrypointKey: 'commerce.pricing.define-price',
  moduleId: 'commerce.pricing',
  schemaVersion: '2',
};
/** One variant as an import of products plans it: its SKU and a text, which Catalog itself orders by admission. */
const productPlan = {
  items: [
    {
      effects: [
        { effectKey: 'sku', operation: assignSku },
        { effectKey: 'text', operation: setText },
      ],
      itemKey: 'variant',
      source: { ...customerSource('variant-1'), entityKind: 'VARIANT' },
    },
  ],
};
/** Two records of one import, each with a step that goes to its owner in one bulk call with the other's. */
const pairPlans = {
  customersBatch: {
    items: ['1', '2'].flatMap((id) => [
      {
        effects: [{ effectKey: `party-${id}`, operation: createParty }],
        itemKey: `customer-${id}`,
        source: customerSource(`customer-${id}`),
      },
      {
        effects: [
          {
            dependsOn: [{ effectKey: `party-${id}`, itemKey: `customer-${id}` }],
            effectKey: `step-${id}`,
            operation: updateParty,
          },
        ],
        itemKey: `name-${id}`,
        source: customerSource(`customer-${id}`),
      },
    ]),
  },
  productsBatch: {
    items: ['1', '2'].map((id) => ({
      effects: [{ effectKey: `step-${id}`, operation: assignSku }],
      itemKey: `variant-${id}`,
      source: { ...customerSource(`variant-${id}`), entityKind: 'VARIANT' },
    })),
  },
};
const pricePlan = {
  items: [
    {
      effects: [{ effectKey: 'price', operation: definePrice }],
      itemKey: 'price',
      source: { ...customerSource('price-1'), entityKind: 'PRICE' },
    },
  ],
};

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

const makeFixture = Effect.fn('OlderJobFirstFixture.make')(function* makeFixture(
  planned: Partial<Record<PlannedRoute, { readonly items: readonly object[] }>> = {},
) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const core = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) }).pipe(
    Effect.flatMap((client) => testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, client))),
  );
  const wake = Context.get(
    yield* Layer.build(OutboxWakeLive).pipe(Effect.provideService(CoreDatabase, { executor: core })),
    OutboxWake,
  );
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
        planned[routeKey] ?? {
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
    ageAttempts: (jobId: string, hours: number) =>
      admin.transaction((transaction) =>
        transaction.execute(sql`set local session_replication_role = replica`).pipe(
          Effect.andThen(
            transaction.execute(sql`update core.outbox_attempts a
              set started_at = a.started_at - ${hours}::int * interval '1 hour'
              from core.outbox_deliveries d join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
              where d.outbox_delivery_id = a.outbox_delivery_id and m.payload_json ->> 'jobId' = ${jobId}`),
          ),
        ),
      ),
    /**
     * The delivery of a job with its attempts, each so many hours old, due so many minutes ago. Only the rows the guard
     * and the queue read are written.
     */
    delivered: (
      jobId: string,
      status: string,
      attempts: readonly (readonly [hoursAgo: number, error: string])[],
      dueMinutesAgo = 0,
    ) =>
      admin.transaction((transaction) =>
        Effect.gen(function* delivered() {
          const [eventId, messageId, deliveryId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
          yield* transaction.execute(sql`set local session_replication_role = replica`);
          yield* transaction.execute(sql`insert into core.domain_events (domain_event_id, tenant_id, action_invocation_id,
              producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
            values (${eventId}::uuid, ${tenantId}::uuid, ${crypto.randomUUID()}::uuid, 'integration.symmy',
              'integration.symmy.job-admitted.v1', 'integration.symmy', 'integration.symmy.import-job', ${jobId})`);
          yield* transaction.execute(sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id,
              producer_module_key, topic, matched_at, payload_json)
            values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, 'integration.symmy',
              'integration.symmy.job-admitted.v1', now(), jsonb_build_object('jobId', ${jobId}::text))`);
          yield* transaction.execute(sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id,
              worker_key, consumer_module_key, status, available_at)
            values (${deliveryId}::uuid, ${messageId}::uuid, 'integration.symmy.execute-symmy-job',
              'integration.symmy', ${status}, now() - ${dueMinutesAgo}::int * interval '1 minute')`);
          for (const [hoursAgo, error] of attempts) {
            yield* transaction.execute(sql`insert into core.outbox_attempts (outbox_delivery_id, started_at, finished_at,
                error_message)
              select ${deliveryId}::uuid, at, at, ${error}
              from (select now() - ${hoursAgo}::int * interval '1 hour' as at) attempt`);
          }
        }),
      ),
    /** The job Core hands out next: the earliest due one, and of several due at once the one admitted first. */
    nextJob: () =>
      admin
        .execute<{ readonly job: string }>(
          sql`select m.payload_json ->> 'jobId' as job from core.outbox_deliveries d
            join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
            join core.domain_events e on e.domain_event_id = m.domain_event_id
            where m.tenant_id = ${tenantId}::uuid and d.status = 'pending' and d.available_at <= now()
            order by d.available_at, e.tenant_sequence_no, d.outbox_delivery_id limit 1`,
          'objects',
        )
        .pipe(Effect.map(([row]) => Option.fromUndefinedOr(row?.job))),
    principalId,
    run,
    /** Core matches up to 100 messages in one statement, which gives their deliveries one due time. */
    matchedTogether: () =>
      admin.execute(sql`update core.outbox_deliveries d set available_at = now() - interval '1 minute'
        from core.outbox_messages m where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid`),
    /** What Core does with a job that only waited: pending again, due in a minute. */
    rest: (jobId: string) =>
      admin.execute(sql`update core.outbox_deliveries d set status = 'pending', available_at = now() + interval '1 minute'
        from core.outbox_messages m where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid
          and m.payload_json ->> 'jobId' = ${jobId}`),
    setDelivery: (jobId: string, status: string) =>
      admin.execute(sql`update core.outbox_deliveries d set status = ${status} from core.outbox_messages m
        where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid
          and m.payload_json ->> 'jobId' = ${jobId}`),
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
    wake,
  };
});
type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

/** What each step of a job ended as, by its key. */
const statusesOf = ({ admin }: Fixture, jobId: string) =>
  admin
    .select({
      key: sql<string>`${symmyJobEffects.effect} ->> 'effectKey'`,
      status: sql<string>`${symmyJobEffects.outcome} ->> 'status'`,
    })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.jobId, jobId))
    .pipe(Effect.map((steps) => Object.fromEntries(steps.map(({ key, status }) => [key, status]))));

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
  { principalId, run, tenantId, wake }: Fixture,
  owners?: (jobId: string) => readonly SymmyEffectAdapter[],
  {
    readInvocation = noInvocation,
    storeFor = symmyJobExecutionStore,
  }: {
    readonly readInvocation?: OutboxWorkerTenantScopeView['readOriginalActionInvocation'];
    readonly storeFor?: typeof symmyJobExecutionStore;
  } = {},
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
          readOriginalActionInvocation: readInvocation,
          readWorkloadPrincipalEligibility: eligible,
          routineInvoker: executor,
          tenantId,
        }),
      ).pipe(Effect.mapError(scopeFailed), Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  };
  const platform = yield* Layer.build(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer));
  const worker = yield* makeSymmyJobWorker;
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
    return worker.execute({ jobId }, context).pipe(
      Effect.provideService(OutboxWake, wake),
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
        storeFor,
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

/** Catalog as a product job calls it: it accepts all it is sent, and `calls` keeps what that was. */
const catalogOwner = (name: string, calls: string[]): readonly SymmyEffectAdapter[] =>
  [assignSku, setText].map((owned) => ({
    execute: ({ effect }) =>
      Effect.sync(() => {
        calls.push(`${name}:${effect.effectKey}`);
        return accepted(effect);
      }),
    operation: owned,
    recover: () => Effect.succeed({ status: 'retry_original_key' }),
  }));

/**
 * An owner that takes its steps in bulk calls and, like Core, keeps the reply of each call it committed. While `lost`
 * says so, an older job's call is lost before the owner commits it or its reply after.
 */
const bulkOwner = (principalId: string, older: string, owned: typeof createParty) => {
  const writes: string[] = [];
  const sent: (readonly string[])[] = [];
  const committed = new Map<string, string>();
  let lost: 'call' | 'nothing' | 'reply' = 'nothing';
  const pinned = { authContextRef: 'job:fixture:run:1', executorPrincipalId: principalId, requestHash: 'b'.repeat(64) };
  const write = (job: string, effect: SymmyPinnedEffect) => {
    writes.push(`${job === older ? 'older' : 'newer'}:${effect.effectKey}`);
    return accepted(effect);
  };
  const single = (operationOfStep: typeof createParty, jobId: string): SymmyEffectAdapter => ({
    execute: ({ effect }) => Effect.sync(() => write(jobId, effect)),
    operation: operationOfStep,
    recover: () => Effect.succeed({ status: 'not_committed' }),
  });
  const adapters = (jobId: string): readonly SymmyEffectAdapter[] => [
    single(createParty, jobId),
    {
      ...single(owned, jobId),
      bulk: {
        actionKey: `${owned.entrypointKey}-bulk`,
        call: (claimed) =>
          Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({
            effectIds: claimed.map(({ effectId }) => effectId),
            idempotencyKey: crypto.randomUUID(),
          }).pipe(Effect.orDie),
        itemLimit: 16,
        resolve: ({ effect }) => Effect.succeed(effect),
        send: Effect.fnUntraced(function* send({ effects, idempotencyKey, recordOwnerRequest }) {
          yield* recordOwnerRequest(pinned);
          if (jobId === older) {
            sent.push(effects.map(({ effectKey }) => effectKey).toSorted());
          }
          if (jobId === older && lost === 'call') {
            return yield* symmyJobWorkerUnavailable();
          }
          if (!committed.has(idempotencyKey)) {
            committed.set(idempotencyKey, crypto.randomUUID());
            for (const effect of effects) {
              write(jobId, effect);
            }
          }
          if (jobId === older && lost === 'reply') {
            return yield* symmyJobWorkerUnavailable();
          }
          return {
            answers: effects.map((effect) => ({
              completed: true,
              effectId: effect.ref.effectId,
              outcome: accepted(effect),
              receipt: Option.none(),
              status: 'settled' as const,
            })),
            status: 'answered' as const,
          };
        }),
      },
    },
  ];
  return {
    adapters,
    committed,
    lose: (what: typeof lost) => {
      lost = what;
    },
    readInvocation: ({ idempotencyKey }: { readonly idempotencyKey: string }) =>
      Effect.succeed(
        Option.map(Option.fromUndefinedOr(committed.get(idempotencyKey)), (actionInvocationId) => ({
          actionInvocationId,
          status: 'succeeded' as const,
        })),
      ),
    sent,
    writes,
  };
};

/** An older import whose bulk call of two steps was lost, and a newer job that wrote the first record of it since. */
const overtakenCall = Effect.fn('OlderJobFirstFixture.overtakenCall')(function* overtakenCall(
  routeKey: keyof typeof pairPlans,
  lost: 'call' | 'reply',
  newerRecords: 1 | 2,
) {
  const plan = pairPlans[routeKey];
  const perRecord = plan.items.length / 2;
  const fixture = yield* makeFixture({
    priceListsBatchUpsert: { items: plan.items.slice(0, perRecord * newerRecords) },
    [routeKey]: plan,
  });
  const { admin } = fixture;
  const older = yield* fixture.admit(routeKey, 'older');
  const newer = yield* fixture.admit('priceListsBatchUpsert', 'newer');
  const owner = bulkOwner(fixture.principalId, older, routeKey === 'customersBatch' ? updateParty : assignSku);
  /** The steps of the older job that do not leave their call, as when the worker stops before it gets to them. */
  const cutOff = new Set<string>();
  const { deliver } = yield* makeDelivery(fixture, owner.adapters, {
    readInvocation: owner.readInvocation,
    storeFor: (...scope) => {
      const store = symmyJobExecutionStore(...scope);
      return {
        ...store,
        releaseOwnerCall: (jobId, effectId, ...claim) =>
          cutOff.has(effectId)
            ? Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }))
            : store.releaseOwnerCall(jobId, effectId, ...claim),
        settle: (jobId, effectId, ...claim) =>
          cutOff.has(effectId)
            ? Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }))
            : store.settle(jobId, effectId, ...claim),
      };
    },
  });
  // A step that left its call is sent again after a short pause of the same delivery.
  const worker = { deliver: (jobId: string) => TestClock.withLive(deliver(jobId)) };
  owner.lose(lost);
  yield* worker.deliver(older).pipe(Effect.flip);
  owner.lose('nothing');
  yield* fixture.delivered(older, 'pending', [
    [7, failed],
    [1, failed],
  ]);
  yield* worker.deliver(newer);
  const steps = yield* admin
    .select({
      effectId: symmyJobEffects.effectId,
      key: sql<string>`${symmyJobEffects.effect} ->> 'effectKey'`,
    })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.jobId, older));
  const step = (key: string) => steps.find((entry) => entry.key === key)?.effectId ?? key;
  /** Moves the claim of a step: a worker that is gone leaves it until its lease ends. */
  const lease = (key: string, minutes: number) =>
    admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
      claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() + ${minutes}::int * interval '1 minute'
      where effect_id = ${step(key)}::uuid`);
  const statuses = () =>
    statusesOf(fixture, older).pipe(
      Effect.map((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith('step')))),
    );
  const written = () => owner.writes.filter((entry) => entry.startsWith('older:step')).toSorted();
  return { admin, cutOff, lease, newer, older, owner, statuses, step, worker, written };
});

/** What newer jobs make of each step of a job, by its key. A step that is the job's to write has no entry. */
const verdictsOf = Effect.fnUntraced(function* verdictsOf({ admin, run }: Fixture, jobId: string) {
  const steps = yield* admin
    .select({ effectId: symmyJobEffects.effectId, key: sql<string>`${symmyJobEffects.effect} ->> 'effectKey'` })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.jobId, jobId));
  const verdicts = yield* run((executor) =>
    symmyJobExecutionStore(executor).supersededSteps(
      jobId,
      steps.map(({ effectId }) => ({ customerEffectId: effectId, effectId })),
    ),
  );
  return Object.fromEntries(
    steps.flatMap(({ effectId, key }) => {
      const verdict = verdicts.get(effectId);
      return verdict === undefined ? [] : [[key, verdict] as const];
    }),
  );
});

const saveAddress = {
  entrypointKey: 'commerce.customer-context.add-saved-address',
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
};
const onboard = party('party.registry.counterparty-customer-onboard');
const customerStep = (
  effectKey: string,
  owned: typeof createParty,
  sourceRecordId: string,
  dependsOn: readonly (readonly [itemKey: string, effectKey: string])[] = [['customer', 'party']],
) => ({
  effects: [
    {
      dependsOn: dependsOn.map(([itemKey, parentKey]) => ({ effectKey: parentKey, itemKey })),
      effectKey,
      operation: owned,
    },
  ],
  itemKey: effectKey,
  source: customerSource(sourceRecordId),
});
const skuPlan = {
  items: [
    {
      effects: [{ effectKey: 'sku', operation: assignSku }],
      itemKey: 'variant',
      source: { ...customerSource('variant-1'), entityKind: 'VARIANT' },
    },
  ],
};

/** `doubt`: the request went out and nobody knows what became of it. `written`: the same, and its owner can say so now. */
const AnswerSchema = Schema.Literals(['accepted', 'denied', 'doubt', 'down', 'written']);
type Answer = typeof AnswerSchema.Type;
/** Jobs of one record by name, oldest first, and an owner whose answer the test sets for each step. */
const jobsOfOneRecord = Effect.fn('OlderJobFirstFixture.jobsOfOneRecord')(function* jobsOfOneRecord(
  planned: Partial<Record<'newer' | 'newest' | 'older', { readonly items: readonly object[] }>>,
) {
  const routes = { newer: 'priceListsBatchUpsert', newest: 'productsBatch', older: 'customersBatch' } as const;
  const names = (['older', 'newer', 'newest'] as const).filter((name) => planned[name] !== undefined);
  const fixture = yield* makeFixture(
    Object.fromEntries(names.map((name) => [routes[name], planned[name] ?? { items: [] }])),
  );
  const ids = new Map<string, string>();
  for (const name of names) {
    ids.set(name, yield* fixture.admit(routes[name], name));
  }
  const idOf = (name: string) => ids.get(name) ?? name;
  const answers = new Map<string, Answer>();
  const written: string[] = [];
  const pinned = {
    authContextRef: 'job:fixture:run:1',
    executorPrincipalId: fixture.principalId,
    requestHash: 'b'.repeat(64),
  };
  const execute = Effect.fnUntraced(function* execute(
    job: string,
    { effect, recordOwnerRequest }: Parameters<SymmyEffectAdapter['execute']>[0],
  ): Effect.fn.Return<SymmyExecutionOutcome, SymmyJobWorkerError> {
    const step = `${job}:${effect.effectKey}`;
    const answer = answers.get(step) ?? 'accepted';
    if (answer === 'denied') {
      return { effectId: effect.ref.effectId, owner: effect.ref.operation.moduleId, status: 'denied' };
    }
    if (answer === 'accepted') {
      written.push(step);
      return accepted(effect);
    }
    if (answer !== 'down') {
      yield* recordOwnerRequest(pinned);
    }
    return yield* symmyJobWorkerUnavailable();
  });
  const recover = Effect.fnUntraced(function* recover(
    job: string,
    { effect }: Parameters<SymmyEffectAdapter['recover']>[0],
  ): Effect.fn.Return<SymmyOriginalEffectRecovery, SymmyJobWorkerError> {
    const answer = answers.get(`${job}:${effect.effectKey}`);
    if (answer === 'doubt') {
      return yield* symmyJobWorkerUnavailable();
    }
    return answer === 'written' ? { outcome: accepted(effect), status: 'settled' } : { status: 'not_committed' };
  });
  const worker = yield* makeDelivery(fixture, (jobId) => {
    const job = names.find((name) => idOf(name) === jobId) ?? jobId;
    return [createParty, updateParty, addContact, onboard, counterpartyProfileOperation, saveAddress, assignSku].map(
      (owned) => ({
        execute: (input) => execute(job, input),
        operation: owned,
        recover: (input) => recover(job, input),
      }),
    );
  });
  /** Runs one delivery: the job is done, rests for another one, or failed and is tried again. */
  const deliver = (name: string) =>
    Effect.result(worker.deliver(idOf(name))).pipe(
      Effect.map((ended) => {
        if (Result.isSuccess(ended)) {
          return 'done' as const;
        }
        return Schema.is(OutboxWorkerDeferred)(ended.failure) ? ('rests' as const) : ('failed' as const);
      }),
    );
  return {
    answer: (step: string, answer: Answer) => answers.set(step, answer),
    deliver,
    fixture,
    idOf,
    /** The older job failed for longer than it may hold the others. */
    passable: () =>
      fixture.delivered(idOf('older'), 'pending', [
        [7, failed],
        [1, failed],
      ]),
    statuses: (name: string) => statusesOf(fixture, idOf(name)),
    /** Who waits for whom now. Both at once would never end. */
    waiting: Effect.fnUntraced(function* waiting() {
      const newerWaits = yield* fixture.waits(idOf('newer'));
      const olderWaits = Object.values(yield* verdictsOf(fixture, idOf('older'))).includes('undecided');
      expect({ newerWaits, olderWaits }).not.toEqual({ newerWaits: true, olderWaits: true });
      return { newerWaits, olderWaits };
    }),
    written,
  };
});

/** What one import states of the company. A discount left out is not in the profile at all. */
interface CompanyFacts {
  readonly dealerDiscountBps?: number;
  readonly priceGroupCode?: string;
}
/**
 * `down`: the owner was not reached. `lost`: the request went out and never arrived. `unanswered`: it was written and
 * the reply was lost. Of the last two nobody knows what became of them until the answer is taken back.
 */
const CompanyAnswerSchema = Schema.Literals(['down', 'lost', 'unanswered']);
type CompanyAnswer = typeof CompanyAnswerSchema.Type;
const companySource = { issuer: 'internal-issuer', namespace: 'internal-fixtures', recordType: 'CUSTOMER' };
const companyAuthority = { mappingRevision: 'mapping-1', routeId: 'internal-route', routeRevision: 'route-1' };

const withoutIntents = ({ items }: SymmyFixtureExecutionPlan) =>
  Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: items.map((item) => ({
      ...item,
      effects: item.effects.map((effect) => Struct.omit(effect, ['intent'])),
    })),
  });

/** One import of a company as the customer route plans it, each contact and address a record named by its value. */
const planStating = Effect.fn('OlderJobFirstFixture.planStating')(function* planStating(
  name: string,
  stated: { readonly addresses?: readonly object[]; readonly contacts?: readonly object[] },
) {
  const rows = yield* Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)([
    {
      addresses: [],
      businessName: 'Internal company',
      contacts: [],
      customerId: 'company-1',
      kind: 'ORGANIZATION',
      officialIdentifiers: [],
      ...stated,
    },
  ]);
  return yield* buildSymmyCustomerPlan({
    authority: companyAuthority,
    digest: (value) => Effect.sync(() => createHash('sha256').update(value).digest('hex')),
    idempotencyKey: name,
    legalEntityId: crypto.randomUUID(),
    priceGroups: [],
    receivedAt: DateTime.makeUnsafe('2026-12-01T00:00:00.000Z'),
    rows,
    template: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: symmyCustomerPlannedOperations(rows).map((enrolled, index) => ({
            effectKey: `enrolled-${index}`,
            operation: enrolled,
          })),
          itemKey: 'customer',
          source: customerSource('enrollment'),
        },
      ],
    }),
    tenantId: crypto.randomUUID(),
  }).pipe(Effect.flatMap(Effect.fromOption));
});
/** Puts what a job states of its contact or address in the ledger, as an admission with a retention policy does. */
const keepStated = Effect.fn('OlderJobFirstFixture.keepStated')(function* keepStated(
  { admin }: Fixture,
  jobId: string,
  { items }: SymmyFixtureExecutionPlan,
  step: string,
) {
  const intent = items.flatMap(({ effects }) => effects).find(({ effectKey }) => effectKey === step)?.intent;
  yield* admin.execute(sql`update symmy_integration.job_effects set effect = jsonb_set(effect, '{intent}',
      replace(${JSON.stringify(intent)}::text, ${SYMMY_EFFECT_ASSIGNED_AT_ADMISSION}, effect_id::text)::jsonb)
    where job_id = ${jobId}::uuid and effect ->> 'effectKey' = ${step}`);
  yield* admin.execute(sql`update symmy_integration.import_jobs j
    set execution_plan = jsonb_set(j.execution_plan, '{items}', (
      select jsonb_agg(jsonb_set(item.value, '{effects}', coalesce((
        select jsonb_agg(e.effect) from symmy_integration.job_effects e
        where e.job_id = j.job_id and e.item_id::text = item.value ->> 'itemId' and e.effect ? 'intent'
      ), item.value -> 'effects')) order by item.ordinality)
      from jsonb_array_elements(j.execution_plan -> 'items') with ordinality item
    )) where j.job_id = ${jobId}::uuid`);
});
const phone = (value: string) => ({ contacts: [{ preferred: false, type: 'PHONE', value }] });
const email = (value: string) => ({ contacts: [{ preferred: false, type: 'EMAIL', value }] });
const documentsEmail = (value: string) => ({
  contacts: [{ preferred: false, type: 'EMAIL', usage: 'DOCUMENTS', value }],
});
const address = (addressLine1: string, ...purposes: readonly ('BILLING' | 'DELIVERY')[]) => ({
  addresses: [{ postalAddress: { addressLine1, city: 'Brno', countryCode: 'CZ', postalCode: '60200' }, purposes }],
});
/** An import may leave out what did not change, so only the same kind in the newer one says the older value is old. */
const kinds = [
  {
    ends: 'accepted_change',
    newer: email('new@partner.example'),
    older: phone('+420777000001'),
    says: 'phone, newer e-mail',
  },
  {
    ends: 'accepted_change',
    newer: email('new@partner.example'),
    older: documentsEmail('old@partner.example'),
    says: 'DOCUMENTS e-mail, newer general one',
  },
  {
    ends: 'accepted_change',
    newer: address('New 1', 'DELIVERY'),
    older: address('Old 1', 'BILLING'),
    says: 'billing address, newer delivery address',
  },
  {
    ends: 'accepted_change',
    newer: address('New 1', 'BILLING', 'DELIVERY'),
    older: address('Old 1', 'BILLING'),
    says: 'billing address, newer one for billing and delivery',
  },
  { ends: 'stale', newer: phone('+420777000002'), older: phone('+420777000001'), says: 'phone, newer phone' },
  {
    ends: 'stale',
    newer: email('new@partner.example'),
    older: email('old@partner.example'),
    says: 'general e-mail, newer general one',
  },
  {
    ends: 'stale',
    newer: documentsEmail('new@partner.example'),
    older: documentsEmail('old@partner.example'),
    says: 'DOCUMENTS e-mail, newer DOCUMENTS e-mail',
  },
  {
    ends: 'stale',
    newer: address('New 1', 'DELIVERY', 'BILLING'),
    older: address('Old 1', 'BILLING', 'DELIVERY'),
    says: 'address, newer one of the same purposes in another order',
  },
] as const;
/** The newer job passes the older one. While its value of the same kind is still open, the older step waits for it. */
const endsByKind = Effect.fn('OlderJobFirstFixture.endsByKind')(function* endsByKind(
  { newer, older }: Pick<(typeof kinds)[number], 'newer' | 'older'>,
  newerIs: 'accepted' | 'down',
  ends: (typeof kinds)[number]['ends'],
) {
  const step = 'contacts' in older ? 'contact-add' : 'address-add';
  const newerPlan = yield* planStating('newer', newer);
  const olderPlan = yield* planStating('older', older);
  const jobs = yield* jobsOfOneRecord({
    newer: yield* withoutIntents(newerPlan),
    older: yield* withoutIntents(olderPlan),
  });
  yield* keepStated(jobs.fixture, jobs.idOf('newer'), newerPlan, step);
  yield* keepStated(jobs.fixture, jobs.idOf('older'), olderPlan, step);
  jobs.answer(`older:${step}`, 'down');
  expect(yield* jobs.deliver('older')).toBe('failed');
  yield* jobs.passable();
  jobs.answer(`newer:${step}`, newerIs);
  expect(yield* jobs.deliver('newer')).toBe(newerIs === 'down' ? 'failed' : 'done');
  jobs.answer(`older:${step}`, 'accepted');
  if (newerIs === 'down' && ends === 'stale') {
    expect(yield* jobs.deliver('older')).toBe('rests');
    jobs.answer(`newer:${step}`, 'accepted');
    expect(yield* jobs.deliver('newer')).toBe('done');
  }
  expect(yield* jobs.deliver('older')).toBe('done');
  expect(yield* jobs.statuses('older')).toMatchObject({ [step]: ends });
  expect(jobs.written.includes(`older:${step}`)).toBe(ends === 'accepted_change');
});

/**
 * Imports of one company by name, the oldest first and three hours apart, planned by the planner of the customer route.
 * The owner of the test holds the intents, as an admission takes them only on a route with a retention policy. The
 * profile and the price class are written by the database routines of Commerce; Party accepts all it is sent.
 */
const jobsOfOneCompany = Effect.fn('OlderJobFirstFixture.jobsOfOneCompany')(function* jobsOfOneCompany<
  Name extends string,
>(imports: readonly (readonly [name: Name, facts: CompanyFacts])[]) {
  const fixture = yield* makeFixture();
  const { admin, principalId, tenantId } = fixture;
  const [legalEntityId, counterpartyId, partyId, roleId] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  yield* Effect.addFinalizer(() =>
    admin
      .transaction((transaction) =>
        Effect.gen(function* removeCompany() {
          yield* transaction.execute(sql`set local session_replication_role = replica`);
          for (const table of [
            'customer_price_group_assignments',
            'customer_profile_source_receipts',
            'customer_profile_source_bindings',
            'customer_profile_source_routes',
            'customer_profile_lifecycle_history',
            'counterparty_purchasing_profiles',
            'customer_profiles',
          ]) {
            yield* transaction.execute(
              sql`delete from commerce_customer_context.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
            );
          }
        }),
      )
      .pipe(Effect.orDie),
  );
  yield* admin.execute(sql`insert into commerce_customer_context.customer_profile_source_routes (tenant_id,
      legal_entity_id, active, issuer, namespace, record_type, mapping_revision, principal_id, route_id, route_revision)
    values (${tenantId}::uuid, ${legalEntityId}::uuid, true, ${companySource.issuer}, ${companySource.namespace},
      ${companySource.recordType}, ${companyAuthority.mappingRevision}, ${principalId}::uuid,
      ${companyAuthority.routeId}, ${companyAuthority.routeRevision})`);
  const codes = [...new Set(imports.flatMap(([, { priceGroupCode }]) => priceGroupCode ?? []))];
  const classes = new Map(codes.map((code) => [code, crypto.randomUUID()]));
  const codeOf = new Map<string, string>([...classes].map(([code, resourceId]) => [resourceId, code]));
  const template = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: [createParty, updateParty, onboard, counterpartyProfileOperation, assignPriceGroupOperation].map(
          (enrolled, index) => ({ effectKey: `enrolled-${index}`, operation: enrolled }),
        ),
        itemKey: 'customer',
        source: customerSource('enrollment'),
      },
    ],
  });
  const ids = new Map<string, string>();
  const intents = new Map<string, SymmyPinnedEffect['intent']>();
  for (const [index, [name, facts]] of imports.entries()) {
    const plan = yield* buildSymmyCustomerPlan({
      authority: companyAuthority,
      digest: (value) => Effect.sync(() => createHash('sha256').update(value).digest('hex')),
      idempotencyKey: name,
      legalEntityId,
      priceGroups: [...classes].map(([code, resourceId]) => ({
        code,
        priceGroupRef: {
          moduleId: 'pricing.price-group-catalog',
          resourceId,
          resourceType: 'pricing.price-group-catalog.price-group',
          tenantId,
        },
      })),
      receivedAt: DateTime.add(DateTime.makeUnsafe('2026-12-01T00:00:00.000Z'), { hours: index * 3 }),
      rows: yield* Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)([
        {
          addresses: [],
          businessName: 'Internal company',
          contacts: [],
          customerId: 'company-1',
          kind: 'ORGANIZATION',
          officialIdentifiers: [],
          ...facts,
        },
      ]),
      template,
      tenantId,
    }).pipe(Effect.flatMap(Effect.fromOption));
    yield* admin
      .update(symmyJobRoutes)
      .set({ fixturePlan: yield* withoutIntents(plan) })
      .where(sql`tenant_id = ${tenantId}::uuid and route_key = 'customersBatch'`);
    ids.set(name, yield* fixture.admit('customersBatch', name));
    for (const { effectKey, intent } of plan.items.flatMap(({ effects }) => effects)) {
      intents.set(`${name}:${effectKey}`, intent);
    }
  }
  const idOf = (name: Name) => ids.get(name) ?? name;

  /** Runs a routine of Commerce as its own Action does, in the verified scope of the company's seller. */
  const commerce = (routine: ReturnType<typeof sql>) =>
    admin
      .transaction((transaction) =>
        transaction
          .execute(
            sql`select set_config('ontos.tenant_id', ${tenantId}, true),
              set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          )
          .pipe(Effect.andThen(transaction.execute<{ readonly outcome: string }>(routine, 'objects'))),
      )
      .pipe(Effect.orDie);
  const counterpartyRef = {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  };
  const proof = {
    counterpartyResourceRevision: '1',
    partyResourceId: partyId,
    partyResourceRevision: '1',
    roleResourceId: roleId,
    roleResourceRevision: '1',
  };
  const writeCompany = (intent: SymmyPinnedEffect['intent'], effectId: string) =>
    Match.value(intent).pipe(
      Match.tag('CreateCounterpartyProfileFromCounterparty', ({ payload }) => {
        const request = {
          payload: { ...payload, subject: { ...payload.subject, counterpartyRef } },
          profileKind: 'COUNTERPARTY',
          proof,
        };
        return commerce(sql`select outcome
          from commerce_customer_context.ensure_source_customer_profile(${tenantId}::uuid, ${legalEntityId}::uuid,
            ${principalId}::uuid, ${crypto.randomUUID()}::uuid, now(),
            replace(${JSON.stringify(request)}::text, ${SYMMY_EFFECT_ASSIGNED_AT_ADMISSION}, ${effectId}::text)::jsonb)`);
      }),
      Match.tag('AssignCounterpartyPriceGroupFromProfileEffect', ({ payload: { priceGroupRef, reason } }) =>
        commerce(sql`select assigned.outcome
          from commerce_customer_context.counterparty_purchasing_profiles profile
          cross join lateral commerce_customer_context.assign_price_group(${tenantId}::uuid, ${legalEntityId}::uuid,
            profile.counterparty_purchasing_profile_id::text, 'COUNTERPARTY', ${counterpartyId},
            ${priceGroupRef.moduleId}, ${priceGroupRef.resourceType}, ${priceGroupRef.resourceId}, 1,
            'internal-contract', 1, 1, now(), null, 1, ${reason}, now(), ${principalId}::uuid,
            ${crypto.randomUUID()}::uuid) assigned
          where profile.tenant_id = ${tenantId}::uuid`),
      ),
      Match.orElse(() => Effect.die('Commerce has no such step')),
    );

  const answers = new Map<string, CompanyAnswer>();
  const replies = new Map<string, SymmyExecutionOutcome>();
  /** Every answer of Commerce, with the import that asked. */
  const answered: string[] = [];
  const pinned = { authContextRef: 'job:fixture:run:1', executorPrincipalId: principalId, requestHash: 'b'.repeat(64) };
  const write = Effect.fnUntraced(function* write(job: string, effect: SymmyPinnedEffect) {
    const { effectId, operation: owned } = effect.ref;
    if (owned.moduleId === 'party.registry') {
      return accepted(effect);
    }
    const [row] = yield* writeCompany(intents.get(`${job}:${effect.effectKey}`), effectId);
    const outcome = row?.outcome ?? 'NONE';
    answered.push(`${job}:${outcome}`);
    // The worker's Commerce adapter answers SOURCE_STALE as stale. No other refusal is expected here.
    const reply: SymmyExecutionOutcome = /^(?:PROFILE_CREATED|PROFILE_ALREADY_EXISTS_ACTIVE|ASSIGNED|UNCHANGED)$/u.test(
      outcome,
    )
      ? accepted(effect)
      : { effectId, owner: owned.moduleId, status: outcome === 'SOURCE_STALE' ? 'stale' : 'conflict' };
    replies.set(effectId, reply);
    return reply;
  });
  const worker = yield* makeDelivery(fixture, (jobId) => {
    const job = imports.find(([name]) => idOf(name) === jobId)?.[0] ?? jobId;
    return [createParty, updateParty, onboard, counterpartyProfileOperation, assignPriceGroupOperation].map(
      (owned): SymmyEffectAdapter => ({
        execute: Effect.fnUntraced(function* execute({ effect, recordOwnerRequest }) {
          const answer = answers.get(`${job}:${effect.effectKey}`);
          if (answer === undefined) {
            return yield* write(job, effect);
          }
          if (answer !== 'down') {
            yield* recordOwnerRequest(pinned);
          }
          if (answer === 'unanswered') {
            yield* write(job, effect);
          }
          return yield* symmyJobWorkerUnavailable();
        }),
        operation: owned,
        recover: ({ effect }) => {
          const reply = replies.get(effect.ref.effectId);
          if (answers.has(`${job}:${effect.effectKey}`)) {
            return Effect.fail(symmyJobWorkerUnavailable());
          }
          return Effect.succeed(
            reply === undefined ? { status: 'not_committed' } : { outcome: reply, status: 'settled' },
          );
        },
      }),
    );
  });
  return {
    /** Sets what becomes of a step from now on, or takes that back. */
    answer: (job: Name, step: 'counterparty-profile' | 'price-group-assign', answer?: CompanyAnswer) =>
      answer === undefined ? answers.delete(`${job}:${step}`) : answers.set(`${job}:${step}`, answer),
    answered,
    /** The worker of a job is gone: the step it was at stays claimed under a lease that ended. */
    cutOff: (job: Name) =>
      admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
        claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() - interval '1 minute'
        where job_id = ${idOf(job)}::uuid and effect ->> 'effectKey' = 'counterparty-profile'`),
    deliver: (job: Name) =>
      Effect.result(worker.deliver(idOf(job))).pipe(
        Effect.map((ended) => {
          if (Result.isSuccess(ended)) {
            return 'done' as const;
          }
          return Schema.is(OutboxWorkerDeferred)(ended.failure) ? ('rests' as const) : ('failed' as const);
        }),
      ),
    delivered: (job: Name, attempts: Parameters<Fixture['delivered']>[2]) =>
      fixture.delivered(idOf(job), 'pending', attempts),
    /** Core releases a delivery only by a decision an operator recorded, which this leaves out. */
    setDelivery: (job: Name, status: 'dead' | 'pending' | 'released') =>
      admin.transaction((transaction) =>
        transaction.execute(sql`set local session_replication_role = replica`).pipe(
          Effect.andThen(
            transaction.execute(sql`update core.outbox_deliveries d set status = ${status} from core.outbox_messages m
              where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid
                and m.payload_json ->> 'jobId' = ${idOf(job)}`),
          ),
        ),
      ),
    statuses: (job: Name) => statusesOf(fixture, idOf(job)),
    /** What a price reads: the discount as read_profile_dealer_discount takes it from the profile, and the class in force. */
    stored: () =>
      admin
        .execute<{ readonly discount: number; readonly priceClass: string | null }>(
          sql`select coalesce((b.source_intent ->> 'dealerDiscountBps')::integer, 0) as discount,
            (select a.price_group_resource_id from commerce_customer_context.customer_price_group_assignments a
              where a.tenant_id = b.tenant_id and a.customer_profile_id = b.customer_profile_id
                and a.lifecycle = 'ACTIVE' and a.effective_to is null) as "priceClass"
          from commerce_customer_context.customer_profile_source_bindings b where b.tenant_id = ${tenantId}::uuid`,
          'objects',
        )
        .pipe(
          Effect.map((rows) =>
            rows.map(({ discount, priceClass }) => ({ discount, priceClass: codeOf.get(priceClass ?? '') ?? null })),
          ),
        ),
  };
});
const classThen = (code: string) => [{ discount: 0, priceClass: code }];
/** Its failures have lasted longer than it may hold newer jobs: more than six hours, or a day after a single one. */
const pastItsHold = {
  'a day': [[25, failed]],
  'six hours': [
    [7, failed],
    [1, failed],
  ],
} as const;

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
        const fixture = yield* makeFixture({ customersBatch: customerPlan });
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

  for (const routeKey of ['customersBatch', 'productsBatch'] as const) {
    for (const departed of ['settled', 'claimed'] as const) {
      suite.effect(
        `${routeKey}: never repeats a lost call for its current step while the overtaken one is ${departed}`,
        () =>
          Effect.gen(function* interruptedRecovery() {
            const { cutOff, lease, older, owner, statuses, step, worker, written } = yield* overtakenCall(
              routeKey,
              'call',
              1,
            );
            if (departed === 'settled') {
              // The worker stops after it ended the overtaken step and before the current one left the call.
              cutOff.add(step('step-2'));
              yield* worker.deliver(older).pipe(Effect.flip);
              cutOff.clear();
              expect(yield* statuses()).toMatchObject({ 'step-1': 'stale', 'step-2': null });
              yield* lease('step-2', -1);
            } else {
              yield* lease('step-1', 5);
              yield* worker.deliver(older).pipe(Effect.flip);
              expect(written()).toEqual(['older:step-2']);
              yield* lease('step-1', -1);
            }
            yield* worker.deliver(older);
            yield* worker.deliver(older);
            expect(written()).toEqual(['older:step-2']);
            expect(owner.sent).toEqual([['step-1', 'step-2'], ['step-2']]);
            expect(yield* statuses()).toEqual({ 'step-1': 'stale', 'step-2': 'accepted_change' });
          }).pipe(
            Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
            withStandInDatabaseClock,
            Effect.scoped,
          ),
      );
    }

    suite.effect(`${routeKey}: recovers both answers of a call its owner committed before a newer job came`, () =>
      Effect.gen(function* committedCall() {
        const { admin, older, owner, statuses, worker, written } = yield* overtakenCall(routeKey, 'reply', 1);
        const [invocationId] = owner.committed.values();
        yield* worker.deliver(older);
        yield* worker.deliver(older);
        expect(written()).toEqual(['older:step-1', 'older:step-2']);
        expect(yield* statuses()).toEqual({ 'step-1': 'accepted_change', 'step-2': 'accepted_change' });
        const invocations = yield* admin
          .select({ invocationId: symmyJobEffects.ownerInvocationId })
          .from(symmyJobEffects)
          .where(sql`job_id = ${older}::uuid and effect ->> 'effectKey' like 'step-%'`);
        expect(invocations).toEqual([{ invocationId }, { invocationId }]);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );

    suite.effect(`${routeKey}: sends nothing of a lost call whose every step was overtaken`, () =>
      Effect.gen(function* whollyOvertaken() {
        const { older, owner, statuses, worker, written } = yield* overtakenCall(routeKey, 'call', 2);
        yield* worker.deliver(older);
        expect(written()).toEqual([]);
        expect(owner.sent).toEqual([['step-1', 'step-2']]);
        expect(yield* statuses()).toEqual({ 'step-1': 'stale', 'step-2': 'stale' });
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );
  }

  suite.effect(
    'repeats no lost call one of whose steps went out in another, also when nothing is overtaken any more',
    () =>
      Effect.gen(function* releasedStep() {
        const { admin, cutOff, lease, newer, older, owner, statuses, step, worker, written } = yield* overtakenCall(
          'productsBatch',
          'call',
          1,
        );
        // The current step left the call and was written. The overtaken one is still pinned when the worker stops.
        cutOff.add(step('step-1'));
        yield* worker.deliver(older).pipe(Effect.flip);
        cutOff.clear();
        expect(written()).toEqual(['older:step-2']);
        yield* lease('step-1', -1);
        yield* admin.execute(sql`update symmy_integration.job_effects
        set outcome = jsonb_set(outcome, '{status}', '"denied"') where job_id = ${newer}::uuid`);
        yield* worker.deliver(older);
        expect(written()).toEqual(['older:step-1', 'older:step-2']);
        expect(owner.sent).toEqual([['step-1', 'step-2'], ['step-2'], ['step-1']]);
        expect(yield* statuses()).toEqual({ 'step-1': 'accepted_change', 'step-2': 'accepted_change' });
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
  );

  suite.effect('lets newer customer jobs pass one whose worker a release cut off, and ends what they overtook', () =>
    Effect.gen(function* interruptedJob() {
      const fixture = yield* makeFixture({ customersBatch: customerPlan });
      const { admin, admit, delivered, waits } = fixture;
      const older = yield* admit('customersBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      const attempting = (leaseMinutes: number) =>
        admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
          claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() + ${leaseMinutes}::int * interval '1 minute'
          where job_id = ${older}::uuid and effect ->> 'effectKey' <> 'party'`);
      yield* admin.execute(sql`update symmy_integration.job_effects set state = 'settled', outcome = jsonb_build_object(
          'effectId', effect_id, 'owner', 'party.registry', 'status', 'accepted_change')
        where job_id = ${older}::uuid and effect ->> 'effectKey' = 'party'`);
      yield* delivered(older, 'processing', [[0, interrupted]]);

      // Somebody runs it: under the lease of its steps, or under the claim of the job when one call outlasts that lease.
      yield* attempting(1);
      expect(yield* waits(newer)).toBe(true);
      yield* attempting(-1);
      yield* admin.execute(sql`update core.outbox_deliveries d set claim_expires_at = clock_timestamp() + interval '1 minute'
        from core.outbox_messages m where m.outbox_message_id = d.outbox_message_id and m.payload_json ->> 'jobId' = ${older}`);
      expect(yield* waits(newer)).toBe(true);
      // Handed back, it waits in the queue and nobody runs it.
      yield* fixture.setDelivery(older, 'pending');
      expect(yield* waits(newer)).toBe(false);

      const owner = partyOwner(fixture.principalId, older, 'unsent');
      owner.up();
      const worker = yield* makeDelivery(fixture, owner.adapters);
      yield* worker.deliver(newer);
      yield* worker.deliver(older);
      expect(owner.name()).toBe('A');
      expect(owner.calls.toSorted()).toEqual(['newer:contact', 'newer:name', 'newer:party']);
      expect(yield* statusesOf(fixture, older)).toEqual({ contact: 'stale', name: 'stale', party: 'accepted_change' });
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('lets a newer product job pass an abandoned one, which then leaves the newer SKU alone', () =>
    Effect.gen(function* abandonedProduct() {
      const fixture = yield* makeFixture({ productsBatch: productPlan });
      const { admin, admit, delivered, waits } = fixture;
      const older = yield* admit('productsBatch', 'older');
      const newer = yield* admit('productsBatch', 'newer');
      // Its next attempt is not due for half an hour, so its place in the queue cannot end the hold.
      yield* delivered(older, 'pending', [[0, failed]], -30);
      expect(yield* waits(newer)).toBe(true);
      yield* admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
          claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() - interval '1 minute'
        where job_id = ${older}::uuid and effect ->> 'effectKey' = 'sku'`);
      expect(yield* waits(newer)).toBe(false);

      const calls: string[] = [];
      const worker = yield* makeDelivery(fixture, (jobId) => catalogOwner(jobId === older ? 'older' : 'newer', calls));
      yield* worker.deliver(newer);
      yield* worker.deliver(older);
      // The text still goes to Catalog, which keeps the newer one itself.
      expect(calls.toSorted()).toEqual(['newer:sku', 'newer:text', 'older:text']);
      expect(yield* statusesOf(fixture, older)).toEqual({ sku: 'stale', text: 'accepted_change' });
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect(
    'overtakes a price only by an accepted newer one in force that starts no earlier, and waits for one in doubt',
    () =>
      Effect.gen(function* overtakenPrice() {
        const fixture = yield* makeFixture({ priceListsBatchUpsert: pricePlan });
        const { admin, admit } = fixture;
        const older = yield* admit('priceListsBatchUpsert', 'older');
        const newer = yield* admit('priceListsBatchUpsert', 'newer');
        const starts = (jobId: string, effectiveFrom: string) =>
          admin.execute(sql`update symmy_integration.job_effects set effect = jsonb_set(effect, '{intent}',
          ${JSON.stringify({ _tag: 'PriceDefine', payload: { effectiveFrom } })}::jsonb) where job_id = ${jobId}::uuid`);
        const [january, february, later] = [
          '2026-01-01T00:00:00.000Z',
          '2026-02-01T00:00:00.000Z',
          '2999-01-01T00:00:00.000Z',
        ] as const;
        yield* starts(older, january);
        yield* starts(newer, february);
        expect(yield* verdictsOf(fixture, older)).toEqual({});
        // Sent, and nobody knows yet whether it was written.
        yield* admin
          .update(symmyJobEffects)
          .set({ ownerRequestHash: 'b'.repeat(64), state: 'indeterminate' })
          .where(eq(symmyJobEffects.jobId, newer));
        expect(yield* verdictsOf(fixture, older)).toEqual({ price: 'undecided' });
        yield* admin
          .update(symmyJobEffects)
          .set({
            outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'commerce.pricing', 'status', 'denied')`,
            state: 'settled',
          })
          .where(eq(symmyJobEffects.jobId, newer));
        expect(yield* verdictsOf(fixture, older)).toEqual({});
        yield* admin
          .update(symmyJobEffects)
          .set({
            outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'commerce.pricing', 'status', 'accepted_change')`,
            state: 'settled',
          })
          .where(eq(symmyJobEffects.jobId, newer));
        for (const { expected, newerStarts, olderStarts } of [
          { expected: true, newerStarts: february, olderStarts: january },
          { expected: true, newerStarts: january, olderStarts: january },
          // The older price was planned for after the newer one.
          { expected: false, newerStarts: january, olderStarts: february },
          // The newer price is not in force yet.
          { expected: false, newerStarts: later, olderStarts: january },
        ]) {
          yield* starts(older, olderStarts);
          yield* starts(newer, newerStarts);
          expect({ newerStarts, olderStarts, verdicts: yield* verdictsOf(fixture, older) }).toEqual({
            newerStarts,
            olderStarts,
            verdicts: expected ? { price: 'overtaken' } : {},
          });
        }
        expect(yield* verdictsOf(fixture, newer)).toEqual({});
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
  );

  suite.effect('ends the overtaken steps of a job that lost its authority and runs again once it is back', () =>
    Effect.gen(function* reopenedJob() {
      const fixture = yield* makeFixture({ customersBatch: customerPlan });
      const { admin, admit, waits } = fixture;
      const older = yield* admit('customersBatch', 'older');
      const newer = yield* admit('customersBatch', 'newer');
      const owner = partyOwner(fixture.principalId, older, 'unsent');
      owner.up();
      const worker = yield* makeDelivery(fixture, owner.adapters);
      const route = (active: boolean) =>
        admin
          .update(symmyJobRoutes)
          .set({ active })
          .where(sql`tenant_id = ${fixture.tenantId}::uuid and route_key = 'customersBatch'`);
      yield* route(false);
      yield* worker.deliver(older).pipe(Effect.flip);
      expect(owner.calls).toEqual([]);
      expect(yield* statusesOf(fixture, older)).toMatchObject({ party: 'denied' });
      expect(yield* waits(newer)).toBe(false);

      yield* route(true);
      yield* worker.deliver(newer);
      yield* worker.deliver(older);
      expect(owner.name()).toBe('A');
      expect(owner.calls.every((call) => call.startsWith('newer:'))).toBe(true);
      expect(yield* statusesOf(fixture, older)).toEqual({ contact: 'stale', name: 'stale', party: 'stale' });
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('runs an interrupted job first, then others before customers, with one customer after every four', () =>
    Effect.gen(function* turns() {
      const fixture = yield* makeFixture();
      const { admit, delivered, nextJob, setDelivery, settle } = fixture;
      const worker = yield* makeDelivery(fixture);
      const names = new Map<string, string>();
      const queue = Effect.fnUntraced(function* queueJob(
        kind: 'customer' | 'price',
        index: number,
        dueMinutesAgo: number,
        last: readonly (readonly [number, string])[] = [],
      ) {
        const name = `${kind}-${index}`;
        const jobId = yield* admit(kind === 'customer' ? 'customersBatch' : 'priceListsBatchUpsert', name);
        names.set(jobId, name);
        yield* delivered(jobId, 'pending', last, dueMinutesAgo);
        return jobId;
      });
      const run = Effect.fnUntraced(function* runNext() {
        const jobId = yield* nextJob().pipe(Effect.flatMap(Effect.fromOption));
        yield* setDelivery(jobId, 'processing');
        yield* worker.deliver(jobId);
        yield* setDelivery(jobId, 'done');
        return names.get(jobId) ?? jobId;
      });
      // Customers wait for an hour. A release cut off the last of them; the prices came only now.
      for (const index of [0, 1, 2, 3]) {
        yield* queue('customer', index, 60 - index);
      }
      yield* queue('price', 0, 5);
      yield* queue('price', 1, 4);
      const ran: string[] = [yield* run()];
      // A price arrives for every job that runs: without turns the customers would never be reached again.
      for (let index = 2; index < 13; index += 1) {
        yield* queue('price', index, 0);
        ran.push(yield* run());
      }
      expect(ran).toEqual([
        'customer-0',
        'price-0',
        'price-1',
        'price-2',
        'price-3',
        'customer-1',
        'price-4',
        'price-5',
        'price-6',
        'price-7',
        'customer-2',
        'price-8',
      ]);
      // A job cut off by a release is next whatever its class and however late its new due time; a failed one is not.
      yield* queue('price', 13, 0, [[1, failed]]);
      // Its steps are written, so that it waits for no older price of the same record.
      const cutOff = yield* queue('price', 14, 0, [[1, interrupted]]);
      yield* settle(cutOff, 'customer-2');
      yield* settle(cutOff, 'contact-2');
      ran.length = 0;
      ran.push(yield* run(), yield* run());
      expect(ran).toEqual(['price-9', 'price-14']);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  for (const { expected, last, title } of [
    {
      expected: [...['0', '1', '2', '3'].map((index) => `price-${index}`), 'customer', 'price-4'],
      last: [],
      title: 'gives a customer its turn after four prices that are due at the same instant',
    },
    {
      expected: ['price-0', 'customer', 'price-1', 'price-2', 'price-3', 'price-4'],
      last: [[1, interrupted]],
      title: 'runs an interrupted job before the others that are due at the same instant',
    },
  ] as const) {
    suite.effect(title, () =>
      Effect.gen(function* tied() {
        const fixture = yield* makeFixture();
        const { admit, delivered, matchedTogether, nextJob, setDelivery } = fixture;
        const worker = yield* makeDelivery(fixture);
        const names = new Map<string, string>();
        for (let index = 0; index < 10; index += 1) {
          const jobId = yield* admit('priceListsBatchUpsert', `price-${index}`);
          names.set(jobId, `price-${index}`);
          yield* delivered(jobId, 'pending', []);
        }
        const customer = yield* admit('customersBatch', 'customer');
        names.set(customer, 'customer');
        yield* delivered(customer, 'pending', last);
        yield* matchedTogether();
        const ran: (string | undefined)[] = [];
        for (const _ of expected) {
          const jobId = yield* nextJob().pipe(Effect.flatMap(Effect.fromOption));
          yield* setDelivery(jobId, 'processing');
          yield* worker.deliver(jobId);
          yield* setDelivery(jobId, 'done');
          ran.push(names.get(jobId));
        }
        expect(ran).toEqual(expected);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );
  }

  for (const { runs, waiting } of [
    { runs: 'customersBatch', waiting: 'priceListsBatchUpsert' },
    { runs: 'priceListsBatchUpsert', waiting: 'customersBatch' },
  ] as const) {
    suite.effect(`gives ${runs} its turns while every due job of ${waiting} only waits for an older one`, () =>
      Effect.gen(function* waitingBacklog() {
        const fixture = yield* makeFixture();
        const { admit, delivered, nextJob, rest, setDelivery } = fixture;
        const worker = yield* makeDelivery(fixture);
        // The job they all wait for failed and is due only in half an hour.
        yield* delivered(yield* admit(waiting, 'failed'), 'pending', [[0, failed]], -30);
        const ran: string[] = [];
        // A new waiting job arrives for every delivery, so there is always one of them due, and the longest due.
        yield* delivered(yield* admit(waiting, 'waiting'), 'pending', [], 60);
        for (let index = 0; index < 11; index += 1) {
          yield* delivered(yield* admit(waiting, `waiting-${index}`), 'pending', [], 59);
          yield* delivered(yield* admit(runs, `runs-${index}`), 'pending', [], 5);
          const jobId = yield* nextJob().pipe(Effect.flatMap(Effect.fromOption));
          yield* setDelivery(jobId, 'processing');
          const ended = yield* Effect.result(worker.deliver(jobId));
          if (Result.isSuccess(ended)) {
            ran.push(jobId);
            yield* setDelivery(jobId, 'done');
          } else {
            expect(Schema.is(OutboxWorkerDeferred)(ended.failure)).toBe(true);
            yield* rest(jobId);
          }
        }
        // The longest due job starts, then customers have one delivery in five and prices the other four.
        expect(ran).toHaveLength(runs === 'customersBatch' ? 2 : 8);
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

  for (const { expected, name, newerItems, says, written } of [
    {
      expected: { contact: 'accepted_change', name: 'stale', party: 'accepted_change' },
      name: 'accepted',
      newerItems: [customerItem, nameItem],
      says: 'still writes the older contact when the newer import states none',
      written: ['older:contact'],
    },
    {
      expected: { contact: 'stale', name: 'accepted_change', party: 'accepted_change' },
      name: 'denied',
      newerItems: [customerItem, nameItem, contactItem],
      says: 'still writes the older name when the newer one was denied',
      written: ['older:name'],
    },
  ] as const) {
    suite.effect(says, () =>
      Effect.gen(function* perStep() {
        const jobs = yield* jobsOfOneRecord({ newer: { items: newerItems }, older: customerPlan });
        jobs.answer('older:name', 'down');
        jobs.answer('older:contact', 'down');
        jobs.answer('newer:name', name);
        expect(yield* jobs.deliver('older')).toBe('failed');
        yield* jobs.passable();
        expect(yield* jobs.deliver('newer')).toBe('done');
        jobs.answer('older:name', 'accepted');
        jobs.answer('older:contact', 'accepted');
        expect(yield* jobs.deliver('older')).toBe('done');
        expect(yield* jobs.statuses('older')).toEqual(expected);
        expect(jobs.written.filter((step) => step.startsWith('older:') && step !== 'older:party')).toEqual(written);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );
  }

  for (const { ends, newer, older, says } of kinds) {
    for (const newerIs of ['accepted', 'down'] as const) {
      suite.effect(`older ${says} that is ${newerIs}: the older one ends ${ends}`, () =>
        endsByKind({ newer, older }, newerIs, ends).pipe(
          Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
          withStandInDatabaseClock,
          Effect.scoped,
        ),
      );
    }
  }

  suite.effect('lets the older name wait while the newer one is open, and writes the contact only it states', () =>
    Effect.gen(function* openName() {
      const jobs = yield* jobsOfOneRecord({ newer: { items: [customerItem, nameItem] }, older: customerPlan });
      jobs.answer('older:name', 'down');
      jobs.answer('older:contact', 'down');
      jobs.answer('newer:name', 'down');
      expect(yield* jobs.deliver('older')).toBe('failed');
      expect(yield* jobs.waiting()).toEqual({ newerWaits: true, olderWaits: false });
      yield* jobs.passable();
      expect(yield* jobs.deliver('newer')).toBe('failed');
      jobs.answer('older:name', 'accepted');
      jobs.answer('older:contact', 'accepted');
      for (let round = 0; round < 3; round += 1) {
        expect(yield* jobs.waiting()).toEqual({ newerWaits: false, olderWaits: true });
        expect(yield* jobs.deliver('older')).toBe('rests');
        expect(yield* jobs.statuses('older')).toEqual({
          contact: 'accepted_change',
          // Open: what its last attempt came to.
          name: 'unavailable',
          party: 'accepted_change',
        });
      }
      jobs.answer('newer:name', 'accepted');
      expect(yield* jobs.deliver('newer')).toBe('done');
      expect(yield* jobs.deliver('older')).toBe('done');
      expect(yield* jobs.statuses('older')).toMatchObject({ name: 'stale' });
      expect(jobs.written).toEqual(['older:party', 'newer:party', 'older:contact', 'newer:name']);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  for (const newerOnboards of [false, true]) {
    suite.effect(
      `writes an address only the older import states behind its stale name${newerOnboards ? ', though the newer one onboarded the customer too' : ''}`,
      () =>
        Effect.gen(function* onlyOlderAddress() {
          const onboarded = customerStep('onboard', onboard, 'customer-1', [
            ['customer', 'party'],
            ['name', 'name'],
          ]);
          const older = [
            customerItem,
            nameItem,
            onboarded,
            customerStep('address', saveAddress, 'address-1', [['onboard', 'onboard']]),
          ];
          const jobs = yield* jobsOfOneRecord({
            newer: { items: newerOnboards ? [customerItem, nameItem, onboarded] : [customerItem, nameItem] },
            older: { items: older },
          });
          jobs.answer('older:name', 'down');
          expect(yield* jobs.deliver('older')).toBe('failed');
          yield* jobs.passable();
          expect(yield* jobs.deliver('newer')).toBe('done');
          jobs.answer('older:name', 'accepted');
          expect(yield* jobs.deliver('older')).toBe('done');
          expect(yield* jobs.statuses('older')).toEqual({
            address: 'accepted_change',
            name: 'stale',
            onboard: 'accepted_change',
            party: 'accepted_change',
          });
        }).pipe(
          Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
          withStandInDatabaseClock,
          Effect.scoped,
        ),
    );
  }

  suite.effect('never lets a newer job pass one that is being worked on, however long it has been failing', () =>
    Effect.gen(function* runningOlder() {
      const jobs = yield* jobsOfOneRecord({ newer: skuPlan, older: skuPlan });
      const { admin, delivered, setDelivery, waits } = jobs.fixture;
      const [older, newer] = [jobs.idOf('older'), jobs.idOf('newer')];
      const claim = (minutes: number) =>
        admin.execute(sql`update core.outbox_deliveries d
          set claim_expires_at = clock_timestamp() + ${minutes}::int * interval '1 minute'
          from core.outbox_messages m where m.outbox_message_id = d.outbox_message_id and m.payload_json ->> 'jobId' = ${older}`);
      yield* delivered(older, 'processing', [
        [30, failed],
        [1, failed],
      ]);
      // The claim of the job alone, while none of its steps is claimed.
      yield* claim(2);
      expect(yield* waits(newer)).toBe(true);
      expect(yield* jobs.deliver('newer')).toBe('rests');
      // The lease of a step alone.
      yield* claim(-1);
      expect(yield* waits(newer)).toBe(false);
      const lease = (minutes: number) =>
        admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
          claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() + ${minutes}::int * interval '1 minute'
          where job_id = ${older}::uuid`);
      yield* lease(2);
      expect(yield* waits(newer)).toBe(true);
      // Nobody works on it any more, so the limit applies again.
      yield* lease(-1);
      yield* setDelivery(older, 'pending');
      expect(yield* jobs.deliver('newer')).toBe('done');
      expect(yield* jobs.deliver('older')).toBe('done');
      expect(jobs.written).toEqual(['newer:sku']);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect('lets a newer job that has started go on when the older one it passed comes back and waits for it', () =>
    Effect.gen(function* passedJobReturns() {
      const jobs = yield* jobsOfOneRecord({ newer: skuPlan, older: skuPlan });
      const { admin, delivered } = jobs.fixture;
      const older = jobs.idOf('older');
      jobs.answer('older:sku', 'doubt');
      jobs.answer('newer:sku', 'doubt');
      expect(yield* jobs.deliver('older')).toBe('failed');
      // Its worker is gone. It failed once just now, so only that lets the newer job pass.
      yield* delivered(older, 'pending', [[0, failed]]);
      expect(yield* jobs.waiting()).toEqual({ newerWaits: true, olderWaits: false });
      yield* admin.execute(sql`update symmy_integration.job_effects set state = 'attempting', version = version + 1,
        claim_token = ${crypto.randomUUID()}::uuid, lease_until = clock_timestamp() - interval '1 minute'
        where job_id = ${older}::uuid`);
      expect(yield* jobs.deliver('newer')).toBe('failed');
      // It comes back, learns that its request never arrived, and waits. Its step is no longer claimed, so by itself it
      // would hold the newer job again.
      jobs.answer('older:sku', 'accepted');
      expect(yield* jobs.deliver('older')).toBe('rests');
      expect(yield* jobs.waiting()).toEqual({ newerWaits: false, olderWaits: true });
      expect(yield* jobs.deliver('newer')).toBe('failed');
      jobs.answer('newer:sku', 'accepted');
      expect(yield* jobs.deliver('newer')).toBe('done');
      expect(yield* jobs.deliver('older')).toBe('done');
      expect(yield* jobs.statuses('older')).toEqual({ sku: 'stale' });
      expect(jobs.written).toEqual(['newer:sku']);
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  for (const { ends, olderSent, says, status, written } of [
    { ends: 'written', olderSent: false, says: 'was written', status: 'stale', written: ['newest:sku'] },
    {
      ends: 'accepted',
      olderSent: false,
      says: 'never arrived and is sent again',
      status: 'stale',
      written: ['newer:sku', 'newest:sku'],
    },
    {
      ends: 'denied',
      olderSent: false,
      says: 'was refused',
      status: 'accepted_change',
      written: ['older:sku', 'newest:sku'],
    },
    {
      ends: 'dead',
      olderSent: false,
      says: 'is never settled because its delivery is dead',
      status: 'accepted_change',
      written: ['older:sku', 'newest:sku'],
    },
    {
      ends: 'denied',
      olderSent: true,
      says: 'was refused, the older one having been in doubt itself',
      status: 'accepted_change',
      written: ['older:sku', 'newest:sku'],
    },
  ] as const) {
    suite.effect(`the older job waits for hours for a newer step in doubt and nobody for ever: the step ${says}`, () =>
      Effect.gen(function* inDoubtForHours() {
        const jobs = yield* jobsOfOneRecord({ newer: skuPlan, newest: skuPlan, older: skuPlan });
        const { delivered, setDelivery, waits } = jobs.fixture;
        jobs.answer('older:sku', olderSent ? 'doubt' : 'down');
        jobs.answer('newer:sku', 'doubt');
        expect(yield* jobs.deliver('older')).toBe('failed');
        // In their normal order the newer one waits, and the older one for nobody.
        expect(yield* jobs.waiting()).toEqual({ newerWaits: true, olderWaits: false });
        expect(yield* jobs.deliver('newer')).toBe('rests');
        yield* jobs.passable();
        expect(yield* jobs.deliver('newer')).toBe('failed');
        jobs.answer('older:sku', 'accepted');
        // The newer step has been in doubt for five hours. Its job still runs each time it is due.
        yield* delivered(jobs.idOf('newer'), 'pending', [
          [5, failed],
          [1, failed],
        ]);
        for (let round = 0; round < 4; round += 1) {
          expect(yield* jobs.waiting()).toEqual({ newerWaits: false, olderWaits: true });
          expect(yield* jobs.deliver('older')).toBe('rests');
          expect(yield* jobs.deliver('newer')).toBe('failed');
          // A third job of the record has not started, so it lets both go first.
          expect(yield* jobs.deliver('newest')).toBe('rests');
          expect(jobs.written).toEqual([]);
        }
        if (ends === 'dead') {
          yield* setDelivery(jobs.idOf('newer'), 'dead');
          expect(yield* jobs.waiting()).toEqual({ newerWaits: false, olderWaits: false });
          expect(yield* jobs.deliver('older')).toBe('done');
          // Its attempts took a day, so it holds the newest job no longer either.
          yield* jobs.fixture.ageAttempts(jobs.idOf('newer'), 20);
        } else {
          jobs.answer('newer:sku', ends);
          expect(yield* jobs.deliver('newer')).toBe('done');
          expect(yield* jobs.deliver('older')).toBe('done');
        }
        expect(yield* jobs.statuses('older')).toEqual({ sku: status });
        expect(yield* waits(jobs.idOf('newest'))).toBe(false);
        expect(yield* jobs.deliver('newest')).toBe('done');
        expect(jobs.written).toEqual(written);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );
  }

  for (const { correction, states } of [
    { correction: { dealerDiscountBps: 0 }, states: 'an explicit discount of 0' },
    { correction: {}, states: 'no discount' },
  ]) {
    const nonzero = { dealerDiscountBps: 1200 };
    const zero = [{ discount: 0, priceClass: null }];

    suite.effect(`(A) ends at 0 when an older discount is written first and a newer profile with ${states} after`, () =>
      Effect.gen(function* inOrder() {
        const jobs = yield* jobsOfOneCompany([
          ['older', nonzero],
          ['newer', correction],
        ]);
        expect(yield* jobs.deliver('newer')).toBe('rests');
        expect(yield* jobs.deliver('older')).toBe('done');
        expect(yield* jobs.stored()).toEqual([{ discount: 1200, priceClass: null }]);
        expect(yield* jobs.deliver('newer')).toBe('done');
        expect(yield* jobs.stored()).toEqual(zero);
        expect(yield* jobs.deliver('older')).toBe('done');
        expect(yield* jobs.stored()).toEqual(zero);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );

    for (const limit of ['six hours', 'a day'] as const) {
      suite.effect(`(A) keeps ${states} of a newer job that passed the older one after ${limit}`, () =>
        Effect.gen(function* passed() {
          const jobs = yield* jobsOfOneCompany([
            ['older', nonzero],
            ['newer', correction],
          ]);
          yield* jobs.delivered('older', pastItsHold[limit]);
          expect(yield* jobs.deliver('newer')).toBe('done');
          expect(yield* jobs.deliver('older')).toBe('done');
          expect(yield* jobs.stored()).toEqual(zero);
          expect(yield* jobs.statuses('older')).toMatchObject({ 'counterparty-profile': 'stale' });
          // The worker ended the older step itself and never sent it.
          expect(jobs.answered).toEqual(['newer:PROFILE_CREATED']);
        }).pipe(
          Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
          withStandInDatabaseClock,
          Effect.scoped,
        ),
      );
    }

    for (const { answer, ends, says } of [
      { answer: 'lost', ends: 'stale', says: 'before its profile arrived' },
      { answer: 'unanswered', ends: 'accepted_change', says: 'after its profile was written' },
    ] as const) {
      suite.effect(`(A) keeps ${states} when the older job was cut off ${says} and resumes behind the newer one`, () =>
        Effect.gen(function* resumed() {
          const jobs = yield* jobsOfOneCompany([
            ['older', nonzero],
            ['newer', correction],
          ]);
          jobs.answer('older', 'counterparty-profile', answer);
          expect(yield* jobs.deliver('older')).toBe('failed');
          yield* jobs.delivered('older', [[0, interrupted]]);
          yield* jobs.cutOff('older');
          expect(yield* jobs.deliver('newer')).toBe('done');
          expect(yield* jobs.stored()).toEqual(zero);
          jobs.answer('older', 'counterparty-profile');
          expect(yield* jobs.deliver('older')).toBe('done');
          expect(yield* jobs.deliver('older')).toBe('done');
          expect(yield* jobs.stored()).toEqual(zero);
          expect(yield* jobs.statuses('older')).toMatchObject({ 'counterparty-profile': ends });
        }).pipe(
          Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
          withStandInDatabaseClock,
          Effect.scoped,
        ),
      );
    }

    suite.effect(`(B) has Commerce refuse an older profile that is still sent after a newer one with ${states}`, () =>
      Effect.gen(function* refused() {
        // Only the older import states a price class. That step needs the profile, so the worker sends the older profile.
        const jobs = yield* jobsOfOneCompany([
          ['older', { ...nonzero, priceGroupCode: 'CLASS-OLD' }],
          ['newer', correction],
        ]);
        yield* jobs.delivered('older', pastItsHold['six hours']);
        expect(yield* jobs.deliver('newer')).toBe('done');
        expect(yield* jobs.deliver('older')).toBe('done');
        // Finished, with a result an operator reads on each step. Another delivery sends nothing.
        expect(yield* jobs.deliver('older')).toBe('done');
        expect(jobs.answered).toEqual(['newer:PROFILE_CREATED', 'older:SOURCE_STALE']);
        expect(yield* jobs.statuses('older')).toMatchObject({
          'counterparty-profile': 'stale',
          'price-group-assign': 'unsupported',
        });
        expect(yield* jobs.stored()).toEqual(zero);
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
    );

    for (const ends of ['dead', 'released'] as const) {
      for (const { afterwards, answer, says } of [
        // The correction itself was never written, so the older value is the only one Commerce ever got.
        { afterwards: 1200, answer: 'lost', says: 'writes the older discount' },
        { afterwards: 0, answer: 'unanswered', says: 'keeps the newer 0' },
      ] as const) {
        suite.effect(`(C) ${says} when a newer profile with ${states} is ${answer} and its delivery ends ${ends}`, () =>
          Effect.gen(function* inDoubt() {
            const jobs = yield* jobsOfOneCompany([
              ['older', nonzero],
              ['newer', correction],
            ]);
            jobs.answer('newer', 'counterparty-profile', answer);
            yield* jobs.delivered('older', pastItsHold['six hours']);
            expect(yield* jobs.deliver('newer')).toBe('failed');
            yield* jobs.delivered('newer', [
              [5, failed],
              [1, failed],
            ]);
            const before = answer === 'lost' ? [] : zero;
            for (let round = 0; round < 3; round += 1) {
              expect(yield* jobs.deliver('older')).toBe('rests');
              expect(yield* jobs.deliver('newer')).toBe('failed');
              expect(yield* jobs.stored()).toEqual(before);
            }
            yield* jobs.setDelivery('newer', ends);
            expect(yield* jobs.deliver('older')).toBe('done');
            expect(yield* jobs.stored()).toEqual([{ discount: afterwards, priceClass: null }]);
            expect(yield* jobs.statuses('older')).toMatchObject({
              'counterparty-profile': answer === 'lost' ? 'accepted_change' : 'stale',
            });
            if (ends === 'dead') {
              // A dead delivery can be driven again, and then the newer job has the last word. A released one cannot.
              jobs.answer('newer', 'counterparty-profile');
              yield* jobs.setDelivery('newer', 'pending');
              expect(yield* jobs.deliver('newer')).toBe('done');
              expect(yield* jobs.stored()).toEqual(zero);
            }
          }).pipe(
            Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
            withStandInDatabaseClock,
            Effect.scoped,
          ),
        );
      }
    }

    for (const order of [
      ['older', 'newer', 'oldest'],
      ['newer', 'oldest', 'older'],
      ['newer', 'older', 'oldest'],
    ] as const) {
      suite.effect(`(D) keeps ${states} of the newest of three jobs that run as ${order.join(', ')}`, () =>
        Effect.gen(function* third() {
          const jobs = yield* jobsOfOneCompany([
            ['oldest', { dealerDiscountBps: 700 }],
            ['older', nonzero],
            ['newer', correction],
          ]);
          yield* jobs.delivered('oldest', pastItsHold['six hours']);
          yield* jobs.delivered('older', pastItsHold['six hours']);
          for (const job of order) {
            expect(yield* jobs.deliver(job)).toBe('done');
          }
          expect(yield* jobs.stored()).toEqual(zero);
          expect(yield* jobs.statuses('oldest')).toMatchObject({ 'counterparty-profile': 'stale' });
        }).pipe(
          Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
          withStandInDatabaseClock,
          Effect.scoped,
        ),
      );
    }
  }

  suite.effect('keeps the price class of a newer job that passed the older one', () =>
    Effect.gen(function* newerClass() {
      const jobs = yield* jobsOfOneCompany([
        ['older', { priceGroupCode: 'CLASS-OLD' }],
        ['newer', { priceGroupCode: 'CLASS-NEW' }],
      ]);
      yield* jobs.delivered('older', pastItsHold['six hours']);
      expect(yield* jobs.deliver('newer')).toBe('done');
      expect(yield* jobs.deliver('older')).toBe('done');
      expect(yield* jobs.stored()).toEqual(classThen('CLASS-NEW'));
      expect(yield* jobs.statuses('older')).toMatchObject({ 'price-group-assign': 'stale' });
    }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
      Effect.scoped,
    ),
  );

  suite.effect(
    'writes an older price class over a newer one whose reply was lost once the newer delivery is dead',
    () =>
      Effect.gen(function* olderClassReturns() {
        const jobs = yield* jobsOfOneCompany([
          ['older', { priceGroupCode: 'CLASS-OLD' }],
          ['newer', { priceGroupCode: 'CLASS-NEW' }],
        ]);
        // The older profile is written, so unlike a whole older import its class does not stop at a refused profile.
        jobs.answer('older', 'price-group-assign', 'down');
        expect(yield* jobs.deliver('older')).toBe('failed');
        yield* jobs.delivered('older', pastItsHold['six hours']);
        jobs.answer('newer', 'price-group-assign', 'unanswered');
        expect(yield* jobs.deliver('newer')).toBe('failed');
        expect(yield* jobs.stored()).toEqual(classThen('CLASS-NEW'));
        yield* jobs.delivered('newer', [[1, failed]]);
        jobs.answer('older', 'price-group-assign');
        expect(yield* jobs.deliver('older')).toBe('rests');
        yield* jobs.setDelivery('newer', 'dead');
        expect(yield* jobs.deliver('older')).toBe('done');
        // A price class has no order of its own in Commerce, unlike the profile with the discount.
        expect(yield* jobs.stored()).toEqual(classThen('CLASS-OLD'));
        // Run again, the newer job finds its own step written and does not write it a second time.
        jobs.answer('newer', 'price-group-assign');
        yield* jobs.setDelivery('newer', 'pending');
        expect(yield* jobs.deliver('newer')).toBe('done');
        expect(yield* jobs.stored()).toEqual(classThen('CLASS-OLD'));
      }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
        Effect.scoped,
      ),
  );
});
