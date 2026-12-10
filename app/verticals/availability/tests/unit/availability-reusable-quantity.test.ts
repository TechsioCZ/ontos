import { expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { qualifyAvailabilityPositions } from '../../src/domain/availability-reusable-quantity.ts';
import { AvailabilityStockInputSchema } from '../../shared/domain/availability-source-authority.ts';
import { availabilityEvaluationService } from '../../src/services/availability-evaluation.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

/** The evaluator over the positions qualified for `requested`, with `reserved` held on the single Position. */
const outcomeOf = Effect.fn(function* outcomeOf(onHand: string, reserved: string, requested: string) {
  const input = makeCurrentnessInput([onHand], requested);
  const stockInput = yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilityStockInputSchema))({
    ...input.stockInput,
    positions: input.stockInput.positions.map((entry) => ({
      ...entry,
      provisionalReserved: {
        ...entry.provisionalReserved,
        quantity: { amount: reserved, unitRef: input.subject.quantity.unitRef },
      },
    })),
  });
  const [held] = stockInput.positions;
  if (held === undefined) {
    return yield* Effect.die('The fixture states one Position');
  }
  const positions = qualifyAvailabilityPositions(
    [{ evidence: held, usability: 'USABLE' }],
    input.subject.quantity.amount,
  );
  const decision = yield* availabilityEvaluationService({
    ...input,
    ownerQualification: { ...input.ownerQualification, positions, stockInput },
    stockInput,
  });
  return { outcome: decision.outcome, reasons: decision.reasons };
});

it.effect('3 free units support 2 and refuse 5', () =>
  Effect.gen(function* freeStock() {
    expect((yield* outcomeOf('3', '0', '2')).outcome).toBe('AVAILABLE');
    expect((yield* outcomeOf('3', '0', '5')).outcome).toBe('UNAVAILABLE');
  }),
);

it.effect('a claim never supports AVAILABLE and never alone proves UNAVAILABLE', () =>
  Effect.gen(function* claimedStock() {
    // 10 on hand, 8 held: 2 stay free whatever the claims mean.
    expect((yield* outcomeOf('10', '8', '2')).outcome).toBe('AVAILABLE');
    // 5 depends on how the claim reduces stock, which no accepted rule states.
    const uncertain = yield* outcomeOf('10', '8', '5');
    expect(uncertain.outcome).toBe('INDETERMINATE');
    expect(uncertain.reasons).toContain('REUSABLE_QUANTITY_UNPROVEN');
    // 11 exceeds the physical stock itself.
    expect((yield* outcomeOf('10', '8', '11')).outcome).toBe('UNAVAILABLE');
  }),
);

it.effect('decimal quantities are compared exactly', () =>
  Effect.gen(function* decimalStock() {
    expect((yield* outcomeOf('0.3', '0.1', '0.2')).outcome).toBe('AVAILABLE');
    expect((yield* outcomeOf('0.3', '0', '0.30000000001')).outcome).toBe('UNAVAILABLE');
  }),
);
