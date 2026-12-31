// The operator settlement against the migrated schema, as the native administrator: the rows of Core, the Outbox and the
// job are the real ones. What the owner answered is seeded in the form Core saves it; Pricing's own Action writes that
// form in `define-prices-bulk-runtime-postgres.test.ts`.
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Fiber, Option, Redacted, Schedule, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProvisionCancellationError } from '../../src/administration/cancel-never-invoked-provision.ts';
import { settleReleasedSymmyJob } from '../../src/administration/settle-released-job.ts';
import { symmyIntegrationRelations } from '../../src/db/schema.ts';
import {
  completedProductRef,
  completionAnswer,
  createdAnswer,
  createdBy,
  createdVariants,
  createdWith,
  creationRefused,
  readinessAnswer,
  readinessRefused,
  skuAnswer,
  stockAnswer,
  stockRefused,
} from '../support/catalog-inventory-answers.fixture.ts';

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type Database = Effect.Success<ReturnType<typeof openDatabase>>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const SINGLE = 'commerce.pricing.define-price';
const BULK = 'commerce.pricing.define-prices-bulk';
const WORKER = 'integration.symmy.execute-symmy-job';
const REQUEST = 'a'.repeat(64);
const ACCEPTED = 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED';
/** The authority of a delivery other than the one under test. */
const anotherRun = () => `job:${WORKER}:run:${crypto.randomUUID()}`;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

