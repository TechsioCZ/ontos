import { expect, it } from 'effect-rstest';
import { DEFAULT_SORT, SORTS, sortSelectItems } from '../../src/routes/[lang]/provoz/produkty/select-items.ts';

const labelOf = (path: string) => `label:${path}`;

it('offers the default and every sort option with a label for the hidden native option', () => {
  const items = sortSelectItems(labelOf);
  expect(items.map((item) => item.value)).toEqual([DEFAULT_SORT, ...SORTS]);
  expect(items.map((item) => item.label)).toEqual(
    ['sort.default', ...SORTS.map((sort) => `sort.${sort}`)].map(labelOf),
  );
  for (const item of items) {
    expect(item.displayValue).toBe(item.label);
    expect(item.displayValue).not.toBe(item.value);
  }
});
