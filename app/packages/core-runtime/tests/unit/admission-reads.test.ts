import { Effect, Exit, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  admissionQuestion,
  admitReadsWithin,
  rememberAdmissionAnswer,
  rememberedAdmissionRead,
  withAdmissionReads,
} from '../../src/access/enforcement/admission-reads.ts';
import { makeTestDatabase } from '../support/database.ts';

const Count = admissionQuestion<number>('count');

/** A read that counts how often it really ran, and fails while `failing` holds. */
const countedRead = Effect.fnUntraced(function* countedRead() {
  const runs = yield* Ref.make(0);
  const failing = yield* Ref.make(false);
  const read = Ref.updateAndGet(runs, (count) => count + 1).pipe(
    Effect.flatMap((count) =>
      Ref.get(failing).pipe(Effect.flatMap((fails) => (fails ? Effect.fail('unavailable') : Effect.succeed(count)))),
    ),
  );
  return { failing, read, runs };
});

it.effect('asks one question once per admission, and every question again in the next admission', () =>
  Effect.gen(function* oncePerAdmission() {
    const { read, runs } = yield* countedRead();
    const ask = (key: string) => rememberedAdmissionRead(Count, [key], undefined, read);
    const first = yield* withAdmissionReads(Effect.all([ask('kind'), ask('kind'), ask('workload'), ask('kind')]));
    expect(first).toStrictEqual([1, 1, 2, 1]);
    const next = yield* withAdmissionReads(Effect.all([ask('kind'), ask('kind')]));
    expect(next).toStrictEqual([3, 3]);
    expect(yield* Ref.get(runs)).toBe(3);
  }),
);

/** A transaction value; the memo only ever compares its identity. */
const openedTransactions = Effect.gen(function* openedTransactions() {
  const executor = yield* makeTestDatabase(() => Effect.succeed([]));
  const opened = yield* executor.transaction((outer) => outer.transaction((inner) => Effect.succeed([outer, inner])));
  const [admitted, foreign] = opened;
  if (admitted === undefined || foreign === undefined) {
    return yield* Effect.die('The scripted database opened no transaction');
  }
  return { admitted, foreign };
});

it.effect('never answers from memory outside an admission, inside an owned transaction, or after a failure', () =>
  Effect.gen(function* alwaysAsked() {
    const { failing, read, runs } = yield* countedRead();
    const { foreign } = yield* openedTransactions;
    yield* rememberedAdmissionRead(Count, ['kind'], undefined, read);
    yield* rememberedAdmissionRead(Count, ['kind'], undefined, read);
    expect(yield* Ref.get(runs)).toBe(2);
    yield* withAdmissionReads(
      Effect.gen(function* admission() {
        yield* rememberedAdmissionRead(Count, ['kind'], foreign, read);
        yield* rememberedAdmissionRead(Count, ['kind'], foreign, read);
        expect(yield* Ref.get(runs)).toBe(4);
        yield* Ref.set(failing, true);
        expect(yield* Effect.exit(rememberedAdmissionRead(Count, ['workload'], undefined, read))).toStrictEqual(
          Exit.fail('unavailable'),
        );
        yield* Ref.set(failing, false);
        expect(yield* rememberedAdmissionRead(Count, ['workload'], undefined, read)).toBe(6);
      }),
    );
  }),
);

it.effect('answers a read of the admission transaction once, and never one of another transaction', () =>
  Effect.gen(function* onceInItsOwnTransaction() {
    const { read, runs } = yield* countedRead();
    const { admitted, foreign } = yield* openedTransactions;
    yield* withAdmissionReads(
      Effect.gen(function* admission() {
        yield* admitReadsWithin(admitted);
        expect(yield* rememberedAdmissionRead(Count, ['kind'], admitted, read)).toBe(1);
        expect(yield* rememberedAdmissionRead(Count, ['kind'], admitted, read)).toBe(1);
        expect(yield* rememberedAdmissionRead(Count, ['kind'], foreign, read)).toBe(2);
        // An answer another read of the same transaction carried is kept; one of a foreign transaction is not.
        yield* rememberAdmissionAnswer(Count, ['workload'], admitted, 40);
        yield* rememberAdmissionAnswer(Count, ['other'], foreign, 50);
        expect(yield* rememberedAdmissionRead(Count, ['workload'], admitted, read)).toBe(40);
        expect(yield* rememberedAdmissionRead(Count, ['other'], admitted, read)).toBe(3);
      }),
    );
    // The next admission starts without the transaction and the answers of the previous one.
    yield* withAdmissionReads(rememberedAdmissionRead(Count, ['kind'], admitted, read));
    expect(yield* Ref.get(runs)).toBe(4);
  }),
);
