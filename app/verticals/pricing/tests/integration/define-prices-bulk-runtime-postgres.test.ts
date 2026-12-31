/* oxlint-disable effect-native/no-native-timers -- The test waits for real PostgreSQL backends and measures how long they hold a row; expires: 2027-03-31. */
// Several Prices in one call through Core's Action runtime against the migrated schema: the real Tenant row, module
// states, bulk import queue, invocation ledger and audit. Only the answers of Catalog and Market Catalog are given.
import { NodeCrypto } from '@effect/platform-node';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Array as EffectArray, Clock, Deferred, Effect, Fiber, Layer, Predicate, Ref, Result, Schedule } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { BULK_IMPORT_WAIT_MS } from '../../../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../../src/services/external-price-input-boundary.service.ts';
import { priceImportWorkload } from '../support/price-import-workload.fixture.ts';

/** The class of the advisory lock a test stops a call at. */
const GATE = 4243;
const BULK = 'commerce.pricing.define-prices-bulk';

const outcomes = ({ items }: { readonly items: readonly { readonly outcome: string }[] }) =>
  items.map(({ outcome }) => outcome);
const medianOf = (values: readonly number[]) =>
  values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? Number.POSITIVE_INFINITY;

const makeFixture = Effect.fnUntraced(function* makeFixture() {
  const workload = yield* priceImportWorkload();
  const { admin, tenantId } = workload;
  /** Runs `body` in PostgreSQL before each new Price of this Tenant; `new` is the row. */
  const beforePrice = (body: string) => {
    const name = `test_prices_${tenantId.replaceAll('-', '')}`;
    return Effect.acquireRelease(
      admin
        .execute(
          sql.raw(`create function pricing.${name}() returns trigger language plpgsql as $$
            begin
              if new.tenant_id = '${tenantId}'::uuid then ${body} end if;
              return new;
            end $$`),
          'objects',
        )
        .pipe(
          Effect.andThen(
            admin.execute(
              sql.raw(
                `create trigger ${name} before insert on pricing.prices for each row execute function pricing.${name}()`,
              ),
              'objects',
            ),
          ),
        ),
      () =>
        admin
          .execute(sql.raw(`drop trigger ${name} on pricing.prices`), 'objects')
          .pipe(Effect.andThen(admin.execute(sql.raw(`drop function pricing.${name}()`), 'objects')), Effect.orDie),
    );
  };
  const kept = admin
    .execute<{
      readonly audits: number;
      readonly invocations: number;
      readonly prices: number;
      readonly receipts: number;
    }>(
      sql`select
        (select count(*)::int from pricing.prices where tenant_id=${tenantId}::uuid) as prices,
        (select count(*)::int from pricing.price_fee_action_result_receipts where tenant_id=${tenantId}::uuid) as receipts,
        (select count(*)::int from core.action_invocations where tenant_id=${tenantId}::uuid
          and action_key=${BULK} and status='succeeded') as invocations,
        (select count(*)::int from core.audit_events where tenant_id=${tenantId}::uuid
          and event_type='action.executed') as audits`,
      'objects',
    )
    .pipe(Effect.flatMap(([row]) => Effect.fromNullishOr(row)));
  const until = (seen: SQL) =>
    admin
      .execute<{ readonly seen: boolean }>(sql`select ${seen} as seen`, 'objects')
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: ([row]) => row?.seen === true }),
        Effect.timeout('5 seconds'),
      );
  /** An interactive write of the company asks for the Tenant row, has it, and lets it go. Answers how long it waited. */
  const interactiveWrite = Effect.gen(function* interactiveWrite() {
    const askedAt = yield* Clock.currentTimeMillis;
    const hadAt = yield* admin.transaction((transaction) =>
      transaction
        .select({ tenantId: tenants.tenantId })
        .from(tenants)
        .where(eq(tenants.tenantId, tenantId))
        .for('no key update')
        .pipe(Effect.andThen(Clock.currentTimeMillis)),
    );
    return hadAt - askedAt;
  });
  /** Holds the Tenant row in another transaction until `release`. */
  const holdTenant = Effect.gen(function* holdTenant() {
    const held = yield* Deferred.make<true>();
    const release = yield* Deferred.make<true>();
    const holder = yield* admin
      .transaction((transaction) =>
        transaction
          .select({ tenantId: tenants.tenantId })
          .from(tenants)
          .where(eq(tenants.tenantId, tenantId))
          .for('no key update')
          .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(held);
    return { release: Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(holder)), Effect.asVoid) };
  });
  return { ...workload, beforePrice, holdTenant, interactiveWrite, kept, until };
});

