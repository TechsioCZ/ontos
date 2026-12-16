// The VAT classification as staff see it: the rate in force now, the next scheduled one, a classification the company
// has no rule for, and a company Tax gives no rate at all.
import { CZ_VAT_REDUCED, CZ_VAT_STANDARD, TaxRateViewSchema } from '@app/shared-contracts/cz-vat-classifications';
import type { TaxRateView } from '@app/shared-contracts/cz-vat-classifications';
import { DateTime, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  choiceAvailable,
  classificationChoice,
  classificationChoices,
  companyVatOf,
  noTaxRates,
  rateAt,
  ratePercentText,
  scheduledRateAfter,
  taxLabelsOf,
} from '../../src/routes/[lang]/provoz/produkty/product-tax-classification.ts';
import type { CompanyVat } from '../../src/routes/[lang]/provoz/produkty/product-tax-classification.ts';
import { translateIn } from './merchandise-translate.ts';

const rate = Schema.decodeSync(TaxRateViewSchema);
const at = (iso: string) => DateTime.makeUnsafe(iso);
const now = at('2026-11-12T10:00:00Z');

const standardNow = rate({
  code: CZ_VAT_STANDARD,
  effectiveFrom: '2024-01-01T00:00:00Z',
  effectiveTo: '2027-01-01T00:00:00Z',
  ratePercent: 21,
});
const standardNext = rate({ code: CZ_VAT_STANDARD, effectiveFrom: '2027-01-01T00:00:00Z', ratePercent: 23 });
const reducedNow = rate({ code: CZ_VAT_REDUCED, effectiveFrom: '2024-01-01T00:00:00Z', ratePercent: 12 });

/** A VAT payer with these rates, as the staff records read gives them. */
const payerVat = (rates: readonly TaxRateView[]): CompanyVat => ({ rates, regime: 'VAT_PAYER' });
const nonPayerVat: CompanyVat = { rates: [], regime: 'NON_PAYER' };

const cs = taxLabelsOf(translateIn('cs'));
const en = taxLabelsOf(translateIn('en'));

describe('rates of a classification', () => {
  it('picks the period in force: from its start up to, not including, its end', () => {
    const rates = [standardNow, standardNext];
    expect(rateAt(payerVat(rates), CZ_VAT_STANDARD, now)?.ratePercent).toBe(21);
    expect(rateAt(payerVat(rates), CZ_VAT_STANDARD, at('2026-12-31T23:59:59Z'))?.ratePercent).toBe(21);
    expect(rateAt(payerVat(rates), CZ_VAT_STANDARD, at('2027-01-01T00:00:00Z'))?.ratePercent).toBe(23);
    expect(rateAt(payerVat(rates), CZ_VAT_STANDARD, at('2023-12-31T23:59:59Z'))).toBeUndefined();
    expect(rateAt(payerVat(rates), CZ_VAT_REDUCED, now)).toBeUndefined();
  });

  it('finds the earliest scheduled period after now', () => {
    const later = rate({ code: CZ_VAT_STANDARD, effectiveFrom: '2028-01-01T00:00:00Z', ratePercent: 25 });
    expect(scheduledRateAfter(payerVat([later, standardNow, standardNext]), CZ_VAT_STANDARD, now)?.ratePercent).toBe(
      23,
    );
    expect(scheduledRateAfter(payerVat([standardNow, reducedNow]), CZ_VAT_STANDARD, now)).toBeUndefined();
  });

  it('offers both classifications in order, each with its current and next rate', () => {
    const choices = classificationChoices(payerVat([reducedNow, standardNext, standardNow]), now);
    expect(choices.map((choice) => choice.code)).toEqual([CZ_VAT_STANDARD, CZ_VAT_REDUCED]);
    expect(choices.map((choice) => choice.current?.ratePercent)).toEqual([21, 12]);
    expect(choices.map((choice) => choice.scheduled?.ratePercent)).toEqual([23, undefined]);
    expect(choices.every(choiceAvailable)).toBe(true);
  });

  it('a classification without a rule cannot be chosen; one with only a scheduled rule can', () => {
    expect(choiceAvailable(classificationChoice(payerVat([standardNow]), CZ_VAT_REDUCED, now))).toBe(false);
    const startsLater = classificationChoice(payerVat([standardNext]), CZ_VAT_STANDARD, now);
    expect(startsLater.current).toBeUndefined();
    expect(choiceAvailable(startsLater)).toBe(true);
  });

  it('a company Tax gives no rate at all (no VAT payer, or no rule yet) has none', () => {
    expect(noTaxRates(payerVat([]))).toBe(true);
    expect(noTaxRates(payerVat([reducedNow]))).toBe(false);
  });
});

