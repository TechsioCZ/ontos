import { readdirSync, statSync } from 'node:fs';
import { expect, it } from 'effect-rstest';

it('bounds Czech dictionary payload size for the backend remote', () => {
  const directory = new URL('../../../../packages/core-runtime/src/search/lexical/morphology/', import.meta.url);
  const sizes = readdirSync(directory)
    .filter((name) => /^cs-data-v\d+(?:-part-\d+)?\.ts$/u.test(name))
    .map((name) => statSync(new URL(name, directory)).size);
  expect(sizes.length).toBeGreaterThan(0);
  expect(Math.max(...sizes)).toBeLessThan(1_000_000);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThan(2_000_000);
});
