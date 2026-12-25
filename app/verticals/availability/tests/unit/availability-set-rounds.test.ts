import { Cause, Clock, Deferred, Effect, Exit, Fiber, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  askTogether,
  mapAnswer,
  ok,
  sameAnswerForAll,
  sameQuestions,
} from '../../src/services/availability-owner-set-call.ts';
import { openAvailabilitySetRounds } from '../../src/services/availability-set-rounds.ts';

interface Read {
  readonly questions: readonly string[];
  readonly startedAt: number;
}

/** An owner that takes ten milliseconds and answers each question with the instant its read began. */
const observedOwner = (settle: (read: Read) => Effect.Effect<void> = () => Effect.void) => {
  const reads: Read[] = [];
  const answer = Effect.fnUntraced(function* answer(questions: readonly string[]) {
    const read = { questions, startedAt: yield* Clock.currentTimeMillis };
    reads.push(read);
    yield* Effect.sleep(10);
    yield* settle(read);
    return questions.map((question) => Result.succeed({ question, startedAt: read.startedAt }));
  });
  return { answer, reads };
};

describe('the rounds of one availability set', () => {
  it.effect('begins to read only after every item asked, and reads again for whoever asks later', () =>
    Effect.gen(function* freshness() {
      const { answer, reads } = observedOwner();
      const rounds = openAvailabilitySetRounds();
      const ask = rounds.askTogether(answer);
      const running = yield* Effect.forkChild(
        rounds.forItems(
          [5, 20, 40],
          Effect.fnUntraced(function* item(delay) {
            const stale: number[] = [];
            for (const step of ['open', 'verify']) {
              yield* Effect.sleep(delay);
              const askedAt = yield* Clock.currentTimeMillis;
              const said = yield* ask(`${step}:${delay}`);
              expect(said.question).toBe(`${step}:${delay}`);
              if (said.startedAt < askedAt) {
                stale.push(askedAt);
              }
            }
            return stale;
          }),
        ),
      );
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(running)).toEqual([[], [], []]);
      expect(reads).toEqual([
        { questions: ['open:5', 'open:20', 'open:40'], startedAt: 40 },
        { questions: ['verify:5', 'verify:20', 'verify:40'], startedAt: 90 },
      ]);
      // Nothing is kept once the set is answered.
      const later = yield* Effect.forkChild(ask('verify:5'));
      yield* TestClock.adjust('1 second');
      expect((yield* Fiber.join(later)).startedAt).toBe(1000);
    }),
  );

  it.effect('waits for no item that has its answer', () =>
    Effect.gen(function* leaving() {
      const { answer, reads } = observedOwner();
      const rounds = openAvailabilitySetRounds();
      const ask = rounds.askTogether(answer);
      const running = yield* Effect.forkChild(
        rounds.forItems(['a', 'b', 'gone'], (item) =>
          item === 'gone'
            ? Effect.sleep(30).pipe(Effect.as(0))
            : ask(item).pipe(Effect.map(({ startedAt }) => startedAt)),
        ),
      );
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(running)).toEqual([30, 30, 0]);
      expect(reads.map(({ questions }) => questions)).toEqual([['a', 'b']]);
    }),
  );

  it.effect('lets every asker ask on its own when their round dies or is interrupted', () =>
    Effect.gen(function* lostRound() {
      for (const lose of [Effect.die('controlled defect'), Effect.interrupt]) {
        const { answer, reads } = observedOwner(({ questions }) => (questions.length > 1 ? lose : Effect.void));
        const rounds = openAvailabilitySetRounds();
        const ask = rounds.askTogether(answer);
        const running = yield* Effect.forkChild(rounds.forItems(['a', 'b'], ask));
        yield* TestClock.adjust('1 second');
        expect((yield* Fiber.join(running)).map(({ question }) => question)).toEqual(['a', 'b']);
        expect(reads.map(({ questions }) => questions)).toEqual([['a', 'b'], ['a'], ['b']]);
      }
    }),
  );

  it.effect('keeps no item waiting for one that withdrew its question', () =>
    Effect.gen(function* withdrawn() {
      const { answer, reads } = observedOwner();
      const rounds = openAvailabilitySetRounds();
      const ask = rounds.askTogether(answer);
      const running = yield* Effect.forkChild(
        rounds.forItems(['a', 'impatient'], (item) =>
          item === 'a'
            ? Effect.sleep(50).pipe(
                Effect.andThen(ask(item)),
                Effect.map(({ question }) => question),
              )
            : ask(item).pipe(
                Effect.map(({ question }) => question),
                Effect.timeoutOrElse({ duration: 5, orElse: () => Effect.succeed('gave up') }),
              ),
        ),
      );
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(running)).toEqual(['a', 'gave up']);
      expect(reads).toEqual([{ questions: ['a'], startedAt: 50 }]);
    }),
  );

  it.effect('waits for both questions of an item that takes two steps at once, whichever comes late', () =>
    Effect.gen(function* twoSteps() {
      const context = observedOwner();
      const purchase = observedOwner(() => Effect.sleep(90));
      const rounds = openAvailabilitySetRounds();
      const askContext = rounds.askTogether(context.answer);
      const askPurchase = rounds.askTogether(purchase.answer);
      const running = yield* Effect.forkChild(
        rounds.forItems(
          [5, 20],
          Effect.fnUntraced(function* item(delay) {
            const both = yield* rounds.sideBySide(
              askContext(`context:${delay}`),
              Effect.sleep(delay).pipe(Effect.andThen(askPurchase(`purchase:${delay}`))),
            );
            const after = yield* askContext(`after:${delay}`);
            return [...both, after].map(({ question }) => question);
          }),
        ),
      );
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(running)).toEqual([
        ['context:5', 'purchase:5', 'after:5'],
        ['context:20', 'purchase:20', 'after:20'],
      ]);
      // The next step is asked only once both answers are in, and again by all together.
      expect(context.reads).toEqual([
        { questions: ['context:5', 'context:20'], startedAt: 20 },
        { questions: ['after:5', 'after:20'], startedAt: 120 },
      ]);
      expect(purchase.reads).toEqual([{ questions: ['purchase:5', 'purchase:20'], startedAt: 20 }]);
    }),
  );

  it.effect('begins the questions of three steps at once only when the last of them is asked', () =>
    Effect.gen(function* threeSteps() {
      const owners = [observedOwner(), observedOwner(), observedOwner(() => Effect.sleep(90))] as const;
      const rounds = openAvailabilitySetRounds();
      const [askContext, askPurchase, askCatalog] = [
        rounds.askTogether(owners[0].answer),
        rounds.askTogether(owners[1].answer),
        rounds.askTogether(owners[2].answer),
      ];
      const running = yield* Effect.forkChild(
        rounds.forItems(
          [5, 20],
          Effect.fnUntraced(function* item(delay) {
            yield* rounds.sideBySide(
              rounds.sideBySide(askContext('context'), askPurchase('purchase')),
              Effect.sleep(delay).pipe(Effect.andThen(askCatalog('catalog'))),
            );
            yield* askCatalog('after');
          }),
        ),
      );
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(running);
      expect(owners.map(({ reads }) => reads)).toEqual([
        [{ questions: ['context', 'context'], startedAt: 20 }],
        [{ questions: ['purchase', 'purchase'], startedAt: 20 }],
        [
          { questions: ['catalog', 'catalog'], startedAt: 20 },
          { questions: ['after', 'after'], startedAt: 120 },
        ],
      ]);
    }),
  );

  it.effect('keeps nobody waiting for a step that puts no question, fails or is given up', () =>
    Effect.gen(function* halfSteps() {
      const { answer, reads } = observedOwner();
      const rounds = openAvailabilitySetRounds();
      const ask = rounds.askTogether(answer);
      const silent = Effect.succeed({ question: 'silent', startedAt: 0 });
      const refused = Effect.fail('refused');
      const steps = [
        rounds.sideBySide(ask('failing'), Effect.sleep(5).pipe(Effect.andThen(refused))).pipe(Effect.ignore),
        rounds.sideBySide(refused, ask('failing first')).pipe(Effect.ignore),
        rounds
          .sideBySide(ask('impatient'), ask('impatient too'))
          .pipe(Effect.timeoutOrElse({ duration: 5, orElse: () => Effect.void })),
        rounds.sideBySide(silent, ask('beside silent')),
        rounds.sideBySide(rounds.sideBySide(ask('failing pair'), ask('failing pair too')), refused).pipe(Effect.ignore),
        rounds.sideBySide(rounds.sideBySide(refused, ask('failing in pair')), ask('beside pair')).pipe(Effect.ignore),
        Effect.sleep(50).pipe(Effect.andThen(rounds.sideBySide(ask('slow'), silent))),
      ];
      const running = yield* Effect.forkChild(rounds.forItems(steps, (step) => Effect.andThen(step, ask('next'))));
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(running)).toHaveLength(7);
      // Those that failed or gave up go on to their next question, and nothing they withdrew is read.
      expect(
        reads.map(({ questions, startedAt }) => [startedAt, questions.toSorted((a, b) => a.localeCompare(b))]),
      ).toEqual([
        [50, ['beside silent', 'next', 'next', 'next', 'next', 'next', 'slow']],
        [60, ['next', 'next']],
      ]);
    }),
  );

  it.effect('interrupts the owner read with the set, and is usable for nobody afterwards by accident', () =>
    Effect.gen(function* interrupted() {
      const interruptedRead = yield* Deferred.make<boolean>();
      const rounds = openAvailabilitySetRounds();
      const ask = rounds.askTogether((questions: readonly string[]) =>
        questions.length > 1
          ? Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interruptedRead, true)))
          : Effect.succeed(questions.map((question) => Result.succeed(question))),
      );
      const running = yield* Effect.forkChild(rounds.forItems(['a', 'b'], ask));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(running);
      expect(yield* Deferred.await(interruptedRead)).toBe(true);
      const exit = yield* Fiber.await(running);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(yield* ask('later')).toBe('later');
    }),
  );
});

