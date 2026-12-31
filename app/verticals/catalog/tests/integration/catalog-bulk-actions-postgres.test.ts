/* oxlint-disable effect-native/no-native-timers -- The test waits for real PostgreSQL backends and measures how long they hold a row; expires: 2027-03-31. */
import { BULK_IMPORT_WAIT_MS } from '../../../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Array as EffectArray, Clock, Deferred, Effect, Fiber, Layer, Predicate, Schedule } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { assignSkuAction } from '../../src/actions/assign-sku.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createProductsBulkAction } from '../../src/actions/create-products-bulk.action.ts';
import { catalogBulkCommands, skuOf } from '../support/catalog-bulk-commands.ts';
import type { BulkTarget } from '../support/catalog-bulk-commands.ts';
import { importWorkload } from '../support/import-workload.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/** The class of the advisory lock a test holds an item at. */
const GATE = 4242;

const outcomes = ({ items }: { readonly items: readonly { readonly outcome: string }[] }) =>
  items.map(({ outcome }) => outcome);

type Command = (typeof catalogBulkCommands)[number];
type Kept = Readonly<Record<string, { readonly digest: string; readonly rows: number }>>;
/** The rows each table gained. */
const gained = (before: Kept, after: Kept) =>
  Object.fromEntries(Object.entries(after).map(([table, { rows }]) => [table, rows - (before[table]?.rows ?? 0)]));
/** What the owner and its events hold, without Core's own record of a call that failed. */
const withoutCalls = (kept: Kept) =>
  Object.fromEntries(
    Object.entries(kept).filter(([table]) => table !== 'core.action_invocations' && table !== 'core.audit_events'),
  );

