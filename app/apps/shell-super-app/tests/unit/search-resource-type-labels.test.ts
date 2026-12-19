import { readFileSync } from 'node:fs';

import { expect, test } from 'effect-rstest';

import { searchResourceTypeLabel, searchResourceTypeLabels } from '../../src/routes/search-resource-type-labels.ts';

interface Composition {
  readonly modules: readonly {
    readonly moduleId: string;
    readonly staffSearch: readonly { readonly unit: { readonly resourceType: string } }[];
  }[];
}

const composition: Composition = JSON.parse(
  readFileSync(new URL('../../../../topology/staff-search-composition.json', import.meta.url), 'utf-8'),
);
const resourceTypes = composition.modules.flatMap(({ staffSearch }) =>
  staffSearch.map(({ unit }) => unit.resourceType),
);

test('the composition names resource types to check', () => {
  expect(resourceTypes.length).toBeGreaterThan(50);
});

test('every resource type of the staff search composition has a Czech and an English label, never its raw key', () => {
  const missing = resourceTypes.filter((resourceType) => {
    const cs = searchResourceTypeLabel(resourceType, 'cs');
    const en = searchResourceTypeLabel(resourceType, 'en');
    return cs === undefined || en === undefined || cs === resourceType || en === resourceType || cs.includes('.');
  });
  expect(missing).toEqual([]);
});

test('no label is declared for a type the composition does not contain', () => {
  expect(Object.keys(searchResourceTypeLabels).filter((key) => !resourceTypes.includes(key))).toEqual([]);
});

test('a label follows the reader language and a type outside the composition has none', () => {
  expect(searchResourceTypeLabel('work.tasks.task', 'cs')).toBe('Úkol');
  expect(searchResourceTypeLabel('work.tasks.task', 'cs-CZ')).toBe('Úkol');
  expect(searchResourceTypeLabel('work.tasks.task', 'en')).toBe('Task');
  expect(searchResourceTypeLabel('finance.billing.invoice', 'cs')).toBe('Faktura');
  expect(searchResourceTypeLabel('unknown.module.thing', 'cs')).toBeUndefined();
});
