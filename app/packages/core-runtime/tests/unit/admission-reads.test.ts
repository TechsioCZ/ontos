import { Effect, Exit, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  admissionQuestion,
  inAdmissionTransaction,
  openAdmissionReads,
  rememberedAdmissionRead,
  rememberedReadAdmissionRead,
  withAdmissionReads,
  withReadAdmission,
  withoutAdmissionReads,
} from '../../src/access/enforcement/admission-reads.ts';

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
    const ask = (key: string) => rememberedAdmissionRead(Count, [key], false, read);
    const first = yield* withAdmissionReads(Effect.all([ask('kind'), ask('kind'), ask('workload'), ask('kind')]));
    expect(first).toStrictEqual([1, 1, 2, 1]);
    const next = yield* withAdmissionReads(Effect.all([ask('kind'), ask('kind')]));
    expect(next).toStrictEqual([3, 3]);
    expect(yield* Ref.get(runs)).toBe(3);
  }),
);

it.effect('never answers from memory outside an admission, inside an owned transaction, or after a failure', () =>
  Effect.gen(function* alwaysAsked() {
    const { failing, read, runs } = yield* countedRead();
    yield* rememberedAdmissionRead(Count, ['kind'], false, read);
    yield* rememberedAdmissionRead(Count, ['kind'], false, read);
    expect(yield* Ref.get(runs)).toBe(2);
    yield* withAdmissionReads(
      Effect.gen(function* admission() {
        yield* rememberedAdmissionRead(Count, ['kind'], true, read);
        yield* rememberedAdmissionRead(Count, ['kind'], true, read);
        expect(yield* Ref.get(runs)).toBe(4);
        yield* Ref.set(failing, true);
        expect(yield* Effect.exit(rememberedAdmissionRead(Count, ['workload'], false, read))).toStrictEqual(
          Exit.fail('unavailable'),
        );
        yield* Ref.set(failing, false);
        expect(yield* rememberedAdmissionRead(Count, ['workload'], false, read)).toBe(6);
      }),
    );
  }),
);

it.effect("keeps an access scope for a Read's admission only, never for an Action's or outside one", () =>
  Effect.gen(function* readAdmissionOnly() {
    const { read, runs } = yield* countedRead();
    const ask = rememberedReadAdmissionRead(Count, ['scope'], read);
    expect(yield* withReadAdmission(Effect.all([ask, ask]))).toStrictEqual([1, 1]);
    expect(yield* withReadAdmission(ask)).toBe(2);
    expect(yield* withAdmissionReads(Effect.all([ask, ask]))).toStrictEqual([3, 4]);
    yield* ask;
    expect(yield* Ref.get(runs)).toBe(5);
  }),
);

it.effect(
  "answers nothing of a surrounding Read's admission to an Action, nor lets the Action keep an access scope",
  () =>
    Effect.gen(function* actionInsideRead() {
      const { read, runs } = yield* countedRead();
      const kind = rememberedAdmissionRead(Count, ['kind'], false, read);
      const accessScope = rememberedReadAdmissionRead(Count, ['scope'], read);
      yield* withReadAdmission(
        Effect.gen(function* surroundingRead() {
          expect(yield* Effect.all([kind, accessScope])).toStrictEqual([1, 2]);
          // Outside the Action's own admission (a replay's decision) every question is asked.
          expect(yield* withoutAdmissionReads(Effect.all([kind, kind, accessScope]))).toStrictEqual([3, 4, 5]);
          const inAction = yield* openAdmissionReads;
          expect(yield* inAction(Effect.all([kind, accessScope, accessScope]))).toStrictEqual([6, 7, 8]);
          // The two parts of the Action's one admission share its memo.
          expect(yield* inAction(kind)).toBe(6);
          // The Read keeps its own answers.
          expect(yield* Effect.all([kind, accessScope])).toStrictEqual([1, 2]);
        }),
      );
      expect(yield* Ref.get(runs)).toBe(8);
    }),
);

it.effect("does not take a surrounding admission's transaction for its own", () =>
  Effect.gen(function* transactionOfAnotherAdmission() {
    const { read, runs } = yield* countedRead();
    const inTransaction = rememberedAdmissionRead(Count, ['kind'], true, read);
    yield* Effect.all([inTransaction, inTransaction]).pipe(
      withAdmissionReads,
      inAdmissionTransaction,
      withAdmissionReads,
    );
    expect(yield* Ref.get(runs)).toBe(2);
  }),
);
