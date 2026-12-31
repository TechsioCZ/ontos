import { memoize } from 'effect/Function';

const moneyLocale = Object.freeze({ language: 'cs-CZ' });
const digitsIn = ({ language }: typeof moneyLocale, currency: string) =>
  new Intl.NumberFormat(language, { currency, style: 'currency' })
    .formatToParts(0)
    .find(({ type }) => type === 'fraction')?.value.length ?? 0;

/**
 * The digits of every currency `Intl` knows, asked once, at the first question: a formatter takes tens of microseconds
 * to build, and one catalogue page converts tens of thousands of prices.
 */
const knownDigits = memoize(
  (locale: typeof moneyLocale): ReadonlyMap<string, number> =>
    new Map(Intl.supportedValuesOf('currency').map((currency) => [currency, digitsIn(locale, currency)] as const)),
);

/** How many minor-unit digits an amount in `currency` has: 2 for CZK, 0 for JPY. Throws on a malformed code. */
export const minorDigitsOf = (currency: string): number =>
  knownDigits(moneyLocale).get(currency) ?? digitsIn(moneyLocale, currency);
