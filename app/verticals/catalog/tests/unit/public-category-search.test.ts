import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { readPublicCategoryMatches } from '../../src/persistence/catalog-search-source-batch.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const category = (suffix: number) => uuid('c2222222', suffix);
const categoryType = 'commerce.catalog.product-category';
const instant = '2026-12-04T10:11:12.345Z';
const role = 'catalog_test_admin';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:public-category-search-test:run:1',
    authMethod: 'system',
    principalId: uuid('f1111111', 1),
    tenantId,
  }),
  correlationId: 'public-category-search-test',
};

interface Fixture {
  readonly grants: readonly { readonly field: string; readonly id: string; readonly use: string }[];
  /** The labels that answer the query, in the order the database ranks them. */
  readonly labels: readonly { readonly id: string; readonly label: string }[];
}

const grantRow = ({ field, id, use }: Fixture['grants'][number], index: number) => ({
  attributeDefinitionId: null,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  field,
  grantId: uuid('81111111', index + 1),
  inWindow: true,
  language: field === 'CATEGORY_LABEL' ? 'cs' : null,
  memberVariantId: null,
  resourceId: id,
  resourceType: categoryType,
  revision: 1,
  scope: 'B2C_GUEST_DISCOVERY',
  state: 'GRANTED',
  use,
});
const labelHead = ({ id, label }: Fixture['labels'][number], index: number) => ({
  label,
  labelId: uuid('83333333', index + 1),
  locale: 'cs',
  resourceId: id,
  resourceType: categoryType,
  revision: 1,
  state: 'APPROVED',
});

const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const familyOf = (sql: string) => /\/\* catalog-search-source (?<family>[\w.-]+) \*\//u.exec(sql)?.groups?.['family'];

const search = (fixture: Fixture, query: string, limit = 24) => {
  const families: string[] = [];
  const rowsOf = (family: string, params: readonly unknown[]): readonly object[] => {
    if (family === 'category-candidates') {
      // The candidate statement ends with its page: `limit $n offset $m`.
      const [pageSize, offset] = params.slice(-2).map(Number);
      return fixture.labels
        .map(({ id, label }, index) => ({ categoryId: id, label, position: index + 1 }))
        .slice(offset, (offset ?? 0) + (pageSize ?? 0));
    }
    return family === 'category-grants' ? fixture.grants.map(grantRow) : fixture.labels.map(labelHead);
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    const text = sql.replaceAll(/\s+/gu, ' ');
    if (!text.includes('"catalog"') && !text.includes('clock_timestamp')) {
      if (text.includes('current_setting')) {
        return Effect.succeed([{ legal_entity_id: '', role, tenant_id: tenantId }]);
      }
      return Effect.succeed(text.includes('current_user') ? [{ role }] : []);
    }
    const family = familyOf(text);
    if (family !== undefined) {
      families.push(family);
      return Effect.succeed(rowsOf(family, params).map((row) => positional([row])));
    }
    return Effect.succeed(
      text.includes('search_source_basis')
        ? [positional([uuid('c1111111', 1), '0', null, '41'])]
        : [positional([instant])],
    );
  };
  const layer = scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(
    Layer.provideMerge(Reactivity.layer),
  );
  return Effect.gen(function* transact() {
    const db = yield* makeWithDefaults();
    const matches = yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(
        Effect.flatMap((executor: ScopedTransactionExecutor) =>
          readPublicCategoryMatches(executor, { limit, locale: 'cs', query, wordPrefix: true }),
        ),
      ),
    );
    return { families, matches };
  }).pipe(Effect.provide(layer));
};

const published = (id: string) => [
  { field: 'CATEGORY_IDENTITY', id, use: 'DISPLAY' },
  { field: 'CATEGORY_LABEL', id, use: 'DISPLAY' },
  { field: 'CATEGORY_LABEL', id, use: 'MATCH' },
];

describe('public Category search', () => {
  it.effect('answers only Categories whose identity and label the public profile publishes, best match first', () =>
    Effect.gen(function* answersPublished() {
      const { families, matches } = yield* search(
        {
          grants: [
            ...published(category(1)),
            // Identity shown only as a facet value: never a hit.
            { field: 'CATEGORY_IDENTITY', id: category(2), use: 'FACET' },
            { field: 'CATEGORY_LABEL', id: category(2), use: 'DISPLAY' },
            { field: 'CATEGORY_LABEL', id: category(2), use: 'MATCH' },
            // Label found but not shown: never a hit.
            { field: 'CATEGORY_IDENTITY', id: category(3), use: 'DISPLAY' },
            { field: 'CATEGORY_LABEL', id: category(3), use: 'MATCH' },
            ...published(category(4)),
            ...published(category(5)),
          ],
          labels: [
            { id: category(5), label: 'Židle' },
            { id: category(2), label: 'Jídelní židle' },
            { id: category(1), label: 'Kancelářské židle' },
            { id: category(3), label: 'Zahradní židle' },
          ],
        },
        'zidle',
      );
      expect(matches).toEqual([
        { categoryId: category(5), title: 'Židle' },
        { categoryId: category(1), title: 'Kancelářské židle' },
      ]);
      expect(families).toEqual(['category-candidates', 'category-grants', 'category-label-heads']);
    }),
  );

  it.effect('reads no authority when no label answers the query', () =>
    Effect.gen(function* noAnswer() {
      expect(yield* search({ grants: published(category(1)), labels: [] }, 'stůl')).toEqual({
        families: ['category-candidates'],
        matches: [],
      });
    }),
  );

  it.effect('decides only the candidate pages a short answer needs, and keeps the limit', () =>
    Effect.gen(function* pagedAnswer() {
      // Twenty matching labels: a two-item typeahead reads one page of eight and decides only those.
      const ids = Array.from({ length: 20 }, (_, index) => category(index + 1));
      const labels = ids.map((id, index) => ({ id, label: `Židle ${String(index + 1)}` }));
      const everyone = yield* search({ grants: ids.flatMap(published), labels }, 'židle', 2);
      expect(everyone.matches).toEqual([
        { categoryId: category(1), title: 'Židle 1' },
        { categoryId: category(2), title: 'Židle 2' },
      ]);
      expect(everyone.families).toEqual(['category-candidates', 'category-grants', 'category-label-heads']);
      // When the first page publishes too few, the next page is read until the limit is met.
      const late = yield* search({ grants: ids.slice(9).flatMap(published), labels }, 'židle', 2);
      expect(late.matches).toEqual([
        { categoryId: category(10), title: 'Židle 10' },
        { categoryId: category(11), title: 'Židle 11' },
      ]);
      expect(late.families).toEqual([
        'category-candidates',
        'category-grants',
        'category-label-heads',
        'category-candidates',
        'category-grants',
        'category-label-heads',
      ]);
    }),
  );
});
