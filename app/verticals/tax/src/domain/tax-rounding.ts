import { Array as Arr, Match, Option, Predicate, pipe } from 'effect';
import type { NonEmptyReadonlyArray } from 'effect/Array';

import type {
  TaxDecision,
  TaxDecisionUnit,
  TaxableBasisInterpretation,
} from '@app/tax-contracts/domain/tax-kernel/tax-decision';
import {
  NonNegativeTaxExactRationalSchema,
  ONE_TAX_EXACT_RATIONAL,
  ZERO_TAX_EXACT_RATIONAL,
  addTaxExactRationals,
  divideTaxExactRationals,
  multiplyTaxExactRationals,
  subtractTaxExactRationals,
  sumTaxExactRationals,
  taxExactFractionOfPercent,
} from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import type {
  NonNegativeTaxExactRational,
  TaxExactRational,
} from '@app/tax-contracts/domain/tax-kernel/tax-exact-rational';
import type { TaxAmountBasis } from '@app/tax-contracts/domain/tax-kernel/taxable-basis';
import {
  publishedTaxAmountRoundedHalfUp,
  sumTaxMonetaryAmounts,
} from '@app/tax-contracts/domain/tax-kernel/tax-monetary-amount';
import type { TaxDecisionTreatment } from './tax-treatment.ts';
import { allocateShippingVat, exactValueOf } from '@app/tax-contracts/domain/tax-kernel/tax-rounding';
import type { TaxRoundingPolicy, TaxUnitRoundingEvidence } from '@app/tax-contracts/domain/tax-kernel/tax-rounding';

/**
 * Exact § 37 písm. b) VAT of one amount at the given rate, respecting its explicit amount basis (PO decision D3 on
 * #907). GROSS carves VAT out of the customer-charged amount: `amount * r / (1 + r)`. NET multiplies the pre-Tax
 * base by the rate, unchanged from before D3. `1 + r` is always positive for a valid rate, so the division is
 * always exact; `Option.getOrThrow` cannot fail. Module-private: every caller goes through `exactTaxOfAmounts`.
 */
const exactVatOfAmount = (
  amount: NonNegativeTaxExactRational,
  amountBasis: TaxAmountBasis,
  rate: TaxExactRational,
): TaxExactRational =>
  amountBasis === 'NET'
    ? multiplyTaxExactRationals(amount, rate)
    : Option.getOrThrow(
        divideTaxExactRationals(
          multiplyTaxExactRationals(amount, rate),
          addTaxExactRationals(ONE_TAX_EXACT_RATIONAL, rate),
        ),
      );

/**
 * Exact § 37 písm. b) VAT of a set of (amount, amount basis) pairs under one Tax Decision treatment: a non-payer
 * owes none; a taxable treatment sums the exact VAT of each pair at its own recorded amount basis. This is the one
 * exact-tax function shared by Tax Decision contribution and Tax Correction arithmetic, so a later change to
 * `exactVatOfAmount` reaches both automatically (Unit 12 B1).
 */
export const exactTaxOfAmounts = (
  amounts: NonEmptyReadonlyArray<{
    readonly amount: NonNegativeTaxExactRational;
    readonly amountBasis: TaxAmountBasis;
  }>,
  treatment: TaxDecisionTreatment,
): NonNegativeTaxExactRational =>
  NonNegativeTaxExactRationalSchema.make(
    Match.value(treatment).pipe(
      Match.tag('SELLER_NOT_VAT_PAYER', () => ZERO_TAX_EXACT_RATIONAL),
      Match.tag('TAXABLE', ({ ratePercent }) => {
        const rate = taxExactFractionOfPercent(ratePercent);
        return sumTaxExactRationals(
          pipe(
            amounts,
            Arr.map(({ amount, amountBasis }) => exactVatOfAmount(amount, amountBasis, rate)),
          ),
        );
      }),
      Match.exhaustive,
    ),
  );

/**
 * Converts an exact amount between GROSS and NET under one Tax Decision treatment, at the original unit's own rate.
 * Identity when the bases already match or the seller is not a VAT payer (no VAT in a non-payer consideration).
 * Signed input is fine, so a negative correction delta converts the same way as a positive amount. `1 + r` is
 * always positive for a valid rate, so `Option.getOrThrow` on the GROSS → NET division cannot fail (Unit 11 rule).
 */
