import { Effect, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { availabilityDeliveryBoundary } from '../../shared/domain/availability-delivery-boundary.ts';
import type { AvailabilityCurrentDecision } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityOwnerQualification } from '../../shared/domain/availability-decision.ts';
import { availabilitySetItem } from '../../src/domain/availability-set-item.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

const input = makeCurrentnessInput(['3', '1.5'], '1');
const [firstPosition, secondPosition] = input.ownerQualification.positions;
if (firstPosition === undefined || secondPosition === undefined) {
  throw new Error('Currentness fixture must contain two Positions');
}
const question = { selection: input.subject.selection, unitRef: input.subject.quantity.unitRef };
type Position = AvailabilityOwnerQualification['positions'][number];
const current = (
  outcome: AvailabilityCurrentDecision['decision']['outcome'],
  positions: readonly Position[],
  currentness: AvailabilityCurrentDecision['currentness'] = 'OWNER_VERIFIED_CURRENT',
): AvailabilityCurrentDecision => ({
  currentness,
  currentnessReasons: [],
  decision: {
    deliveryBoundary: availabilityDeliveryBoundary,
    evidence: {
      ...input,
      ownerQualification: { ...input.ownerQualification, positions },
    },
    outcome,
    reasons: ['WHOLE_REQUEST_SUPPORTED'],
    subject: input.subject,
    useBoundary: input.useBoundary,
  },
  evaluatedAt: input.useBoundary.requiredAt,
  materialEvidence: [],
});

describe('Availability set item', () => {
  it.effect('verified AVAILABLE with proven reusable quantities sums to an exact canonical amount', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(question, Option.some(current('AVAILABLE', [firstPosition, secondPosition])));
      expect(answer).toEqual({
        ...question,
        available: { amount: '4.5', unitRef: question.unitRef },
        state: 'IN_STOCK',
      });
    }),
  );
  it.effect('excludes an UNUSABLE Position from the available amount', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(
        question,
        Option.some(current('AVAILABLE', [firstPosition, { ...secondPosition, usability: 'UNUSABLE' }])),
      );
      expect(answer).toEqual({
        ...question,
        available: { amount: '3', unitRef: question.unitRef },
        state: 'IN_STOCK',
      });
    }),
  );
  it.effect('UNAVAILABLE with no Positions is OUT_OF_STOCK with zero available', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(question, Option.some(current('UNAVAILABLE', [])));
      expect(answer).toEqual({
        ...question,
        available: { amount: '0', unitRef: question.unitRef },
        state: 'OUT_OF_STOCK',
      });
    }),
  );
  it.effect('INDETERMINATE outcome is UNKNOWN without an available amount', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(question, Option.some(current('INDETERMINATE', [firstPosition])));
      expect(answer).toEqual({ ...question, state: 'UNKNOWN' });
      expect(answer).not.toHaveProperty('available');
    }),
  );
  it.effect('INDETERMINATE currentness with AVAILABLE outcome is UNKNOWN without an available amount', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(question, Option.some(current('AVAILABLE', [firstPosition], 'INDETERMINATE')));
      expect(answer).toEqual({ ...question, state: 'UNKNOWN' });
      expect(answer).not.toHaveProperty('available');
    }),
  );
  it.effect('no currentness answer is UNKNOWN without an available amount', () =>
    Effect.sync(() => {
      const answer = availabilitySetItem(question, Option.none());
      expect(answer).toEqual({ ...question, state: 'UNKNOWN' });
      expect(answer).not.toHaveProperty('available');
    }),
  );
});
