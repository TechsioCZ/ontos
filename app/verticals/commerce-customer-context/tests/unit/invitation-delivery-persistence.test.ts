import { ScopedRoutineInvocationError } from '@app/core-runtime';
import { Effect, Exit, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CounterpartyAccessInvitationDeliverySchema } from '../../shared/domain/invitation-contract.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../../src/persistence/access-persistence.ts';
import { readInvitationDeliveryForScope } from '../../src/persistence/invitation-delivery-persistence.ts';

/**
 * What the owner states about a recorded delivery, through the routine's own row shape (every value is FICTIONAL). The
 * routine answers only the outcome and the instant it was observed; the real routine is proven over PostgreSQL in
 * `tests/integration/counterparty-invitation-delivery-state-postgres.test.ts`.
 */

const invitationId = '50000000-0000-4000-8000-000000000005';
const counterpartyResourceId = 'counterparty-1';
const observed = new Date('2026-12-09T08:02:00.000Z');

const outage = new ScopedRoutineInvocationError({
  code: 'scoped_routine_invocation_failed',
  constraint: Option.none(),
  ownerModuleKey: 'commerce.customer-context',
  postgresCode: Option.none(),
  reason: 'FICTIONAL unavailable routine',
  routineKey: 'read_invitation_delivery_state',
});

/** An invoker that answers the given raw rows, decoded by the routine's own result schema, and keeps the call. */
const invokerAnswering = (rows: readonly unknown[]) => {
  const calls: unknown[] = [];
  const invoker: CounterpartyAccessScopedRoutineInvoker = {
    invoke: (routine, values) => {
      calls.push({ key: routine.routineKey, values });
      return Effect.all(rows.map((row) => Schema.decodeUnknownEffect(routine.resultSchema)(row))).pipe(Effect.orDie);
    },
  };
  return { calls, invoker };
};

const read = (rows: readonly unknown[]) => {
  const { calls, invoker } = invokerAnswering(rows);
  return readInvitationDeliveryForScope(invoker, { counterpartyResourceId, invitationId }).pipe(
    Effect.map((delivery) => ({ calls, delivery })),
  );
};

describe('the delivery the owner recorded for an invitation', () => {
  it.effect('states each recorded outcome in words that claim no more than the record proves', () =>
    Effect.gen(function* states() {
      const expected = [
        ['NOT_SUBMITTED', 'NOT_SUBMITTED'],
        ['PENDING', 'PENDING'],
        // a provider acceptance: the message can still bounce, and nothing here says it reached an inbox
        ['SENT', 'PROVIDER_ACCEPTED'],
        ['NOT_SENT', 'NOT_SENT'],
        ['FAILED', 'FAILED'],
        ['UNCERTAIN', 'UNCERTAIN'],
      ] as const;
      for (const [outcome, state] of expected) {
        const { delivery } = yield* read([
          { communication_outcome: outcome, communication_outcome_observed_at: observed },
        ]);
        expect(delivery).toStrictEqual({ observedAt: '2026-12-09T08:02:00.000Z', state });
        expect(Schema.is(CounterpartyAccessInvitationDeliverySchema)(delivery)).toBe(true);
      }
    }),
  );

  it.effect('states nothing observed when nothing was recorded, whatever the routine answers', () =>
    Effect.gen(function* nothingRecorded() {
      for (const rows of [[], [{ communication_outcome: null, communication_outcome_observed_at: null }]] as const) {
        const { delivery } = yield* read(rows);
        expect(delivery).toStrictEqual({ state: 'NOT_OBSERVED' });
      }
    }),
  );

  it.effect('asks for one invitation of one Counterparty and carries no recipient, proof or code', () =>
    Effect.gen(function* oneInvitation() {
      const { calls, delivery } = yield* read([
        {
          communication_outcome: 'SENT',
          communication_outcome_observed_at: '2026-12-09T08:02:00.000Z',
        },
      ]);
      expect(calls).toStrictEqual([
        { key: 'counterparty-invitation.read-delivery-state', values: [invitationId, counterpartyResourceId] },
      ]);
      expect(Object.keys(delivery).toSorted()).toStrictEqual(['observedAt', 'state']);
    }),
  );

  it.effect('refuses an outcome it does not know instead of guessing a state', () =>
    Effect.gen(function* unknownOutcome() {
      const { invoker } = invokerAnswering([]);
      const failing: CounterpartyAccessScopedRoutineInvoker = {
        invoke: (routine, values) =>
          invoker.invoke(routine, values).pipe(
            Effect.flatMap(() =>
              Schema.decodeUnknownEffect(routine.resultSchema)({
                communication_outcome: 'DELIVERED',
                communication_outcome_observed_at: observed,
              }).pipe(
                Effect.map((row) => [row]),
                Effect.orDie,
              ),
            ),
          ),
      };
      const exit = yield* Effect.exit(
        readInvitationDeliveryForScope(failing, { counterpartyResourceId, invitationId }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect('is unavailable, and keeps its cause hidden, when the owner store cannot answer', () =>
    Effect.gen(function* unavailable() {
      const failure = yield* Effect.flip(
        readInvitationDeliveryForScope({ invoke: () => Effect.fail(outage) }, { counterpartyResourceId, invitationId }),
      );
      expect(Predicate.isTagged(failure, 'CounterpartyAccessUnavailable')).toBe(true);
      expect(JSON.stringify(failure)).not.toContain('FICTIONAL unavailable routine');
    }),
  );
});
