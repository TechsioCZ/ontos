import { BigDecimal, Option, Result } from 'effect';

import { isXmlRepresentable } from '../domain/xml-text.ts';
import type { FieldNote } from '../offers/descriptive.ts';
import type { FormatRefusalReason } from '../offers/exclusion.ts';
import { textElement } from './xml.ts';
import type { XmlElement } from './xml.ts';

/*
 * The checks every recipient mapper applies to one field (#1732). A required field that is missing, too long, malformed
 * or not carryable in XML makes this one offer ineligible for this format; an optional one is left out and reported. A
 * value is never truncated, padded, rounded, translated or replaced by a default: a limit that is exceeded is reported.
 */

export interface FieldRule {
  readonly maxLength: number | undefined;
  readonly name: string;
  readonly pattern: RegExp | undefined;
  readonly required: boolean;
}

/** A field rule; a limit or a pattern is left out by not passing it. */
export const fieldRule = (name: string, required: boolean, maxLength?: number, pattern?: RegExp): FieldRule => ({
  maxLength,
  name,
  pattern,
  required,
});

export interface FieldSpec {
  readonly raw: string | undefined;
  readonly rule: FieldRule;
  readonly tag: string;
}

export interface FormatRefusal {
  readonly detail: string;
  readonly reason: FormatRefusalReason;
}

/** For a format with no field for it: an item stated as anything but new would be listed as new. */
export const conditionRefusal = (condition: string | undefined): FormatRefusal | undefined =>
  condition === undefined || condition === 'NEW'
    ? undefined
    : {
        detail: 'the format has no verified field for this condition; an item is never listed as new by omission',
        reason: 'CONDITION_NOT_MAPPED',
      };

export interface AssembledFields {
  readonly elements: readonly XmlElement[];
  readonly notes: readonly FieldNote[];
}

/** Why a present value cannot be used, or nothing when it can. */
const problemOf = (rule: FieldRule, value: string): FormatRefusal | undefined => {
  if (!isXmlRepresentable(value)) {
    return {
      detail: `${rule.name} holds a character that XML 1.0 cannot carry`,
      reason: 'FIELD_NOT_XML_REPRESENTABLE',
    };
  }
  if (rule.maxLength !== undefined && (value.match(/./gsu) ?? []).length > rule.maxLength) {
    return {
      detail: `${rule.name} is longer than the recipient's ${String(rule.maxLength)} characters`,
      reason: 'FIELD_LIMIT_EXCEEDED',
    };
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    return { detail: `${rule.name} does not have the form the recipient requires`, reason: 'FIELD_INVALID' };
  }
  return undefined;
};

/** Turns the specified fields into elements, in the order given, or into the one refusal of a required field. */
export const assembleFields = (specs: readonly FieldSpec[]): Result.Result<AssembledFields, FormatRefusal> => {
  const elements: XmlElement[] = [];
  const notes: FieldNote[] = [];
  for (const { raw, rule, tag } of specs) {
    const present = raw === undefined || raw.trim() === '' ? undefined : raw;
    if (present === undefined) {
      if (rule.required) {
        return Result.fail({
          detail: `${rule.name} is required and no owner states it`,
          reason: 'REQUIRED_FIELD_MISSING',
        });
      }
      continue;
    }
    const problem = problemOf(rule, present);
    if (problem === undefined) {
      elements.push(textElement(tag, present));
    } else if (rule.required) {
      return Result.fail(problem);
    } else {
      notes.push({ field: rule.name, reason: problem.detail });
    }
  }
  return Result.succeed({ elements, notes });
};

/**
 * `120`, `120.5` and `120.5000` become `120.00`, `120.50` and `120.50`. The recipients take at most two decimals, and a
 * third non-zero decimal cannot be shown without rounding, which would change the price; it is refused instead.
 */
export const formatPrice = (gross: string): Result.Result<string, FormatRefusal> => {
  const [whole = '0', fraction = ''] = gross.split('.');
  const padded = fraction.padEnd(4, '0');
  if (/[1-9]/u.test(padded.slice(2))) {
    return Result.fail({
      detail: 'the owner price has more than two decimals and the recipient would round it',
      reason: 'PRICE_PRECISION_EXCEEDS_RECIPIENT',
    });
  }
  return Result.succeed(`${whole.replace(/^0+(?=\d)/u, '')}.${padded.slice(0, 2)}`);
};

const amountOf = (amount: string) => Option.getOrThrow(BigDecimal.fromString(amount));

/**
 * Whether the reduction from `reference` to `price` is a share of the reference a recipient shows as a discount: from
 * `least` to `most` per cent, both ends included only where the recipient includes them.
 */
export const isShownDiscount = (
  reference: string,
  price: string,
  { inclusive, least, most }: { readonly inclusive: boolean; readonly least: string; readonly most: string },
): boolean => {
  const full = amountOf(reference);
  const saved = full.pipe(BigDecimal.subtract(amountOf(price)), BigDecimal.multiply(amountOf('100')));
  const [low, high] = [BigDecimal.multiply(full, amountOf(least)), BigDecimal.multiply(full, amountOf(most))];
  return inclusive
    ? BigDecimal.isGreaterThanOrEqualTo(saved, low) && BigDecimal.isLessThanOrEqualTo(saved, high)
    : BigDecimal.isGreaterThan(saved, low) && BigDecimal.isLessThan(saved, high);
};

/**
 * Whether the offer's quantity basis is exactly one unit, which is what Heureka and Zbozi.cz can state: one price for one
 * sold product. The Unit is free text of the Catalog (`piece`, `pack`, `kg`, ...), so no unit is special-cased: one of
 * anything is one sold product, and any other amount (5 pieces, 0.5 kg, 2 metres) is a quantity basis these formats have
 * no field for and a price is never divided. The amount has one canonical spelling (`1` is the only way to write one).
 */
export const isOneSoldUnit = (quantity: { readonly amount: string }): boolean => quantity.amount === '1';

/**
 * Whether a GTIN begins with a prefix Google rejects: 02 and 04 (restricted distribution), 2 (in-store use, 200 to 299)
 * and 98 and 99 (coupons and refunds). The prefixes are those of the GTIN-13 form, so the code is left-padded with zeros to
 * 13 digits first: a GTIN-12 (UPC-A) `412345678903` is `0412345678903` and restricted, while `021234567893` is
 * `0021234567893` and `981234567890` is `0981234567890`, which Google does not list. A GTIN-14 is judged by the GTIN-13
 * behind its indicator digit. The code stays as the Catalog stated it; no digit is added or removed in the document.
 */
export const hasRestrictedGtinPrefix = (gtin: string): boolean =>
  /^(?:02|04|2|98|99)/u.test(gtin.length === 14 ? gtin.slice(1) : gtin.padStart(13, '0'));

/** Whether the language is Czech, in any of its regional forms. */
export const isCzech = (language: string): boolean => language === 'cs' || language.startsWith('cs-');
