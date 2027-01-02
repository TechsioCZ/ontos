import type {
  AvailabilitySetItem,
  AvailabilitySetRequest,
  AvailabilityStockCoverage,
} from '@app/availability-contracts/current-availability-values';
import { BigDecimal, Match, Option } from 'effect';

import type { AvailabilityCurrentDecision } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityOwnerQualification } from '../../shared/domain/availability-decision.ts';

type SetQuestion = AvailabilitySetRequest['items'][number];

const canonicalAmount = (amount: BigDecimal.BigDecimal): string => {
  const { scale, value } = BigDecimal.normalize(amount);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  if (scale <= 0) {
    return `${negative ? '-' : ''}${digits}${'0'.repeat(-scale)}`;
  }
  const padded = digits.padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
};

/** Sum of proven reusable quantity over every Position that is not marked UNUSABLE, in canonical exact decimal. */
export const availableAmount = (positions: AvailabilityOwnerQualification['positions']): string => {
  const amounts = positions.flatMap((position) =>
    position.usability === 'UNUSABLE'
      ? []
      : Match.value(position.reusableQuantity).pipe(
          Match.tag('PROVEN', ({ quantity }) => [BigDecimal.fromStringUnsafe(quantity.amount)]),
          Match.tag('UNPROVEN', () => []),
          Match.exhaustive,
        ),
  );
  return canonicalAmount(BigDecimal.sumAll(amounts));
};

const unknownItem = (question: SetQuestion): AvailabilitySetItem =>
  question.requiredAmount === undefined
    ? { ...question, state: 'UNKNOWN' }
    : { ...question, coverage: 'UNVERIFIABLE', state: 'UNKNOWN' };

export const coverageOf = (
  outcome: Exclude<AvailabilityCurrentDecision['decision']['outcome'], 'INDETERMINATE'>,
  available: string,
): AvailabilityStockCoverage => {
  if (outcome === 'AVAILABLE') {
    return 'COVERED';
  }
  return available === '0' ? 'SOLD_OUT' : 'INSUFFICIENT';
};

/**
 * Maps one currentness pipeline answer to the public set answer for its Selection and Unit. Only an owner-verified
 * current, determinate decision states stock; uncertainty carries no count. UNKNOWN also carries no amount. An item with
 * a required amount was decided for that whole amount, so too little stock is still stock: IN_STOCK, but INSUFFICIENT.
 */
export const availabilitySetItem = (
  question: SetQuestion,
  current: Option.Option<AvailabilityCurrentDecision>,
): AvailabilitySetItem =>
  Option.match(current, {
    onNone: () => unknownItem(question),
    onSome: (value) => {
      if (value.currentness !== 'OWNER_VERIFIED_CURRENT' || value.decision.outcome === 'INDETERMINATE') {
        return unknownItem(question);
      }
      const { outcome } = value.decision;
      const amount = availableAmount(value.decision.evidence.ownerQualification.positions);
      const available = { amount, unitRef: question.unitRef };
      if (question.requiredAmount === undefined) {
        return { ...question, available, state: outcome === 'AVAILABLE' ? 'IN_STOCK' : 'OUT_OF_STOCK' };
      }
      const coverage = coverageOf(outcome, amount);
      return { ...question, available, coverage, state: coverage === 'SOLD_OUT' ? 'OUT_OF_STOCK' : 'IN_STOCK' };
    },
  });
