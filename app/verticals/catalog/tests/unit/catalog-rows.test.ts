import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import type { attributeValueItems } from '../../src/database/schema.ts';
import { catalogRowLoads, wholeRow } from '../../src/persistence/catalog-rows.ts';
import type { CatalogRowMatch } from '../../src/persistence/catalog-rows.ts';

type Item = typeof attributeValueItems.$inferSelect;

const tenantId = '11111111-1111-4111-8111-111111111111';
const setOf = (index: number) => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`;

const item = (index: number, ordinal: number): Item => ({
  attributeDefinitionId: '33333333-3333-4333-8333-333333333333',
  attributeValueSetId: setOf(index),
  controlledAttributeValueId: null,
  numericValue: null,
  ordinal,
  specialState: null,
  tenantId,
  textValue: `${index}/${ordinal}`,
  unit: null,
  valueKind: 'TEXT',
});

const loadedItems = (items: readonly Item[], sets: readonly string[]) => {
  const loads = catalogRowLoads(tenantId);
  loads.add({
    coverages: [{ columns: ['attributeValueSetId'], keys: sets.map((set) => [set]) }],
    rows: items,
    table: 'attributeValueItems',
  });
  const rows = loads.rows(DateTime.makeUnsafe('2026-12-30T00:00:00.000Z'));
  return (match: CatalogRowMatch<'attributeValueItems'>) =>
    rows
      .read('attributeValueItems', match, () => Effect.succeed<Item[]>([]), wholeRow)
      .pipe(Effect.map((found) => found.map(({ textValue }) => textValue)));
};

// The load names its rows out of key order, as a statement ordered by another column does.
const read = loadedItems([item(2, 0), item(1, 0), item(2, 1), item(1, 1)], [setOf(1), setOf(2), setOf(3)]);

it.effect('answers a question from the rows of the keys it names, in the order of the load', () =>
  Effect.gen(function* loadedAnswers() {
    expect(yield* read({ attributeValueSetId: setOf(1), tenantId })).toEqual(['1/0', '1/1']);
    // Several keys keep the order of the load, whatever the order or repetition of the keys.
    expect(yield* read({ attributeValueSetId: [setOf(1), setOf(2), setOf(1)], tenantId })).toEqual([
      '2/0',
      '1/0',
      '2/1',
      '1/1',
    ]);
    // The other equalities of the question still decide among the rows of its key.
    expect(yield* read({ attributeValueSetId: setOf(2), ordinal: 1, tenantId })).toEqual(['2/1']);
    expect(yield* read({ attributeValueSetId: setOf(3), tenantId })).toEqual([]);
  }),
);

it.effect('leaves a question the load is not complete for to its own query', () =>
  Effect.gen(function* ownQueries() {
    const loads = catalogRowLoads(tenantId);
    loads.add({
      coverages: [{ columns: ['attributeValueSetId'], keys: [[setOf(1)]] }],
      rows: [item(1, 0)],
      table: 'attributeValueItems',
    });
    const rows = loads.rows(DateTime.makeUnsafe('2026-12-30T00:00:00.000Z'));
    const queried = (match: CatalogRowMatch<'attributeValueItems'>) =>
      rows.read(
        'attributeValueItems',
        match,
        () => Effect.succeed(['queried']),
        () => 'loaded',
      );
    expect(yield* queried({ attributeValueSetId: setOf(1), tenantId })).toEqual(['loaded']);
    expect(yield* queried({ attributeValueSetId: [setOf(1), setOf(2)], tenantId })).toEqual(['queried']);
    expect(yield* queried({ ordinal: 0, tenantId })).toEqual(['queried']);
    expect(yield* queried({ attributeValueSetId: setOf(1), tenantId: setOf(9) })).toEqual(['queried']);
  }),
);
