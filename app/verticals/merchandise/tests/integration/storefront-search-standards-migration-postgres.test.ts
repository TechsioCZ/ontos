// The migration 20261231031000_storefront-search-standards runs while imports write. In a schema of its own: an import
// that has written the variants with the old function and still has the products to write is neither cancelled nor lost.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { technicalSearchText } from '@app/merchandise-storefront-contracts/search-text';
import { sql } from 'drizzle-orm';
import { Deferred, Effect, Fiber } from 'effect';
import { expect, it } from 'effect-rstest';

import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { catalogState, withMerchandise } from './support/merchandise-database.ts';

const schema = `search_standards_${randomUUID().replaceAll('-', '')}`;
const statementsOf = (name: string) =>
  readFileSync(new URL(`../../drizzle/${name}/migration.sql`, import.meta.url), 'utf-8')
    .replaceAll('"demo_merchandise"', `"${schema}"`)
    .split('--> statement-breakpoint');

/** A migration as the migrator runs it: its statements in order, in one transaction. */
const migrate = ({ db }: MerchandiseFixture, name: string) =>
  db.transaction((transaction) =>
    Effect.forEach(statementsOf(name), (statement) => transaction.execute(sql.raw(statement)), { discard: true }),
  );

const documentOf = (name: string) => `'${JSON.stringify({ name })}'::jsonb`;
const insertInto = (table: string, name: string) =>
  sql.raw(`insert into "${schema}"."${table}" (document) values (${documentOf(name)})`);

it.live('folds every stored text again, those of an import that is still writing included', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* migrateBesideImport() {
      const { db } = fixture;
      yield* Effect.addFinalizer(() =>
        db.execute(sql.raw(`drop schema if exists "${schema}" cascade`)).pipe(Effect.orDie),
      );
      yield* db.execute(sql.raw(`create schema "${schema}"`));
      yield* db.execute(sql.raw(`create table "${schema}".products (document jsonb not null, sku text)`));
      yield* db.execute(sql.raw(`create table "${schema}".product_variants (document jsonb not null)`));
      yield* migrate(fixture, '20261230125732_storefront-search-text');
      yield* db.execute(insertInto('products', 'Příruba EN-1092'));

      const written = yield* Deferred.make<boolean>();
      const importing = yield* db
        .transaction((transaction) =>
          Effect.gen(function* importProducts() {
            yield* transaction.execute(insertInto('product_variants', 'Šroub DIN-933 M8'));
            yield* Deferred.succeed(written, true);
            // Longer than PostgreSQL waits before it looks for a deadlock and cancels one side.
            yield* transaction.execute(sql`select pg_sleep(2)`);
            yield* transaction.execute(insertInto('products', 'Šroub ČSN 02 1101'));
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(written);
      yield* migrate(fixture, '20261231031000_storefront-search-standards');
      yield* Fiber.join(importing);

      const texts = yield* db.execute<{ storefront_text: string }>(
        sql.raw(`select storefront_text from "${schema}".products
          union all select storefront_text from "${schema}".product_variants`),
        'objects',
      );
      expect(texts.map((row) => row.storefront_text.trim()).toSorted()).toEqual(
        ['Příruba EN-1092', 'Šroub ČSN 02 1101', 'Šroub DIN-933 M8'].map(technicalSearchText).toSorted(),
      );
    }).pipe(Effect.scoped),
  ),
);
