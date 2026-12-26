import {
  PRICING_CZK_PUBLICATION_PROFILE,
  multiplyPricingExactDecimals,
} from '@app/pricing-contracts/domain/exact-decimal';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import type { ScheduledQuantityTierRevision } from '@app/pricing-contracts/domain/quantity-tier';
import { roundPricingExactDecimalHalfUp } from '@app/pricing-contracts/domain/rounding-boundary';
import type { PublicOfferPriceCharge, PublicOfferPriceQuestion } from '@app/pricing-contracts/public-offer-price';
import { DateTime, Effect, Option, Result } from 'effect';

import { exact, tierUnitPrice, withLineFees } from './public-price-arithmetic.ts';
import type { PublicPriceFee } from './public-price-arithmetic.ts';

/*
 * What everybody was charged for one offer over a past period (#1731). Each schedule of a Price, a Quantity Tier or a
 * fee is append-only, so what applied at an instant is read from the schedule version recorded by then: a later
 * correction changes what was charged from its recording on, never before.
 */

/**
 * One recorded version of a schedule: what it states applies from `effectiveFrom` until `effectiveTo`. The versions of
 * a schedule are given oldest first, so that of two recorded at one instant the later one counts.
 */
export interface ScheduleVersion<Value> {
  readonly entries: readonly {
    readonly effectiveFrom: string;
    readonly effectiveTo?: string | undefined;
    readonly value: Value;
  }[];
  readonly recordedAt: PublicOfferPriceCharge['from'];
}

export type Schedule<Value> = readonly ScheduleVersion<Value>[];

export interface PublicPriceHistory {
  readonly fees: readonly Schedule<PublicPriceFee>[];
  /** The exact Price itself, as its amount per Unit. */
  readonly price: Schedule<string>;
  readonly tiers: readonly Schedule<ScheduledQuantityTierRevision>[];
}

/** The longest history one answer carries; a price that changed more often states no reduction. */
const MAXIMUM_CHARGES = 100;

const millis = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));
const iso = (instant: number) => DateTime.formatIso(DateTime.makeUnsafe(instant));

/** The one value a schedule stated at an instant, as known at that instant. */
const statedAt = <Value>(schedule: Schedule<Value>, instant: number): Value | undefined => {
  const version = schedule
    .filter(({ recordedAt }) => millis(recordedAt) <= instant)
    .toSorted((left, right) => millis(left.recordedAt) - millis(right.recordedAt))
    .at(-1);
  return version?.entries.find(
    ({ effectiveFrom, effectiveTo }) =>
      millis(effectiveFrom) <= instant && (effectiveTo === undefined || instant < millis(effectiveTo)),
  )?.value;
};

/** Every instant in the period at which something charged may have changed. */
const changeInstants = (history: PublicPriceHistory, from: number, to: number): readonly number[] => {
  const schedules: readonly Schedule<unknown>[] = [history.price, ...history.tiers, ...history.fees];
  const stated = schedules.flatMap((schedule) =>
    schedule.flatMap(({ entries, recordedAt }) => [
      millis(recordedAt),
      ...entries.flatMap(({ effectiveFrom, effectiveTo }) =>
        effectiveTo === undefined ? [millis(effectiveFrom)] : [millis(effectiveFrom), millis(effectiveTo)],
      ),
    ]),
  );
  return [...new Set([from, ...stated.filter((instant) => instant > from && instant < to)])].toSorted(
    (left, right) => left - right,
  );
};

const chargedAt = Effect.fnUntraced(function* chargedAt(
  input: PublicOfferPriceQuestion,
  history: PublicPriceHistory,
  instant: number,
) {
  const basePrice = statedAt(history.price, instant);
  if (basePrice === undefined) {
    return Option.none<string>();
  }
  const tiers = history.tiers.flatMap((schedule) => {
    const tier = statedAt(schedule, instant);
    return tier === undefined ? [] : [tier];
  });
  const unitPrice = tierUnitPrice(input, basePrice, tiers);
  if (Result.isFailure(unitPrice)) {
    return Option.none<string>();
  }
  const fees = history.fees.flatMap((schedule) => {
    const fee = statedAt(schedule, instant);
    return fee === undefined ? [] : [fee];
  });
  const amount = yield* withLineFees(
    yield* multiplyPricingExactDecimals(exact(unitPrice.success), exact(input.quantity)),
    input.currencyCode,
    fees,
  );
  return Result.isFailure(amount)
    ? Option.none<string>()
    : Option.fromNullishOr(
        roundPricingExactDecimalHalfUp(amount.success, PRICING_CZK_PUBLICATION_PROFILE.publishedScale),
      );
});

/** The amounts in order, neighbours of one amount stated as one segment. */
const merged = (
  instants: readonly number[],
  amounts: readonly string[],
  end: number,
): readonly PublicOfferPriceCharge[] => {
  const changes = amounts.flatMap((netAmount, index) =>
    index > 0 && priceDecimalValuesEqual(amounts[index - 1] ?? '', netAmount)
      ? []
      : [{ from: instants[index] ?? end, netAmount }],
  );
  return changes.map(({ from, netAmount }, index) => ({
    from: iso(from),
    netAmount,
    to: iso(changes[index + 1]?.from ?? end),
  }));
};

/**
 * The amounts charged for the offer over the whole period, before Tax, or none when the recorded history does not
 * establish an amount for every instant of it.
 */
export const chargesBetween = Effect.fn('PublicPriceHistory.chargesBetween')(function* charges(
  input: PublicOfferPriceQuestion,
  history: PublicPriceHistory,
  from: string,
  to: string,
) {
  const [start, end] = [millis(from), millis(to)];
  const instants = changeInstants(history, start, end);
  const amounts = yield* Effect.forEach(instants, (instant) => chargedAt(input, history, instant), { concurrency: 1 });
  return Option.all(amounts).pipe(
    Option.map((established) => merged(instants, established, end)),
    Option.filter((segments) => segments.length <= MAXIMUM_CHARGES),
  );
});
