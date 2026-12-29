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

test('every composed search type has Czech and English labels, with no raw keys or extra types', () => {
  expect(resourceTypes).toContain('work.tasks.task');
  expect(Object.keys(searchResourceTypeLabels).toSorted()).toEqual([...new Set(resourceTypes)].toSorted());
  const missing = resourceTypes.filter((resourceType) => {
    const cs = searchResourceTypeLabel(resourceType, 'cs');
    const en = searchResourceTypeLabel(resourceType, 'en');
    return cs === undefined || en === undefined || cs === resourceType || en === resourceType || cs.includes('.');
  });
  expect(missing).toEqual([]);
});

test('a label follows the reader language and a type outside the composition has none', () => {
  expect(searchResourceTypeLabel('work.tasks.task', 'cs-CZ')).toBe('Úkol');
  expect(searchResourceTypeLabel('work.tasks.task', 'en-GB')).toBe('Task');
  expect(searchResourceTypeLabel('unknown.module.thing', 'cs')).toBeUndefined();
});
