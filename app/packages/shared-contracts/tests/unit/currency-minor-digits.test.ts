import { expect, it, rstest } from 'effect-rstest';

import { minorDigitsOf } from '../../src/currency-minor-digits.ts';

it('knows the minor digits of a currency and builds no formatter to say them again', () => {
  expect(['CZK', 'EUR', 'JPY', 'KWD'].map(minorDigitsOf)).toEqual([2, 2, 0, 3]);
  const formatted = rstest.spyOn(Intl.NumberFormat.prototype, 'formatToParts');
  try {
    expect(minorDigitsOf('PLN')).toBe(2);
    expect(formatted).not.toHaveBeenCalled();
  } finally {
    formatted.mockRestore();
  }
});

it('refuses a code that is not a currency code', () => {
  expect(() => minorDigitsOf('KORUNA')).toThrow(RangeError);
});
