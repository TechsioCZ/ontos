import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { workerReadIntentRoutine } from '../../src/persistence/communications-routines.ts';
import { scopedIn } from './history-world.ts';
import type { World } from './history-world.ts';

/**
 * LABELLED TEST FAULT: the store answers one of the handoff's own reads with something else than what it holds. The pin of
 * an intent is append-only and a Template Revision immutable, so no application path can produce such a store; the real
 * routine still runs and only its answer is changed, to show that the checks of the handoff notice it. Nothing stored is
 * rewritten, so the history keeps showing the real facts.
 */

/** The fields of one routine answer document, or of one object inside it. */
const FieldsSchema = Schema.Record(Schema.String, Schema.Unknown);
type Fields = typeof FieldsSchema.Type;
const fieldsOf = Schema.decodeUnknownSync(FieldsSchema);
const RowSchema = Schema.Struct({ result: FieldsSchema });
const decodeRow = Schema.decodeUnknownSync(RowSchema);

/** Which read is changed, how, and from which scoped transaction of the delivery on (1 reads and gates, 2 begins). */
export interface ForgedAnswer {
  readonly change: (answer: Fields) => Fields;
  readonly fromTransaction?: number;
  readonly routineKey: string;
}

const forgingInvoker = (invoker: ScopedRoutineInvoker, { change, routineKey }: ForgedAnswer): ScopedRoutineInvoker => ({
  invoke: (definition, values) => {
    const answered = invoker.invoke(definition, values);
    return definition.routineKey === routineKey
      ? answered.pipe(
          Effect.map((rows) => rows.map((row) => Object.assign(row, { result: change(decodeRow(row).result) }))),
        )
      : answered;
  },
});

export const forgedReading = (world: World, forged: ForgedAnswer): ScopedRunner => {
  const real = scopedIn(world);
  let transaction = 0;
  return (program) =>
    Effect.suspend(() => {
      transaction += 1;
      const forging = transaction >= (forged.fromTransaction ?? 1);
      return real((invoker) => program(forging ? forgingInvoker(invoker, forged) : invoker));
    });
};

/** The intent document with another pin than the stored one: `change` gets the stored pin and answers the forged one. */
export const forgedPin = (change: (pin: Fields) => Fields): ForgedAnswer => ({
  change: (document) => {
    const intent = fieldsOf(document['intent']);
    const decision = fieldsOf(intent['languageDecision']);
    return {
      ...document,
      intent: { ...intent, languageDecision: { ...decision, pin: change(fieldsOf(decision['pin'])) } },
    };
  },
  routineKey: workerReadIntentRoutine.routineKey,
});
