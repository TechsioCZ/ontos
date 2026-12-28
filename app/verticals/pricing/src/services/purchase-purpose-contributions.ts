import type { PricingCommercialTotalReady } from '@app/pricing-contracts/domain/commercial-total';
import type { PurchasePurposeContribution } from '@app/pricing-contracts/domain/purchase-purpose-pricing';

interface ExactDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

const exactDecimalOf = (value: string): ExactDecimal => {
  const negative = value.startsWith('-');
  const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const magnitude = BigInt(`${integer}${fraction}`);
  return { coefficient: negative ? -magnitude : magnitude, scale: fraction.length };
};

const decimalString = ({ coefficient, scale }: ExactDecimal): string => {
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
  const integer = digits.slice(0, digits.length - scale);
  const body = scale === 0 ? integer : [integer, digits.slice(digits.length - scale)].join('.');
  return negative ? `-${body}` : body;
};

/** The exact sum of signed decimal strings, without binary floating point. */
const sumDecimals = (values: readonly string[]): string => {
  const parsed = values.map(exactDecimalOf);
  const scale = Math.max(0, ...parsed.map((value) => value.scale));
  return decimalString({
    coefficient: parsed.reduce((sum, value) => sum + value.coefficient * 10n ** BigInt(scale - value.scale), 0n),
    scale,
  });
};

const isZeroDecimal = (value: string): boolean => exactDecimalOf(value).coefficient === 0n;

/**
 * The contributions behind each published line, from the very composition the amounts come from: the base value, the
 * commercial fees, the Pricing-owned discounts (line and whole-purchase), the Promotion allocation, the zero-floor
 * adjustment and the publication rounding. A family that contributed nothing to a line is not stated for it.
 */
export const contributionsOf = (ready: PricingCommercialTotalReady): readonly PurchasePurposeContribution[] =>
  ready.sourceEvidence.preRound.lines.flatMap(({ composition, floorEvaluation }) => {
    const { occurrenceId } = composition.feeCalculation.input;
    const rounding = ready.publishedLines.find((line) => line.occurrenceId === occurrenceId)?.roundingAdjustment;
    const amounts = [
      ['BASE_PRICE', composition.unitPriceCalculation.baseLineValue.amount],
      ['COMMERCIAL_FEE', composition.feeCalculation.contributionTotal.amount],
      [
        'PRICING_DISCOUNT',
        sumDecimals([
          ...composition.lineDiscountContributions.map(({ amount }) => amount.amount),
          ...(composition.wholePurchaseAllocation === undefined
            ? []
            : [composition.wholePurchaseAllocation.amount.amount]),
        ]),
      ],
      ['PROMOTION_ALLOCATION', composition.promotionAllocation?.amount.amount],
      ['ZERO_FLOOR_ADJUSTMENT', floorEvaluation.floorAdjustment.amount],
      ['ROUNDING_ADJUSTMENT', rounding?.amount],
    ] as const;
    return amounts.flatMap(([contributionFamily, amount]) =>
      amount === undefined || (contributionFamily !== 'BASE_PRICE' && isZeroDecimal(amount))
        ? []
        : [{ amount: { amount, currencyCode: ready.decision.currencyCode }, contributionFamily, occurrenceId }],
    );
  });
