import { Schema } from 'effect';

/** A decimal number as an owner writes an amount: digits with an optional sign and fraction, and nothing else. */
const isDecimal = Schema.is(Schema.TemplateLiteral([Schema.Finite]).check(Schema.isPattern(/^-?\d+(?:\.\d+)?$/u)));

const asWritten = (amount: string, currencyCode: string): string => `${amount} ${currencyCode}`;

const fractionDigits = (digits: number) => ({ maximumFractionDigits: digits, minimumFractionDigits: digits });

/**
 * Whether this runtime formats the very digits of the string. One that reads the string as a floating point number first
 * would write another number for an amount such a number cannot hold.
 */
const keepsDigits = (amount: `${number}`, scale: number): boolean =>
  new Intl.NumberFormat('en-US', { ...fractionDigits(scale), useGrouping: false }).format(amount) === amount;

/**
 * The amount in the language's own way of writing money, with every fraction digit the owner wrote: the minor unit of the
 * currency only ever adds zeros. The string itself is formatted, never a number made of it. An amount that is no decimal
 * number, one the runtime cannot write digit for digit, and a language or a currency it cannot format are shown as the
 * owner wrote them (a language it does not know is one: the runtime's default language is never used in its place): a
 * price is never rounded, and one the owner states never turns a good page into a failed one.
 */
export const amountOf = (language: string, amount: string, currencyCode: string): string => {
  if (!isDecimal(amount)) {
    return asWritten(amount, currencyCode);
  }
  const [, fraction = ''] = amount.split('.');
  const scale = fraction.length;
  const money = { currency: currencyCode, style: 'currency' } as const;
  try {
    const minorUnit = new Intl.NumberFormat(language, money).resolvedOptions().minimumFractionDigits ?? 0;
    return Intl.NumberFormat.supportedLocalesOf(language).length > 0 && keepsDigits(amount, scale)
      ? new Intl.NumberFormat(language, { ...money, ...fractionDigits(Math.max(scale, minorUnit)) }).format(amount)
      : asWritten(amount, currencyCode);
  } catch {
    return asWritten(amount, currencyCode);
  }
};

/**
 * A quantity as the language writes a number, every digit the owner wrote and none added or taken (grouping off, so that a
 * quantity is never read as a price): `1.5` is `1,5` in Czech. What is no decimal number, or a language the runtime cannot
 * write, is shown as the owner wrote it.
 */
export const quantityOf = (language: string, quantity: string): string => {
  if (!isDecimal(quantity)) {
    return quantity;
  }
  const [, fraction = ''] = quantity.split('.');
  const scale = fraction.length;
  try {
    return Intl.NumberFormat.supportedLocalesOf(language).length > 0 && keepsDigits(quantity, scale)
      ? new Intl.NumberFormat(language, { ...fractionDigits(scale), useGrouping: false }).format(quantity)
      : quantity;
  } catch {
    return quantity;
  }
};
