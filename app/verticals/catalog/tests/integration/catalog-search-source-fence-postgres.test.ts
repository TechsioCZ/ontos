import { findPostgresFailure } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Predicate, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { createRequire } from 'node:module';

import { grantSharedRuntimeRole, legacySharedEntries } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';

import { verifyDiscoverySourceFence } from '../../scripts/verify-db-schema.mts';
import { CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION } from '../../src/persistence/discovery-fence-sql.ts';

import {
  assembleCatalogSearchMembers,
  catalogSearchMemberStatements,
} from '../../src/persistence/catalog-search-member-facts.ts';
import type { CatalogSearchMemberRows } from '../../src/persistence/catalog-search-member-facts.ts';
import { recordedVariantCombinationKey } from '../../src/persistence/variant-axis-persistence.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const uuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const randomIncarnation = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const migrations = {
  migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
  migrationsSchema: 'drizzle',
  migrationsTable: '__drizzle_migrations_catalog',
};
const defineScope = (client: PgClient.PgClient, tenant: string) =>
  client.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenant]);
const addProduct = (client: PgClient.PgClient, tenant: string, product: string) =>
  client.unsafe(
    `insert into catalog.products
    (tenant_id, product_id, name, created_by_action_invocation_id, created_by_principal_id)
    values ($1, $2, 'Before edit', gen_random_uuid(), gen_random_uuid())`,
    [tenant, product],
  );
const { Client } = createRequire(import.meta.url)('pg');
const executeSimpleTransaction = (connectionString: string, sql: string) =>
  Effect.scoped(
    Effect.gen(function* simpleTransaction() {
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new Client({ connectionString })),
        (connection) => Effect.promise(() => connection.end()),
      );
      yield* Effect.promise(() => client.connect());
      const query = (statement: string) =>
        Effect.promise(async () => {
          await client.query(statement);
        });
      yield* query('begin');
      // A text-only node-postgres query sends one simple Query message, without Parse/Bind.
      yield* query(sql);
      yield* query('commit');
    }),
  );
const basis = (client: PgClient.PgClient, tenant: string) =>
  client
    .withTransaction(
      defineScope(client, tenant).pipe(
        Effect.andThen(
          client.unsafe<{ epoch: string; incarnation: string }>(
            'select epoch::text, incarnation from catalog.search_source_basis()',
          ),
        ),
      ),
    )
    .pipe(Effect.map(([row]) => row));
const epochRowCount = (admin: PgClient.PgClient) =>
  admin
    .unsafe<{ count: number }>('select count(*)::int as count from catalog.search_source_epochs')
    .pipe(Effect.map(([row]) => row?.count));
const renameProduct = (client: PgClient.PgClient, product: string, name: string) =>
  client.unsafe('update catalog.products set name=$2 where product_id=$1', [product, name]);
const backendPid = (client: PgClient.PgClient) =>
  client.unsafe<{ pid: number }>('select pg_backend_pid() as pid').pipe(Effect.map(([row]) => row?.pid));
const settle = 'set constraints catalog.catalog_search_source_impacts_settle immediate';
const upsertProducts = (client: PgClient.PgClient, tenant: string, existing: string, fresh: string) =>
  client.unsafe(
    `insert into catalog.products
    (tenant_id, product_id, name, created_by_action_invocation_id, created_by_principal_id)
    values ($1,$2,'Changed by upsert',gen_random_uuid(),gen_random_uuid()),
           ($1,$3,'Inserted by upsert',gen_random_uuid(),gen_random_uuid())
    on conflict (product_id) do update set name=excluded.name`,
    [tenant, existing, fresh],
  );
