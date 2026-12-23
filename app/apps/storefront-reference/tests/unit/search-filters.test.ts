import type { StorefrontSearchFilters } from '@app/storefront-foundation/render/view';
import { expect, it } from 'effect-rstest';

import { isValueSelected, toggleInStock, toggleValue, withRange } from '../../src/search/search-filters.ts';

const categoryA = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const categoryB = '5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f';
const brandA = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const attributeId = '7d1c6a4e-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
const valueIdA = '8e2d7b5f-3c4e-4f6a-9b0c-1d2e3f4a5b6c';
const unitId = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';

const none: StorefrontSearchFilters = {};

it('toggling a category twice gives back the original filters', () => {
  const key = { kind: 'category' } as const;
  const value = { categoryId: categoryA, kind: 'category' } as const;
  const once = toggleValue(none, key, value);
  expect(once).toEqual({ categoryIds: [categoryA] });
  expect(toggleValue(once, key, value)).toEqual(none);
});

it('appends a second category in click order', () => {
  const key = { kind: 'category' } as const;
  const first = toggleValue(none, key, { categoryId: categoryA, kind: 'category' });
  const second = toggleValue(first, key, { categoryId: categoryB, kind: 'category' });
  expect(second).toEqual({ categoryIds: [categoryA, categoryB] });
});

it('toggles brands separately from categories', () => {
  const key = { kind: 'brand' } as const;
  const filters = toggleValue(none, key, { brandId: brandA, kind: 'brand' });
  expect(filters).toEqual({ brandIds: [brandA] });
  expect(toggleValue(filters, key, { brandId: brandA, kind: 'brand' })).toEqual({});
});

it('keeps two values of one attribute in a single entry, in click order', () => {
  const key = { attributeId, kind: 'attribute' } as const;
  const filters = toggleValue(toggleValue(none, key, { kind: 'controlled', valueId: valueIdA }), key, {
    kind: 'text',
    text: 'nerez',
  });
  expect(filters).toEqual({
    attributes: [
      {
        attributeId,
        values: [
          { kind: 'controlled', valueId: valueIdA },
          { kind: 'text', text: 'nerez' },
        ],
      },
    ],
  });
});

it('removes the attribute entry when its last value is toggled off', () => {
  const key = { attributeId, kind: 'attribute' } as const;
  const value = { amount: '2.5', kind: 'measurement', unitId } as const;
  const filters = toggleValue(none, key, value);
  expect(filters).toEqual({ attributes: [{ attributeId, values: [value] }] });
  expect(toggleValue(filters, key, value)).toEqual({});
});

it('isValueSelected agrees with toggleValue', () => {
  const key = { attributeId, kind: 'attribute' } as const;
  const value = { kind: 'special', state: 'UNKNOWN' } as const;
  const filters = toggleValue(none, key, value);
  expect(isValueSelected(none, key, value)).toBe(false);
  expect(isValueSelected(filters, key, value)).toBe(true);
  expect(isValueSelected(toggleValue(filters, key, value), key, value)).toBe(false);

  const categoryKey = { kind: 'category' } as const;
  const category = { categoryId: categoryA, kind: 'category' } as const;
  expect(isValueSelected(none, categoryKey, category)).toBe(false);
  expect(isValueSelected(toggleValue(none, categoryKey, category), categoryKey, category)).toBe(true);
});

it('withRange sets the range of an attribute and a cleared range removes it', () => {
  const key = { attributeId, kind: 'attribute' } as const;
  const filters = toggleValue(none, key, { kind: 'controlled', valueId: valueIdA });
  const ranged = withRange(filters, attributeId, { min: '1', unitId });
  expect(ranged).toEqual({ attributes: [{ attributeId, range: { min: '1', unitId } }] });
  expect(withRange(ranged, attributeId)).toEqual(none);
});
it('keeps stock through a brand toggle and removes it independently', () => {
  const both = toggleValue(toggleInStock(none), { kind: 'brand' }, { brandId: brandA, kind: 'brand' });
  expect(both).toEqual({ brandIds: [brandA], stock: { inStock: true } });
  expect(toggleInStock(both)).toEqual({ brandIds: [brandA] });
});
