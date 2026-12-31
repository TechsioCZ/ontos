import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { relayActionOf } from '../support/handoff-relay.ts';
import { decideOne, ingest, minutesFromNow, targetOf } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import {
  answers,
  attemptsOf,
  crashAfterProviderCall,
  recoverableType,
  reconcileOnly,
  stepWith,
} from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1618] The handoff relay THROUGH the public boundary of the Action runtime, as its integration principal calls it, over
 * native PostgreSQL and the real scoped read routine. It asks no owner and calls no transport; the handoff double only
 * shows what the pre-handoff step does to an intent before a late ask. Nothing here is delivery evidence.
 */
const CONFIGURATION_BROKEN = () => Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const);

const setup = makeRuntimeDatabase().pipe(
  // both recipients get a Privacy answer: a question that fails stores nothing, so there would be no second intent
  Effect.flatMap((database) => intakeWorld(database, { recipients: ['customer-1', 'customer-2'] })),
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the handoff relay asks only for an evaluation that is due (#1618, #1632)',
  (suite) => {
    suite.effect('queues the evaluation of a never-evaluated intent with identities only', () =>
      Effect.gen(function* firstEvaluation() {
        const world = yield* setup;
        const { intentId, requestId } = yield* decideOne(world);
        const relay = yield* relayActionOf(world);

        expect(yield* relay.ask({ intentId, requestId })).toBe('REQUESTED');
        expect(relay.queued()).toStrictEqual([{ intentId, requestId }]);
      }),
    );

    suite.effect('relays an attempted intent only once its history proves non-acceptance and its type may retry', () =>
      Effect.gen(function* continuation() {
        const recoverable = yield* setup;
        const world = yield* intakeWorld(recoverable.database, { types: [recoverableType()] });
        const noRule = yield* intakeWorld(recoverable.database);
        for (const [owner, expected] of [
          [world, 'REQUESTED'],
          [noRule, 'handoff_not_first'],
        ] as const) {
          const { intentId, requestId } = yield* decideOne(owner);
          const handoff = handoffDouble(answers.timeout);
          yield* stepWith(owner, handoff, intentId);
          const relay = yield* relayActionOf(owner);
          // an unknown effect is never continued
          expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');

          const [attempt] = yield* attemptsOf(owner, intentId);
          const target = targetOf(owner, intentId, attempt?.attemptId ?? '');
          const observedAt = yield* minutesFromNow(1);
          yield* ingest(owner, step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt }));
          yield* reconcileOnly(owner, intentId, []);

          expect(yield* relay.ask({ intentId, requestId })).toBe(expected);
          expect(relay.queued()).toStrictEqual(expected === 'REQUESTED' ? [{ intentId, requestId }] : []);
          // asking is no send: the one call is the first attempt's
          expect(handoff.calls).toHaveLength(1);
        }
      }),
    );

    /** What the last answer of the transport leaves an intent with, and whether the relay then queues an evaluation. */
    suite.effect.each([
      [
        'nothing was submitted (no usable configuration), no recovery rule',
        undefined,
        CONFIGURATION_BROKEN,
        false,
        true,
      ],
      [
        'nothing was submitted (no usable configuration), a rule',
        recoverableType(3),
        CONFIGURATION_BROKEN,
        false,
        true,
      ],
      ['a temporary refusal, a rule with room', recoverableType(3), answers.rateLimited, false, true],
      ['a temporary refusal, the rule limit reached', recoverableType(1), answers.rateLimited, false, false],
      ['a temporary refusal, no recovery rule', undefined, answers.rateLimited, false, false],
      ['an unknown effect (timeout), a rule', recoverableType(3), answers.timeout, false, false],
      [
        'an attempt left PREPARED by a failure after the call, a rule',
        recoverableType(3),
        answers.timeout,
        true,
        false,
      ],
      ['an accepted attempt, a rule', recoverableType(3), answers.accepted, false, false],
    ] as const)('relays after: %s', ([, type, answer, crash, admitted]) =>
      Effect.gen(function* admission() {
        const base = yield* setup;
        const world = yield* intakeWorld(base.database, type === undefined ? {} : { types: [type] });
        const { intentId, requestId } = yield* decideOne(world);
        const handoff = handoffDouble(answer);
        yield* crash ? crashAfterProviderCall(world, handoff, intentId) : stepWith(world, handoff, intentId);
        const relay = yield* relayActionOf(world);

        expect(yield* relay.ask({ intentId, requestId })).toBe(admitted ? 'REQUESTED' : 'handoff_not_first');
        expect(relay.queued()).toStrictEqual(admitted ? [{ intentId, requestId }] : []);
        // asking is no send
        expect(handoff.calls).toHaveLength(1);
      }),
    );

    suite.effect('refuses an intent a proven stop ended', () =>
      Effect.gen(function* stopped() {
        const base = yield* setup;
        const world = yield* intakeWorld(base.database, { types: [recoverableType()] });
        const { intentId, requestId } = yield* decideOne(world);
        const handoff = handoffDouble(answers.rateLimited);
        yield* stepWith(world, handoff, intentId);
        world.source.state.latestRevision = 2;
        yield* stepWith(world, handoff, intentId);
        const relay = yield* relayActionOf(world);

        expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');
        expect(relay.queued()).toStrictEqual([]);
      }),
    );

    suite.effect('refuses an accepted intent, and one this Tenant has not, and queues nothing', () =>
      Effect.gen(function* notFirst() {
        const world = yield* setup;
        const { intentId, requestId } = yield* decideOne(world);
        const handoff = handoffDouble(answers.accepted);
        yield* stepWith(world, handoff, intentId);
        const relay = yield* relayActionOf(world);

        expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');
        // another request's identity, and another Tenant's relay, name nothing this Tenant may continue
        const other = yield* decideOne(world, 'customer-1', 'fixture-occurrence-2');
        expect(yield* relay.ask({ intentId: other.intentId, requestId })).toBe('handoff_intent_unknown');
        const foreign = yield* relayActionOf(yield* setup);
        expect(yield* foreign.ask(other)).toBe('handoff_intent_unknown');
        expect([relay.queued(), foreign.queued()]).toStrictEqual([[], []]);
        // the relay called no transport: the one call is the step's own
        expect(handoff.calls).toHaveLength(1);
      }),
    );
  },
);