export const amountInBasis = (
  amount: TaxExactRational,
  from: TaxAmountBasis,
  to: TaxAmountBasis,
  treatment: TaxDecisionTreatment,
): TaxExactRational =>
  Match.value(treatment).pipe(
    Match.tag('SELLER_NOT_VAT_PAYER', () => amount),
    Match.tag('TAXABLE', ({ ratePercent }) => {
      if (from === to) {
        return amount;
      }
      const rate = taxExactFractionOfPercent(ratePercent);
      return from === 'GROSS'
        ? Option.getOrThrow(divideTaxExactRationals(amount, addTaxExactRationals(ONE_TAX_EXACT_RATIONAL, rate)))
        : multiplyTaxExactRationals(amount, addTaxExactRationals(ONE_TAX_EXACT_RATIONAL, rate));
    }),
    Match.exhaustive,
  );

export {
  TaxRoundingPolicySchema,
  TaxUnitRoundingEvidenceSchema,
} from '@app/tax-contracts/domain/tax-kernel/tax-rounding';
export type { TaxRoundingPolicy, TaxUnitRoundingEvidence } from '@app/tax-contracts/domain/tax-kernel/tax-rounding';

/** ADR-0029 revision 2: goods per unit, shipping VAT separately at 0.01 CZK per rate. */
export const LAUNCH_CZK_TAX_ROUNDING_POLICY: TaxRoundingPolicy = {
  currency: 'CZK',
  mode: 'ROUND_HALF_UP',
  precision: '0.01',
  revision: 2,
};

/**
 * Exact Tax contribution of one unit: the sum, without any rounding, of the exact § 37 písm. b) VAT of each
 * Taxable Basis component at its own recorded amount basis (goods, quantity and the exact shipping share), so it
 * is non-negative (#935 F12-F19, F53; #907 F97; PO decision D3 on #907).
 */
export const exactTaxContribution = (
  basis: TaxableBasisInterpretation,
  treatment: TaxDecisionTreatment,
): NonNegativeTaxExactRational => exactTaxOfAmounts(basis.components, treatment);

type ShippingTax = NonNullable<TaxUnitRoundingEvidence['shippingTax']>;

const shippingTaxes = (units: readonly TaxDecisionUnit[]) =>
  allocateShippingVat(
    units.flatMap(({ taxableBasisInterpretation, taxableSupplyUnit, treatment }) => {
      const component = taxableBasisInterpretation.components.find(Predicate.isTagged('SHIPPING_ALLOCATION'));
      if (component === undefined || !Predicate.isTagged(treatment, 'TAXABLE')) {
        return [];
      }
      return [
        {
          exact: exactTaxOfAmounts([component], treatment),
          id: taxableSupplyUnit.unitId,
          ratePercent: treatment.ratePercent,
        },
      ];
    }),
  );

const publishUnit = (
  unit: TaxDecisionUnit,
  policy: TaxRoundingPolicy,
  shippingTax: ShippingTax | undefined,
): TaxUnitRoundingEvidence => {
  const exact = exactTaxContribution(unit.taxableBasisInterpretation, unit.treatment);
  // Retain the unrounded contribution for audit. Only the allocated whole hellers enter published VAT.
  const publishedTaxAmount =
    shippingTax === undefined
      ? publishedTaxAmountRoundedHalfUp(exact)
      : sumTaxMonetaryAmounts([
          publishedTaxAmountRoundedHalfUp(
            NonNegativeTaxExactRationalSchema.make(subtractTaxExactRationals(exact, shippingTax.exact)),
          ),
          shippingTax.published,
        ]);
  const evidence = {
    exactTaxContribution: exact,
    publishedTaxAmount,
    taxableSupplyUnitId: unit.taxableSupplyUnit.unitId,
    taxRoundingAdjustment: subtractTaxExactRationals(exactValueOf(publishedTaxAmount), exact),
    taxRoundingPolicy: policy,
  };
  return shippingTax === undefined ? evidence : { ...evidence, shippingTax };
};

export const finalizeTaxDecisionUnits = (
  decision: Pick<TaxDecision, 'units'>,
  policy: TaxRoundingPolicy,
): NonEmptyReadonlyArray<TaxUnitRoundingEvidence> => {
  const shipping = policy.revision === 2 ? shippingTaxes(decision.units) : undefined;
  return pipe(
    decision.units,
    Arr.map((unit) => publishUnit(unit, policy, shipping?.get(unit.taxableSupplyUnit.unitId))),
  );
};

/** A single-unit decision is also the single-rate, single-share case. */
export const finalizeTaxableSupplyUnitTax = (
  unit: TaxDecisionUnit,
  policy: TaxRoundingPolicy,
): TaxUnitRoundingEvidence => finalizeTaxDecisionUnits({ units: [unit] }, policy)[0];