/** What Pricing answers for one Price of a call. */
const answered = {
  created: { outcome: 'COMPLETED', result: { change: 'CREATED', outcome: ACCEPTED } },
  held: { outcome: 'COMPLETED', result: { outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD' } },
  invalid: { outcome: 'COMPLETED', result: { outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID' } },
  refused: {
    outcome: 'REFUSED',
    refusal: { _tag: 'DefinePriceRejected', code: 'define_price_scope_mismatch', reason: 'Another company' },
  },
  reused: { outcome: 'COMPLETED', result: { change: 'REUSED', outcome: ACCEPTED } },
  rolledBack: { outcome: 'UNAVAILABLE' },
  unstated: { outcome: 'COMPLETED', result: { outcome: ACCEPTED } },
} as const;
type Answer = keyof typeof answered;

const EffectRowSchema = Schema.Struct({
  effectId: Schema.String.pipe(Schema.brand('SettledEffectId')),
  invocationId: Schema.OptionFromNullOr(Schema.String.pipe(Schema.brand('SettledInvocationId'))),
  itemKey: Schema.String.pipe(Schema.brand('SettledItemKey')),
  settledAt: Schema.Boolean,
  state: Schema.String,
  status: Schema.OptionFromNullOr(Schema.String),
  version: Schema.Int,
});
/** Each effect's end by its item: its outcome and the owner invocation it was read from. */
const endsOf = (rows: readonly (typeof EffectRowSchema.Type)[]) =>
  new Map<string, { readonly invocationId: string | null; readonly status: string | null }>(
    rows.map(({ invocationId, itemKey, status }) => [
      itemKey,
      { invocationId: Option.getOrNull(invocationId), status: Option.getOrNull(status) },
    ]),
  );
const uuidArray = (ids: readonly string[]) => `{${ids.join(',')}}`;
const planItem = (itemKey: string, effect: Schema.Json) => ({
  effects: [effect],
  itemKey,
  source: { entityKind: 'PRICE', issuerId: 'erp', sourceNamespace: 'prices', sourceRecordId: itemKey },
});
const operationOf = (entrypointKey: string) => ({
  entrypointKey,
  moduleId: entrypointKey.slice(0, entrypointKey.lastIndexOf('.')),
  schemaVersion: '2',
});

interface Invocation {
  readonly actionKey: string;
  readonly authContextRef?: string;
  readonly invocationId?: string;
  readonly key: string;
  readonly principalId?: string;
  readonly reply: Schema.Json | null;
  readonly requestHash?: string;
  readonly status?: 'received' | 'succeeded';
}

const makeWorld = Effect.fn('SettleReleasedJobPostgres.world')(function* makeWorld() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const tenantId = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  const submitterId = crypto.randomUUID();
  const executorId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  yield* Effect.addFinalizer(() =>
    admin
      .transaction((transaction) =>
        Effect.gen(function* cleanup() {
          // The released delivery and its evidence are append-only for every writer but the database's own superuser.
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          yield* transaction.execute(sql`delete from core.outbox_deliveries d using core.outbox_messages m
            where m.outbox_message_id=d.outbox_message_id and m.tenant_id=${tenantId}::uuid`);
          for (const table of ['job_effects', 'import_jobs', 'job_routes']) {
            yield* transaction.execute(
              sql`delete from symmy_integration.${sql.identifier(table)} where tenant_id=${tenantId}::uuid`,
            );
          }
          for (const table of [
            'audit_events',
            'outbox_delivery_resolutions',
            'outbox_messages',
            'domain_events',
            'source_execution_fences',
            'source_execution_gates',
            'action_invocations',
            'principals',
            'legal_entities',
            'tenants',
          ]) {
            yield* transaction.execute(
              sql`delete from core.${sql.identifier(table)} where tenant_id=${tenantId}::uuid`,
            );
          }
        }),
      )
      .pipe(Effect.orDie),
  );
  const slug = `settle-${tenantId}`;
  yield* admin.execute(sql`insert into core.tenants(tenant_id,name,slug,status,default_locale)
    values (${tenantId}::uuid,'Released job settlement',${slug},'active','en')`);
  yield* admin.execute(sql`insert into core.legal_entities
    (legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values (${companyId}::uuid,${tenantId}::uuid,'Released job company','CZ','SETTLE-1','active')`);
  yield* admin.execute(sql`insert into core.principals
    (principal_id,tenant_id,kind,status,display_name,system_workload_key) values
    (${submitterId}::uuid,${tenantId}::uuid,'integration','active','Symmy',null),
    (${executorId}::uuid,${tenantId}::uuid,'system','active','Symmy worker',${WORKER})`);
  yield* admin.execute(sql`insert into symmy_integration.job_routes
    (active,fixture_ids,legal_entity_id,mapping_version,principal_id,route_id,route_key,route_revision,tenant_id)
    values (true,array['settlement'],${companyId}::uuid,'v1',${submitterId}::uuid,${routeId}::uuid,
      'priceListsBatchUpsert','r1',${tenantId}::uuid)`);

  /** A job of Prices, or of what else is named here, whose delivery is dead; a step waits for each, nothing was sent. */
  const job = Effect.fn('SettleReleasedJobPostgres.job')(function* deadJob(
    prices: readonly string[],
    actionOf?: ReadonlyMap<string, string>,
  ) {
    const jobId = crypto.randomUUID();
    const admissionId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const plan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: prices.flatMap((price) => [
        planItem(price, { effectKey: 'price-define', operation: operationOf(actionOf?.get(price) ?? SINGLE) }),
        planItem(`after-${price}`, {
          dependsOn: [{ effectKey: 'price-define', itemKey: price }],
          effectKey: 'price-revise',
          operation: operationOf('commerce.pricing.revise-price'),
        }),
      ]),
    }).pipe(
      Effect.flatMap(Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)),
      Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))),
    );
    yield* admin.execute(sql`insert into core.action_invocations
      (action_invocation_id,tenant_id,legal_entity_id,principal_id,action_key,status,request_hash,idempotency_key,completed_at)
      values (${admissionId}::uuid,${tenantId}::uuid,${companyId}::uuid,${submitterId}::uuid,
        'integration.symmy.admit-symmy-job','succeeded',${'c'.repeat(64)},${jobId},clock_timestamp())`);
    // Its route published a gate, and only a fence opened under that gate lets an owner of the job commit.
    const fences = yield* admin.execute(
      sql`insert into core.source_execution_fences(tenant_id,admission_invocation_id,state,gate_id,gate_epoch)
        select g.tenant_id,${admissionId}::uuid,'open',g.gate_id,g.epoch from core.source_execution_gates g
        where g.tenant_id=${tenantId}::uuid and g.gate_id=${routeId}::uuid and g.active
        returning gate_id`,
      'objects',
    );
    expect(fences).toHaveLength(1);
    yield* admin.execute(sql`insert into symmy_integration.import_jobs
      (admission_invocation_id,execution_plan,fixture_id,idempotency_digest,intent_digest,job_id,legal_entity_id,
        mapping_version,phase,principal_id,route_id,route_key,route_revision,tenant_id)
      values (${admissionId}::uuid,
        symmy_integration.pin_symmy_fixture_plan(${plan}::jsonb,${tenantId}::uuid,${routeId}::uuid,'r1','v1'),
        'settlement',${jobId.replaceAll('-', '').padEnd(64, '0')},${'d'.repeat(64)},${jobId}::uuid,${companyId}::uuid,
        'v1','admitted',${submitterId}::uuid,${routeId}::uuid,'priceListsBatchUpsert','r1',${tenantId}::uuid)`);
    yield* admin.execute(sql`insert into symmy_integration.job_effects
      (effect,effect_id,effect_key,item_id,job_id,state,tenant_id)
      select pin,(pin#>>'{ref,effectId}')::uuid,pin->>'effectKey',(item->>'itemId')::uuid,j.job_id,'planned',j.tenant_id
      from symmy_integration.import_jobs j, jsonb_array_elements(j.execution_plan->'items') item,
        jsonb_array_elements(item->'effects') pin
      where j.tenant_id=${tenantId}::uuid and j.job_id=${jobId}::uuid`);
    yield* admin.execute(sql`insert into core.domain_events
      (domain_event_id,tenant_id,legal_entity_id,action_invocation_id,producer_module_key,event_type,
        subject_module_key,subject_resource_type,subject_resource_id,payload_json)
      values (${eventId}::uuid,${tenantId}::uuid,${companyId}::uuid,${admissionId}::uuid,'integration.symmy',
        'integration.symmy.job-admitted.v1','integration.symmy','integration.symmy.import-job',${jobId},'{}'::jsonb)`);
    yield* admin.execute(sql`insert into core.outbox_messages
      (outbox_message_id,tenant_id,domain_event_id,producer_module_key,topic,payload_json,matched_at)
      values (${messageId}::uuid,${tenantId}::uuid,${eventId}::uuid,'integration.symmy',
        'integration.symmy.job-admitted.v1',jsonb_build_object('jobId',${jobId}::text),clock_timestamp())`);
    yield* admin.execute(sql`insert into core.outbox_deliveries
      (outbox_delivery_id,outbox_message_id,worker_key,consumer_module_key,status,attempts_count)
      values (${deliveryId}::uuid,${messageId}::uuid,${WORKER},'integration.symmy','dead',5)`);
    const authContextRef = `job:${WORKER}:run:${deliveryId}`;

    const effects = admin
      .execute(
        sql`select e.effect_id::text as "effectId",e.owner_invocation_id::text as "invocationId",
          item->>'itemKey' as "itemKey",e.settled_at is not null as "settledAt",e.state,
          e.outcome->>'status' as status,e.version
        from symmy_integration.job_effects e
        join symmy_integration.import_jobs j on j.tenant_id=e.tenant_id and j.job_id=e.job_id
        join lateral jsonb_array_elements(j.execution_plan->'items') item on item->>'itemId'=e.item_id::text
        where e.tenant_id=${tenantId}::uuid and e.job_id=${jobId}::uuid order by item->>'itemKey'`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(EffectRowSchema))));
    const ids = new Map<string, string>((yield* effects).map(({ effectId, itemKey }) => [itemKey, effectId]));
    const idOf = (price: string) => {
      const effectId = ids.get(price);
      assert.isDefined(effectId);
      return effectId;
    };
    /** Pins what was sent on the Prices: in the call of `callKey`, or each alone. */
    const pin = Effect.fn('SettleReleasedJobPostgres.pin')(function* pin(sent: readonly string[], callKey?: string) {
      const call = callKey === undefined ? null : encodeJson({ effectIds: sent.map(idOf), idempotencyKey: callKey });
      yield* admin.execute(sql`update symmy_integration.job_effects set state='indeterminate',
        owner_call=${call}::jsonb,owner_auth_context_ref=${authContextRef},
        owner_executor_principal_id=${executorId}::uuid,owner_request_hash=${REQUEST},version=version+2
        where tenant_id=${tenantId}::uuid and effect_id = any(${uuidArray(sent.map(idOf))}::uuid[])`);
    });
    /** One owner invocation as Core records it. */
    const invoke = Effect.fn('SettleReleasedJobPostgres.invoke')(function* invoke(
      executor: Pick<Transaction, 'execute'>,
      { actionKey, key, reply, status = 'succeeded', ...other }: Invocation,
    ) {
      const invocationId = other.invocationId ?? crypto.randomUUID();
      const saved = reply === null ? null : encodeJson({ encoded: reply, kind: 'result' });
      yield* executor.execute(sql`insert into core.action_invocations
        (action_invocation_id,tenant_id,legal_entity_id,principal_id,action_key,status,request_hash,auth_context_ref,
          idempotency_key,completed_at,committed_reply_json)
        values (${invocationId}::uuid,${tenantId}::uuid,${companyId}::uuid,${other.principalId ?? executorId}::uuid,
          ${actionKey},${status},${other.requestHash ?? REQUEST},${other.authContextRef ?? authContextRef},${key},
          case when ${status}::text='received' then null else clock_timestamp() end,${saved}::jsonb)`);
      return invocationId;
    });
    /** The saved reply of a bulk call: one answer for each Price, in the order they were sent. */
    const reply = (answers: readonly (readonly [price: string, answer: Answer])[]): Schema.Json => ({
      items: answers.map(([price, answer]) => ({ itemKey: idOf(price), ...answered[answer] })),
    });
    /** What the operator command does: releases the dead delivery and settles the job in one transaction. */
    const settleOn = (session: Database) =>
      session.transaction((transaction) =>
        transaction
          .execute(
            sql`insert into core.outbox_delivery_resolutions
            (tenant_id,outbox_message_id,outbox_delivery_id,worker_key,action,dead_attempts_count,operator_name,reason)
            values (${tenantId}::uuid,${messageId}::uuid,${deliveryId}::uuid,${WORKER},'release',0,'operator','test')`,
          )
          .pipe(
            Effect.andThen(
              settleReleasedSymmyJob(transaction, {
                jobId,
                operatorName: 'operator',
                outboxMessageId: messageId,
                reason: 'The delivery of this test is dead',
                tenantId,
              }),
            ),
          ),
      );
    const FactsSchema = Schema.Struct({
      audits: Schema.Int,
      delivery: Schema.String,
      fence: Schema.String,
      invocations: Schema.String,
      resolutions: Schema.Int,
    });
    const facts = admin
      .execute(
        sql`select
          (select count(*)::int from core.audit_events where tenant_id=${tenantId}::uuid
            and event_type='integration.symmy.job.operator-settled' and target_resource_id=${jobId}) as audits,
          (select status from core.outbox_deliveries where outbox_delivery_id=${deliveryId}::uuid) as delivery,
          (select state from core.source_execution_fences where tenant_id=${tenantId}::uuid
            and admission_invocation_id=${admissionId}::uuid) as fence,
          (select md5(coalesce(string_agg(i::text,' ' order by i.action_invocation_id),''))
            from core.action_invocations i where i.tenant_id=${tenantId}::uuid) as invocations,
          (select count(*)::int from core.outbox_delivery_resolutions
            where outbox_delivery_id=${deliveryId}::uuid) as resolutions`,
        'objects',
      )
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([FactsSchema]))),
        Effect.map(([row]) => row),
      );
    return { admissionId, authContextRef, effects, facts, idOf, invoke, pin, reply, settle: settleOn(admin), settleOn };
  });
  /** Another session of the administrator: `admin` is one connection, so what must overlap needs one each. */
  const openSession = openDatabase(connections.admin.connectionString);
  return { admin, job, openSession, submitterId, tenantId };
});
type Job = Effect.Success<ReturnType<Effect.Success<ReturnType<typeof makeWorld>>['job']>>;

