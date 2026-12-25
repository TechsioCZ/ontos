import { DateTime, Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, describe, expect, it } from 'effect-rstest';

import { openSharedOwnerRead } from '../../src/integrations/shared-owner-read.ts';
import type { OwnerQuestion } from '../../src/integrations/shared-owner-read.ts';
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