it.layer(Layer.merge(NodeCrypto.layer, ExternalPriceInputBoundaryFactoryLive), { excludeTestServices: true })(
  (suite) => {
    suite.effect('Core saves one reply that states what became of every Price, and answers it again', () =>
      Effect.scoped(
        Effect.gen(function* savedReply() {
          const { admin, beforePrice, hostProcess, kept, newPrices, nextId, tenantId } = yield* makeFixture();
          const define = hostProcess();
          const [created, foreign, failing, known] = yield* newPrices(4);
          assert.isDefined(created);
          assert.isDefined(foreign);
          assert.isDefined(failing);
          assert.isDefined(known);
          yield* define([known], { idempotencyKey: yield* nextId });
          // A Price of another company.
          const refused = {
            ...foreign,
            payload: {
              ...foreign.payload,
              identityKey: {
                ...foreign.payload.identityKey,
                commercialScope: {
                  ...foreign.payload.identityKey.commercialScope,
                  sellingLegalEntityId: yield* nextId,
                },
              },
            },
          };
          const again = { ...known, itemKey: yield* nextId };
          const request = [created, refused, failing, again];
          const key = yield* nextId;
          const before = yield* kept;
          // A sequence counts the accepted Price's write attempts on pricing.prices; per-Price savepoints write it once.
          const attempts = `pricing.test_price_attempts_${(yield* nextId).replaceAll('-', '')}`;
          yield* Effect.acquireRelease(admin.execute(sql.raw(`create sequence ${attempts}`), 'objects'), () =>
            admin.execute(sql.raw(`drop sequence ${attempts}`), 'objects').pipe(Effect.orDie),
          );
          // The insert trigger runs as the Pricing routine's writer, not the admin that owns this test sequence.
          yield* admin.execute(
            sql.raw(`grant usage on sequence ${attempts} to pricing_management_routine_writer`),
            'objects',
          );
          const reply = yield* Effect.scoped(
            beforePrice(`if new.price_id = '${created.payload.priceRef.resourceId}'::uuid then
              perform nextval('${attempts}');
            elsif new.price_id = '${failing.payload.priceRef.resourceId}'::uuid then
              raise exception 'the storage of a test is gone' using errcode = '58030';
            end if;`).pipe(Effect.andThen(define(request, { idempotencyKey: key }))),
          );
          expect(outcomes(reply)).toEqual(['COMPLETED', 'REFUSED', 'UNAVAILABLE', 'COMPLETED']);
          const after = yield* kept;
          expect(after).toEqual({
            audits: before.audits + 1,
            invocations: before.invocations + 1,
            prices: before.prices + 1,
            receipts: before.receipts + 2,
          });
          const [attempted] = yield* admin.execute<{ readonly count: number }>(
            sql.raw(`select case when is_called then last_value::int else 0 end as count from ${attempts}`),
            'objects',
          );
          expect(attempted?.count).toBe(1);
          const announcements = admin.execute<{
            readonly correctTopic: boolean;
            readonly domainEvents: number;
            readonly outboxMessages: number;
            readonly productId: string;
          }>(
            sql`select event.subject_resource_id as "productId", count(distinct event.domain_event_id)::int as "domainEvents",
              bool_and(message.topic = event.event_type) as "correctTopic",
              count(message.outbox_message_id)::int as "outboxMessages"
              from core.action_invocations as invocation
              join core.domain_events as event
                on event.tenant_id = invocation.tenant_id
               and event.action_invocation_id = invocation.action_invocation_id
              left join core.outbox_messages as message
                on message.tenant_id = event.tenant_id and message.domain_event_id = event.domain_event_id
              where invocation.tenant_id = ${tenantId}::uuid and invocation.idempotency_key = ${key}
                and invocation.action_key = ${BULK}
                and event.event_type = 'commerce.pricing.base-prices-changed.v1'
              group by event.subject_resource_id
              order by event.subject_resource_id`,
            'objects',
          );
          // The committed Price is announced once, and the refused and unavailable Prices are never announced.
          const expectedAnnouncements = [
            {
              correctTopic: true,
              domainEvents: 1,
              outboxMessages: 1,
              productId: created.payload.identityKey.catalogSelection.productRef.resourceId,
            },
          ];
          expect(yield* announcements).toEqual(expectedAnnouncements);

          // What the settlement of a released job reads of the reply, by the same paths.
          const rows = yield* admin.execute<{
            readonly change: string | null;
            readonly invocationId: string;
            readonly itemKey: string;
            readonly kind: string;
            readonly outcome: string;
            readonly result: string | null;
          }>(
            sql`select i.action_invocation_id::text as "invocationId",i.committed_reply_json->>'kind' as kind,
              item->>'itemKey' as "itemKey",item->>'outcome' as outcome,item#>>'{result,outcome}' as result,
              item#>>'{result,change}' as change
              from core.action_invocations i,
                jsonb_array_elements(i.committed_reply_json#>'{encoded,items}') with ordinality as answers(item, place)
              where i.tenant_id=${tenantId}::uuid and i.idempotency_key=${key} and i.action_key=${BULK} order by place`,
            'objects',
          );
          const accepted = 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED';
          expect(
            rows.map(({ change, itemKey, kind, outcome, result }) => [itemKey, kind, outcome, result, change]),
          ).toEqual([
            [created.itemKey, 'result', 'COMPLETED', accepted, 'CREATED'],
            [refused.itemKey, 'result', 'REFUSED', null, null],
            [failing.itemKey, 'result', 'UNAVAILABLE', null, null],
            [again.itemKey, 'result', 'COMPLETED', accepted, 'REUSED'],
          ]);
          // The rows of one Price carry the id its call and item make.
          const [row] = rows;
          assert.isDefined(row);
          const [owned] = yield* admin.execute<{ readonly invocationId: string }>(
            sql`select created_by_action_invocation_id::text as "invocationId" from pricing.prices
              where tenant_id=${tenantId}::uuid and price_id=${created.payload.priceRef.resourceId}::uuid`,
            'objects',
          );
          expect(owned?.invocationId).toBe(bulkOwnerActionItemInvocationId(row.invocationId, created.itemKey));

          // The caller lost the reply: the same request gives it again and writes nothing.
          const saved = { idempotencyKey: key, savedReply: 'answer' as const };
          expect(yield* define(request, saved)).toEqual(reply);
          const conflict = yield* Effect.flip(define(EffectArray.reverse(request), saved));
          expect(Predicate.isTagged(conflict, 'ActionRequestHashConflict')).toBe(true);
          expect((yield* kept).prices).toBe(after.prices);
          expect(yield* announcements).toEqual(expectedAnnouncements);
          // Only the Price that was rolled back is written by a call of its own.
          expect(outcomes(yield* define([failing], { idempotencyKey: yield* nextId }))).toEqual(['COMPLETED']);
          expect((yield* kept).prices).toBe(after.prices + 1);
        }),
      ),
    );

    for (const count of [1, 4, 8, 16]) {
      suite.effect(
        `a call of ${count} holds the company until its Prices are committed, then lets a waiting write in`,
        () =>
          Effect.scoped(
            Effect.gen(function* holdsTheCompany() {
              const {
                admin,
                beforePrice,
                holdsMs,
                hostProcess,
                interactiveWrite,
                kept,
                newPrices,
                nextId,
                tenantId,
                until,
              } = yield* makeFixture();
              const define = hostProcess();
              const completed = EffectArray.replicate('COMPLETED', count);
              // The first call of a connection also pays for its plans.
              yield* define(yield* newPrices(1), { idempotencyKey: yield* nextId });

              // Alone and never stopped: the whole hold, from asking for the free row to the commit.
              holdsMs.length = 0;
              yield* Effect.forEach(
                [1, 2, 3],
                Effect.fnUntraced(function* alone() {
                  const reply = yield* define(yield* newPrices(count), { idempotencyKey: yield* nextId });
                  expect(outcomes(reply)).toEqual(completed);
                }),
                { concurrency: 1 },
              );
              const holds = [...holdsMs];
              expect(holds).toHaveLength(3);

              // The next call stops at its first Price, so it certainly has the company when the other write asks for it.
              yield* beforePrice(`perform pg_advisory_xact_lock_shared(${GATE}, hashtext('${tenantId}'));`);
              const atGate = sql`l.locktype='advisory' and not l.granted and l.classid=${GATE}::int::oid
              and l.objid::bigint=(hashtext(${tenantId})::bigint & 4294967295)`;
              const closed = yield* Deferred.make<true>();
              const open = yield* Deferred.make<true>();
              const holder = yield* admin
                .transaction((transaction) =>
                  transaction
                    .execute(sql`select pg_advisory_xact_lock(${GATE}::int,hashtext(${tenantId}))`, 'objects')
                    .pipe(Effect.andThen(Deferred.succeed(closed, true)), Effect.andThen(Deferred.await(open))),
                )
                .pipe(Effect.forkScoped);
              yield* Deferred.await(closed);
              const before = yield* kept;
              const call = yield* define(yield* newPrices(count), { idempotencyKey: yield* nextId }).pipe(
                Effect.forkScoped,
              );
              yield* until(sql`exists (select 1 from pg_locks l where ${atGate})`);
              const waiting = yield* interactiveWrite.pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkScoped);
              yield* until(sql`exists (select 1 from pg_stat_activity w
              join pg_locks l on l.pid = any(pg_blocking_pids(w.pid)) where ${atGate})`);
              expect((yield* kept).prices).toBe(before.prices);
              const openedAt = yield* Clock.currentTimeMillis;
              yield* Deferred.succeed(open, true);
              const waitedAfterGateMs = (yield* Fiber.join(waiting)) - openedAt;
              expect(outcomes(yield* Fiber.join(call))).toEqual(completed);
              yield* Fiber.join(holder);
              expect((yield* kept).prices).toBe(before.prices + count);

              yield* Effect.logInfo('PRICING_BULK_TENANT_HOLD', { holdsMs: holds, prices: count, waitedAfterGateMs });
              expect(Math.max(...holds)).toBeLessThan(BULK_IMPORT_WAIT_MS);
              // The worker sends at most eight; an order of the shop waits for one such call.
              if (count <= 8) {
                expect(medianOf(holds)).toBeLessThan(500);
                expect(Math.max(...holds)).toBeLessThan(1000);
              }
            }),
          ),
      );
    }

    suite.effect('four queued calls of eight all commit, and an order waits for one of them at a time', () =>
      Effect.scoped(
        Effect.gen(function* fourCalls() {
          const { holdsMs, hostProcess, interactiveWrite, kept, newPrices, nextId } = yield* makeFixture();
          yield* hostProcess()(yield* newPrices(1), { idempotencyKey: yield* nextId });
          holdsMs.length = 0;
          const before = yield* kept;
          const requests = yield* Effect.replicateEffect(Effect.all([newPrices(8), nextId]), 4);
          const running = yield* Ref.make(true);
          const orders = yield* Effect.gen(function* keepOrdering() {
            const waits: number[] = [];
            while (yield* Ref.get(running)) {
              waits.push(yield* interactiveWrite);
              yield* Effect.sleep('10 millis');
            }
            return waits;
          }).pipe(Effect.forkScoped);
          // Four host processes, so the calls queue at the database and not in one memory.
          const calls = yield* Effect.forEach(
            requests,
            ([items, idempotencyKey]) =>
              Effect.gen(function* oneCall() {
                const askedAt = yield* Clock.currentTimeMillis;
                const reply = yield* Effect.result(hostProcess()(items, { idempotencyKey }));
                return { reply, tookMs: (yield* Clock.currentTimeMillis) - askedAt };
              }),
            { concurrency: 'unbounded' },
          );
          yield* Ref.set(running, false);
          const waits = yield* Fiber.join(orders);
          const refused = calls.filter(({ reply }) => Result.isFailure(reply)).length;
          yield* Effect.logInfo('PRICING_BULK_FOUR_CALLS', {
            callsMs: calls.map(({ tookMs }) => tookMs),
            holdsMs,
            longestOrderWaitMs: Math.max(...waits),
            orders: waits.length,
            refused,
          });
          expect(refused).toBe(0);
          for (const { reply } of calls) {
            expect(Result.isSuccess(reply) ? outcomes(reply.success) : []).toEqual(
              EffectArray.replicate('COMPLETED', 8),
            );
          }
          expect(holdsMs).toHaveLength(4);
          expect((yield* kept).prices).toBe(before.prices + 32);
          expect(waits.length).toBeGreaterThan(0);
          expect(Math.max(...waits)).toBeLessThan(1000);
        }),
      ),
    );

    suite.effect(
      'a call that never gets the company ends as a refusal that may be sent again, and is then written once',
      () =>
        Effect.scoped(
          Effect.gen(function* starvedCall() {
            const { holdTenant, hostProcess, kept, newPrices, nextId } = yield* makeFixture();
            const define = hostProcess();
            const items = yield* newPrices(8);
            const idempotencyKey = yield* nextId;
            const before = yield* kept;
            const { release } = yield* holdTenant;
            const askedAt = yield* Clock.currentTimeMillis;
            const starved = yield* Effect.flip(define(items, { idempotencyKey }));
            const tookMs = (yield* Clock.currentTimeMillis) - askedAt;
            expect(Predicate.isTagged(starved, 'ModuleStateCheckUnavailableError')).toBe(true);
            expect(tookMs).toBeLessThan(BULK_IMPORT_WAIT_MS + 5000);
            yield* Effect.logInfo('PRICING_BULK_STARVED_CALL', { tookMs });
            yield* release;
            expect((yield* kept).prices).toBe(before.prices);
            const reply = yield* define(items, { idempotencyKey });
            expect(outcomes(reply)).toEqual(EffectArray.replicate('COMPLETED', 8));
            expect((yield* kept).prices).toBe(before.prices + 8);
          }),
        ),
      60_000,
    );
  },
);
