import { DateTime, Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, describe, expect, it } from 'effect-rstest';

import { catalogAnswers, openOwnerSetRead, openSharedOwnerRead } from '../../src/integrations/shared-owner-read.ts';
import type { OwnerQuestion } from '../../src/integrations/shared-owner-read.ts';
import { withCatalogDispatches } from '../../src/services/current-pricing-decision-whole-evaluation.service.ts';
import { verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';

const identity = {
  correlationId: 'shared-owner-read',
  legalEntityId: '33333333-3333-4333-8333-333333333333',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId: '22222222-2222-4222-8222-222222222222',
};
const question: OwnerQuestion<string> = {
  compositionRevision: 'revision:one',
  correlation: 'candidate:one',
  payload: 'market:cz',
  phase: 'VERIFY',
  scope: verifiedTestScope(identity),
};
const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
const samePayload = (left: string, right: string) => left === right;

/** An owner whose answer names the instant its read began, behind a credential the test releases. */
const observedOwner = Effect.fn('test.observedOwner')(function* observedOwner() {
  const credential = yield* Deferred.make<string>();
  const release = yield* Deferred.make<boolean>();
  const reads: number[] = [];
  const read = () =>
    Effect.gen(function* readOwner() {
      const startedAt = yield* now;
      reads.push(startedAt);
      yield* Deferred.await(release);
      return startedAt;
    });
  return { connect: Deferred.await(credential), credential, read, reads, release };
});

describe('one owner read shared by the purchases of one Read', () => {
  it.effect('answers everyone who asked before the read began from that one read, and keeps nothing', () =>
    Effect.gen(function* sharesOneRead() {
      const owner = yield* observedOwner();
      const ask = openSharedOwnerRead<string, number>(samePayload);
      const asked: number[] = [];
      const askedAt = Effect.fnUntraced(function* askNow(at: number) {
        yield* TestClock.setTime(at);
        asked.push(at);
        const fiber = yield* Effect.forkChild(ask(question, owner.connect, owner.read));
        yield* Effect.yieldNow;
        return fiber;
      });
      const early = [yield* askedAt(10), yield* askedAt(20), yield* askedAt(30)];
      expect(owner.reads).toEqual([]);
      yield* TestClock.setTime(40);
      yield* Deferred.succeed(owner.credential, 'granted');
      yield* Effect.yieldNow;
      expect(owner.reads).toEqual([40]);

      // The first read is still open. It began before this purchase asked, so it cannot answer it.
      const late = yield* askedAt(50);
      expect(owner.reads).toEqual([40, 50]);
      yield* Deferred.succeed(owner.release, true);
      const answers = yield* Effect.forEach([...early, late], (fiber) => Fiber.join(fiber), { concurrency: 1 });
      expect(answers).toEqual([40, 40, 40, 50]);
      for (const [index, startedAt] of answers.entries()) {
        const askedBefore = asked[index];
        assert(askedBefore !== undefined);
        expect(startedAt).toBeGreaterThanOrEqual(askedBefore);
      }

      yield* TestClock.setTime(60);
      expect(yield* ask(question, owner.connect, owner.read)).toBe(60);
      expect(owner.reads).toEqual([40, 50, 60]);
    }),
  );

  it.effect('never merges another payload, phase, scope, candidate, composition or Read', () =>
    Effect.gen(function* keepsQuestionsApart() {
      const ask = openSharedOwnerRead<string, string>(samePayload);
      const otherRead = openSharedOwnerRead<string, string>(samePayload);
      const reads: string[] = [];
      const put = (through: typeof ask, asked: OwnerQuestion<string>, name: string) =>
        through(asked, Effect.yieldNow, () =>
          Effect.sync(() => {
            reads.push(name);
            return name;
          }),
        );
      const answers = yield* Effect.all(
        [
          put(ask, question, 'original'),
          put(ask, { ...question }, 'identical'),
          put(ask, { ...question, payload: 'market:sk' }, 'payload'),
          put(ask, { ...question, phase: 'CONFIRM' }, 'phase'),
          // An equal scope is still another request's scope.
          put(ask, { ...question, scope: verifiedTestScope(identity) }, 'scope'),
          put(ask, { ...question, correlation: 'candidate:two' }, 'candidate'),
          put(ask, { ...question, compositionRevision: 'revision:two' }, 'composition'),
          put(otherRead, question, 'read'),
        ],
        { concurrency: 8 },
      );
      const separate = ['payload', 'phase', 'scope', 'candidate', 'composition', 'read'];
      expect(answers).toEqual(['original', 'original', ...separate]);
      expect(reads).toEqual(['original', ...separate]);
    }),
  );

  it.effect('leaves a failure or defect with the purchase that sent the question', () =>
    Effect.gen(function* keepsFailureLocal() {
      for (const broken of [Effect.fail('refused'), Effect.die('crashed')]) {
        for (const breaks of ['credential', 'read'] as const) {
          const ask = openSharedOwnerRead<string, number>(samePayload);
          let reads = 0;
          const succeed = Effect.sync(() => {
            reads += 1;
            return reads;
          });
          const sent = ask(
            question,
            breaks === 'credential' ? Effect.andThen(Effect.yieldNow, broken) : Effect.yieldNow,
            () => broken,
          );
          const joined = ask(question, Effect.yieldNow, () => succeed);
          const [first, second, third] = yield* Effect.all(
            [Effect.exit(sent), Effect.exit(joined), Effect.exit(joined)],
            {
              concurrency: 3,
            },
          );
          expect(Exit.isFailure(first)).toBe(true);
          expect([second, third]).toEqual([Exit.succeed(1), Exit.succeed(2)]);
          expect(yield* joined).toBe(3);
        }
      }
    }),
  );

  it.effect('neither strands the others when the sender is interrupted, nor the sender when a joiner is', () =>
    Effect.gen(function* survivesInterruption() {
      for (const interrupted of ['credential', 'read'] as const) {
        const ask = openSharedOwnerRead<string, string>(samePayload);
        const credential = yield* Deferred.make<string>();
        const sender = yield* Effect.forkChild(ask(question, Deferred.await(credential), () => Effect.never));
        yield* Effect.yieldNow;
        const joiner = yield* Effect.forkChild(ask(question, Effect.void, () => Effect.succeed('own answer')));
        yield* Effect.yieldNow;
        if (interrupted === 'read') {
          yield* Deferred.succeed(credential, 'granted');
          yield* Effect.yieldNow;
        }
        yield* Fiber.interrupt(sender);
        expect(yield* Fiber.join(joiner)).toBe('own answer');
      }

      const owner = yield* observedOwner();
      const ask = openSharedOwnerRead<string, number>(samePayload);
      const sender = yield* Effect.forkChild(ask(question, owner.connect, owner.read));
      yield* Effect.yieldNow;
      const joiners = [
        yield* Effect.forkChild(ask(question, owner.connect, owner.read)),
        yield* Effect.forkChild(ask(question, owner.connect, owner.read)),
      ] as const;
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(joiners[0]);
      yield* Deferred.succeed(owner.credential, 'granted');
      yield* Deferred.succeed(owner.release, true);
      expect(yield* Fiber.join(sender)).toBe(yield* Fiber.join(joiners[1]));
      expect(owner.reads).toHaveLength(1);
    }),
  );
});

/** What an owner of sets does with one call, and everything it was asked. */
const setOwner = (answer: (payloads: readonly string[]) => Effect.Effect<readonly string[], string>) => {
  const calls: (readonly string[])[] = [];
  const read = <Connection>(_connection: Connection, payloads: readonly string[]) =>
    Effect.suspend(() => {
      calls.push([...payloads]);
      return answer(payloads);
    });
  return { calls, read };
};
const answerOf = (payload: string) => `answer to ${payload}`;
const answerAll = (payloads: readonly string[]) => Effect.succeed(payloads.map(answerOf));
const refuseB = (payload: string) =>
  payload === 'B' ? Effect.fail('B is refused') : Effect.succeed([answerOf(payload)]);
const openSet = (maximum = 16) =>
  openOwnerSetRead<string, string>(maximum, (answer) => !answer.startsWith('unavailable'));
const ofPayload = (payload: string) => ({ ...question, payload });

describe('one owner call that carries the different questions of one Read', () => {
  it.effect('gives everyone the answer to its own question and puts a late question in the next call', () =>
    Effect.gen(function* answersInOrder() {
      const ask = openSet();
      const credential = yield* Deferred.make<string>();
      const release = yield* Deferred.make<boolean>();
      const owner = setOwner((payloads) => Deferred.await(release).pipe(Effect.andThen(answerAll(payloads))));
      const put = Effect.fnUntraced(function* put(payload: string) {
        const fiber = yield* Effect.forkChild(ask(ofPayload(payload), Deferred.await(credential), owner.read));
        yield* Effect.yieldNow;
        return fiber;
      });
      const early = [yield* put('A'), yield* put('B'), yield* put('A')];
      expect(owner.calls).toEqual([]);
      yield* Deferred.succeed(credential, 'granted');
      yield* Effect.yieldNow;
      expect(owner.calls).toEqual([['A', 'B', 'A']]);

      // The first call is still open. It began before this question was asked, so it cannot carry it.
      const late = yield* put('C');
      expect(owner.calls).toEqual([['A', 'B', 'A'], ['C']]);
      yield* Deferred.succeed(release, true);
      expect(yield* Effect.forEach([...early, late], (fiber) => Fiber.join(fiber), { concurrency: 1 })).toEqual(
        ['A', 'B', 'A', 'C'].map(answerOf),
      );
      // Nothing is kept: the same question is asked again.
      expect(yield* ask(ofPayload('A'), Effect.void, owner.read)).toBe(answerOf('A'));
      expect(owner.calls).toHaveLength(3);
    }),
  );

  it.effect('starts another call when one is full, and never mixes phases, scopes, compositions or Reads', () =>
    Effect.gen(function* keepsCallsApart() {
      const ask = openSet(2);
      const otherRead = openSet(2);
      const owner = setOwner(answerAll);
      const asked = [
        [ask, ofPayload('A')],
        [ask, ofPayload('B')],
        [ask, ofPayload('C')],
        [ask, { ...ofPayload('phase'), phase: 'CONFIRM' }],
        [ask, { ...ofPayload('scope'), scope: verifiedTestScope(identity) }],
        [ask, { ...ofPayload('candidate'), correlation: 'candidate:two' }],
        [ask, { ...ofPayload('composition'), compositionRevision: 'revision:two' }],
        [otherRead, ofPayload('read')],
      ] as const;
      const answers = yield* Effect.forEach(asked, ([through, put]) => through(put, Effect.yieldNow, owner.read), {
        concurrency: 8,
      });
      expect(answers).toEqual(asked.map(([, { payload }]) => answerOf(payload)));
      expect(owner.calls).toEqual([['A', 'B'], ['C'], ['phase'], ['scope'], ['candidate'], ['composition'], ['read']]);
    }),
  );

  it.effect('asks each question alone when the call for several fails, dies, or answers only some of them', () =>
    Effect.gen(function* asksAlone() {
      const payloads = ['A', 'B', 'C'];
      const brokenSets = {
        dies: () => Effect.die('crashed'),
        fails: () => Effect.fail('unreachable'),
        incomplete: () =>
          Effect.succeed({ answers: ['first', 'second'] }).pipe(
            catalogAnswers(payloads),
            Effect.map((answers) => answers.map(String)),
            Effect.mapError(() => 'incomplete'),
          ),
      };
      for (const broken of Object.values(brokenSets)) {
        const ask = openSet();
        const owner = setOwner((asked) => (asked.length > 1 ? broken() : refuseB(asked[0] ?? '')));
        const exits = yield* Effect.forEach(
          payloads,
          (payload) => Effect.exit(ask(ofPayload(payload), Effect.yieldNow, owner.read)),
          { concurrency: 3 },
        );
        expect(exits).toEqual([Exit.succeed(answerOf('A')), Exit.fail('B is refused'), Exit.succeed(answerOf('C'))]);
        expect(owner.calls[0]).toEqual(payloads);
        expect(owner.calls).toHaveLength(4);
        expect(owner.calls.slice(1).flat().toSorted()).toEqual(payloads);
      }
    }),
  );

  it.effect('decides a mixed set as it decides each question alone', () =>
    Effect.gen(function* comparesWithAlone() {
      // An owner whose rows are unreadable for a set and for D alone: only D may be told so.
      const decide = (asked: readonly string[]) =>
        Effect.succeed(
          asked.map((payload) => {
            if (payload === 'D' || (payload === 'C' && asked.length > 1)) {
              return `unavailable ${payload}`;
            }
            return payload === 'B' ? 'refused B' : answerOf(payload);
          }),
        );
      const payloads = ['A', 'B', 'C', 'D'];
      const together = setOwner(decide);
      const separate = setOwner(decide);
      const ask = openSet();
      const answers = yield* Effect.forEach(
        payloads,
        (payload) => ask(ofPayload(payload), Effect.yieldNow, together.read),
        { concurrency: 4 },
      );
      expect(answers).toEqual(
        yield* Effect.forEach(payloads, (payload) => openSet()(ofPayload(payload), Effect.void, separate.read), {
          concurrency: 1,
        }),
      );
      expect(answers).toEqual([answerOf('A'), 'refused B', answerOf('C'), 'unavailable D']);
      // The answers that stand are kept; only the two that say nothing are asked again.
      expect(together.calls[0]).toEqual(payloads);
      expect(together.calls).toHaveLength(3);
      expect(together.calls.slice(1).flat().toSorted()).toEqual(['C', 'D']);
    }),
  );

  it.effect('drains a dispatched Catalog batch even when its first purchase closes without a Price', () =>
    Effect.gen(function* finishSharedRead() {
      const ask = openSet();
      const credential = yield* Deferred.make<string>();
      const sent = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const stopped = yield* Deferred.make<boolean>();
      const owner = setOwner((payloads) =>
        Deferred.succeed(sent, true).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(answerAll(payloads))),
      );
      const put = (id: string) => ask(ofPayload(id), Deferred.await(credential), owner.read);
      const first = yield* Effect.forkChild(
        withCatalogDispatches((dispatch) =>
          Effect.scoped(
            Effect.gen(function* noPrice() {
              yield* Effect.forkScoped(dispatch(put('A')).pipe(Effect.ensuring(Deferred.succeed(stopped, true))));
              yield* Deferred.await(sent);
              return 'absent';
            }),
          ),
        ),
      );
      yield* Effect.yieldNow;
      const sibling = yield* Effect.forkChild(withCatalogDispatches((dispatch) => dispatch(put('B'))));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(credential, 'issued');
      yield* Deferred.await(stopped);
      expect(first.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, true);
      expect(yield* Fiber.join(first)).toBe('absent');
      expect(yield* Fiber.join(sibling)).toBe(answerOf('B'));
      expect(owner.calls).toEqual([['A', 'B']]);
    }),
  );

  it.effect('cancels a stalled dispatch when the enclosing request ends', () =>
    Effect.gen(function* cancelRequest() {
      const sent = yield* Deferred.make<boolean>();
      let ended = false;
      const request = yield* Effect.forkChild(
        withCatalogDispatches((dispatch) =>
          dispatch(
            Deferred.succeed(sent, true).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  ended = true;
                }),
              ),
            ),
          ),
        ),
      );
      yield* Deferred.await(sent);
      yield* Fiber.interrupt(request);
      expect(ended).toBe(true);
    }),
  );

  it.effect('leaves the others their own answers when the sender or a joiner is interrupted', () =>
    Effect.gen(function* survivesInterruption() {
      for (const interrupted of ['sender', 'joiner'] as const) {
        const ask = openSet();
        const credential = yield* Deferred.make<string>();
        const release = yield* Deferred.make<boolean>();
        const owner = setOwner((payloads) => Deferred.await(release).pipe(Effect.andThen(answerAll(payloads))));
        const put = Effect.fnUntraced(function* put(payload: string) {
          const fiber = yield* Effect.forkChild(ask(ofPayload(payload), Deferred.await(credential), owner.read));
          yield* Effect.yieldNow;
          return fiber;
        });
        const sender = yield* put('A');
        const joiner = yield* put('B');
        const other = yield* put('C');
        yield* Deferred.succeed(credential, 'granted');
        yield* Effect.yieldNow;
        expect(owner.calls).toEqual([['A', 'B', 'C']]);
        const stopped = interrupted === 'sender' ? sender : joiner;
        yield* Fiber.interrupt(stopped);
        yield* Deferred.succeed(release, true);
        expect(yield* Fiber.join(other)).toBe(answerOf('C'));
        expect(Exit.hasInterrupts(yield* Fiber.await(stopped))).toBe(true);
        // Whoever was interrupted asks nothing more.
        expect(owner.calls.slice(1).some(([payload]) => payload === (stopped === sender ? 'A' : 'B'))).toBe(false);
      }
    }),
  );
});
