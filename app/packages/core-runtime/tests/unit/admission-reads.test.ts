import { Effect, Exit, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  admissionQuestion,
  rememberedAdmissionRead,
  withAdmissionReads,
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
