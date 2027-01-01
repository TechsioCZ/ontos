/* oxlint-disable effect-native/no-native-timers -- The test waits for real PostgreSQL backends and measures how long they hold a row; expires: 2027-03-31. */
import { BULK_IMPORT_WAIT_MS } from '../../../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { findPostgresFailure } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Array as EffectArray, Clock, Deferred, Effect, Fiber, Layer, Option, Predicate, Schedule } from 'effect';
import type { Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { assignSkuAction } from '../../src/actions/assign-sku.action.ts';
import { assignSkusBulkAction } from '../../src/actions/assign-skus-bulk.action.ts';
import { completeSourceProductsBulkAction } from '../../src/actions/complete-source-products-bulk.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createProductUnitAction } from '../../src/actions/create-product-unit.action.ts';
import { createProductsBulkAction } from '../../src/actions/create-products-bulk.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { catalogBulkCommands, completionOf, skuOf } from '../support/catalog-bulk-commands.ts';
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

const creationOf = (source: Omit<BulkTarget['source'], 'recordId'>, label: string) => ({
  name: `Target ${label}`,
  sourceCorrelation: { ...source, initialVariantRecordId: `target-variant:${label}`, recordId: `target:${label}` },
});
const variantRefOf = ({ productRef, variantId }: BulkTarget) => ({
  ...productRef,
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
});
/** The command staff send for a code: it names no source. */
const staffSkuOf = (target: BulkTarget, code: string) => {
  const { sourceCorrelation: _source, ...command } = skuOf(target, code);
  return command;
};
const activation = ({ productRef }: BulkTarget) => ({ expectedRevision: 1, productRef, targetLifecycle: 'ACTIVE' });

type Workload = Effect.Success<ReturnType<typeof importWorkload>>;
/**
 * The read after a statement PostgreSQL failed in the same transaction, which then refuses every other one until a
 * rollback. `codes` takes what PostgreSQL answered the read.
 */
const inFailedTransaction = <Requirements>(
  executor: Workload['executor'],
  read: Effect.Effect<void, Error, Requirements>,
  codes: string[],
) =>
  executor.execute(sql`select 1 / 0`, 'objects').pipe(
    Effect.ignore,
    Effect.andThen(read),
    Effect.tapError((failure) =>
      Effect.sync(() => {
        codes.push(
          ...findPostgresFailure(failure, ({ code }) => /^[0-9A-Z]{5}$/u.test(code))
            .pipe(Option.toArray)
            .map(({ code }) => code),
        );
      }),
    ),
  );
/** The Tenant and those of these Variants another connection can lock now, each by its id. */
const rowsNobodyHolds = (admin: Workload['admin'], tenantId: string, targets: readonly BulkTarget[]) => {
  const variantIds = sql.join(
    targets.map(({ variantId }) => sql`${variantId}::uuid`),
    sql`, `,
  );
  return admin
    .transaction((transaction) =>
      Effect.all(
        [
          transaction.execute<{ id: string }>(
            sql`select tenant_id as id from core.tenants
              where tenant_id = ${tenantId}::uuid for no key update skip locked`,
            'objects',
          ),
          transaction.execute<{ id: string }>(
            sql`select variant_id as id from catalog.product_variants
              where tenant_id = ${tenantId}::uuid and variant_id in (${variantIds}) for update skip locked`,
            'objects',
          ),
        ],
        { concurrency: 1 },
      ),
    )
    .pipe(
      Effect.map((rows) => rows.flat().map(({ id }) => id)),
      Effect.orDie,
    );
};

const bulkFixture = Effect.fnUntraced(function* bulkFixture() {
  const workload = yield* importWorkload();
  const { admin, run, tenantId } = workload;
  const source = {
    issuerId: 'erp-issuer',
    mappingRevision: 'mapping-v1',
    recordNamespace: 'erp-namespace',
    routeScope: randomUUID(),
  };
  const unitRef = {
    moduleId: 'commerce.catalog' as const,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  };
  yield* run(createProductUnitAction, {
    code: 'BULK',
    evidenceRefs: ['fixture:erp'],
    label: 'Bulk unit',
    reason: 'ERP product import',
    rule: { rounding: 'UP', step: '1' },
    unitRef,
  });
  /** Creates one Product for each label. */
  const targetsFor = Effect.fnUntraced(function* targetsFor(labels: readonly string[]) {
    const created = yield* Effect.forEach(labels, (label) => run(createProductAction, creationOf(source, label)), {
      concurrency: 1,
    });
    return EffectArray.zip(labels, created).map(([label, { product, variantId }]): BulkTarget => ({
      creation: creationOf(source, label),
      productRef: product.productRef,
      source: { ...source, recordId: `target-variant:${label}` },
      unitRef,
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

  suite.effect('decides SKUs with and without a source in one call as one call each does, by the unique keys', () =>
    Effect.scoped(
      Effect.gen(function* mixesCallers() {
        const { admin, run, targetsFor, tenantId } = yield* bulkFixture();
        const labels = ['SAME', 'RENAME', 'CONFLICT', 'OTHER'] as const;
        /** The commands of four Variants of their own, whose codes begin with `name`. */
        const commandsFor = Effect.fnUntraced(function* commandsFor(name: string) {
          const targets = yield* targetsFor(labels.map((label) => `${name}-${label}`));
          const [same, renamed, conflicting, other] = targets;
          assert.ok(same && renamed && conflicting && other);
          // Staff give a code to an active Variant only.
          const completed = yield* run(completeSourceProductsBulkAction, {
            items: targets.map((target, index) => ({
              itemKey: `effect:${index}`,
              payload: completionOf(target, `${name}-${index}`, target.creation),
            })),
          });
          expect(outcomes(completed)).toEqual(labels.map(() => 'COMPLETED'));
          return {
            commands: [
              staffSkuOf(same, `${name}-A`),
              skuOf(same, `${name}-A`),
              staffSkuOf(renamed, `${name}-B`),
              skuOf(renamed, `${name}-C`),
              // The unique key of the Variant's Current code refuses the second one, the key of the code the third.
              skuOf(conflicting, `${name}-D`),
              staffSkuOf(conflicting, `${name}-E`),
              skuOf(other, `${name}-D`),
              skuOf(conflicting, `${name}-D`),
            ],
            variantIds: targets.map(({ variantId }) => variantId),
          };
        });
        /** The codes of these Variants and their history, without the prefix that keeps the two runs apart. */
        const codesOf = Effect.fnUntraced(function* codesOf(variantIds: readonly string[]) {
          const own = sql.join(
            variantIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          );
          const position = sql`array_position(array[${own}], held.variant_id)`;
          const code = sql`right(held.display_code, 1)`;
          return {
            reservations: yield* admin.execute(
              sql`select ${position} as variant, ${code} as code, held.state, held.current_revision as revision
                from catalog.commercial_sku_reservations held
                where held.tenant_id = ${tenantId}::uuid and held.variant_id in (${own}) order by 1, 2`,
              'objects',
            ),
            revisions: yield* admin.execute(
              sql`select ${position} as variant, ${code} as code, held.change_kind as kind, held.state, held.revision
                from catalog.commercial_sku_assignment_revisions held
                where held.tenant_id = ${tenantId}::uuid and held.variant_id in (${own}) order by 1, 2, 5`,
              'objects',
            ),
          };
        });

        const bulk = yield* commandsFor('BULK');
        const { items } = yield* run(assignSkusBulkAction, {
          items: bulk.commands.map((payload, index) => ({ itemKey: `effect:${index}`, payload })),
        });
        const answers = items.map((item) => {
          if (item.outcome === 'COMPLETED') {
            return item.result;
          }
          return item.outcome === 'REFUSED' ? item.refusal.code : item.outcome;
        });
        expect(answers).toEqual([
          { revision: 1 },
          { changed: false, revision: 1 },
          { revision: 1 },
          { changed: true, revision: 1 },
          { changed: true, revision: 1 },
          'sku_action_conflict',
          'sku_action_conflict',
          { changed: false, revision: 1 },
        ]);
        const single = yield* commandsFor('SINGLE');
        const alone = yield* Effect.forEach(
          single.commands,
          (command) =>
            run(assignSkuAction, command).pipe(
              Effect.catchTag('SkuActionConflict', ({ code }) => Effect.succeed(code)),
            ),
          { concurrency: 1 },
        );
        expect(answers).toEqual(alone);
        const stored = yield* codesOf(bulk.variantIds);
        expect(stored).toEqual(yield* codesOf(single.variantIds));
        expect(stored.reservations).toEqual([
          { code: 'A', revision: 1, state: 'CURRENT', variant: 1 },
          { code: 'B', revision: 2, state: 'HISTORICAL', variant: 2 },
          { code: 'C', revision: 1, state: 'CURRENT', variant: 2 },
          { code: 'D', revision: 1, state: 'CURRENT', variant: 3 },
        ]);
      }),
    ),
  );

  suite.effect(
    'keeps the transaction, its locks and every valid item when PostgreSQL fails what they read together',
    () =>
      Effect.scoped(
        Effect.gen(function* failedReadAhead() {
          const { admin, executor, run, targetsFor, tenantId } = yield* bulkFixture();
          const [held, first, refused, last, untouched] = yield* targetsFor(['HELD', 'FIRST', 'TAKEN', 'LAST', 'FREE']);
          assert.ok(held && first && refused && last && untouched);
          yield* run(assignSkuAction, skuOf(held, held.variantId));
          const readFailures: string[] = [];
          const lockable: string[] = [];
          const { items } = yield* run(
            assignSkusBulkAction,
            {
              items: [
                { itemKey: 'effect:FIRST', payload: skuOf(first, 'SKU-FIRST') },
                { itemKey: 'effect:TAKEN', payload: skuOf(refused, held.variantId) },
                { itemKey: 'effect:LAST', payload: skuOf(last, 'SKU-LAST') },
              ],
            },
            {
              itemSavepoints: (live) => ({
                attemptEach: Effect.fnUntraced(function* attemptAfterFailure(asked, attempt, ahead) {
                  assert.ok(ahead);
                  const ended = yield* live.attemptEach(
                    asked,
                    attempt,
                    inFailedTransaction(executor, ahead, readFailures),
                  );
                  // The Action's own transaction is still open.
                  lockable.push(...(yield* rowsNobodyHolds(admin, tenantId, [first, last, untouched])));
                  return ended;
                }),
              }),
            },
          );
          expect(readFailures).toEqual(['25P02']);
          expect(outcomes({ items })).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
          expect(lockable).toEqual([untouched.variantId]);
          const stored = yield* admin.execute(
            sql`select display_code as code, variant_id as variant from catalog.commercial_sku_reservations
            where tenant_id = ${tenantId}::uuid and variant_id <> ${held.variantId}::uuid order by display_code`,
            'objects',
          );
          expect(stored).toEqual([
            { code: 'SKU-FIRST', variant: first.variantId },
            { code: 'SKU-LAST', variant: last.variantId },
          ]);
        }),
      ),
  );

  suite.effect('prepares several drafts to active Products, one call for each step of all of them', () =>
    Effect.scoped(
      Effect.gen(function* preparesDrafts() {
        const { run, targetsFor, tenantId } = yield* bulkFixture();
        const targets = yield* targetsFor(['ONE', 'TWO', 'THREE']);
        const evidence = { evidenceRefs: ['fixture:erp'], reason: 'ERP product import' };
        const unitRef = {
          moduleId: 'commerce.catalog',
          resourceId: randomUUID(),
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        yield* run(createProductUnitAction, {
          ...evidence,
          code: 'PCE',
          label: 'Piece',
          rule: { rounding: 'UP', step: '1' },
          unitRef,
        });
        const prepare = (step: string, commandOf: (target: BulkTarget) => Readonly<Record<string, Schema.Json>>) =>
          run(prepareSourceProductsBulkAction, {
            items: targets.map((target, index) => ({
              itemKey: `${step}:${index}`,
              payload: {
                command: {
                  ...commandOf(target),
                  reason: evidence.reason,
                  sourceProduct: target.creation,
                },
                step,
              },
            })),
          });
        const every = EffectArray.replicate('COMPLETED', targets.length);

        // A step before its turn is refused as its single command refuses it, and writes nothing the next ones meet.
        const early = yield* prepare('ACTIVATE', activation);
        expect(early.items).toEqual(
          targets.map((_target, index) =>
            expect.objectContaining({
              itemKey: `ACTIVATE:${index}`,
              outcome: 'REFUSED',
              refusal: expect.objectContaining({ code: 'product_not_catalog_ready', kind: 'INELIGIBLE' }),
            }),
          ),
        );
        const axes = yield* prepare('AXES', ({ productRef }) => ({
          axes: [],
          classification: { ...evidence, kind: 'AXIS_INITIALIZATION' },
          expectedAxisRevision: 0,
          productRef,
        }));
        expect(outcomes(axes)).toEqual(every);
        const confirmed = yield* prepare('CONFIRM', (target) => ({
          evidenceRefs: evidence.evidenceRefs,
          expectedAxisRevision: 1,
          expectedVariantRevision: 1,
          productRef: target.productRef,
          variantRef: variantRefOf(target),
        }));
        expect(outcomes(confirmed)).toEqual(every);
        const named = yield* prepare('NAME', ({ productRef }) => ({
          evidenceRefs: evidence.evidenceRefs,
          expectedRevision: 0,
          facts: { name: 'Vrut' },
          locale: 'cs-CZ',
          productRef,
        }));
        expect(outcomes(named)).toEqual(every);
        const activated = yield* prepare('ACTIVATE', activation);
        expect(activated.items).toEqual(
          targets.map(({ productRef }) =>
            expect.objectContaining({
              outcome: 'COMPLETED',
              result: {
                result: expect.objectContaining({
                  changed: true,
                  product: expect.objectContaining({ lifecycle: 'ACTIVE', productRef, revision: 2 }),
                }),
                step: 'ACTIVATE',
              },
            }),
          ),
        );
        const measured = yield* prepare('UNIT', (target) => ({
          divisible: false,
          evidenceRefs: evidence.evidenceRefs,
          expectedSources: {
            product: { resourceRef: target.productRef, revision: 2 },
            variant: { resourceRef: variantRefOf(target), revision: 2 },
          },
          target: { targetId: target.variantId, targetType: 'commerce.catalog.variant', tenantId, unit: unitRef },
        }));
        expect(outcomes(measured)).toEqual(every);
        const untyped = yield* prepare('UNTYPED', ({ productRef, variantId }) => ({
          decisionState: 'CONFIRMED',
          evidenceRefs: evidence.evidenceRefs,
          expectedAxisRevision: 1,
          expectedDecisionRevision: 0,
          expectedProductRevision: 2,
          expectedValueRevisionTokens: [],
          expectedVariantRevisionTokens: [`${variantId}:2`],
          productRef,
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        }));
        expect(outcomes(untyped)).toEqual(every);
      }),
    ),
  );

  suite.effect('writes the proven steps of a mixed call and nothing of a Product whose creation is not proven', () =>
    Effect.scoped(
      Effect.gen(function* mixesProofs() {
        const { admin, kept, run, targetsFor, tenantId } = yield* bulkFixture();
        const targets = yield* targetsFor(['NAMED', 'FOREIGN', 'AXED', 'ALTERED']);
        const targetAt = (index: number) => Effect.fromNullishOr(targets[index]).pipe(Effect.orDie);
        const named = yield* targetAt(0);
        const foreign = yield* targetAt(1);
        const axed = yield* targetAt(2);
        const altered = yield* targetAt(3);
        const evidence = { evidenceRefs: ['fixture:erp'], reason: 'ERP product import' };
        const nameOf = ({ productRef }: BulkTarget, sourceProduct: Schema.Json) => ({
          command: {
            ...evidence,
            expectedRevision: 0,
            facts: { name: 'Vrut' },
            locale: 'cs-CZ',
            productRef,
            sourceProduct,
          },
          step: 'NAME',
        });
        const axesOf = ({ productRef }: BulkTarget, sourceProduct: Schema.Json) => ({
          command: {
            axes: [],
            classification: { ...evidence, kind: 'AXIS_INITIALIZATION' },
            expectedAxisRevision: 0,
            productRef,
            reason: evidence.reason,
            sourceProduct,
          },
          step: 'AXES',
        });
        const tables = yield* admin.execute<{ name: string }>(
          sql`select c.table_name as name from information_schema.columns c
            join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
            where c.table_schema = 'catalog' and c.column_name in ('tenant_id', 'product_id') and t.table_type = 'BASE TABLE'
            group by c.table_name having count(*) = 2 order by c.table_name`,
          'objects',
        );
        /** Every Catalog row that names one of these Products, by table and Product. */
        const rowsOf = (...products: readonly BulkTarget[]) => {
          const productIds = products.map(({ productRef }) => sql`${productRef.resourceId}`);
          return admin.execute<{ held: string; name: string; productId: string }>(
            sql
              .join(
                tables.map(
                  ({
                    name,
                  }) => sql`select ${name}::text as name, held.product_id::text as "productId", held::text as held
                  from ${sql.identifier('catalog')}.${sql.identifier(name)} held
                  where held.tenant_id = ${tenantId}::uuid and held.product_id::text in (${sql.join(
                    productIds,
                    sql`, `,
                  )})`,
                ),
                sql` union all `,
              )
              .append(sql` order by 1, 2, 3`),
            'objects',
          );
        };
        const refusedBefore = yield* rowsOf(foreign, altered);
        expect(new Set(refusedBefore.map(({ productId }) => productId)).size).toBe(2);
        const before = yield* kept;

        // One refused item states the creation of its valid neighbour, the other its own creation with another name.
        const reply = yield* run(prepareSourceProductsBulkAction, {
          items: [
            { itemKey: 'effect:NAMED', payload: nameOf(named, named.creation) },
            { itemKey: 'effect:FOREIGN', payload: nameOf(foreign, named.creation) },
            { itemKey: 'effect:AXED', payload: axesOf(axed, axed.creation) },
            {
              itemKey: 'effect:ALTERED',
              payload: axesOf(altered, { ...creationOf(altered.source, 'ALTERED'), name: 'Another card' }),
            },
          ],
        });
        expect(reply.items).toEqual([
          expect.objectContaining({ itemKey: 'effect:NAMED', outcome: 'COMPLETED' }),
          expect.objectContaining({
            itemKey: 'effect:FOREIGN',
            outcome: 'REFUSED',
            refusal: expect.objectContaining({ code: 'localized_facts_conflict', kind: 'CONFLICT' }),
          }),
          expect.objectContaining({ itemKey: 'effect:AXED', outcome: 'COMPLETED' }),
          expect.objectContaining({
            itemKey: 'effect:ALTERED',
            outcome: 'REFUSED',
            refusal: expect.objectContaining({ code: 'variant_axis_write_conflict', kind: 'CONFLICT' }),
          }),
        ]);

        // The refused Products keep exactly their rows, and the call wrote what its two proven steps write.
        expect(yield* rowsOf(foreign, altered)).toEqual(refusedBefore);
        expect(gained(before, yield* kept)).toMatchObject({
          'catalog.catalog_result_snapshots': 2,
          'catalog.product_localized_fact_revisions': 1,
          'catalog.product_localized_facts': 1,
          'catalog.product_variant_axis_events': 1,
          'core.action_invocations': 1,
          'core.audit_events': 1,
          'core.domain_events': 2,
          'core.outbox_messages': 2,
        });
        const written = yield* rowsOf(named, foreign, axed, altered);
        const writtenTo = (table: string) =>
          written.filter(({ name }) => name === table).map(({ productId }) => productId);
        expect(writtenTo('product_localized_facts')).toEqual([named.productRef.resourceId]);
        expect(writtenTo('product_variant_axis_events')).toEqual([axed.productRef.resourceId]);

        // With their own creation both start from the revision they had before the refused call.
        const retried = yield* run(prepareSourceProductsBulkAction, {
          items: [
            { itemKey: 'effect:FOREIGN', payload: nameOf(foreign, foreign.creation) },
            { itemKey: 'effect:ALTERED', payload: axesOf(altered, altered.creation) },
          ],
        });
        expect(outcomes(retried)).toEqual(['COMPLETED', 'COMPLETED']);
      }),
    ),
  );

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
