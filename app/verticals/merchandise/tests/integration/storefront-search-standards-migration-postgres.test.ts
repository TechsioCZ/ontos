// The migration 20261231031000_storefront-search-standards on the real tables, in a database of its own: 21,000 products
// and 42,000 variants of one company and a few of another, while an import writes and an orphan spelling waits in each.
// It reports how long writers wait, from the lock to the commit.
import { technicalSearchText } from '@app/merchandise-storefront-contracts/search-text';
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import type { PgClient } from '@effect/sql-pg';
import { Deferred, Effect, Fiber, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { findPostgresFailure } from '../../../../packages/core-runtime/src/database/postgres-failure.ts';
import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { topLevelCommands } from '../../../../scripts/migration-convergence.mts';
import { readMigrations } from '../../../../scripts/migration-reader.mts';

const NAME = '20261231031000_storefront-search-standards';
const migrations = readMigrations(new URL('../../drizzle/', import.meta.url));
const position = migrations.findIndex(({ name }) => name === NAME);
const commandsOf = (index: number) => (migrations[index]?.statements ?? []).flatMap(topLevelCommands);

const company = { legalEntityId: randomUUID(), tenantId: randomUUID() };
const other = { legalEntityId: randomUUID(), tenantId: randomUUID() };
type Company = typeof company;

const PRODUCTS = 21_000;
/** One text in twenty names an EN standard, six times the share of the imported catalogue. */
const nameSql = `'Šroub se šestihrannou hlavou M' || i || ' × 30 ' ||
  case when i % 20 = 0 then 'DIN EN 14399-' || i else 'DIN 933' end`;
const descriptionSql = `repeat('Pevnostní šroub z uhlíkové oceli, pozinkovaný, pro ocelové konstrukce. ', 12)`;
const parametersSql = `jsonb_build_array(jsonb_build_object('label', 'Materiál', 'value', 'ocel 8.8', 'unit', ''),
  jsonb_build_object('label', 'Délka', 'value', '30', 'unit', 'mm'))`;

/** Products `from`..`to` with the given name and description, as SQL over their number `i`. */
const insertProducts = (
  { legalEntityId, tenantId }: Company,
  [from, to]: readonly [number, number],
  name: string,
  description = `''`,
) => `insert into demo_merchandise.products (tenant_id, legal_entity_id, id, active, archived, availability, category,
    created_at, updated_at, current_price_minor, gross_price_minor, document, has_photo, is_action, is_new,
    is_recommended, is_sale, low_stock, name, name_key, ordinal, published, search_text, sku, sku_key, stock_on_hand,
    stock_value_minor, tax_classification_code)
  select '${tenantId}', '${legalEntityId}', 'p' || i, true, false, 'IN_STOCK', 'Šrouby', now(), now(), 100, 121,
    jsonb_build_object('name', ${name}, 'description', ${description}, 'parameters', ${parametersSql},
      'taxClassificationCode', 'cz.vat.standard', 'vatRate', 21),
    false, false, false, false, false, false, ${name}, '', i, true, '', 'P' || i, 'p' || i, 1, 100, 'cz.vat.standard'
  from generate_series(${from}::int, ${to}::int) as i`;
const insertVariants = (
  { legalEntityId, tenantId }: Company,
  [from, to]: readonly [number, number],
  name: string,
  each = 1,
) => `insert into demo_merchandise.product_variants (tenant_id, legal_entity_id, product_id, position, variant_id, active,
    document, name, sku, price_minor, gross_price_minor, stock_on_hand, unit)
  select '${tenantId}', '${legalEntityId}', 'p' || i, n, 'v' || n, true,
    jsonb_build_object('name', ${name}, 'sku', 'P' || i || '-' || n, 'parameters', ${parametersSql}),
    ${name}, 'P' || i || '-' || n, 100, 121, 1, 'ks'
  from generate_series(${from}::int, ${to}::int) as i, generate_series(1, ${each}) as n`;

const seconds = (client: PgClient.PgClient) =>
  client
    .unsafe<{ at: number }>('select extract(epoch from clock_timestamp())::float8 as at')
    .pipe(Effect.map(([row]) => row?.at ?? Number.NaN));

/** The migration as the migrator runs it: every command in order, in one transaction. Seconds from lock to commit. */
const migrate = (client: PgClient.PgClient) =>
  Effect.gen(function* timedMigration() {
    const locked = yield* client.withTransaction(
      Effect.gen(function* runCommands() {
        let at = Number.NaN;
        for (const command of commandsOf(position)) {
          yield* client.unsafe(command);
          if (command.includes('DO $lock$')) {
            at = yield* seconds(client);
          }
        }
        return at;
      }),
    );
    return (yield* seconds(client)) - locked;
  });

/**
 * The migration run by an account that owns the tables but is bound by their row-level security. All of it, the account
 * included, rolls back. Answers the failure and the command it stopped at.
 */
const migrateBound = (client: PgClient.PgClient) =>
  Effect.gen(function* boundMigration() {
    const role = `search_standards_${randomUUID().replaceAll('-', '')}`;
    let stoppedAt = '';
    const failure = yield* client
      .withTransaction(
        Effect.gen(function* runCommandsBound() {
          for (const command of [
            `create role ${role} nosuperuser nobypassrls`,
            `grant usage, create on schema demo_merchandise to ${role}`,
            `alter table demo_merchandise.products owner to ${role}`,
            `alter table demo_merchandise.product_variants owner to ${role}`,
            `alter function demo_merchandise.storefront_search_text(jsonb, text, text) owner to ${role}`,
            `set local role ${role}`,
            ...commandsOf(position),
          ]) {
            stoppedAt = command;
            yield* client.unsafe(command);
          }
        }),
      )
      .pipe(Effect.flip);
    return { failure: Option.getOrUndefined(findPostgresFailure(failure)), stoppedAt };
  });

const database = Effect.gen(function* databaseBeforeMigration() {
  const { admin } = yield* loadDatabaseConnectionPair();
  const server = yield* makeTestPgClient(admin.connectionString, { maxConnections: 1 });
  const name = `search_standards_${randomUUID().replaceAll('-', '')}`;
  yield* Effect.acquireRelease(server.unsafe(`create database ${name}`), () =>
    server.unsafe(`drop database ${name} with (force)`).pipe(Effect.orDie),
  );
  const url = new URL(admin.connectionString);
  url.pathname = `/${name}`;
  const client = yield* makeTestPgClient(url.href, { maxConnections: 3 });
  for (let index = 0; index < position; index += 1) {
    yield* client.withTransaction(
      Effect.forEach(commandsOf(index), (command) => client.unsafe(command), { discard: true }),
    );
  }
  return client;
});

/** Everything but the search text, and where each row lies: a row written again lies elsewhere. */
const rowsOf = (client: PgClient.PgClient, columns: string) =>
  client.unsafe<{ rows: string }>(`select md5(string_agg(row, ',' order by row)) as rows from (
    select concat_ws('|', tenant_id, id, ${columns}, document, updated_at) as row from demo_merchandise.products
    union all select concat_ws('|', tenant_id, product_id, position, ${columns}, document)
      from demo_merchandise.product_variants) as stored`);

it.live(
  "folds every company's texts again within five seconds, beside an import that is still writing",
  () =>
    Effect.scoped(
      Effect.gen(function* migrateBesideImport() {
        const client = yield* database;
        yield* client.unsafe(insertProducts(company, [1, PRODUCTS], nameSql, descriptionSql));
        yield* client.unsafe(insertVariants(company, [1, PRODUCTS], nameSql, 2));
        const spellings = [
          'Příruba EN-1092',
          'Šroub dineniso4017',
          // A no-break space beside a plain one, before and after the sign.
          'Podložka 5 \u00A0× 10',
          'Podložka 5\u00A0 x\u00A0 10',
          'Podložka 5 × \u00A010',
        ];
        for (const [index, spelling] of spellings.entries()) {
          yield* client.unsafe(insertProducts(other, [index + 1, index + 1], `'${spelling}'`));
        }
        yield* client.unsafe('vacuum analyze demo_merchandise.products');
        yield* client.unsafe('vacuum analyze demo_merchandise.product_variants');
        const documents = yield* rowsOf(client, `''`);
        const texts = yield* rowsOf(client, 'storefront_text');

        // An administrator that cannot see every company's rows is told so and changes none of them.
        const bound = yield* migrateBound(client);
        expect(bound.failure).toMatchObject({ code: '42501' });
        expect(bound.stoppedAt).toContain('DO $work$');
        expect(yield* rowsOf(client, 'storefront_text')).toEqual(texts);

        // An import holds the variants until the migration waits for exactly them, then writes the products. The
        // migration must have let the products go by then, and must not only ever ask for the variants without waiting.
        const imported = [PRODUCTS + 1, PRODUCTS + 1] as const;
        const written = yield* Deferred.make<boolean>();
        const importing = yield* client
          .withTransaction(
            Effect.gen(function* importProducts() {
              yield* client.unsafe(insertVariants(other, imported, `'Šroub DIN-933 M8'`));
              yield* Deferred.succeed(written, true);
              yield* client.unsafe(`do $$ begin
                for i in 1..300 loop
                  if exists (select 1 from pg_locks where not granted
                      and relation = 'demo_merchandise.product_variants'::regclass) then
                    return;
                  end if;
                  perform pg_sleep(0.1);
                end loop;
                raise exception 'The migration never waited for the variants';
              end $$`);
              yield* client.unsafe(insertProducts(other, imported, `'Šroub ČSN 02 1101'`));
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(written);
        const held = yield* migrate(client);
        yield* Fiber.join(importing);
        yield* Effect.logInfo(
          `Writers waited ${held.toFixed(2)} s for ${NAME}: ${PRODUCTS} products, ${PRODUCTS * 2} variants`,
        );
        expect(held).toBeLessThan(5);

        // No stored text differs from what its document reads as now, in either company.
        expect(
          yield* client.unsafe(`select count(*)::int as stale from (
            select 1 from demo_merchandise.products where storefront_text <>
              demo_merchandise.storefront_search_text(document, sku, document->>'shortDescription')
            union all select 1 from demo_merchandise.product_variants where storefront_text <>
              demo_merchandise.storefront_search_text(document, document->>'sku', document->>'attributes')) as texts`),
        ).toEqual([{ stale: 0 }]);
        const names = yield* client.unsafe<{ name: string }>(
          `select split_part(storefront_text, chr(31), 1) as name from demo_merchandise.products
            where tenant_id = $1 order by ordinal`,
          [other.tenantId],
        );
        expect(names.map(({ name }) => name)).toEqual([...spellings, 'Šroub ČSN 02 1101'].map(technicalSearchText));

        // A company still reads only its own rows.
        yield* client.unsafe('grant usage on schema demo_merchandise to ontos_runtime');
        yield* client.unsafe('grant select on demo_merchandise.products to ontos_runtime');
        const visible = yield* client.withTransaction(
          Effect.gen(function* readAsOther() {
            yield* client.unsafe('set local role ontos_runtime');
            yield* client.unsafe(
              `select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', $2, true)`,
              [other.tenantId, other.legalEntityId],
            );
            return yield* client.unsafe('select distinct tenant_id::text as tenant from demo_merchandise.products');
          }),
        );
        expect(visible).toEqual([{ tenant: other.tenantId }]);

        // A second run writes no row.
        const places = yield* rowsOf(client, 'ctid');
        yield* migrate(client);
        expect(yield* rowsOf(client, 'ctid')).toEqual(places);

        // Nothing but the texts changed.
        for (const [table, key] of [
          ['product_variants', 'product_id'],
          ['products', 'id'],
        ] as const) {
          yield* client.unsafe(`delete from demo_merchandise.${table} where tenant_id = $1 and ${key} = $2`, [
            other.tenantId,
            `p${imported[0]}`,
          ]);
        }
        expect(yield* rowsOf(client, `''`)).toEqual(documents);
      }),
    ),
  180_000,
);
