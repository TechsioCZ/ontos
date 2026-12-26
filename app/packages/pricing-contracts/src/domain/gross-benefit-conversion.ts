/**
 * The NET effect of a GROSS benefit (w81, PO decision H4, #1957, #894, #1808).
 *
 * Promotion decides a Voucher benefit on TAX's GROSS lines, so the benefit is a GROSS monetary amount per line. Pricing
 * publishes NET, and a GROSS discount cannot appear in a NET price. The conversion is deterministic and uses only the
 * three numbers TAX stated for the same line of the same candidate (NET, GROSS, the Tax between them): the NET benefit of
 * a line is its GROSS benefit times its NET over its GROSS amount, so the discount takes the same share of NET that it
 * takes of GROSS and is applied once. No rate, no tax category and no amount of Pricing's own is read.
 *
 * Rounding follows the Pricing rule that already exists: each line's exact NET benefit is cut at the CZK publication scale
 * (0.01), the exact total is rounded half up once, and the cents the lines lack are given by the allocation profile's
 * remainder rule (largest fraction, then stable occurrence id ascending). So the NET benefits add up to the exact total
 * rounded once, and no line is more than one cent from its exact share.
 *
 * Which total is exact: the GROSS side. The GROSS after the benefit of every line is its GROSS minus Promotion's GROSS
 * benefit, to the last digit, and is never rounded or re-derived. The NET after is rounded as stated above; the GROSS TAX
 * later derives from that NET price is TAX's own figure and may differ from the exact GROSS after by the Tax rounding of
 * the cent (a bounded difference that is reported, never hidden).
 */
import { PRICING_CZK_PUBLICATION_PROFILE } from './exact-decimal.ts';

export interface GrossBenefitInput {
  readonly grossAmount: string;
  /** Promotion's benefit on this GROSS line, non-negative. */
  readonly grossBenefit: string;
  readonly netAmount: string;
  readonly occurrenceId: string;
}

export interface GrossBenefitConversion {
  readonly grossAfter: string;
  readonly grossBefore: string;
  readonly grossBenefit: string;
  readonly netAfter: string;
  readonly netBefore: string;
  readonly netBenefit: string;
  readonly occurrenceId: string;
}

const PUBLISHED_SCALE = PRICING_CZK_PUBLICATION_PROFILE.publishedScale;

interface Parts {
  readonly coefficient: bigint;
  readonly scale: number;
}

const partsOf = (value: string): Parts => {
  const [integer = '0', fraction = ''] = value.split('.');
  return { coefficient: BigInt(`${integer}${fraction}`), scale: fraction.length };
};

const aligned = ({ coefficient, scale }: Parts, target: number): bigint => coefficient * 10n ** BigInt(target - scale);

const formatScaled = (coefficient: bigint, scale: number): string => {
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  let end = digits.length;
  while (end > whole.length && digits[end - 1] === '0') {
    end -= 1;
  }
  const fraction = digits.slice(whole.length, end);
  const sign = negative ? '-' : '';
  return fraction === '' ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
};

const compareIds = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

interface Share {
  /** The exact NET benefit in units of 0.01, as `floor + remainder / denominator`. */
  readonly denominator: bigint;
  readonly floor: bigint;
  readonly index: number;
  readonly occurrenceId: string;
  readonly remainder: bigint;
}

/**
 * The NET benefit of each line, or none when TAX's numbers cannot carry a conversion: a benefit above its GROSS line, a NET
 * above its GROSS, or a benefit on a line with no GROSS. A refusal is never a guess.
 */
export const convertGrossBenefitsToNet = (
  inputs: readonly GrossBenefitInput[],
): readonly GrossBenefitConversion[] | undefined => {
  const parsed = inputs.map((input) => ({
    benefit: partsOf(input.grossBenefit),
    gross: partsOf(input.grossAmount),
    input,
    net: partsOf(input.netAmount),
  }));
  const scale = Math.max(
    PUBLISHED_SCALE,
    ...parsed.flatMap(({ benefit, gross, net }) => [benefit.scale, gross.scale, net.scale]),
  );
  const unit = 10n ** BigInt(scale - PUBLISHED_SCALE);
  const shares: Share[] = [];
  for (const [index, { benefit, gross, input, net }] of parsed.entries()) {
    const [b, g, n] = [aligned(benefit, scale), aligned(gross, scale), aligned(net, scale)];
    if (b < 0n || n < 0n || n > g || b > g) {
      return undefined;
    }
    if (g === 0n) {
      shares.push({ denominator: 1n, floor: 0n, index, occurrenceId: input.occurrenceId, remainder: 0n });
    } else {
      const numerator = b * n;
      const denominator = g * unit;
      shares.push({
        denominator,
        floor: numerator / denominator,
        index,
        occurrenceId: input.occurrenceId,
        remainder: numerator % denominator,
      });
    }
  }
  // The exact total of the fractions, as one fraction, rounded half up once.
  let fractionNumerator = 0n;
  let fractionDenominator = 1n;
  for (const { denominator, remainder } of shares) {
    fractionNumerator = fractionNumerator * denominator + remainder * fractionDenominator;
    fractionDenominator *= denominator;
  }
  const extra = (2n * fractionNumerator + fractionDenominator) / (2n * fractionDenominator);
  const ranked = shares
    .filter(({ remainder }) => remainder > 0n)
    .toSorted((left, right) => {
      const [a, b] = [left.remainder * right.denominator, right.remainder * left.denominator];
      if (a === b) {
        return compareIds(left.occurrenceId, right.occurrenceId);
      }
      return a > b ? -1 : 1;
    });
  if (BigInt(ranked.length) < extra) {
    return undefined;
  }
  const given = new Set(ranked.slice(0, Number(extra)).map(({ index }) => index));
  const results: GrossBenefitConversion[] = [];
  for (const { floor, index } of shares) {
    const entry = parsed[index];
    if (entry === undefined) {
      return undefined;
    }
    const cents = floor + (given.has(index) ? 1n : 0n);
    const netBenefit = cents * unit;
    const [g, n, b] = [aligned(entry.gross, scale), aligned(entry.net, scale), aligned(entry.benefit, scale)];
    if (netBenefit > n) {
      return undefined;
    }
    results.push({
      grossAfter: formatScaled(g - b, scale),
      grossBefore: formatScaled(g, scale),
      grossBenefit: formatScaled(b, scale),
      netAfter: formatScaled(n - netBenefit, scale),
      netBefore: formatScaled(n, scale),
      netBenefit: formatScaled(netBenefit, scale),
      occurrenceId: entry.input.occurrenceId,
    });
  }
  return results;
};

/**
 * A non-negative amount at the CZK publication scale, half up: how TAX states a published NET. It binds Pricing's own raw
 * NET to the NET TAX stated for the same line.
 */
export const roundedToPublicationScale = (value: string): string => {
  const { coefficient, scale } = partsOf(value);
  if (scale <= PUBLISHED_SCALE) {
    return formatScaled(coefficient, scale);
  }
  const divisor = 10n ** BigInt(scale - PUBLISHED_SCALE);
  const rounded = (coefficient % divisor) * 2n >= divisor ? 1n : 0n;
  return formatScaled(coefficient / divisor + rounded, PUBLISHED_SCALE);
};
