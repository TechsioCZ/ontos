import type {
  AvailabilitySetItem,
  AvailabilitySetRequest,
} from '@app/availability-contracts/current-availability-values';
import { BigDecimal, Match, Option } from 'effect';

import type { AvailabilityCurrentDecision } from '../../shared/domain/availability-currentness.ts';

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
const availableAmount = (decision: AvailabilityCurrentDecision['decision']): string => {
  const amounts = decision.evidence.ownerQualification.positions.flatMap((position) =>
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

const unknownItem = (question: SetQuestion): AvailabilitySetItem => ({ ...question, state: 'UNKNOWN' });

/**
 * Maps one currentness pipeline answer to the public set answer for its Selection and Unit. Only an owner-verified
 * current, determinate decision states stock; uncertainty carries no count. UNKNOWN also carries no amount.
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
      return {
        ...question,
        available: { amount: availableAmount(value.decision), unitRef: question.unitRef },
        state: value.decision.outcome === 'AVAILABLE' ? 'IN_STOCK' : 'OUT_OF_STOCK',
      };
    },
  });