const provided = <Value, Failure, Requirements>(test: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.scoped(test).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

/** Leaves these effects as a worker that died holding them, with its claims run out. */
const runOut = (admin: Database, ids: readonly string[]) =>
  admin.execute(sql`update symmy_integration.job_effects set state='attempting',
    claim_token=gen_random_uuid(),lease_until=clock_timestamp()-interval '1 minute'
    where effect_id = any(${uuidArray(ids)}::uuid[])`);

/** Waits for a step of two overlapping sessions in real time; one that never comes fails by its name. */
const within = <Value, Failure, Requirements>(step: string, wait: Effect.Effect<Value, Failure, Requirements>) =>
  wait.pipe(
    Effect.timeoutOrElse({ duration: '1500 millis', orElse: () => Effect.die(`${step}: not within 1.5 seconds`) }),
    TestClock.withLive,
  );
/** Waits for what must happen while a session still runs. Its failure is this one's, and so is its early end. */
const during = <Value, Failure, Requirements, Ended, SessionFailure>(
  session: Fiber.Fiber<Ended, SessionFailure>,
  step: string,
  wait: Effect.Effect<Value, Failure, Requirements>,
) =>
  within(
    step,
    Effect.raceFirst(
      wait,
      Fiber.join(session).pipe(Effect.andThen(Effect.die(`${step}: the session ended before it`))),
    ),
  );

it.layer(NodeServices.layer)((suite) => {
  suite.effect('settles every Price by its own answer, whether it was sent alone, with others, or again', () =>
    provided(
      Effect.gen(function* mixedJob() {
        const { admin, job } = yield* makeWorld();
        const inCall = ['created', 'held', 'invalid', 'refused', 'reused', 'rolledBack', 'sentAgain'] as const;
        const prices = [...inCall, 'alone', 'aloneHeld', 'never'];
        const { authContextRef, effects, facts, idOf, invoke, pin, reply, settle } = yield* job(prices);
        const callKey = crypto.randomUUID();
        yield* pin(inCall, callKey);
        // The call committed and its reply was lost: no effect of it knows the invocation.
        const callId = yield* invoke(admin, {
          actionKey: BULK,
          key: callKey,
          reply: reply(inCall.map((price) => [price, price === 'sentAgain' ? 'rolledBack' : price])),
        });
        // Pricing rolled this one back, and the worker sent it again in a call of its own.
        const secondKey = crypto.randomUUID();
        yield* pin(['sentAgain'], secondKey);
        const secondId = yield* invoke(admin, {
          actionKey: BULK,
          key: secondKey,
          reply: reply([['sentAgain', 'created']]),
        });
        yield* pin(['alone', 'aloneHeld']);
        const aloneId = yield* invoke(admin, {
          actionKey: SINGLE,
          key: idOf('alone'),
          reply: answered.created.result,
        });
        const aloneHeldId = yield* invoke(admin, {
          actionKey: SINGLE,
          key: idOf('aloneHeld'),
          reply: answered.held.result,
        });
        // The worker died holding Prices of the call, each with its own answer in the lost reply, and its claims ran out.
        yield* admin.execute(sql`update symmy_integration.job_effects set state='attempting',
          claim_token=gen_random_uuid(),lease_until=clock_timestamp()-interval '1 minute'
          where effect_id = any(${uuidArray(['created', 'held', 'refused', 'rolledBack'].map(idOf))}::uuid[])`);
        const before = yield* facts;

        expect(yield* settle).toMatchObject({ denied: 7, reconciled: 7, uncommittedInvocations: 0, unsupported: 6 });
        const settled = yield* effects;
        expect(settled.every(({ settledAt, state }) => settledAt && state === 'settled')).toBe(true);
        const ends = endsOf(settled);
        expect(Object.fromEntries(prices.map((price) => [price, ends.get(price)]))).toEqual({
          alone: { invocationId: aloneId, status: 'accepted_change' },
          aloneHeld: { invocationId: aloneHeldId, status: 'unresolved' },
          created: { invocationId: callId, status: 'accepted_change' },
          held: { invocationId: callId, status: 'unresolved' },
          invalid: { invocationId: callId, status: 'invalid' },
          never: { invocationId: null, status: 'denied' },
          refused: { invocationId: null, status: 'denied' },
          reused: { invocationId: callId, status: 'accepted_no_change' },
          rolledBack: { invocationId: null, status: 'denied' },
          sentAgain: { invocationId: secondId, status: 'accepted_change' },
        });
        // A step behind an accepted Price was only withdrawn; one behind any other end had nothing to stand on.
        const accepted = new Set(['alone', 'created', 'reused', 'sentAgain']);
        expect(Object.fromEntries(prices.map((price) => [price, ends.get(`after-${price}`)?.status]))).toEqual(
          Object.fromEntries(prices.map((price) => [price, accepted.has(price) ? 'denied' : 'unsupported'])),
        );
        expect(authContextRef).toContain(WORKER);
        // Core's record of the calls stays as it was.
        expect(yield* facts).toEqual({
          audits: 1,
          delivery: 'released',
          fence: 'cancelled',
          invocations: before.invocations,
          resolutions: 1,
        });
      }),
    ),
  );

  suite.effect('refuses the whole job and changes nothing when one Price of a call cannot be told', () =>
    provided(
      Effect.gen(function* refusedJobs() {
        const { admin, job, submitterId } = yield* makeWorld();
        const pair = [
          ['first', 'created'],
          ['second', 'reused'],
        ] as const;
        const prices = ['first', 'second', 'never'];
        const committed = Effect.fnUntraced(function* committed(
          { invoke, pin, reply }: Job,
          other: Partial<Invocation> & { readonly answers?: Parameters<Job['reply']>[0] },
        ) {
          const key = crypto.randomUUID();
          yield* pin(['first', 'second'], key);
          const { answers = pair, ...invocation } = other;
          yield* invoke(admin, { actionKey: BULK, key, reply: reply(answers), ...invocation });
        });
        /** The worker's claim on the first Price, which ends the given time from now. */
        const claimed = Effect.fnUntraced(function* claimed({ idOf }: Job, lease: string) {
          yield* admin.execute(sql`update symmy_integration.job_effects set state='attempting',
            claim_token=gen_random_uuid(),lease_until=clock_timestamp()+${lease}::interval
            where effect_id=${idOf('first')}::uuid`);
        });
        /** A call Core committed more than a week ago, whose Prices the worker has taken out of it. */
        const earlierCall = Effect.fnUntraced(function* earlierCall({ invoke }: Job, saved: Schema.Json | null) {
          const invocationId = yield* invoke(admin, { actionKey: BULK, key: crypto.randomUUID(), reply: saved });
          yield* admin.execute(sql`update core.action_invocations set started_at=started_at-interval '8 days',
            completed_at=completed_at-interval '8 days' where action_invocation_id=${invocationId}::uuid`);
        });
        const cases: readonly {
          readonly arrange: (dead: Job) => ReturnType<typeof committed>;
          readonly name: string;
        }[] = [
          { arrange: (dead) => committed(dead, { requestHash: 'b'.repeat(64) }), name: 'another request' },
          { arrange: (dead) => committed(dead, { principalId: submitterId }), name: 'another principal' },
          { arrange: (dead) => committed(dead, { actionKey: SINGLE }), name: 'another Action' },
          { arrange: (dead) => committed(dead, { authContextRef: anotherRun() }), name: 'another authority' },
          {
            arrange: Effect.fnUntraced(function* sentAlone(dead) {
              yield* dead.pin(['first']);
              yield* dead.invoke(admin, {
                actionKey: SINGLE,
                authContextRef: anotherRun(),
                key: dead.idOf('first'),
                reply: answered.created.result,
              });
            }),
            name: 'a Price sent alone under another authority',
          },
          {
            arrange: (dead) =>
              committed(dead, {
                answers: [
                  ['first', 'rolledBack'],
                  ['second', 'rolledBack'],
                ],
                authContextRef: anotherRun(),
              }),
            name: 'a rollback under another authority',
          },
          {
            arrange: (dead) => committed(dead, { authContextRef: anotherRun(), reply: null, status: 'received' }),
            name: 'an open call under another authority',
          },
          {
            arrange: (dead) => committed(dead, {}).pipe(Effect.andThen(claimed(dead, '1 minute'))),
            name: 'a claim that still stands',
          },
          {
            arrange: (dead) =>
              dead.pin(['first', 'second'], crypto.randomUUID()).pipe(Effect.andThen(claimed(dead, '-1 minute'))),
            name: 'an expired claim whose call never arrived',
          },
          {
            arrange: (dead) =>
              committed(dead, { authContextRef: anotherRun() }).pipe(Effect.andThen(claimed(dead, '-1 minute'))),
            name: 'an expired claim whose call another authority made',
          },
          { arrange: (dead) => committed(dead, { answers: [['first', 'created']] }), name: 'an item without answer' },
          {
            arrange: (dead) =>
              committed(dead, {
                answers: [
                  ['first', 'created'],
                  ['second', 'unstated'],
                ],
              }),
            name: 'an answer that does not state its change',
          },
          {
            arrange: (dead) =>
              committed(dead, {
                answers: [
                  ['first', 'created'],
                  ['second', 'refused'],
                ],
                authContextRef: anotherRun(),
              }),
            name: 'a refusal under another authority',
          },
          { arrange: (dead) => committed(dead, { reply: null }), name: 'a committed call without its reply' },
          {
            // The worker found the reply gone and took the Prices out of the call; they were not sent again yet.
            arrange: (dead) =>
              dead.invoke(admin, { actionKey: BULK, key: crypto.randomUUID(), reply: null }).pipe(Effect.asVoid),
            name: 'a committed call the Prices have left',
          },
          ...(['held', 'invalid', 'refused'] as const).map((later) => ({
            arrange: Effect.fnUntraced(function* judgedAgain(dead: Job) {
              yield* earlierCall(dead, dead.reply(pair));
              yield* committed(dead, {
                answers: [
                  ['first', 'reused'],
                  ['second', later],
                ],
              });
            }),
            name: `an expired call that wrote a Price a second one answered as ${later}`,
          })),
          {
            // Core answers with a saved reply for some days only; the reply itself stays stored.
            arrange: (dead) => earlierCall(dead, dead.reply(pair)),
            name: 'an expired call that wrote Prices which left it',
          },
          {
            arrange: (dead) =>
              earlierCall(
                dead,
                dead.reply([
                  ['first', 'created'],
                  ['second', 'rolledBack'],
                ]),
              ).pipe(Effect.andThen(dead.pin(['first', 'second'], crypto.randomUUID()))),
            name: 'an expired call that wrote a Price now pinned to a call that never arrived',
          },
          {
            arrange: Effect.fnUntraced(function* sentAgain(dead) {
              yield* earlierCall(dead, dead.reply(pair));
              const key = crypto.randomUUID();
              yield* dead.pin(['first', 'second'], key);
              yield* dead.invoke(admin, { actionKey: BULK, key, reply: null, status: 'received' });
            }),
            name: 'an expired call that wrote Prices now pinned to an open one',
          },
          {
            arrange: (dead) =>
              earlierCall(dead, null).pipe(Effect.andThen(dead.pin(['first', 'second'], crypto.randomUUID()))),
            name: 'a call without its reply behind a second one that never arrived',
          },
          {
            arrange: Effect.fnUntraced(function* anotherRequest(dead) {
              yield* earlierCall(
                dead,
                dead.reply([
                  ['first', 'rolledBack'],
                  ['second', 'rolledBack'],
                ]),
              );
              yield* committed(dead, { requestHash: 'b'.repeat(64) });
            }),
            name: 'a second call of another request',
          },
        ];
        for (const { arrange, name } of cases) {
          const dead = yield* job(prices);
          yield* arrange(dead);
          const effects = yield* dead.effects;
          const facts = yield* dead.facts;
          const refusal = yield* Effect.flip(dead.settle);
          expect(refusal, name).toBeInstanceOf(SymmyProvisionCancellationError);
          expect(yield* dead.effects, name).toEqual(effects);
          expect(yield* dead.facts, name).toEqual(facts);
          expect(facts, name).toMatchObject({ audits: 0, delivery: 'dead', fence: 'open', resolutions: 0 });
        }
      }),
    ),
  );

  suite.effect('denies a Price an earlier call wrote nothing of, and keeps what a later one says it did', () =>
    provided(
      Effect.gen(function* earlierCallWroteNothing() {
        const { admin, job } = yield* makeWorld();
        const { effects, invoke, pin, reply, settle } = yield* job(['refused', 'rolledBack', 'reused']);
        // `reused` was written here; the call it was sent in again found it and says so.
        yield* invoke(admin, {
          actionKey: BULK,
          key: crypto.randomUUID(),
          reply: reply([
            ['refused', 'refused'],
            ['rolledBack', 'rolledBack'],
            ['reused', 'created'],
          ]),
        });
        const key = crypto.randomUUID();
        yield* pin(['reused'], key);
        const secondId = yield* invoke(admin, { actionKey: BULK, key, reply: reply([['reused', 'reused']]) });
        expect(yield* settle).toMatchObject({ denied: 3, reconciled: 1, unsupported: 2 });
        const ends = endsOf(yield* effects);
        expect(ends.get('reused')).toEqual({ invocationId: secondId, status: 'accepted_no_change' });
        expect(ends.get('refused')?.status).toBe('denied');
        expect(ends.get('rolledBack')?.status).toBe('denied');
      }),
    ),
  );

  // The worker died after Catalog or Inventory committed and before it stored an answer, and its claims ran out.
  const own = Symbol('the id of this item');
  const catalogCalls = [
    {
      action: 'commerce.catalog.create-product',
      answers: {
        createdEarlier: { answer: createdBy(crypto.randomUUID()), status: 'duplicate' },
        createdHere: { answer: own, status: 'accepted_change' },
        creationRefused: { answer: creationRefused, status: 'conflict' },
        creationRolledBack: { answer: { outcome: 'UNAVAILABLE' }, status: 'denied' },
      },
      bulk: 'commerce.catalog.create-products-bulk',
    },
    {
      action: 'commerce.catalog.govern-variant-axes',
      answers: {
        axesChanged: { answer: readinessAnswer('AXES', true), status: 'accepted_change' },
        axesRefused: { answer: readinessRefused, status: 'conflict' },
        axesSame: { answer: readinessAnswer('AXES', false), status: 'accepted_no_change' },
      },
      bulk: 'commerce.catalog.prepare-source-products-bulk',
    },
    {
      action: 'commerce.inventory.provision-source-stock-item',
      answers: {
        stockEstablished: { answer: stockAnswer(['position']), status: 'accepted_change' },
        stockFound: { answer: stockAnswer([]), status: 'accepted_no_change' },
        stockRefused: { answer: stockRefused, status: 'invalid' },
      },
      bulk: 'commerce.inventory.provision-source-stock-items-bulk',
    },
  ] as const;
  const accepted = new Set(['accepted_change', 'accepted_no_change', 'duplicate']);

  suite.effect('settles Products, readiness and stock of expired claims by what their owners say was done', () =>
    provided(
      Effect.gen(function* catalogJob() {
        const { admin, job } = yield* makeWorld();
        const actionOf = new Map(
          catalogCalls.flatMap(({ action, answers }) => Object.keys(answers).map((name) => [name, action] as const)),
        );
        const names = [...actionOf.keys()];
        const { effects, facts, idOf, invoke, pin, settle } = yield* job(names, actionOf);
        const expected = new Map<string, { readonly invocationId: string | null; readonly status: string }>();
        for (const { answers, bulk } of catalogCalls) {
          const key = crypto.randomUUID();
          const invocationId = crypto.randomUUID();
          const items = Object.entries(answers);
          yield* pin(
            items.map(([name]) => name),
            key,
          );
          yield* invoke(admin, {
            actionKey: bulk,
            invocationId,
            key,
            reply: {
              items: items.map(([name, { answer }]) => ({
                itemKey: idOf(name),
                ...(answer === own ? createdBy(bulkOwnerActionItemInvocationId(invocationId, idOf(name))) : answer),
              })),
            },
          });
          for (const [name, { status }] of items) {
            expected.set(name, { invocationId: accepted.has(status) ? invocationId : null, status });
          }
        }
        yield* runOut(admin, names.map(idOf));
        const before = yield* facts;
        // Each step behind an accepted effect is withdrawn, as is the creation Catalog rolled back.
        expect(yield* settle).toMatchObject({ denied: 7, reconciled: 6, refused: 3, unsupported: 4 });
        const settled = yield* effects;
        expect(settled.every(({ settledAt, state }) => settledAt && state === 'settled')).toBe(true);
        const ends = endsOf(settled);
        expect(new Map(names.map((name) => [name, ends.get(name)]))).toEqual(expected);
        for (const name of names) {
          const behind = accepted.has(expected.get(name)?.status ?? '') ? 'denied' : 'unsupported';
          expect(ends.get(`after-${name}`)?.status, name).toBe(behind);
        }
        const [duplicate] = yield* admin.execute<{ readonly original: string }>(
          sql`select outcome->>'originalStatus' as original from symmy_integration.job_effects
            where effect_id=${idOf('createdEarlier')}::uuid`,
          'objects',
        );
        expect(duplicate?.original).toBe('accepted_change');
        expect(yield* facts).toMatchObject({ audits: 1, fence: 'cancelled', invocations: before.invocations });
      }),
    ),
  );

  suite.effect('settles a completed Product only by an answer of the Product its pinned command names', () =>
    provided(
      Effect.gen(function* completedProducts() {
        const { admin, job, tenantId } = yield* makeWorld();
        const sentFor = { ...completedProductRef, tenantId };
        const other = { ...sentFor, resourceId: crypto.randomUUID() };
        const foreign = { ...sentFor, tenantId: crypto.randomUUID() };
        const commandOf = (product: typeof sentFor, target: typeof sentFor | null = product) => ({
          intent: { _tag: 'CatalogReadinessComplete', payload: { productRef: product } },
          ref: { originalTarget: target },
        });
        const operation = {
          entrypointKey: 'commerce.catalog.complete-source-products-bulk',
          moduleId: 'commerce.catalog',
          schemaVersion: '1',
        };
        const cases = [
          {
            answer: completionAnswer(true, sentFor),
            name: 'completed',
            sent: commandOf(sentFor),
            status: 'accepted_change',
          },
          {
            answer: completionAnswer(false, sentFor),
            name: 'active',
            sent: commandOf(sentFor),
            status: 'accepted_no_change',
          },
          { answer: readinessRefused, name: 'refused', sent: commandOf(sentFor), status: 'conflict' },
          { answer: completionAnswer(true, other), name: 'another Product', sent: commandOf(sentFor) },
          { answer: completionAnswer(true, foreign), name: 'the Product of another Tenant', sent: commandOf(sentFor) },
          { answer: completionAnswer(true, foreign), name: 'a command of another Tenant', sent: commandOf(foreign) },
          { answer: completionAnswer(true, sentFor), name: 'another target', sent: commandOf(sentFor, other) },
          { answer: completionAnswer(true, sentFor), name: 'no target', sent: commandOf(sentFor, null) },
          { answer: completionAnswer(true, sentFor), name: 'no command', sent: null },
          { answer: readinessRefused, name: 'a refusal without a command', sent: null },
        ];
        for (const { answer, name, sent, status } of cases) {
          // No plan may state a completion yet, so the stored effect is made one here.
          const dead = yield* job(['product'], new Map([['product', 'commerce.catalog.update-product']]));
          const effectId = dead.idOf('product');
          yield* admin.execute(sql`update symmy_integration.job_effects
            set effect=jsonb_set(effect,'{ref,operation}',${encodeJson(operation)}::jsonb),
              resolved_effect=${sent === null ? null : encodeJson(sent)}::jsonb
            where tenant_id=${tenantId}::uuid and effect_id=${effectId}::uuid`);
          const key = crypto.randomUUID();
          yield* dead.pin(['product'], key);
          const invocationId = yield* dead.invoke(admin, {
            actionKey: operation.entrypointKey,
            key,
            reply: { items: [{ itemKey: effectId, ...answer }] },
          });
          yield* runOut(admin, [effectId]);
          const effects = yield* dead.effects;
          const facts = yield* dead.facts;
          if (status === undefined) {
            expect(yield* Effect.flip(dead.settle), name).toBeInstanceOf(SymmyProvisionCancellationError);
            expect(yield* dead.effects, name).toEqual(effects);
            expect(yield* dead.facts, name).toEqual(facts);
          } else {
            yield* dead.settle;
            expect(endsOf(yield* dead.effects).get('product'), name).toEqual({
              invocationId: accepted.has(status) ? invocationId : null,
              status,
            });
          }
        }
      }),
    ),
  );

  suite.effect('leaves such a job alone when one answer does not prove what became of its effect', () =>
    provided(
      Effect.gen(function* unprovenAnswers() {
        const { admin, job } = yield* makeWorld();
        const [creation, axes, stock] = catalogCalls;
        const sku = { action: 'commerce.catalog.assign-sku', bulk: 'commerce.catalog.assign-skus-bulk' };
        const cases = [
          { answer: createdAnswer({ initialVariantRevision: 1 }), call: creation, name: 'no original creation' },
          {
            answer: createdAnswer({ businessOriginalCreateInvocationId: crypto.randomUUID() }),
            call: creation,
            name: 'no first revision',
          },
          {
            answer: createdWith(crypto.randomUUID(), createdVariants.twice),
            call: creation,
            name: 'the created Variant twice',
          },
          { answer: readinessAnswer('CONFIRM', true), call: axes, name: 'another step' },
          {
            answer: { outcome: 'UNAVAILABLE' },
            call: axes,
            name: 'a rolled back and a completed answer',
            second: readinessAnswer('AXES', true),
          },
          {
            answer: { outcome: 'UNAVAILABLE' },
            call: axes,
            name: 'two rolled back answers',
            second: { outcome: 'UNAVAILABLE' },
          },
          { answer: stockAnswer([], { binding: null }), call: stock, name: 'a part without its disposition' },
          { answer: skuAnswer({}), call: sku, name: 'a code without its change' },
          { answer: readinessAnswer('AXES', true), authority: anotherRun(), call: axes, name: 'another authority' },
          { answer: readinessRefused, authority: anotherRun(), call: axes, name: 'a refusal of another authority' },
        ];
        for (const { answer, authority, call, name, second } of cases) {
          const dead = yield* job(['unproven'], new Map([['unproven', call.action]]));
          const key = crypto.randomUUID();
          yield* dead.pin(['unproven'], key);
          const invocation = {
            actionKey: call.bulk,
            key,
            reply: {
              items: (second === undefined ? [answer] : [answer, second]).map((item) => ({
                itemKey: dead.idOf('unproven'),
                ...item,
              })),
            },
          };
          yield* dead.invoke(
            admin,
            authority === undefined ? invocation : { ...invocation, authContextRef: authority },
          );
          yield* runOut(admin, [dead.idOf('unproven')]);
          const effects = yield* dead.effects;
          const facts = yield* dead.facts;
          expect(yield* Effect.flip(dead.settle), name).toBeInstanceOf(SymmyProvisionCancellationError);
          expect(yield* dead.effects, name).toEqual(effects);
          expect(yield* dead.facts, name).toEqual(facts);
        }
      }),
    ),
  );

  suite.effect('keeps an open call behind the cancelled fence and denies its Prices', () =>
    provided(
      Effect.gen(function* openCall() {
        const { admin, job } = yield* makeWorld();
        const { effects, facts, invoke, pin, settle } = yield* job(['first', 'second']);
        const key = crypto.randomUUID();
        yield* pin(['first', 'second'], key);
        yield* invoke(admin, { actionKey: BULK, key, reply: null, status: 'received' });
        expect(yield* settle).toMatchObject({ denied: 2, reconciled: 0, uncommittedInvocations: 1, unsupported: 2 });
        expect((yield* effects).every(({ invocationId }) => Option.isNone(invocationId))).toBe(true);
        expect(yield* facts).toMatchObject({ audits: 1, fence: 'cancelled' });
      }),
    ),
  );

  suite.effect('waits for a call that is committing and settles its Prices by what it wrote', () =>
    provided(
      Effect.gen(function* committingCall() {
        const { job, openSession, tenantId } = yield* makeWorld();
        const ownerSession = yield* openSession;
        const settlementSession = yield* openSession;
        const monitor = yield* openSession;
        const { admissionId, effects, invoke, pin, reply, settleOn } = yield* job(['first', 'second']);
        const key = crypto.randomUUID();
        yield* pin(['first', 'second'], key);
        const holding = yield* Deferred.make<number>();
        const commit = yield* Deferred.make<true>();
        const owner = yield* ownerSession
          .transaction((transaction) =>
            Effect.gen(function* ownerCall() {
              yield* transaction.execute(sql`select set_config('ontos.tenant_id',${tenantId},true)`);
              const [held] = yield* transaction.execute<{ readonly open: boolean; readonly pid: number }>(
                sql`select trust.lock_source_execution_fence(${tenantId}::uuid,${admissionId}::uuid) as open,
                  pg_backend_pid() as pid`,
                'objects',
              );
              assert.isDefined(held);
              expect(held.open).toBe(true);
              yield* Deferred.succeed(holding, held.pid);
              yield* Deferred.await(commit);
              return yield* invoke(transaction, {
                actionKey: BULK,
                key,
                reply: reply([
                  ['first', 'created'],
                  ['second', 'held'],
                ]),
              });
            }),
          )
          .pipe(Effect.forkScoped);
        const ownerPid = yield* during(owner, 'the owner holds the fence', Deferred.await(holding));
        const settling = yield* settleOn(settlementSession).pipe(Effect.forkScoped);
        // Runs first when the test ends early: the owner lets go of the fence before the settlement is stopped.
        yield* Effect.addFinalizer(() => Fiber.interrupt(owner));
        yield* during(
          settling,
          'the settlement waits for the owner',
          monitor
            .execute<{ readonly waits: boolean }>(
              sql`select exists (select 1 from pg_stat_activity w where ${ownerPid}::int = any(pg_blocking_pids(w.pid))) as waits`,
              'objects',
            )
            .pipe(Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: ([row]) => row?.waits === true })),
        );
        yield* Deferred.succeed(commit, true);
        const callId = yield* within('the owner commits', Fiber.join(owner));
        expect(yield* within('the settlement ends', Fiber.join(settling))).toMatchObject({
          denied: 1,
          reconciled: 2,
          unsupported: 1,
        });
        const ends = endsOf(yield* effects);
        expect(ends.get('first')).toEqual({ invocationId: callId, status: 'accepted_change' });
        expect(ends.get('second')).toEqual({ invocationId: callId, status: 'unresolved' });
        expect(ends.get('after-first')?.status).toBe('denied');
        expect(ends.get('after-second')?.status).toBe('unsupported');
      }),
    ),
  );
});