const bulkFixture = Effect.fnUntraced(function* bulkFixture() {
  const workload = yield* importWorkload();
  const { admin, run, tenantId } = workload;
  const source = {
    issuerId: 'erp-issuer',
    mappingRevision: 'mapping-v1',
    recordNamespace: 'erp-namespace',
    routeScope: randomUUID(),
  };
  /** Creates one Product for each label. */
  const targetsFor = Effect.fnUntraced(function* targetsFor(labels: readonly string[]) {
    const created = yield* Effect.forEach(
      labels,
      (label) =>
        run(createProductAction, {
          name: `Target ${label}`,
          sourceCorrelation: {
            ...source,
            initialVariantRecordId: `target-variant:${label}`,
            recordId: `target:${label}`,
          },
        }),
      { concurrency: 1 },
    );
    return EffectArray.zip(labels, created).map(([label, { product, variantId }]): BulkTarget => ({
      productRef: product.productRef,
      source: { ...source, recordId: `target-variant:${label}` },
      variantId,
    }));
  });

  const ownerTables = yield* admin.execute<{ name: string }>(
    sql`select c.table_name as name from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'catalog' and c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
      order by c.table_name`,
    'objects',
  );
  /** Every row of the Tenant: the content of all Catalog tables, and how much Core recorded and published. */
  const kept = admin
    .execute<{ digest: string; name: string; rows: number }>(
      sql.join(
        [
          ...ownerTables.map(
            ({ name }) => sql`select 'catalog.' || ${name}::text as name, count(*)::int as rows,
              coalesce(md5(string_agg(held::text, ' ' order by held::text)), '') as digest
              from ${sql.identifier('catalog')}.${sql.identifier(name)} held where held.tenant_id = ${tenantId}::uuid`,
          ),
          ...['action_invocations', 'data_access_events', 'domain_events', 'outbox_messages'].map(
            (name) => sql`select 'core.' || ${name}::text as name, count(*)::int as rows, '' as digest
              from ${sql.identifier('core')}.${sql.identifier(name)} held where held.tenant_id = ${tenantId}::uuid`,
          ),
          sql`select 'core.audit_events' as name, count(*)::int as rows, '' as digest from core.audit_events held
            where held.tenant_id = ${tenantId}::uuid and held.event_type = 'action.executed'`,
        ],
        sql` union all `,
      ),
      'objects',
    )
    .pipe(
      Effect.map((rows): Kept =>
        Object.fromEntries(rows.map(({ digest, name, rows: count }) => [name, { digest, rows: count }])),
      ),
    );

  /** Runs `body` in PostgreSQL before each row of this Tenant that a command writes last; `new` is the row. */
  const beforeLastWrite = ({ lastWrite }: Command, body: string) => {
    const name = `test_bulk_${tenantId.replaceAll('-', '')}`;
    const table = `catalog.${lastWrite.table}`;
    return Effect.acquireRelease(
      admin
        .execute(
          sql.raw(`create function catalog.${name}() returns trigger language plpgsql as $$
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
                `create trigger ${name} before insert on ${table} for each row execute function catalog.${name}()`,
              ),
              'objects',
            ),
          ),
        ),
      () =>
        admin
          .execute(sql.raw(`drop trigger ${name} on ${table}`), 'objects')
          .pipe(Effect.andThen(admin.execute(sql.raw(`drop function catalog.${name}()`), 'objects')), Effect.orDie),
    );
  };
  return { ...workload, beforeLastWrite, kept, targetsFor };
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  for (const command of catalogBulkCommands) {
    const { actionKey, lastWrite, payload, perItem, refused, send } = command;

    suite.effect(`${actionKey} answers a repeated request once and keeps every item apart`, () =>
      Effect.scoped(
        Effect.gen(function* keepsApart() {
          const { beforeLastWrite, kept, run, targetsFor } = yield* bulkFixture();
          const labels = ['HELD', 'FIRST', 'A', 'REFUSED', 'B', 'UP-1', 'DOWN-1', 'UP-2', 'DOWN-2', 'OTHER'] as const;
          const targets = yield* targetsFor(labels);
          const targetOf = (label: (typeof labels)[number]) =>
            Effect.fromNullishOr(targets[labels.indexOf(label)]).pipe(Effect.orDie);
          const held = yield* targetOf('HELD');
          yield* run(assignSkuAction, skuOf(held, held.variantId));
          const item = (label: (typeof labels)[number]) =>
            targetOf(label).pipe(
              Effect.map((target) => ({ itemKey: `effect:${label}`, payload: payload(target, label) })),
            );
          // The first item of a Tenant may also write rows the Tenant has once.
          yield* send(run, [yield* item('FIRST')], randomUUID());

          const refusedItem = {
            itemKey: 'effect:REFUSED',
            payload: refused(yield* targetOf('REFUSED'), 'REFUSED', held),
          };
          const request = [yield* item('A'), refusedItem, yield* item('B')];
          const key = randomUUID();
          const beforeCall = yield* kept;
          const reply = yield* send(run, request, key);
          expect(outcomes(reply)).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
          const afterCall = yield* kept;
          const twoItems = gained(beforeCall, afterCall);
          expect(twoItems).toMatchObject({
            ...Object.fromEntries(Object.entries(perItem).map(([table, rows]) => [table, rows * 2])),
            'core.action_invocations': 1,
            'core.audit_events': 1,
          });

          // The caller lost the reply: the same request gives it again and changes no row, event or message.
          expect(yield* send(run, request, key)).toEqual(reply);
          expect(yield* kept).toEqual(afterCall);
          // The key stands for exactly that request: the items in another order, or another item, are a conflict.
          for (const other of [EffectArray.reverse(request), [yield* item('A'), yield* item('OTHER')]]) {
            const conflict = yield* Effect.flip(send(run, other, key));
            expect(Predicate.isTagged(conflict, 'ActionRequestHashConflict')).toBe(true);
            expect(yield* kept).toEqual(afterCall);
          }

          // PostgreSQL fails an item at its last owner row, after its other writes.
          const partRequest = [yield* item('UP-1'), yield* item('DOWN-1'), yield* item('UP-2')];
          const partKey = randomUUID();
          const downRequest = [yield* item('DOWN-1'), yield* item('DOWN-2')];
          const downKey = randomUUID();
          const { afterPart, part } = yield* Effect.scoped(
            Effect.gen(function* outage() {
              yield* beforeLastWrite(
                command,
                `if new.${lastWrite.column} like '%DOWN-%' then
                  raise exception 'the storage of a test is gone' using errcode = '58030';
                end if;`,
              );
              const answered = yield* send(run, partRequest, partKey);
              expect(outcomes(answered)).toEqual(['COMPLETED', 'UNAVAILABLE', 'COMPLETED']);
              const stored = yield* kept;
              // The neighbours wrote what two items write, and the failed one left nothing.
              expect(gained(afterCall, stored)).toEqual(twoItems);
              // A call that settles no item fails and commits nothing of the owner's.
              const failure = yield* Effect.flip(send(run, downRequest, downKey));
              expect(Predicate.isTagged(failure, 'CatalogPersistenceUnavailable')).toBe(true);
              expect(withoutCalls(yield* kept)).toEqual(withoutCalls(stored));
              return { afterPart: stored, part: answered };
            }),
          );

          // The saved answer stays as it was; the items it left are settled by the failed call's own retry.
          const beforeReplay = yield* kept;
          expect(yield* send(run, partRequest, partKey)).toEqual(part);
          expect(yield* kept).toEqual(beforeReplay);
          expect(outcomes(yield* send(run, downRequest, downKey))).toEqual(['COMPLETED', 'COMPLETED']);
          const { 'core.action_invocations': _calls, 'core.audit_events': _audits, ...ownerRows } = twoItems;
          expect(gained(afterPart, yield* kept)).toMatchObject(ownerRows);
        }),
      ),
    );

    for (const count of [1, 4, 16]) {
      suite.effect(`${actionKey} holds the Tenant until ${count} items are written, then lets a waiting write in`, () =>
        Effect.scoped(
          Effect.gen(function* holdsTheTenant() {
            const { admin, beforeLastWrite, kept, run, targetsFor, tenantHoldsMs, tenantId } = yield* bulkFixture();
            const itemsFor = Effect.fnUntraced(function* itemsFor(name: string) {
              const labels = EffectArray.makeBy(count, (index) => `${name}-${index}`);
              const targets = yield* targetsFor(labels);
              return EffectArray.zip(labels, targets).map(([label, target]) => ({
                itemKey: `effect:${label}`,
                payload: payload(target, label),
              }));
            });
            const completed = EffectArray.replicate('COMPLETED', count);

            // Alone, without a gate or anybody waiting: the whole hold, with the first item and the commit.
            const alone = yield* itemsFor('ALONE');
            tenantHoldsMs.length = 0;
            expect(outcomes(yield* send(run, alone, randomUUID()))).toEqual(completed);
            const holds = [...tenantHoldsMs];
            expect(holds).toHaveLength(1);

            const contended = yield* itemsFor('CONTENDED');
            const gate = sql.raw(`${GATE}, hashtext('${tenantId}')`);
            yield* beforeLastWrite(command, `perform pg_advisory_xact_lock_shared(${GATE}, hashtext('${tenantId}'));`);
            const atGate = sql`l.locktype = 'advisory' and not l.granted and l.classid = ${GATE}::int::oid
              and l.objid::bigint = (hashtext(${tenantId})::bigint & 4294967295)`;
            const until = (seen: ReturnType<typeof sql>) =>
              admin
                .execute<{ seen: boolean }>(sql`select ${seen} as seen`, 'objects')
                .pipe(
                  Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: ([row]) => row?.seen === true }),
                  Effect.timeout('5 seconds'),
                );
            const before = yield* kept;
            const closed = yield* Deferred.make<true>();
            const open = yield* Deferred.make<true>();
            const holder = yield* admin
              .transaction((transaction) =>
                transaction
                  .execute(sql`select pg_advisory_xact_lock(${gate})`, 'objects')
                  .pipe(Effect.andThen(Deferred.succeed(closed, true)), Effect.andThen(Deferred.await(open))),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(closed);
            // The first item stops at the gate, so the call certainly holds the Tenant when the other write asks for it.
            const call = yield* send(run, contended, randomUUID()).pipe(Effect.forkScoped);
            yield* until(sql`exists (select 1 from pg_locks l where ${atGate})`);
            const waiting = yield* admin
              .transaction((transaction) =>
                transaction
                  .select({ tenantId: tenants.tenantId })
                  .from(tenants)
                  .where(eq(tenants.tenantId, tenantId))
                  .for('no key update')
                  .pipe(Effect.andThen(Clock.currentTimeMillis)),
              )
              .pipe(Effect.forkScoped);
            yield* until(sql`exists (select 1 from pg_stat_activity w
              join pg_locks l on l.pid = any(pg_blocking_pids(w.pid)) where ${atGate})`);
            const opened = yield* Clock.currentTimeMillis;
            yield* Deferred.succeed(open, true);
            const waitedAfterGateMs = (yield* Fiber.join(waiting)) - opened;
            expect(outcomes(yield* Fiber.join(call))).toEqual(completed);
            yield* Fiber.join(holder);
            const table = `catalog.${lastWrite.table}`;
            expect(gained(before, yield* kept)[table]).toBe((perItem[table] ?? 0) * count);

            yield* Effect.logInfo(`CATALOG_BULK_TENANT_HOLD ${actionKey}`, {
              holdMs: holds[0],
              items: count,
              waitedAfterGateMs,
            });
            // A longer hold would end the next import write of the Tenant as unavailable.
            expect(holds.every((holdMs) => holdMs < BULK_IMPORT_WAIT_MS)).toBe(true);
          }),
        ),
      );
    }
  }

  suite.effect('a bulk creation keeps each result under the id its source record names', () =>
    Effect.scoped(
      Effect.gen(function* keepsResults() {
        const { run, targetsFor } = yield* bulkFixture();
        const [target] = yield* targetsFor(['TARGET']);
        const { source } = yield* Effect.fromNullishOr(target);
        const card = (name: string) => ({
          name,
          sourceCorrelation: { ...source, initialVariantRecordId: `variant:${name}`, recordId: `product:${name}` },
        });
        const { items } = yield* run(createProductsBulkAction, {
          items: ['A', 'B'].map((name) => ({ itemKey: `effect:${name}`, payload: card(name) })),
        });
        const results = items.flatMap((item) => (item.outcome === 'COMPLETED' ? [item.result] : []));
        const originals = results.map(({ businessOriginalCreateInvocationId }) => businessOriginalCreateInvocationId);
        expect(new Set(originals).size).toBe(2);
        // The next import of a card, alone, gets the Product and the original id its bulk creation gave it.
        const again = yield* run(createProductAction, card('A'));
        expect(again.product.productRef).toEqual(results[0]?.product.productRef);
        expect(again.businessOriginalCreateInvocationId).toBe(originals[0]);
      }),
    ),
  );
});
