import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { loadModule, parseSync } from 'libpg-query';
import { PriceListItemsSchema, PriceListTargetSchema } from '../../shared/apis/records.ts';
import { merchandiseRelations } from '../../src/database/schema.ts';
import { priceListTargets } from '../../src/services/merchandise-queries.ts';

const ref = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number) => ({ catalogProductId: ref(100), catalogVariantId: ref(n), skus: [`00${n}`, `CAT-${n}`] });
const page = Array.from({ length: 50 }, (_, index) => item(index + 1));

it('bounds a page of distinct Catalog variants and excludes path segments from product targets', () => {
  const accepts = Schema.is(Schema.toEncoded(PriceListItemsSchema));
  expect(accepts(page)).toBe(true);
  expect(accepts([...page, item(51)])).toBe(false);
  expect(accepts([])).toBe(false);
  expect(accepts([item(1), item(1)])).toBe(false);
  expect(accepts([{ ...item(1), skus: [] }])).toBe(false);
  expect(accepts([{ ...item(1), catalogVariantId: 'CAT-1' }])).toBe(false);
  expect(Schema.is(Schema.toEncoded(PriceListTargetSchema))({ catalogVariantId: ref(1), productId: '..' })).toBe(false);
});

const fullPage = Schema.decodeSync(PriceListItemsSchema)(page);

it.effect('reads a full page in one parameterized PostgreSQL SELECT and decodes both kinds of destination', () =>
  Effect.gen(function* readPage() {
    yield* Effect.promise(() => loadModule());
    const statements: { params: readonly unknown[]; sql: string }[] = [];
    const services = yield* Layer.build(
      scriptedPgClientLayer(
        Effect.succeed(
          testSqlConnection((sql, params) => {
            statements.push({ params, sql });
            return Effect.succeed([
              { catalogVariantId: ref(1), productId: '001', variantId: null },
              { catalogVariantId: ref(50), productId: 'group', variantId: '0002 + green' },
            ]);
          }),
        ),
      ).pipe(Layer.provide(Reactivity.layer)),
    );
    const db = yield* makeWithDefaults({ relations: merchandiseRelations }).pipe(
      Effect.provideService(PgClient.PgClient, Context.get(services, PgClient.PgClient)),
    );
    const scope = { legalEntityId: ref(200), tenantId: ref(300) };
    const targets = yield* priceListTargets(db, scope, fullPage);
    expect(targets).toEqual([
      { catalogVariantId: ref(1), productId: '001' },
      { catalogVariantId: ref(50), productId: 'group', variantId: '0002 + green' },
    ]);
    expect(statements).toHaveLength(1);
    const [statement] = statements;
    expect(parseSync(statement?.sql ?? '').stmts).toMatchObject([
      {
        stmt: {
          SelectStmt: {
            fromClause: [{ RangeSubselect: { subquery: { SelectStmt: { all: true, op: 'SETOP_UNION' } } } }],
          },
        },
      },
    ]);
    expect(statement?.params).toEqual(
      expect.arrayContaining([scope.tenantId, scope.legalEntityId, ref(100), ref(1), ref(50), '001', 'cat-50']),
    );
  }),
);
