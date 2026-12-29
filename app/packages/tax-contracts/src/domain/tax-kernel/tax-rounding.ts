import { Schema } from 'effect';

import { RevisionSchema } from './tax-domain-primitives.ts';
import {
  NonNegativeTaxExactRationalSchema,
  ZERO_TAX_EXACT_RATIONAL,
  addTaxExactRationals,
  roundHalfUpToMinorUnits,
  taxExactFractionOfPercent,
  isNonNegativeTaxExactRational,
  TaxExactRationalSchema,
  subtractTaxExactRationals,
  taxExactRationalFromMinorUnits,
  taxExactRationalsEqual,
} from './tax-exact-rational.ts';
import type { NonNegativeTaxExactRational, TaxExactRational } from './tax-exact-rational.ts';
import {
  CZK_MINOR_UNITS_PER_MAJOR_UNIT,
  TaxCurrencySchema,
  TaxMonetaryAmountSchema,
  publishedTaxAmountRoundedHalfUp,
  taxMonetaryAmountFromNonNegativeMinorUnits,
  taxMonetaryAmountMinorUnits,
} from './tax-monetary-amount.ts';
import type { TaxMonetaryAmount } from './tax-monetary-amount.ts';
import { TaxableSupplyUnitIdSchema } from './taxable-supply-unit.ts';

/**
 * Versioned CZK policy. Revision 1 rounded combined contributions. Revision 2 separates shipping VAT (ADR-0029),
 * an OntOS product policy separate from Pricing rounding; Accepted Tax Terms retain the revision used and another
 * currency needs its own policy (#935 F6, F20-F24, F56-F58; glossary Tax Rounding).
 */
export const TaxRoundingPolicySchema = Schema.Struct({
  currency: TaxCurrencySchema,
  mode: Schema.Literal('ROUND_HALF_UP'),
  precision: Schema.Literal('0.01'),
  revision: RevisionSchema.check(Schema.isLessThanOrEqualTo(2)),
});

export type TaxRoundingPolicy = typeof TaxRoundingPolicySchema.Type;

export const exactValueOf = (amount: TaxMonetaryAmount): TaxExactRational =>
  taxExactRationalFromMinorUnits(taxMonetaryAmountMinorUnits(amount), CZK_MINOR_UNITS_PER_MAJOR_UNIT);

/**
 * Tax rounding evidence of one Taxable Supply Unit: the exact pre-round contribution, the published amount at the
 * recorded policy boundary and `Tax rounding adjustment = published tax - exact tax`. The adjustment is Tax-owned
 * evidence only; it changes no basis, Pricing amount or other unit (#935 F25, F35-F44; #907 F106).
 */
export const TaxUnitRoundingEvidenceSchema = Schema.Struct({
  exactTaxContribution: NonNegativeTaxExactRationalSchema,
  publishedTaxAmount: TaxMonetaryAmountSchema,
  /** Revision 2 keeps the original unrounded contribution and this unit's share of the rounded shipping VAT. */
  shippingTax: Schema.optionalKey(
    Schema.Struct({ exact: NonNegativeTaxExactRationalSchema, published: TaxMonetaryAmountSchema }),
  ),
  taxableSupplyUnitId: TaxableSupplyUnitIdSchema,
  taxRoundingAdjustment: TaxExactRationalSchema,
  taxRoundingPolicy: TaxRoundingPolicySchema,
}).check(
  Schema.makeFilter(({ exactTaxContribution, publishedTaxAmount, shippingTax, taxRoundingPolicy }) => {
    if (shippingTax === undefined) {
      return (
        publishedTaxAmountRoundedHalfUp(exactTaxContribution).amount === publishedTaxAmount.amount ||
        'The published unit Tax amount must be ROUND_HALF_UP of the exact contribution at 0.01 CZK'
      );
    }
    const goods = subtractTaxExactRationals(exactTaxContribution, shippingTax.exact);
    if (taxRoundingPolicy.revision !== 2 || !isNonNegativeTaxExactRational(goods)) {
      return 'Separate shipping VAT requires revision 2 and a non-negative goods contribution';
    }
    const goodsTax = publishedTaxAmountRoundedHalfUp(NonNegativeTaxExactRationalSchema.make(goods));
    return (
      taxMonetaryAmountMinorUnits(publishedTaxAmount) ===
        taxMonetaryAmountMinorUnits(goodsTax) + taxMonetaryAmountMinorUnits(shippingTax.published) ||
      'Unit VAT must equal rounded goods VAT plus the allocated shipping VAT'
    );
  }),
  Schema.makeFilter(
    ({ exactTaxContribution, publishedTaxAmount, taxRoundingAdjustment }) =>
      taxExactRationalsEqual(
        taxRoundingAdjustment,
        subtractTaxExactRationals(exactValueOf(publishedTaxAmount), exactTaxContribution),
      ) || 'The Tax rounding adjustment must equal published Tax minus exact Tax',
  ),
);

export type TaxUnitRoundingEvidence = typeof TaxUnitRoundingEvidenceSchema.Type;

interface ShippingContribution {
  readonly exact: NonNegativeTaxExactRational;
  readonly id: string;
  readonly ratePercent: string;
}

/** Start with whole hellers and retain each fractional remainder for deterministic distribution. */
const shippingShare = ({ exact, id, ratePercent }: ShippingContribution) => {
  const rate = taxExactFractionOfPercent(ratePercent);
  const scaled = BigInt(exact.numerator) * CZK_MINOR_UNITS_PER_MAJOR_UNIT;
  const denominator = BigInt(exact.denominator);
  return {
    denominator,
    exact,
    floor: scaled / denominator,
    id,
    rateKey: `${rate.numerator}/${rate.denominator}`,
    remainder: scaled % denominator,
  };
};

type Share = ReturnType<typeof shippingShare>;

/** Largest remainders first. A stable unit identity breaks ties independently of the order of the request. */
const byRemainder = (a: Share, b: Share) => {
  const difference = b.remainder * a.denominator - a.remainder * b.denominator;
  if (difference === 0n) {
    if (a.id === b.id) {
      return 0;
    }
    return a.id < b.id ? -1 : 1;
  }
  return difference < 0n ? -1 : 1;
};

/** Round once per rate, then distribute those whole hellers for audit and later reversals. */
export const allocateShippingVat = (contributions: readonly ShippingContribution[]) => {
  const groups = new Map<string, Share[]>();
  for (const contribution of contributions) {
    const share = shippingShare(contribution);
    const group = groups.get(share.rateKey) ?? [];
    group.push(share);
    groups.set(share.rateKey, group);
  }
  const taxes = new Map<string, NonNullable<TaxUnitRoundingEvidence['shippingTax']>>();
  for (const group of groups.values()) {
    let sum = ZERO_TAX_EXACT_RATIONAL;
    let floorTotal = 0n;
    for (const share of group) {
      sum = addTaxExactRationals(sum, share.exact);
      floorTotal += share.floor;
    }
    const rounded = roundHalfUpToMinorUnits(
      NonNegativeTaxExactRationalSchema.make(sum),
      CZK_MINOR_UNITS_PER_MAJOR_UNIT,
    );
    const extras = rounded - floorTotal;
    for (const [index, share] of group.toSorted(byRemainder).entries()) {
      const minor = share.floor + (BigInt(index) < extras ? 1n : 0n);
      taxes.set(share.id, { exact: share.exact, published: taxMonetaryAmountFromNonNegativeMinorUnits(minor) });
    }
  }
  return taxes;
};
