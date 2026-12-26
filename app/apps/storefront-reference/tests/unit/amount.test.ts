import { expect, it } from 'effect-rstest';

import { amountOf, quantityOf } from '../../src/storefront/amount.ts';

/** The spaces a language groups digits and separates the currency with, made ordinary ones. */
const written = (language: string, amount: string, currencyCode: string): string =>
  amountOf(language, amount, currencyCode).replaceAll(/\s/gu, ' ');

it('writes an amount as money in the page’s language', () => {
  expect(amountOf('cs', '120', 'CZK')).toContain('120');
  expect(amountOf('cs', '120', 'CZK')).toContain('Kč');
});

// P6: no rounding, ever. The currency's minor unit only ever adds zeros, never takes a digit away.
it('keeps every fraction digit the owner wrote, beyond the minor unit of the currency', () => {
  expect(written('en', '0.125', 'EUR')).toBe('€0.125');
  expect(written('cs', '0.125', 'EUR')).toBe('0,125 €');
  expect(written('cs', '120.456', 'CZK')).toBe('120,456 Kč');
  expect(written('en', '0.005', 'USD')).toBe('$0.005');
  expect(written('en', '1.23456', 'KWD')).toBe('KWD 1.23456');
});

it('keeps the fraction of an amount in a currency that has no minor unit, and writes none where none was stated', () => {
  expect(written('en', '120.5', 'JPY')).toBe('¥120.5');
  expect(written('en', '120', 'JPY')).toBe('¥120');
});

it('pads to the minor unit of the currency and keeps the trailing zeros the owner wrote', () => {
  expect(written('cs', '120', 'CZK')).toBe('120,00 Kč');
  expect(written('cs', '120.5', 'CZK')).toBe('120,50 Kč');
  expect(written('cs', '120.4500', 'CZK')).toBe('120,4500 Kč');
});

it('writes an amount no floating point number can hold digit for digit, grouped as the language does', () => {
  expect(written('en', '9007199254740993', 'USD')).toBe('$9,007,199,254,740,993.00');
  expect(written('cs', '123456789012345678.123456789', 'CZK')).toBe('123 456 789 012 345 678,123456789 Kč');
  expect(written('en', `0.${'1'.repeat(78)}`, 'USD')).toBe(`$0.${'1'.repeat(78)}`);
});

it('keeps zero and a sign as they were stated', () => {
  expect(written('en', '0', 'USD')).toBe('$0.00');
  expect(written('en', '0.000', 'USD')).toBe('$0.000');
  expect(written('en', '-1.005', 'USD')).toBe('-$1.005');
  expect(written('en', '-0', 'USD')).toBe('-$0.00');
});

it('shows an amount with more fraction digits than the runtime can format as the owner wrote it', () => {
  const long = `0.${'1'.repeat(101)}`;
  expect(amountOf('en', long, 'USD')).toBe(`${long} USD`);
});

// An older browser reads the string as a floating point number first: it must not show the number it read.
it('shows the owner’s string where the runtime formats a decimal string through a floating point number', () => {
  const format = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, 'format');
  if (format === undefined) {
    throw new Error('Intl.NumberFormat.prototype.format is defined');
  }
  Object.defineProperty(Intl.NumberFormat.prototype, 'format', {
    configurable: true,
    get: () => (value: string) => String(Number(value)),
  });
  try {
    expect(amountOf('en', '9007199254740993', 'USD')).toBe('9007199254740993 USD');
  } finally {
    Object.defineProperty(Intl.NumberFormat.prototype, 'format', format);
  }
});

it('shows the amount and the currency as the owner wrote them when the language or the currency cannot format them', () => {
  expect(amountOf('cs', '120', 'not-a-currency')).toBe('120 not-a-currency');
  expect(amountOf('not a language', '120', 'CZK')).toBe('120 CZK');
  expect(amountOf('cs', 'many', 'CZK')).toBe('many CZK');
  expect(amountOf('cs', '', 'CZK')).toBe(' CZK');
});

// The runtime's default language is not the page's: a server and a browser with other defaults would write other words
it('shows them as written for a well-formed language the runtime does not know, never in its default language', () => {
  expect(amountOf('zz', '120', 'CZK')).toBe('120 CZK');
});

it('writes a quantity with the decimal separator of the language and every digit the owner wrote, never rounded', () => {
  expect(quantityOf('cs', '1.5')).toBe('1,5');
  expect(quantityOf('cs', '1.30')).toBe('1,30');
  expect(quantityOf('en', '1.5')).toBe('1.5');
  expect(quantityOf('cs', '2')).toBe('2');
  expect(quantityOf('cs', '1000.25')).toBe('1000,25');
  // not a decimal, or a language the runtime cannot write: as the owner wrote it
  expect(quantityOf('cs', 'many')).toBe('many');
  expect(quantityOf('zz-invalid-tag-', '1.5')).toBe('1.5');
});
