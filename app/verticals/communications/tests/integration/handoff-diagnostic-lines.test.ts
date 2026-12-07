import { NodeCrypto } from '@effect/platform-node';
import { Deferred, Effect, Exit, Cause, Fiber, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import { decideOne, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { attemptsOf, stopsOf } from '../support/recovery-world.ts';
import { ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';

/**
 * [#1636] The closed lines the step writes when its answer would otherwise be lost or unreadable, and what a shutdown leaves,
 * on native PostgreSQL through the real routines. The owners, the release and the Messaging Adapter are LABELLED doubles.
 */

const setup = makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database)));

const stepOf = (
  world: World,
  handoff: ReturnType<typeof handoffDouble>,
  intentId: typeof MessageIntentIdSchema.Type,
  scoped: ScopedRunner = scopedIn(world),
) =>
  processIntentHandoff({ intentId, tenantId: world.tenantId }, scoped).pipe(
    Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer)),
  );

/** The lines with the code, each of which must name the Tenant, the intent and the attempt. */
const linesOf = (logs: readonly string[], code: string) => logs.filter((line) => line.includes(code));
const naming = (world: World, intentId: string, attemptId: string) => (line: string) =>
  [world.tenantId, intentId, attemptId].every((id) => line.includes(id));

/** Runs the program until `reached`, shuts it down as a stopping process would, and answers how it ended. */
const shutDownWhen = <Value, Failure>(program: Effect.Effect<Value, Failure>, reached: Deferred.Deferred<null>) =>
  Effect.gen(function* shutdown() {
    const fiber = yield* Effect.forkChild(program);
    yield* Deferred.await(reached);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
  });

/** The runner whose `hanging`-th transaction never answers, so a shutdown meets the step exactly there. */
const hangingAt = (world: World, hanging: number, reached: Deferred.Deferred<null>): ScopedRunner => {
  let count = 0;
  const real = scopedIn(world);
  return (program) =>
    Effect.suspend(() => {
      count += 1;
      return count === hanging ? Deferred.succeed(reached, null).pipe(Effect.andThen(Effect.never)) : real(program);
    });
};

describe('the closed lines of an answer that is lost or unreadable (#1636)', () => {
  it.live('a shutdown between the provider answer and its save leaves exactly one line naming the attempt', () =>
    Effect.gen(function* lostSave() {
      const world = yield* setup;
      const { intentId } = yield* decideOne(world);
      const handoff = handoffDouble();
      const reached = yield* Deferred.make<null>();
      const seen = diagnostics();
      // transactions: 1 read, 2 begin, 3 call permit, 4 save of the answer
      expect(
        yield* seen.capture(shutDownWhen(stepOf(world, handoff, intentId, hangingAt(world, 4, reached)), reached)),
      ).toBe(true);
      expect(handoff.calls).toHaveLength(1);
      const attemptId = yield* attemptIdOf(intentId, 1).pipe(Effect.provide(NodeCrypto.layer));
      const lines = linesOf(seen.logs, 'RESULT_NOT_SAVED');
      expect(lines).toHaveLength(1);
      expect(lines.every(naming(world, intentId, attemptId))).toBe(true);
      expect(lines[0]).toContain('ACCEPTED');
      expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['PREPARED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a shutdown while the call is in flight leaves one line, and nothing of a dying clean-up', () =>
    Effect.gen(function* lostCall() {
      const world = yield* setup;
      const { intentId } = yield* decideOne(world);
      const reached = yield* Deferred.make<null>();
      const handoff = handoffDouble(() =>
        Deferred.succeed(reached, null).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Effect.die(new Error(`submitting to ${ORIGINAL_ADDRESS}`))),
        ),
      );
      const seen = diagnostics();
      expect(yield* seen.capture(shutDownWhen(stepOf(world, handoff, intentId), reached))).toBe(true);
      const attemptId = handoff.calls[0]?.attemptId ?? '';
      const lines = linesOf(seen.logs, 'SUBMISSION_INTERRUPTED');
      expect(lines).toHaveLength(1);
      expect(lines.every(naming(world, intentId, attemptId))).toBe(true);
      expect(linesOf(seen.logs, 'SUBMISSION_DEFECT')).toEqual([]);
      expect(leaksIn(['puvodni@'], [...seen.logs, ...seen.spans, ...seen.output])).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a shutdown during the release records no stop and keeps the port clean-up out of every span', () =>
    Effect.gen(function* duringRelease() {
      const world = yield* setup;
      const { intentId } = yield* decideOne(world);
      const reached = yield* Deferred.make<null>();
      world.release.state.answer = () =>
        Deferred.succeed(reached, null).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Effect.die(new Error(`releasing ${ORIGINAL_ADDRESS}`))),
        );
      const handoff = handoffDouble();
      const seen = diagnostics();
      expect(yield* seen.capture(shutDownWhen(stepOf(world, handoff, intentId), reached))).toBe(true);
      expect(handoff.calls).toEqual([]);
      expect(yield* stopsOf(world, intentId)).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
      expect(seen.spans.some((line) => line.startsWith('Communications.askProtectedRelease'))).toBe(true);
      expect(leaksIn(['puvodni@'], [...seen.logs, ...seen.spans, ...seen.output])).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an answer that is not taken is said once, by identities only, and stays an unknown effect', () =>
    Effect.gen(function* unreadable() {
      const world = yield* setup;
      const { intentId } = yield* decideOne(world);
      const handoff = handoffDouble(() => {
        const spread = {
          kind: 'ACCEPTED',
          providerKey: 'fixture-provider',
          providerRef: 'LEAK-REF',
          receipt: ORIGINAL_ADDRESS,
        } as const;
        return Effect.succeed(spread);
      });
      const seen = diagnostics();
      const processing = yield* seen.capture(stepOf(world, handoff, intentId));
      expect(processing).toMatchObject({ evidence: { outcome: { reason: 'response_invalid' } } });
      const lines = linesOf(seen.logs, 'ANSWER_UNREADABLE');
      expect(lines).toHaveLength(1);
      expect(lines.every(naming(world, intentId, handoff.calls[0]?.attemptId ?? ''))).toBe(true);
      expect(leaksIn(['puvodni@', 'LEAK-REF'], [...seen.logs, ...seen.spans, ...seen.output])).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
