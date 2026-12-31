import { DateTime, Effect, Fiber, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CallNotAuthorizedRetryDue,
  PreparedCallUnresolved,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import { reconcileAndEvaluate } from '../../src/recovery/reconcile-provider-evidence.ts';
import { fixtureType } from '../unit/support/catalog-fixtures.ts';
import {
  ackLost,
  ANSWER,
  around,
  BEGIN,
  deliveryAfter,
  diesBefore,
  makeStall,
  PERMIT,
  permitsOf,
  setup,
  statesOf,
  stepOf,
} from '../support/call-boundary-world.spec.ts';
import type { Intent } from '../support/call-boundary-world.spec.ts';
import { decideOne, ingest, scopedIn, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { nativePlatform } from '../support/persistence.fixture.ts';
import { attemptsOf, kindOf, recoveriesOf } from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1656, design 2.3] No delivery is ever completed while an attempt is PREPARED without evidence of a presence, whether or
 * not it holds a call permit: it waits inside the window. After it, a permitted one fails, and a bound one that holds no
 * permit is closed as not attempted, because no permit can be written after the window (#1658). Native PostgreSQL, the real step and routines;
 * the Messaging Adapter (which counts every call that reaches it), the owners and the provider evidence are LABELLED doubles.
 */

const OBSERVED_AT = DateTime.makeUnsafe(Date.UTC(2026, 10, 30, 12, 0));
type Handoff = ReturnType<typeof handoffDouble>;

const reconcileOf = (world: World, handoff: Handoff, intentId: Intent) =>
  Effect.scoped(
    Effect.gen(function* reconcile() {
      const ports = yield* Layer.build(Layer.merge(world.portsFor(world.types), handoff.layer));
      return yield* reconcileAndEvaluate({ evidence: [], intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
        Effect.provideContext(ports),
        Effect.map(({ processing }) => processing),
      );
    }),
  );

/** An attempt begun by a worker that never got the answer of its begin, so it holds no permit. */
const unpermitted = Effect.fnUntraced(function* begun(types?: Parameters<typeof setup>[0]) {
  const world = yield* setup(types);
  const handoff = handoffDouble();
  const { intentId } = yield* decideOne(world);
  yield* Effect.exit(stepOf(world, handoff, intentId, { scoped: ackLost(world, BEGIN) }));
  const [attempt] = yield* attemptsOf(world, intentId);
  const target = targetOf(world, intentId, attempt?.attemptId ?? '');
  const proveNonAcceptance = ingest(
    world,
    step22Double.nonAcceptanceProven(target, { key: 'absent', observedAt: OBSERVED_AT }),
  );
  return { handoff, intentId, proveNonAcceptance, target, world };
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a permitted attempt whose answer was never saved (#1656 H1)',
  (suite) => {
    suite.effect('is never done and never called again: deferred inside the window, then failed typed', () =>
      Effect.gen(function* lostAnswer() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        yield* Effect.exit(stepOf(world, handoff, intentId, { scoped: diesBefore(world, ANSWER) }));
        expect(yield* permitsOf(world, intentId)).toHaveLength(1);
        const [attempt] = yield* attemptsOf(world, intentId);
        for (const delivery of [stepOf(world, handoff, intentId), reconcileOf(world, handoff, intentId)]) {
          const early = yield* delivery;
          expect(early).toEqual({
            intentId,
            kind: 'PREPARED_CALL_UNRESOLVED',
            windowEndsAtMs: (attempt?.preparedAt.getTime() ?? 0) + 30_000,
          });
          expect(yield* deliveryAfter(early)).toBe('OutboxWorkerDeferred');
        }
        const late = yield* stepOf(world, handoff, intentId, { callLeaseMs: 0 });
        expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(late))).toEqual(
          new PreparedCallUnresolved({ intentId }),
        );
        expect(handoff.calls).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'stops and halts over a PREPARED attempt never complete a delivery (#1656 L1)',
  (suite) => {
    suite.effect('a halted recovery (no approved rule) is recorded and the delivery still waits for the attempt', () =>
      Effect.gen(function* halted() {
        const { handoff, intentId, proveNonAcceptance, world } = yield* unpermitted([fixtureType()]);
        yield* proveNonAcceptance;
        for (const delivery of [reconcileOf(world, handoff, intentId), stepOf(world, handoff, intentId)]) {
          const processing = yield* delivery;
          expect(processing.kind).toBe('PREPARED_WITHOUT_PERMIT');
          expect(yield* deliveryAfter(processing)).toBe('OutboxWorkerDeferred');
        }
        expect((yield* recoveriesOf(world, intentId)).map(({ code, outcome }) => [outcome, code])).toEqual([
          ['HALTED', 'NO_RECOVERY_RULE'],
        ]);
        expect(handoff.calls).toEqual([]);
        expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      }),
    );

    suite.effect('a proven recovery stop, when it is recorded and when it is met again, leaves the delivery open', () =>
      Effect.gen(function* stopped() {
        const { handoff, intentId, proveNonAcceptance, world } = yield* unpermitted();
        yield* proveNonAcceptance;
        world.source.state.state = 'closed';
        // the first run records the proven stop, the second meets it
        for (let delivery = 0; delivery < 2; delivery += 1) {
          const processing = yield* stepOf(world, handoff, intentId);
          expect(processing.kind).toBe('PREPARED_WITHOUT_PERMIT');
          expect(yield* deliveryAfter(processing)).toBe('OutboxWorkerDeferred');
        }
        expect((yield* recoveriesOf(world, intentId)).map(({ outcome, proven }) => [outcome, proven])).toEqual([
          ['STOPPED', true],
        ]);
        // after its window the permit table proves the attempt was never called: it is closed as not attempted, never sent
        const late = yield* stepOf(world, handoff, intentId, { callLeaseMs: 0 });
        expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(late))).toEqual(
          new CallNotAuthorizedRetryDue({ intentId }),
        );
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
        // and the proven stop stays final
        const after = yield* stepOf(world, handoff, intentId);
        expect(kindOf(after)).toBe('SKIPPED:ALREADY_STOPPED');
        expect(yield* deliveryAfter(after)).toBe('done');
        expect(handoff.calls).toEqual([]);
      }),
    );

    suite.effect('evidence that the provider had the submission completes the delivery of an unpermitted attempt', () =>
      Effect.gen(function* presence() {
        const { handoff, intentId, target, world } = yield* unpermitted();
        yield* ingest(world, step22Double.acceptanceProven(target, { key: 'present', observedAt: OBSERVED_AT }));
        const processing = yield* stepOf(world, handoff, intentId);
        expect(kindOf(processing)).toBe('SKIPPED:ALREADY_FINISHED');
        expect(yield* deliveryAfter(processing)).toBe('done');
        expect(handoff.calls).toEqual([]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the attempts change while a delivery is deciding to complete (#1656 H1)',
  (suite) => {
    suite.effect(
      'the holder records that it never called after this delivery read PREPARED: redelivered, not done',
      () =>
        Effect.gen(function* movedAfterRead() {
          const world = yield* setup();
          const handoff = handoffDouble();
          const { intentId } = yield* decideOne(world);
          const stall = yield* makeStall();
          const holder = yield* Effect.forkChild(
            stepOf(world, handoff, intentId, {
              scoped: around(world, PERMIT, (transaction) => stall.here.pipe(Effect.andThen(transaction))),
            }),
          );
          yield* stall.arrived;
          // transaction 1 reads the PREPARED attempt, transaction 2 looks once more before the delivery would complete
          const other = yield* stepOf(world, handoff, intentId, {
            scoped: around(world, 2, (transaction) => Fiber.interrupt(holder).pipe(Effect.andThen(transaction))),
          });
          expect(other).toEqual({ intentId, kind: 'HISTORY_MOVED' });
          expect(yield* deliveryAfter(other)).toBe('HandoffHistoryMoved');
          expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
          expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('HANDED_OFF');
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('an attempt begun and refused between this delivery’s read and its begin: redelivered, not done', () =>
      Effect.gen(function* movedBeforeBegin() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        // the other delivery runs whole, with a window that is already closed, right before this one begins
        const refused = stepOf(world, handoff, intentId, { callLeaseMs: 0 });
        const processing = yield* stepOf(world, handoff, intentId, {
          scoped: around(world, BEGIN, (transaction) => refused.pipe(Effect.orDie, Effect.andThen(transaction))),
        });
        expect(processing).toEqual({ intentId, kind: 'HISTORY_MOVED' });
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
        expect(handoff.calls).toEqual([]);
      }),
    );

    suite.effect('control: an attempt another delivery finished as accepted completes this one', () =>
      Effect.gen(function* movedToAccepted() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const accepted = stepOf(world, handoff, intentId);
        const processing = yield* stepOf(world, handoff, intentId, {
          scoped: around(world, BEGIN, (transaction) => accepted.pipe(Effect.orDie, Effect.andThen(transaction))),
        });
        expect(kindOf(processing)).toBe('SKIPPED:ALREADY_FINISHED');
        expect(yield* deliveryAfter(processing)).toBe('done');
        expect(handoff.calls).toHaveLength(1);
      }),
    );
  },
);
