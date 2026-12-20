import { expect, it } from 'effect-rstest';
import { formatAxisValue } from '../../src/statistics/format-metric.ts';

it('labels only whole ticks on a count axis', () => {
  expect(Number(formatAxisValue(2, 'count'))).toBe(2);
  expect(formatAxisValue(1.5, 'count')).toBe('');
  expect(formatAxisValue(0.5, 'pieces')).toBe('');
});
