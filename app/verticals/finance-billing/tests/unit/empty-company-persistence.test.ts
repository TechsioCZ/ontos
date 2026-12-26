import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  commitRecords,
  commitRecordsRoutine,
  decodeFinanceState,
  readRecords,
  readRecordsRoutine,
} from '../../src/services/finance-records.ts';
import { recordChanges } from '../../src/services/record-changes.ts';
import { FinanceStateSchema } from '../../shared/apis/records.ts';
import { recordedLedger } from '../integration/imported-payment-records-fixtures.ts';

const empty = { financialPlanEntries: [], invoices: [] };
it.effect('does not materialize an empty company on read and compares the first write against revision zero', () =>
  Effect.gen(function* firstWrite() {
    let revision = 0;
    const calls: unknown[] = [];
    const transaction: ScopedRoutineInvoker = {
      invoke: (routine, params) => {
        const rows = [];
        if (routine.routineKey === readRecordsRoutine.routineKey) {
          if (revision > 0) {
            rows.push({ revision, state: empty });
          }
        } else {
          expect(routine).toBe(commitRecordsRoutine);
          calls.push(params);
          if (params.at(0) === revision) {
            revision += 1;
            rows.push({ revision });
          }
        }
        return Effect.succeed(Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))(rows));
      },
    };
    const load = () => readRecords(transaction).pipe(Effect.flatMap(decodeFinanceState));
    const before = yield* load();
    expect(before).toEqual({ revision: 0, state: empty });
    expect(calls).toEqual([]);
    expect(yield* commitRecords(transaction, before, before.state)).toBe(1);
    expect(calls).toEqual([[0, { put: {}, remove: {} }]]);
    expect(yield* load()).toEqual({ revision: 1, state: empty });
    expect(
      Predicate.isTagged(yield* commitRecords(transaction, before, before.state).pipe(Effect.flip), 'FinanceConflict'),
    ).toBe(true);
  }),
);

it.effect('emits only a changed invoice, never its untouched siblings or payment history', () =>
  Effect.gen(function* rowChanges() {
    const state = yield* Schema.decodeEffect(FinanceStateSchema)(recordedLedger().state);
    const invoices = state.invoices.map((item, index) => (index === 1 ? { ...item, note: 'changed' } : item));
    expect(yield* recordChanges(state, { ...state, invoices })).toEqual({
      put: { invoices: [{ ...recordedLedger().state.invoices[1], note: 'changed' }] },
      remove: {},
    });
  }),
);
