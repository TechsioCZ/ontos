import {
  ReservePaymentTermRetirementConflictProblemSchema,
  ReservePaymentTermRetirementNotFoundProblemSchema,
} from '@app/customer-payment-term-contracts/reserve-payment-term-retirement';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { reservePaymentTermRetirementActionProblem } from '../../api/reserve-payment-term-retirement-action-problems.ts';

// The caller tells a refusal (409) and an absent reservation (404) apart only if these decode.
it.effect('decodes the owner server refusals with the published caller contract', () =>
  Effect.gen(function* serverProblemsDecode() {
    const conflict = yield* Schema.decodeUnknownEffect(ReservePaymentTermRetirementConflictProblemSchema)(
      reservePaymentTermRetirementActionProblem.conflict('RETIREMENT_RESERVATION_CONFLICT'),
    );
    const notFound = yield* Schema.decodeUnknownEffect(ReservePaymentTermRetirementNotFoundProblemSchema)(
      reservePaymentTermRetirementActionProblem.notFound('RETIREMENT_RESERVATION_NOT_FOUND'),
    );
    expect([conflict.status, notFound.status]).toEqual([409, 404]);
  }),
);