const optionStart = '2026-01-01T00:00:00Z';
const optionEdge = '2099-01-01T00:00:00.000001Z';
const seedVariantHead = Effect.fn('CatalogSearchSourceFence.seedVariantHead')(function* seedVariantHead(
  admin: PgClient.PgClient,
  tenant: string,
  product: string,
) {
  yield* admin.unsafe("update catalog.products set lifecycle_state='ACTIVE' where product_id=$1", [product]);
  const variant = yield* uuid;
  const combinationKey = recordedVariantCombinationKey([], tenant);
  yield* admin.unsafe(
    `insert into catalog.product_variant_axis_events
    (tenant_id,product_id,axis_revision,attribute_definition_ids,attribute_definition_revisions,reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,1,array[]::uuid[],array[]::integer[],'Initial axes',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product],
  );
  yield* admin.unsafe(
    `insert into catalog.product_variants
    (tenant_id,product_id,variant_id,lifecycle_state,combination_key,combination_axis_revision,created_by_action_invocation_id,created_by_principal_id)
    values ($1,$2,$3,'ACTIVE',$4,1,gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, combinationKey],
  );
  return { combinationKey, variant };
});
const insertVariantRevision = (
  admin: PgClient.PgClient,
  tenant: string,
  product: string,
  variant: string,
  combinationKey: string,
) =>
  admin.unsafe(
    `insert into catalog.product_variant_revisions
    (tenant_id,product_id,variant_id,revision,lifecycle_state,combination_key,combination_axis_revision,change_kind,reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,1,'ACTIVE',$4,1,'CREATED','Initial variant',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, combinationKey],
  );
const seedOption = Effect.fn('CatalogSearchSourceFence.seedOption')(function* seedOption(
  admin: PgClient.PgClient,
  tenant: string,
  product: string,
  unit: string,
) {
  const { combinationKey, variant } = yield* seedVariantHead(admin, tenant, product);
  const definition = yield* uuid;
  yield* admin.unsafe(
    `insert into catalog.product_units
    (tenant_id,unit_id,code,label,lifecycle_state,current_rule_revision) values ($1,$2,'box','Box','ACTIVE',1)`,
    [tenant, unit],
  );
  yield* insertVariantRevision(admin, tenant, product, variant, combinationKey);
  yield* admin.unsafe(
    `insert into catalog.package_definitions
    (tenant_id,product_id,variant_id,package_definition_id,lifecycle_state,option_state,current_option_revision,created_by_action_invocation_id,created_by_principal_id)
    values ($1,$2,$3,$4,'ACTIVE','ACTIVE',1,gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, definition],
  );
  yield* admin.unsafe(
    `insert into catalog.package_content_revisions
    (tenant_id,product_id,variant_id,package_definition_id,revision,lifecycle_state,amount,unit_resource_type,unit_resource_id,effective_at,reason,evidence_refs,action_invocation_id,acting_principal_id)
    select $1,$2,$3,$4,revision,'ACTIVE',1,'commerce.catalog.product-unit',$5,effective_at,
      'Option content',array['evidence'],gen_random_uuid(),gen_random_uuid()
    from (values (1,$6::timestamptz),(2,$7::timestamptz)) as history(revision,effective_at)`,
    [tenant, product, variant, definition, unit, optionStart, optionEdge],
  );
  yield* admin.unsafe(
    `insert into catalog.package_option_role_revisions
    (tenant_id,product_id,variant_id,package_definition_id,revision,content_revision,state,independently_requested,loose_units_substitutable,effective_at,validation_reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,$4,1,1,'ACTIVE',true,false,$5,'Initial role',array['evidence'],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, definition, optionStart],
  );
});
const setup = Effect.fn('CatalogSearchSourceFence.setup')(function* setup(withOption = false) {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1692-catalog-product-inventory',
  });
  yield* isolated.migrateCoreSchema();
  const reactivity = yield* Reactivity.make;
  const connect = (url: string) =>
    PgClient.make({ maxConnections: 1, url: Redacted.make(url) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
  const connectAdmin = () => connect(isolated.connections.admin.connectionString);
  const admin = yield* connectAdmin();
  const files = readMigrationFiles(migrations);
  const fence = files.find(({ name }) => name.endsWith('_discovery-change-fence'));
  if (fence === undefined) {
    return yield* Effect.die('Expected the checked-in discovery change fence migration');
  }
  const applySql = (statements: readonly string[]) =>
    admin.withTransaction(
      Effect.forEach(
        statements.filter((statement) => statement.trim().length > 0),
        (statement) => admin.unsafe(statement),
        {
          discard: true,
        },
      ),
    );
  yield* applySql(files.slice(0, files.indexOf(fence)).flatMap(({ sql }) => sql));
  const tenant = yield* uuid;
  const emptyTenant = yield* uuid;
  const a = yield* uuid;
  const b = yield* uuid;
  yield* addProduct(admin, tenant, a);
  const unit = yield* uuid;
  if (withOption === true) {
    yield* seedOption(admin, tenant, a, unit);
  }
  yield* applySql(fence.sql);
  // Later forward migrations (the shared keys replace the keyed trigger functions) complete the installed fence.
  yield* applySql(files.slice(files.indexOf(fence) + 1).flatMap(({ sql }) => sql));
  yield* Effect.forEach(legacySharedEntries, (entry) => grantSharedRuntimeRole(admin, entry), { discard: true });
  const runtime = yield* connect(isolated.connections.runtime.connectionString);
  const simpleTransaction = (sql: string) => executeSimpleTransaction(isolated.connections.admin.connectionString, sql);
  return { a, admin, b, connectAdmin, emptyTenant, runtime, simpleTransaction, tenant, unit };
});

const reserveSku = (admin: PgClient.PgClient, tenant: string, code: string, product: string, variant: string) =>
  admin.unsafe(
    `insert into catalog.commercial_sku_reservations
    (tenant_id,normalized_code,display_code,product_id,variant_id,state,current_revision)
    values ($1,$2,$2,$3,$4,'CURRENT',1)`,
    [tenant, code, product, variant],
  );

const reviseSku = (
  admin: PgClient.PgClient,
  revision: { code: string; kind: string; number: number; product: string; state: string; variant: string },
  tenant: string,
) =>
  admin.unsafe(
    `insert into catalog.commercial_sku_assignment_revisions
    (tenant_id,normalized_code,revision,display_code,product_id,variant_id,state,change_kind,reason,evidence_refs,effective_at,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,$2,$4,$5,$6,$7,'Code history',array[]::text[],clock_timestamp(),gen_random_uuid(),gen_random_uuid())`,
    [tenant, revision.code, revision.number, revision.product, revision.variant, revision.state, revision.kind],
  );

const expectedSkuImpacts = (epoch: string, products: readonly string[]) =>
  products.toSorted().map((product) => ({ epoch, family: 'SKU', impact_kind: 'PRODUCT', product_id: product }));

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'starts every Tenant on an EMPTY epoch table at the constant incarnation, draws a random one at the first commit, rotates and rolls back',
    () =>
      Effect.gen(function* epochs() {
        const { a, admin, emptyTenant, runtime, tenant } = yield* setup();
        const epochZero = { epoch: '0', incarnation: CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION };
        const epochRows = epochRowCount(admin);
        const rotate = admin
          .unsafe<{ rotated: number }>('select catalog.rotate_search_source_incarnation()::int as rotated')
          .pipe(Effect.map(([row]) => row?.rotated));
        expect(yield* epochRows).toBe(0);
        expect(yield* basis(runtime, tenant)).toEqual(epochZero);
        expect(yield* basis(runtime, emptyTenant)).toEqual(epochZero);
        expect(yield* rotate).toBe(0);
        expect(yield* basis(runtime, tenant)).toEqual(epochZero);
        expect(yield* basis(runtime, emptyTenant)).toEqual(epochZero);

        const intentionalAbort = 'abort source edit';
        const rolledBack = yield* Effect.flip(
          runtime.withTransaction(
            Effect.gen(function* abortEdit() {
              yield* defineScope(runtime, tenant);
              yield* renameProduct(runtime, a, 'Rolled back');
              yield* runtime.unsafe(settle);
              const [stamp] = yield* runtime.unsafe<{ epoch: string }>(
                'select epoch::text from catalog.search_source_basis()',
              );
              expect(stamp?.epoch).toBe('1');
              return yield* Effect.fail(intentionalAbort);
            }),
          ),
        );
        expect(rolledBack).toBe(intentionalAbort);
        expect(yield* admin.unsafe('select name from catalog.products where product_id=$1', [a])).toEqual([
          { name: 'Before edit' },
        ]);
        expect(yield* epochRows).toBe(0);
        expect(yield* basis(runtime, tenant)).toEqual(epochZero);
        const [remaining] = yield* admin.unsafe<{ count: number }>(
          'select count(*)::int from catalog.search_source_impacts where tenant_id=$1',
          [tenant],
        );
        expect(remaining?.count).toBe(0);

        const commitEdit = (name: string) =>
          runtime.withTransaction(defineScope(runtime, tenant).pipe(Effect.andThen(renameProduct(runtime, a, name))));
        yield* commitEdit('Committed source-only edit');
        const first = yield* basis(runtime, tenant);
        expect(first?.epoch).toBe('1');
        expect(first?.incarnation).not.toBe(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION);
        expect(first?.incarnation).toMatch(randomIncarnation);
        expect(yield* epochRows).toBe(1);
        expect(yield* basis(runtime, emptyTenant)).toEqual(epochZero);
        const [inventory] = yield* admin.unsafe<{ epoch: string }>(
          'select epoch::text from catalog.product_inventory_epochs where tenant_id=$1',
          [tenant],
        );
        expect(inventory?.epoch).toBe('1');

        expect(yield* rotate).toBe(1);
        const rotated = yield* basis(runtime, tenant);
        expect(rotated?.epoch).toBe('1');
        expect(rotated?.incarnation).not.toBe(first?.incarnation);
        expect(yield* basis(runtime, emptyTenant)).toEqual(epochZero);
        yield* commitEdit('Second committed source-only edit');
        expect(yield* basis(runtime, tenant)).toEqual({ epoch: '2', incarnation: rotated?.incarnation });
      }),
  );

  suite.effect('assigns two statements separate epochs, a mixed upsert one epoch, and filters audit-only changes', () =>
    Effect.gen(function* statements() {
      const { a, admin, b, runtime, simpleTransaction, tenant } = yield* setup();
      yield* simpleTransaction(`
      update catalog.products set name='First' where product_id='${a}';
      update catalog.products set name='Second' where product_id='${a}';
    `);
      const firstCommands = yield* admin.unsafe<{ epoch: string; product_id: string; statement_id: string }>(
        `select epoch::text, product_id, statement_id::text from catalog.search_source_impacts
       where tenant_id=$1 order by impact_seq`,
        [tenant],
      );
      expect(firstCommands.map(({ epoch, product_id }) => [epoch, product_id])).toEqual([
        ['1', a],
        ['2', a],
      ]);
      expect(BigInt(firstCommands[1]?.statement_id ?? '0')).toBeGreaterThan(
        BigInt(firstCommands[0]?.statement_id ?? '0'),
      );
      expect((yield* basis(runtime, tenant))?.epoch).toBe('2');
      yield* admin.withTransaction(
        Effect.gen(function* mixedUpsert() {
          yield* upsertProducts(admin, tenant, a, b);
        }),
      );
      const upsert = yield* admin.unsafe<{ epoch: string; product_id: string; statement_id: string }>(
        `select epoch::text, product_id, statement_id::text from catalog.search_source_impacts
       where tenant_id=$1 and epoch > 2 order by product_id`,
        [tenant],
      );
      expect(upsert.map(({ product_id }) => product_id)).toEqual([a, b].toSorted());
      expect(upsert.map(({ epoch }) => epoch)).toEqual(['3', '3']);
      expect(new Set(upsert.map(({ statement_id }) => statement_id)).size).toBe(1);
      yield* admin.unsafe(
        `update catalog.products set updated_at=clock_timestamp(),
      name=case when product_id=$2 then 'Only real change' else name end where tenant_id=$1`,
        [tenant, a],
      );
      expect(
        yield* admin.unsafe('select product_id from catalog.search_source_impacts where tenant_id=$1 and epoch=4', [
          tenant,
        ]),
      ).toEqual([{ product_id: a }]);
      expect((yield* basis(runtime, tenant))?.epoch).toBe('4');

      const brand = yield* uuid;
      yield* admin.unsafe(
        `with edited as (
      update catalog.products set name='Edited in CTE' where product_id=$1 returning tenant_id
    ) insert into catalog.brands (tenant_id, brand_id, name, lifecycle_state, current_revision)
      select tenant_id, $2, 'CTE Brand', 'ACTIVE', 1 from edited`,
        [a, brand],
      );
      const inserted = yield* uuid;
      yield* admin.unsafe(
        `merge into catalog.products as product
      using (values ($1::uuid, 'Updated by MERGE'), ($2::uuid, 'Inserted by MERGE')) as src(id, name)
      on product.product_id=src.id
      when matched then update set name=src.name
      when not matched then insert (tenant_id, product_id, name, created_by_action_invocation_id, created_by_principal_id)
        values ($3, src.id, src.name, gen_random_uuid(), gen_random_uuid())`,
        [a, inserted, tenant],
      );
      yield* admin.withTransaction(
        Effect.gen(function* nestedCommands() {
          yield* admin.unsafe(`create function pg_temp.rename_nested(target uuid) returns text
          language plpgsql as $nested$ begin
            update catalog.products set name='Inner edit' where product_id=target;
            return 'Outer edit';
          end $nested$`);
          yield* admin.unsafe('update catalog.products set name=pg_temp.rename_nested($2) where product_id=$1', [a, b]);
        }),
      );
      yield* admin.unsafe('update catalog.products set name=name where product_id=$1', [a]);
      const groups = yield* admin.unsafe<{ epoch: string; products: (string | null)[]; statements: number }>(
        `select epoch::text, array_agg(product_id::text order by product_id) as products,
        count(distinct statement_id)::int as statements from catalog.search_source_impacts
        where tenant_id=$1 and epoch > 4 group by epoch order by epoch`,
        [tenant],
      );
      expect(groups).toEqual([
        { epoch: '5', products: [a, null], statements: 1 },
        { epoch: '6', products: [a, inserted].toSorted(), statements: 1 },
        { epoch: '7', products: [a], statements: 1 },
        { epoch: '8', products: [b], statements: 1 },
      ]);
      expect((yield* basis(runtime, tenant))?.epoch).toBe('8');
      const nested = yield* admin.unsafe<{ product_id: string; statement_id: string }>(
        `select product_id, statement_id::text from catalog.search_source_impacts
       where tenant_id=$1 and epoch in (7,8) order by epoch`,
        [tenant],
      );
      expect(nested.map(({ product_id }) => product_id)).toEqual([a, b]);
      const outer = yield* Effect.fromNullishOr(nested[0]).pipe(Effect.orDie);
      const inner = yield* Effect.fromNullishOr(nested[1]).pipe(Effect.orDie);
      expect(BigInt(outer.statement_id)).toBeLessThan(BigInt(inner.statement_id));

      const immediateInsert = yield* uuid;
      yield* admin.withTransaction(
        admin.unsafe(settle).pipe(Effect.andThen(upsertProducts(admin, tenant, a, immediateInsert))),
      );
      const immediate = yield* admin.unsafe<{ epoch: string; product_id: string; statement_id: string }>(
        `select epoch::text, product_id, statement_id::text from catalog.search_source_impacts
       where tenant_id=$1 and epoch > 8 order by product_id`,
        [tenant],
      );
      expect(immediate.map(({ product_id }) => product_id)).toEqual([a, immediateInsert].toSorted());
      expect(immediate.map(({ epoch }) => epoch)).toEqual(['9', '9']);
      expect(new Set(immediate.map(({ statement_id }) => statement_id)).size).toBe(1);
      expect((yield* basis(runtime, tenant))?.epoch).toBe('9');
    }),
  );

  suite.effect('holds old lineage during a child edit and settles a later move and cascade', () =>
    Effect.gen(function* parentMove() {
      const { a, admin, b, connectAdmin, runtime, tenant } = yield* setup();
      const definition = yield* uuid;
      const valueSet = yield* uuid;
      yield* addProduct(admin, tenant, b);
      yield* admin.unsafe(
        `insert into catalog.attribute_definitions
      (tenant_id, attribute_definition_id, name, meaning, value_kind, multiplicity, applicable_levels,
       created_by_action_invocation_id, created_by_principal_id)
      values ($1, $2, 'Finish', 'Surface finish', 'TEXT', 'SINGLE', array['PRODUCT'], gen_random_uuid(), gen_random_uuid())`,
        [tenant, definition],
      );
      yield* admin.unsafe(
        `insert into catalog.attribute_value_sets
      (tenant_id, attribute_value_set_id, product_id, attribute_definition_id) values ($1, $2, $3, $4)`,
        [tenant, valueSet, a, definition],
      );
      yield* admin.unsafe(
        `insert into catalog.attribute_value_items
      (tenant_id, attribute_value_set_id, attribute_definition_id, ordinal, value_kind, text_value)
      values ($1, $2, $3, 0, 'TEXT', 'Matte')`,
        [tenant, valueSet, definition],
      );
      const before = yield* basis(runtime, tenant);
      const writer = yield* connectAdmin();
      const mover = yield* connectAdmin();
      const childPid = yield* backendPid(writer);
      const moverPid = yield* backendPid(mover);
      const edited = yield* Deferred.make<true>();
      const commit = yield* Deferred.make<true>();
      const publishMove = yield* Deferred.make<true>();
      const child = yield* writer
        .withTransaction(
          Effect.gen(function* editItem() {
            yield* writer.unsafe(
              "update catalog.attribute_value_items set text_value='Gloss' where attribute_value_set_id=$1",
              [valueSet],
            );
            yield* Deferred.succeed(edited, true);
            yield* Deferred.await(commit);
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(edited);
      const move = yield* mover
        .withTransaction(
          mover
            .unsafe('update catalog.attribute_value_sets set product_id=$2 where attribute_value_set_id=$1', [
              valueSet,
              b,
            ])
            .pipe(Effect.andThen(Deferred.await(publishMove))),
        )
        .pipe(Effect.forkScoped);
      // The child's settlement is still deferred, so it holds no tenant epoch update lock.
      const blocked = yield* Effect.findFirst(Array.from({ length: 250 }), () =>
        admin
          .unsafe<{ blocked: boolean }>(
            'select $1::int = any(pg_blocking_pids($2::int)) as blocked from pg_sleep(0.02)',
            [childPid, moverPid],
          )
          .pipe(Effect.map(([row]) => row?.blocked === true)),
      );
      expect(Option.isSome(blocked)).toBe(true);
      const impactsAfter = (epoch: string | undefined) =>
        admin.unsafe<{ epoch: string; product_id: string }>(
          'select epoch::text, product_id from catalog.search_source_impacts where tenant_id=$1 and epoch > $2 order by impact_seq',
          [tenant, epoch],
        );
      yield* Deferred.succeed(commit, true);
      yield* Fiber.join(child);
      const catchUp = yield* basis(runtime, tenant);
      expect(BigInt(catchUp?.epoch ?? '0')).toBeGreaterThan(BigInt(before?.epoch ?? '0'));
      expect(yield* impactsAfter(before?.epoch)).toEqual([{ epoch: catchUp?.epoch, product_id: a }]);
      yield* Deferred.succeed(publishMove, true);
      yield* Fiber.join(move);
      const after = yield* basis(runtime, tenant);
      expect(BigInt(after?.epoch ?? '0')).toBeGreaterThan(BigInt(catchUp?.epoch ?? '0'));
      const moveImpacts = yield* impactsAfter(catchUp?.epoch);
      expect(moveImpacts.map(({ product_id }) => product_id).toSorted()).toEqual([a, b].toSorted());
      expect(moveImpacts.map(({ epoch }) => epoch)).toEqual([after?.epoch, after?.epoch]);

      const deletion = yield* admin.unsafe(
        `delete from catalog.attribute_value_sets where attribute_value_set_id=$1
      returning attribute_value_set_id`,
        [valueSet],
      );
      expect(deletion).toEqual([{ attribute_value_set_id: valueSet }]);
      expect(
        yield* admin.unsafe('select ordinal from catalog.attribute_value_items where attribute_value_set_id=$1', [
          valueSet,
        ]),
      ).toEqual([]);
      const cascade = yield* admin.unsafe<{ epoch: string; product_id: string; statement_id: string }>(
        `select epoch::text, product_id, statement_id::text from catalog.search_source_impacts
       where tenant_id=$1 and epoch > $2 order by impact_seq`,
        [tenant, after?.epoch],
      );
      expect(cascade).toHaveLength(2);
      expect(cascade.map(({ product_id }) => product_id)).toEqual(expect.arrayContaining([b, null]));
      expect(new Set(cascade.map(({ epoch }) => epoch)).size).toBe(1);
      expect(new Set(cascade.map(({ statement_id }) => statement_id)).size).toBe(1);
      yield* renameProduct(admin, b, 'After cascade');
      const later = yield* admin.unsafe<{ statement_id: string }>(
        `select statement_id::text from catalog.search_source_impacts where tenant_id=$1 and epoch > $2`,
        [tenant, cascade[0]?.epoch],
      );
      expect(later).toHaveLength(1);
      expect(later[0]?.statement_id).not.toBe(cascade[0]?.statement_id);
    }),
  );

  suite.effect('advances for a retained Brand decision ahead of its head and denies runtime writes to the fence', () =>
    Effect.gen(function* revisionAndPrivileges() {
      const { admin, runtime, tenant } = yield* setup();
      const brand = yield* uuid;
      yield* admin.unsafe(
        `insert into catalog.brands (tenant_id, brand_id, name, lifecycle_state, current_revision)
      values ($1, $2, 'Original', 'ACTIVE', 1)`,
        [tenant, brand],
      );
      const before = yield* basis(runtime, tenant);
      yield* admin.unsafe(
        `insert into catalog.brand_revisions
      (tenant_id, brand_id, revision, name, lifecycle_state, change_kind, reason, evidence_refs, action_invocation_id, acting_principal_id)
      values ($1, $2, 2, 'Renamed', 'ACTIVE', 'RENAMED', 'Correct label', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
        [tenant, brand],
      );
      expect((yield* basis(runtime, tenant))?.epoch).toBe((BigInt(before?.epoch ?? '0') + 1n).toString());
      const [head] = yield* admin.unsafe<{ current_revision: number }>(
        'select current_revision from catalog.brands where brand_id=$1',
        [brand],
      );
      expect(head?.current_revision).toBe(1);

      const truncate = yield* Effect.flip(
        admin.withTransaction(admin.unsafe('truncate catalog.attribute_value_items')),
      );
      expect(Option.getOrNull(findPostgresFailure(truncate))?.code).toBe('0A000');

      yield* Effect.forEach(
        [
          'update catalog.search_source_epochs set epoch=epoch+1',
          'delete from catalog.search_source_impacts',
          "select nextval('catalog.search_source_impacts_impact_seq_seq')",
          'select catalog.rotate_search_source_incarnation()',
        ],
        (statement) =>
          Effect.gen(function* denied() {
            const failure = yield* Effect.flip(
              runtime.withTransaction(defineScope(runtime, tenant).pipe(Effect.andThen(runtime.unsafe(statement)))),
            );
            expect(Option.getOrNull(findPostgresFailure(failure))?.code).toBe('42501');
          }),
        { discard: true },
      );
    }),
  );

  suite.effect(
    'accepts an empty epoch table and rejects a replaced routine body, unexpected execute grant, or untrusted routine owner',
    () =>
      Effect.gen(function* verifyInstalledFence() {
        const { admin } = yield* setup();
        expect(yield* epochRowCount(admin)).toBe(0);
        yield* verifyDiscoverySourceFence(admin);
        const replaced = yield* Effect.flip(
          admin.withTransaction(
            admin
              .unsafe(`create or replace function catalog.advance_search_source_epoch() returns trigger
        language plpgsql security definer set search_path = pg_catalog, pg_temp
        as $$ begin return new; end $$`)
              .pipe(Effect.andThen(verifyDiscoverySourceFence(admin))),
          ),
        );
        expect(Predicate.isTagged(replaced, 'CatalogSchemaVerificationError')).toBe(true);
        const definerBasis = yield* Effect.flip(
          admin.withTransaction(
            admin
              .unsafe('alter function catalog.search_source_basis() security definer')
              .pipe(Effect.andThen(verifyDiscoverySourceFence(admin))),
          ),
        );
        expect(Predicate.isTagged(definerBasis, 'CatalogSchemaVerificationError')).toBe(true);
        const unexpectedGrant = yield* Effect.flip(
          admin.withTransaction(
            admin
              .unsafe('create role catalog_unexpected_fence_login login')
              .pipe(
                Effect.andThen(admin.unsafe('grant usage on schema catalog to catalog_unexpected_fence_login')),
                Effect.andThen(
                  admin.unsafe(
                    'grant execute on function catalog.rotate_search_source_incarnation() to catalog_unexpected_fence_login',
                  ),
                ),
                Effect.andThen(verifyDiscoverySourceFence(admin)),
              ),
          ),
        );
        expect(Predicate.isTagged(unexpectedGrant, 'CatalogSchemaVerificationError')).toBe(true);
        const transferred = yield* Effect.flip(
          admin.withTransaction(
            Effect.gen(function* transferRoutineOwner() {
              yield* admin.unsafe('create role catalog_untrusted_fence_owner');
              yield* admin.unsafe('grant create on schema catalog to catalog_untrusted_fence_owner');
              yield* admin.unsafe(
                'alter function catalog.advance_search_source_epoch() owner to catalog_untrusted_fence_owner',
              );
              const [ownership] = yield* admin.unsafe(`select
            p.proowner = 'catalog_untrusted_fence_owner'::regrole as transferred,
            has_table_privilege(p.proowner, 'catalog.search_source_epochs', 'INSERT,UPDATE,DELETE,TRUNCATE') as writable
            from pg_catalog.pg_proc p where p.oid = 'catalog.advance_search_source_epoch()'::regprocedure`);
              expect(ownership).toEqual({ transferred: true, writable: false });
              yield* verifyDiscoverySourceFence(admin);
            }),
          ),
        );
        expect(Predicate.isTagged(transferred, 'CatalogSchemaVerificationError')).toBe(true);
        yield* verifyDiscoverySourceFence(admin);
      }),
  );

  suite.effect('rejects a covering index in place of the three-key epoch index', () =>
    Effect.gen(function* verifyEpochIndex() {
      const { admin } = yield* setup();
      const index = 'catalog_search_source_impacts_epoch_idx';
      yield* verifyDiscoverySourceFence(admin);
      const failure = yield* Effect.flip(
        admin.withTransaction(
          Effect.gen(function* replaceEpochIndex() {
            yield* admin.unsafe(`drop index catalog.${index}`);
            yield* admin.unsafe(
              `create index ${index} on catalog.search_source_impacts (tenant_id) include (epoch, impact_seq)`,
            );
            yield* verifyDiscoverySourceFence(admin);
            return yield* Effect.die('The verifier accepted included columns as epoch index keys');
          }),
        ),
      );
      expect(Predicate.isTagged(failure, 'CatalogSchemaVerificationError')).toBe(true);
      yield* verifyDiscoverySourceFence(admin);
    }),
  );

  suite.effect('fences already referenced localized revisions and actual category membership moves', () =>
    Effect.gen(function* localizedAndCategory() {
      const { a, admin, b, runtime, tenant } = yield* setup();
      const category = yield* uuid;
      yield* addProduct(admin, tenant, b);
      yield* admin.unsafe(
        `insert into catalog.product_localized_facts
      (tenant_id, product_id, locale, current_revision, state, name)
      values ($1,$2,'en',1,'SET','Public name')`,
        [tenant, a],
      );
      const impacts = (epoch: string | undefined) =>
        admin.unsafe(
          'select product_id from catalog.search_source_impacts where tenant_id=$1 and epoch > $2 order by product_id',
          [tenant, epoch],
        );
      const before = yield* basis(runtime, tenant);
      yield* admin.unsafe(
        `insert into catalog.product_localized_fact_revisions
      (tenant_id, product_id, locale, revision, state, name, reason, evidence_refs, action_invocation_id, acting_principal_id)
      values ($1,$2,'en',1,'SET','Public name','Complete head',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
        [tenant, a],
      );
      expect(yield* impacts(before?.epoch)).toEqual([{ product_id: a }]);
      expect(BigInt((yield* basis(runtime, tenant))?.epoch ?? '0')).toBe(BigInt(before?.epoch ?? '0') + 1n);
      yield* admin.unsafe(
        `insert into catalog.product_categories
      (tenant_id, category_id, name, created_by_action_invocation_id, created_by_principal_id)
      values ($1,$2,'Category',gen_random_uuid(),gen_random_uuid())`,
        [tenant, category],
      );
      yield* admin.unsafe(
        `insert into catalog.product_category_assignments
      (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
      values ($1,$2,$3,gen_random_uuid(),gen_random_uuid())`,
        [tenant, a, category],
      );
      const assigned = yield* basis(runtime, tenant);
      yield* admin.unsafe(
        'update catalog.product_category_assignments set assigned_by_principal_id=gen_random_uuid() where category_id=$1',
        [category],
      );
      expect(yield* impacts(assigned?.epoch)).toEqual([]);
      expect(yield* basis(runtime, tenant)).toEqual(assigned);
      yield* admin.unsafe('update catalog.product_category_assignments set product_id=$2 where category_id=$1', [
        category,
        b,
      ]);
      expect(yield* impacts(assigned?.epoch)).toEqual(
        [a, b].toSorted().map((productId) => ({ product_id: productId })),
      );
      const moved = yield* basis(runtime, tenant);
      const rejected = yield* Effect.flip(
        admin.withTransaction(admin.unsafe('truncate catalog.product_category_assignments')),
      );
      expect(Option.getOrNull(findPostgresFailure(rejected))?.code).toBe('0A000');
      expect(
        yield* admin.unsafe('select product_id from catalog.product_category_assignments where category_id=$1', [
          category,
        ]),
      ).toEqual([{ product_id: b }]);
      expect(yield* basis(runtime, tenant)).toEqual(moved);
    }),
  );

  suite.effect('keeps unrelated guest results available when a parent Category receives a disclosure grant', () =>
    Effect.gen(function* categoryDisclosure() {
      const { a, admin, b, runtime, tenant } = yield* setup();
      const parent = yield* uuid;
      const child = yield* uuid;
      const grant = yield* uuid;
      yield* addProduct(admin, tenant, b);
      yield* admin.unsafe(
        `insert into catalog.product_categories
      (tenant_id, category_id, parent_category_id, name, created_by_action_invocation_id, created_by_principal_id)
      values ($1,$2,null,'Parent',gen_random_uuid(),gen_random_uuid()), ($1,$3,$2,'Child',gen_random_uuid(),gen_random_uuid())`,
        [tenant, parent, child],
      );
      yield* admin.unsafe(
        `insert into catalog.product_category_assignments
      (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
      values ($1,$2,$3,gen_random_uuid(),gen_random_uuid())`,
        [tenant, a, child],
      );
      const before = yield* basis(runtime, tenant);
      yield* admin.withTransaction(
        admin
          .unsafe(
            `insert into catalog.discovery_field_grants
          (tenant_id, grant_id, scope, field, resource_type, resource_id, "use", current_revision)
          values ($1,$2,'B2C_GUEST_DISCOVERY','CATEGORY_IDENTITY','commerce.catalog.product-category',$3,'DISPLAY',1)`,
            [tenant, grant, parent],
          )
          .pipe(
            Effect.andThen(
              admin.unsafe(
                `insert into catalog.discovery_field_grant_revisions
              (tenant_id, grant_id, revision, state, effective_from, reason, evidence_refs, action_invocation_id, acting_principal_id)
              values ($1,$2,1,'GRANTED',$3::timestamptz,'Category disclosure',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
                [tenant, grant, optionStart],
              ),
            ),
          ),
      );
      const impacts = yield* runtime.withTransaction(
        defineScope(runtime, tenant).pipe(
          Effect.andThen(
            runtime.unsafe(
              `select catalog.guest_search_fence($1::bigint, array[$2::uuid,$3::uuid])->'impacts'->'productIds' as dropped`,
              [before?.epoch, a, b],
            ),
          ),
        ),
      );
      expect(impacts).toEqual([{ dropped: [a] }]);
    }),
  );

  suite.effect('fences the matching Variant revision alone and rejects owner truncation', () =>
    Effect.gen(function* variantRevision() {
      const { a, admin, runtime, tenant } = yield* setup();
      const { combinationKey, variant } = yield* admin.withTransaction(seedVariantHead(admin, tenant, a));
      const page = { asOf: DateTime.makeUnsafe(optionStart), locale: 'en', productIds: [a], tenantId: tenant };
      const { params, sql } = new PgDialect().sqlToQuery(catalogSearchMemberStatements(page).variants);
      const variants = admin.unsafe<CatalogSearchMemberRows['variants'][number]>(sql, params);
      const inventory = admin.unsafe('select epoch::text from catalog.product_inventory_epochs where tenant_id=$1', [
        tenant,
      ]);
      const ledger = admin.unsafe(
        'select * from catalog.search_source_impacts where tenant_id=$1 order by impact_seq',
        [tenant],
      );
      const before = yield* basis(runtime, tenant).pipe(Effect.flatMap(Effect.fromNullishOr), Effect.orDie);
      const inventoryBefore = yield* inventory;
      const expectedHead = { lifecycle: 'ACTIVE', productId: a, revision: 1, tenantId: tenant, variantId: variant };
      expect(yield* variants).toMatchObject([{ ...expectedHead, complete: false }]);

      yield* admin.withTransaction(insertVariantRevision(admin, tenant, a, variant, combinationKey));
      expect(yield* variants).toMatchObject([{ ...expectedHead, complete: true }]);
      const after = { epoch: (BigInt(before.epoch) + 1n).toString(), incarnation: before.incarnation };
      expect(yield* basis(runtime, tenant)).toEqual(after);
      expect(yield* inventory).toEqual(inventoryBefore);
      expect(
        yield* admin.unsafe(
          `select epoch::text, family, impact_kind, product_id, tenant_id from catalog.search_source_impacts
        where tenant_id=$1 and (epoch > $2 or epoch is null)`,
          [tenant, before.epoch],
        ),
      ).toEqual([
        { epoch: after.epoch, family: 'VARIANT_LIFECYCLE', impact_kind: 'PRODUCT', product_id: a, tenant_id: tenant },
      ]);

      const revision = admin.unsafe('select * from catalog.product_variant_revisions where tenant_id=$1', [tenant]);
      const revisionBeforeTruncate = yield* revision;
      expect(revisionBeforeTruncate).toHaveLength(1);
      const ledgerBeforeTruncate = yield* ledger;
      const truncate = yield* Effect.flip(
        admin.withTransaction(admin.unsafe('truncate catalog.product_variant_revisions')),
      );
      expect(Option.getOrNull(findPostgresFailure(truncate))?.code).toBe('0A000');
      expect(yield* revision).toEqual(revisionBeforeTruncate);
      expect(yield* basis(runtime, tenant)).toEqual(after);
      expect(yield* ledger).toEqual(ledgerBeforeTruncate);
      expect(yield* inventory).toEqual(inventoryBefore);
    }),
  );

  suite.effect('fences every Product that any revision of the written SKU code names', () =>
    Effect.gen(function* skuHistory() {
      const { a, admin, b, runtime, tenant } = yield* setup();
      const other = yield* uuid;
      yield* addProduct(admin, tenant, b);
      yield* addProduct(admin, tenant, other);
      const first = yield* seedVariantHead(admin, tenant, a);
      const second = yield* seedVariantHead(admin, tenant, b);
      const unrelated = yield* seedVariantHead(admin, tenant, other);
      const code = 'SKU-HISTORY';
      yield* reserveSku(admin, tenant, code, a, first.variant);
      yield* reviseSku(
        admin,
        { code, kind: 'ASSIGN', number: 1, product: a, state: 'CURRENT', variant: first.variant },
        tenant,
      );
      // The code is corrected to Product B: its history still names Product A.
      yield* admin.withTransaction(
        Effect.gen(function* correctCode() {
          yield* reviseSku(
            admin,
            { code, kind: 'CORRECT', number: 2, product: b, state: 'CURRENT', variant: second.variant },
            tenant,
          );
          yield* admin.unsafe(
            `update catalog.commercial_sku_reservations set product_id=$3, variant_id=$4, current_revision=2
          where tenant_id=$1 and normalized_code=$2`,
            [tenant, code, b, second.variant],
          );
        }),
      );
      // Another code of another Product is not part of this code's history.
      yield* reserveSku(admin, tenant, 'SKU-OTHER', other, unrelated.variant);
      yield* reviseSku(
        admin,
        { code: 'SKU-OTHER', kind: 'ASSIGN', number: 1, product: other, state: 'CURRENT', variant: unrelated.variant },
        tenant,
      );
      const before = yield* basis(runtime, tenant).pipe(Effect.flatMap(Effect.fromNullishOr), Effect.orDie);

      // A revision ahead of its head that names only Product B, whose head names only Product B too.
      yield* reviseSku(
        admin,
        { code, kind: 'RETIRE', number: 3, product: b, state: 'HISTORICAL', variant: second.variant },
        tenant,
      );
      const after = { epoch: (BigInt(before.epoch) + 1n).toString(), incarnation: before.incarnation };
      expect(yield* basis(runtime, tenant)).toEqual(after);
      const impacts = yield* admin.unsafe<{ epoch: string; family: string; impact_kind: string; product_id: string }>(
        `select epoch::text, family, impact_kind, product_id from catalog.search_source_impacts
      where tenant_id=$1 and (epoch > $2 or epoch is null) order by product_id`,
        [tenant, before.epoch],
      );
      expect(impacts).toEqual(
        [a, b].toSorted().map((product) => ({
          epoch: after.epoch,
          family: 'SKU',
          impact_kind: 'PRODUCT',
          product_id: product,
        })),
      );
    }),
  );

  suite.effect('settles concurrent SKU history against the preceding committed code history', () =>
    Effect.gen(function* concurrentSkuHistory() {
      const { a, admin, b, connectAdmin, runtime, tenant } = yield* setup();
      const head = yield* uuid;
      const other = yield* uuid;
      yield* addProduct(admin, tenant, b);
      yield* addProduct(admin, tenant, head);
      yield* addProduct(admin, tenant, other);
      const first = yield* seedVariantHead(admin, tenant, a);
      const second = yield* seedVariantHead(admin, tenant, b);
      const original = yield* seedVariantHead(admin, tenant, head);
      const unrelated = yield* seedVariantHead(admin, tenant, other);
      const code = 'SKU-CONCURRENT';
      yield* reserveSku(admin, tenant, code, head, original.variant);
      yield* reviseSku(
        admin,
        { code, kind: 'ASSIGN', number: 1, product: head, state: 'CURRENT', variant: original.variant },
        tenant,
      );
      yield* reserveSku(admin, tenant, 'SKU-UNRELATED', other, unrelated.variant);

      const before = yield* basis(runtime, tenant).pipe(Effect.flatMap(Effect.fromNullishOr), Effect.orDie);
      const writerOne = yield* connectAdmin();
      const writerTwo = yield* connectAdmin();
      const onePid = yield* backendPid(writerOne);
      const twoPid = yield* backendPid(writerTwo);
      const revisionWriter = Effect.fn('CatalogSearchSourceFence.revisionWriter')(function* revisionWriter(
        client: PgClient.PgClient,
        revision: Parameters<typeof reviseSku>[1],
        written: Deferred.Deferred<true>,
        commit: Deferred.Deferred<true>,
      ) {
        yield* client.withTransaction(
          Effect.gen(function* appendRevision() {
            yield* client.unsafe('set transaction isolation level read committed');
            yield* client.unsafe("set local statement_timeout = '10s'");
            yield* reviseSku(client, revision, tenant);
            yield* Deferred.succeed(written, true);
            yield* Deferred.await(commit);
          }),
        );
      });
      const writtenOne = yield* Deferred.make<true>();
      const writtenTwo = yield* Deferred.make<true>();
      const commitOne = yield* Deferred.make<true>();
      const commitTwo = yield* Deferred.make<true>();
      const one = yield* revisionWriter(
        writerOne,
        { code, kind: 'CORRECT', number: 2, product: a, state: 'CURRENT', variant: first.variant },
        writtenOne,
        commitOne,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(writtenOne).pipe(Effect.timeout('5 seconds'));
      const two = yield* revisionWriter(
        writerTwo,
        { code, kind: 'CORRECT', number: 3, product: b, state: 'CURRENT', variant: second.variant },
        writtenTwo,
        commitTwo,
      ).pipe(Effect.forkScoped);
      // Distinct revisions never contend on the revision PK. Writer one is holding only its
      // revision and the unchanged code head, with tenant epoch settlement still deferred.
      const blocker = admin.unsafe<{ blocked: boolean }>('select $1::int = any(pg_blocking_pids($2::int)) as blocked', [
        onePid,
        twoPid,
      ]);
      const blocked = yield* Effect.findFirst(Array.from({ length: 2048 }), () =>
        blocker.pipe(Effect.map(([row]) => row?.blocked === true)),
      );
      expect(Option.isSome(blocked)).toBe(true);
      yield* Deferred.succeed(commitOne, true);
      yield* Fiber.join(one);
      yield* Deferred.await(writtenTwo).pipe(Effect.timeout('5 seconds'));

      const impactsAfter = (epoch: string) =>
        admin.unsafe<{ epoch: string; family: string; impact_kind: string; position: string; product_id: string }>(
          `select epoch::text, family, impact_kind, impact_seq::text as position, product_id
        from catalog.search_source_impacts where tenant_id=$1 and (epoch > $2 or epoch is null) order by product_id`,
          [tenant, epoch],
        );
      const committed = { epoch: (BigInt(before.epoch) + 1n).toString(), incarnation: before.incarnation };
      expect(yield* basis(runtime, tenant)).toEqual(committed);
      const firstImpacts = yield* impactsAfter(before.epoch);
      const withoutPosition = (row: (typeof firstImpacts)[number]) => ({
        epoch: row.epoch,
        family: row.family,
        impact_kind: row.impact_kind,
        product_id: row.product_id,
      });
      expect(firstImpacts.map(withoutPosition)).toEqual(expectedSkuImpacts(committed.epoch, [head, a]));

      yield* Deferred.succeed(commitTwo, true);
      yield* Fiber.join(two);
      const settled = { epoch: (BigInt(committed.epoch) + 1n).toString(), incarnation: committed.incarnation };
      expect(yield* basis(runtime, tenant)).toEqual(settled);
      const secondImpacts = yield* impactsAfter(committed.epoch);
      expect(secondImpacts.map(withoutPosition)).toEqual(expectedSkuImpacts(settled.epoch, [head, a, b]));
      expect(
        secondImpacts.every((row) => firstImpacts.every((prior) => BigInt(row.position) > BigInt(prior.position))),
      ).toBe(true);
    }),
  );

  suite.effect('finds the pre-installation option edge and fences Unit retirement alone', () =>
    Effect.gen(function* unitAndBoundary() {
      const { a, admin, runtime, tenant, unit } = yield* setup(true);
      const page = { asOf: DateTime.makeUnsafe(optionStart), locale: 'en', productIds: [a], tenantId: tenant };
      const statements = catalogSearchMemberStatements(page);
      const dialect = new PgDialect();
      const read = <Family extends keyof CatalogSearchMemberRows>(family: Family) => {
        const { params, sql } = dialect.sqlToQuery(statements[family]);
        return admin.unsafe<CatalogSearchMemberRows[Family][number]>(sql, params);
      };
      const options = Effect.all({
        axisHeads: read('axisHeads'),
        packages: read('packages'),
        variants: read('variants'),
      }).pipe(
        Effect.map((rows) =>
          assembleCatalogSearchMembers(page, { ...rows, allowances: [], axes: [], localized: [], values: [] }),
        ),
      );
      expect(yield* options).toMatchObject({
        products: [{ members: [{ packages: [{ role: 'SELECTABLE_OPTION' }] }] }],
      });
      const inventory = admin.unsafe('select epoch::text from catalog.product_inventory_epochs where tenant_id=$1', [
        tenant,
      ]);
      const before = yield* basis(runtime, tenant);
      expect(before).toEqual({ epoch: '0', incarnation: CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION });
      expect(yield* epochRowCount(admin)).toBe(0);
      const inventoryBefore = yield* inventory;
      const [edges] = yield* runtime.withTransaction(
        defineScope(runtime, tenant).pipe(
          Effect.andThen(
            runtime.unsafe(
              `select
        catalog.search_source_next_boundary($1,$2::timestamptz - interval '1 microsecond') = $2::timestamptz as sees_edge,
        catalog.search_source_next_boundary($1,$2::timestamptz) is null as crossed`,
              [tenant, optionEdge],
            ),
          ),
        ),
      );
      expect(edges).toEqual({ crossed: true, sees_edge: true });
      expect(yield* basis(runtime, tenant)).toEqual(before);
      yield* admin.unsafe("update catalog.product_units set lifecycle_state='RETIRED' where unit_id=$1", [unit]);
      const retired = yield* basis(runtime, tenant);
      expect(retired?.epoch).toBe('1');
      expect(retired?.incarnation).not.toBe(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION);
      expect(retired?.incarnation).toMatch(randomIncarnation);
      expect(yield* epochRowCount(admin)).toBe(1);
      expect(
        yield* admin.unsafe(
          `select family, impact_kind, product_id from catalog.search_source_impacts where tenant_id=$1`,
          [tenant],
        ),
      ).toEqual([{ family: 'PACKAGE_OPTION_ROLE', impact_kind: 'SHARED_FAMILY', product_id: null }]);
      expect(yield* inventory).toEqual(inventoryBefore);
      expect(yield* options).toMatchObject({ products: [{ members: [{ packages: [{ role: 'PACKAGE_LEVEL' }] }] }] });
    }),
  );
});