const sameInstant = (left: { readonly at: string }, right: { readonly at: string }) => left.at === right.at;

describe('one owner call for several askers', () => {
  it('never merges different questions', () => {
    const [first, second, third] = [{ at: '12:00' }, { at: '12:01' }, { at: '12:00' }];
    expect(sameQuestions([first, second, third], sameInstant)).toEqual([[first, third], [second]]);
  });

  it.effect('gives each asker its own outcome, and shares neither a failure nor an incomplete answer', () =>
    Effect.gen(function* ownOutcome() {
      const askers = [{ id: 'a' }, { id: 'b' }];
      for (const lost of [
        { _tag: 'Unavailable' as const, reason: 'controlled', retryable: true },
        ok([ok('only one')]),
      ]) {
        const calls: string[][] = [];
        const outcomeFor = yield* askTogether(askers, (part) => {
          calls.push(part.map(({ id }) => id));
          const [alone] = part;
          return Effect.succeed(part.length > 1 ? lost : ok([ok(alone.id)]));
        });
        expect(calls).toEqual([['a', 'b'], ['a'], ['b']]);
        expect(askers.map(outcomeFor)).toEqual([ok('a'), ok('b')]);
      }
      const shared = yield* askTogether(askers, (part) =>
        Effect.succeed(mapAnswer(sameAnswerForAll(part, ok('current')), (answers) => answers)),
      );
      expect(askers.map(shared)).toEqual([ok('current'), ok('current')]);
    }),
  );

  it.effect('asks a larger set in parts the owner accepts', () =>
    Effect.gen(function* parts() {
      const sizes: number[] = [];
      const askers = Array.from({ length: 65 }, (_, index) => ({ index }));
      const outcomeFor = yield* askTogether(askers, (part) => {
        sizes.push(part.length);
        return Effect.succeed(ok(part.map(({ index }) => ok(index))));
      });
      expect(sizes).toEqual([30, 30, 5]);
      sizes.length = 0;
      yield* askTogether(
        askers.slice(0, 13),
        (part) => {
          sizes.push(part.length);
          return Effect.succeed(ok(part.map(({ index }) => ok(index))));
        },
        12,
      );
      expect(sizes).toEqual([12, 1]);
      expect(askers.map(outcomeFor)).toEqual(askers.map(({ index }) => ok(index)));
    }),
  );
});