describe('labels', () => {
  it('formats percent rates with a non-breaking space before the sign', () => {
    expect(ratePercentText(21)).toBe('21\u00A0%');
    expect(ratePercentText(10.5)).toBe('10,5\u00A0%');
  });

  it('hints a scheduled change only when the classification has a next rate', () => {
    const choice = classificationChoice(payerVat([standardNow, standardNext]), CZ_VAT_STANDARD, now);
    expect(cs.scheduled(choice)).toBeTruthy();
    expect(en.scheduled(choice)).toBeTruthy();
    expect(cs.scheduled(classificationChoice(payerVat([reducedNow]), CZ_VAT_REDUCED, now))).toBeUndefined();
  });
});

describe('a company that is not a VAT payer', () => {
  it('sells every classification at 0 %, offers both and schedules none', () => {
    expect(rateAt(nonPayerVat, CZ_VAT_REDUCED, now)?.ratePercent).toBe(0);
    expect(noTaxRates(nonPayerVat)).toBe(false);
    const choices = classificationChoices(nonPayerVat, now);
    expect(choices.map(choiceAvailable)).toEqual([true, true]);
    expect(choices.map((choice) => choice.current?.ratePercent)).toEqual([0, 0]);
    expect(cs.scheduled(classificationChoice(nonPayerVat, CZ_VAT_STANDARD, now))).toBeUndefined();
  });
});

describe('how current the company rates are', () => {
  it('says when Tax has not confirmed them yet, and when it last did once that is long ago', () => {
    expect(cs.confirmation({ rates: [standardNow], regime: 'VAT_PAYER', source: 'MIGRATION' }, now)).toBeTruthy();
    const recent = {
      confirmedAt: DateTime.subtract(now, { minutes: 5 }),
      rates: [standardNow],
      regime: 'VAT_PAYER' as const,
    };
    expect(cs.confirmation(recent, now)).toBeUndefined();
    expect(cs.confirmation({ rates: [standardNow], regime: 'VAT_PAYER' }, now)).toBeUndefined();
    const stale = { ...recent, confirmedAt: at('2026-11-12T07:30:00Z') };
    expect(cs.confirmation(stale, now)).toBeTruthy();
    expect(taxLabelsOf(translateIn('en')).confirmation(stale, now)).toBeTruthy();
  });

  it('says nothing about rates to a company that is not a VAT payer', () => {
    const nonPayer = { rates: [], regime: 'NON_PAYER' as const };
    expect(cs.confirmation({ ...nonPayer, source: 'MIGRATION' }, now)).toBeUndefined();
    expect(
      cs.confirmation({ ...nonPayer, confirmedAt: at('2026-11-12T07:30:00Z'), source: 'TAX' }, now),
    ).toBeUndefined();
  });

  it('tells the migrated rates from none at all, as the staff read states their source', () => {
    const migrated = companyVatOf({
      sellerVatRegime: Option.some('VAT_PAYER'),
      taxRates: [standardNow],
      taxRatesConfirmedAt: Option.none(),
      taxRatesSource: Option.some('MIGRATION'),
    });
    expect(cs.confirmation(migrated, now)).toBeTruthy();
    // Nothing stored: no rates to call unconfirmed; the form says instead that the company has no rate.
    const none = companyVatOf({
      sellerVatRegime: Option.none(),
      taxRates: [],
      taxRatesConfirmedAt: Option.none(),
      taxRatesSource: Option.none(),
    });
    expect(cs.confirmation(none, now)).toBeUndefined();
  });
});

describe('rates the server would refuse', () => {
  it('two periods in force at once, or a fractional rate, give no rate and name the reason', () => {
    const overlapping = rate({ code: CZ_VAT_STANDARD, effectiveFrom: '2026-01-01T00:00:00Z', ratePercent: 20 });
    const conflicting = payerVat([standardNow, overlapping]);
    expect(rateAt(conflicting, CZ_VAT_STANDARD, now)).toBeUndefined();
    expect(classificationChoice(conflicting, CZ_VAT_STANDARD, now).problem).toBe('RULE_CONFLICT');
    expect(cs.rateMissing(CZ_VAT_STANDARD, 'RULE_CONFLICT')).toBeTruthy();
    const fractional = payerVat([
      rate({ code: CZ_VAT_REDUCED, effectiveFrom: '2024-01-01T00:00:00Z', ratePercent: 10.5 }),
    ]);
    expect(rateAt(fractional, CZ_VAT_REDUCED, now)).toBeUndefined();
    expect(classificationChoice(fractional, CZ_VAT_REDUCED, now).problem).toBe('NOT_INTEGER');
    expect(cs.rateMissing(CZ_VAT_REDUCED, 'NOT_INTEGER')).toBeTruthy();
    expect(classificationChoice(payerVat([standardNow]), CZ_VAT_STANDARD, now).problem).toBeUndefined();
  });
});
