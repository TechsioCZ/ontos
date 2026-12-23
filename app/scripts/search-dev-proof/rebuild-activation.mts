import { Duration, Effect, Option, Ref, Result, Schema } from 'effect';

import { StorefrontSearchResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { HttpClient } from 'effect/http';
import type { SecureRandom } from 'effect/crypto';
import type { RaceBuyerAnswer } from './business.mts';
import type { ProofRecorder, ProofVerdict } from './report.mts';
import { observeWindow, recordWindow } from './drill.mts';
import type { DrillProduct } from './drill.mts';
import type { Exchange } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { awaitSettled, isSettled, knownRuns, readSettle, settleFields } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { check, record } from './report.mts';
import { refusalFields } from './seed.mts';

/*
 * G5 #1701 on DEV: a configuration activation on the very storefront Search is rebuilding. A REBUILD of the storefront
 * is queued; once its run is seen open, the configuration lifecycle (`configuration.mts`) turns the storefront's
 * Category results the other way, activates it, and restores the original activation. Meanwhile the Guest asks for the
 * published run Product every second. Every answer must be wholly old or wholly new: the Category group follows the
 * activations in order (old, new, old) and never flips back and forth; no complete answer leaves out the Product; the
 * rebuilt slices serve afterwards. A rebuild that ended before the activation could begin leaves the overlap BLOCKED.
 */

export const REBUILD_ACTIVATION = 'G5 activation during a rebuild';
const PHASE = 'storefront';
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), {
  onExcessProperty: 'error',
});

/** The Category group state of one strict full search answer: `ready` or `disabled`; none for any other answer. */
export const categoryGroupOf = (answer: Exchange): Option.Option<string> =>
  answer.status === 200
    ? fullAnswer(answer.body).pipe(
        Option.flatMap((page) => (page.state === 'results' ? Option.some(page.categories.state) : Option.none())),
      )
    : Option.none();

/** How often the observed Category group changed state, in the order answered. */
export const switchesOf = (states: readonly string[]) => {
  let switches = 0;
  for (const [index, state] of states.entries()) {
    if (index > 0 && states[index - 1] !== state) {
      switches += 1;
    }
  }
  return switches;
};

/** The configuration's own changes are an activation and its rollback: more switches mix old and new. */
const ACTIVATION_SWITCHES = 2;

type Sample = Effect.Effect<boolean, never, HttpClient.HttpClient>;
/** Buyer A of another, B2B storefront: one judged answer per sample, and whether it returns to its baseline. */
interface RaceBuyer {
  readonly absent: Sample;
  readonly deny: NonNullable<RaceControls['deny']>;
  readonly resealed: Sample;
  readonly sample: Effect.Effect<RaceBuyerAnswer, never, HttpClient.HttpClient>;
}
interface RaceControls {
  readonly absent: Sample | null;
  readonly buyer: RaceBuyer | null;
  readonly deny: Effect.Effect<
    boolean,
    never,
    HttpClient.HttpClient | SecureRandom.SecureRandom | ProofRecorder
  > | null;
  readonly english: Sample | null;
}
const raceNote =
  (overlap: boolean, samples: number) => (step: string, supplied: boolean, ok: boolean, expected: string) => {
    let verdict: ProofVerdict = 'BLOCKED';
    if (supplied && !ok) {
      verdict = 'FAIL';
    } else if (supplied && overlap && samples > 0) {
      verdict = 'PASS';
    }
    return record(check(PHASE, `${REBUILD_ACTIVATION}: ${step}`, verdict, { expected, fields: { overlap, samples } }));
  };
export const raceChecks = (controls: RaceControls) => {
  let restored = false;
  let denied = false;
  let buyerClean = true;
  let buyerDenied = false;
  let activated = false;
  let clean = true;
  const buyerAnswers = new Set<RaceBuyerAnswer>();
  let english = true;
  let samples = 0;
  let activeClean = false;
  let restoredClean = false;
  const absentNow = Effect.gen(function* absentNow() {
    if (buyerDenied && controls.buyer) {
      buyerClean = (yield* controls.buyer.absent) && buyerClean;
    }
    return denied && controls.absent ? yield* controls.absent : false;
  });
  const checkAbsent = Effect.gen(function* checkAbsent() {
    if (denied && controls.absent) {
      clean = (yield* absentNow) && clean;
    }
  });
  const afterActivation = Effect.gen(function* activatedCheck() {
    activeClean = yield* absentNow;
    clean = activeClean && clean;
    activated = true;
  });
  const afterRollback = Effect.gen(function* restoredCheck() {
    restoredClean = yield* absentNow;
    restored = true;
  });
  const sample = Effect.gen(function* sampleRace() {
    if (controls.buyer) {
      buyerAnswers.add(yield* controls.buyer.sample);
    }
    if (controls.english) {
      english = (yield* controls.english) && english;
    }
    yield* checkAbsent;
    samples += 1;
  });
  const withdraw = Effect.gen(function* withdraw() {
    if (controls.deny) {
      denied = yield* controls.deny;
      if (denied && controls.buyer) {
        buyerDenied = yield* controls.buyer.deny;
      }
      yield* checkAbsent;
    }
  });
  const finish = (overlap: boolean) =>
    Effect.gen(function* verdicts() {
      yield* checkAbsent;
      const note = raceNote(overlap, samples);
      const buyerNeed =
        '--customers with a separate Demo B2B storefront and buyer A serving the shared and private Products during REBUILD';
      yield* note(
        'neither buyer shows the withdrawn Product in CS or EN on any route',
        buyerDenied && denied && controls.absent !== null,
        buyerClean && !buyerAnswers.has('shown'),
        buyerNeed,
      );
      // Until the runner reseals buyer A's lane after the run's Assortment writes, a declared 503 or a live decided
      // page of the same Products is correct; nothing else is.
      yield* note(
        'buyer A unchanged or declared unavailable',
        controls.buyer !== null,
        !buyerAnswers.has('drift'),
        buyerNeed,
      );
      // Asked only when the window was observed; otherwise the check stays BLOCKED.
      const resealed = controls.buyer !== null && overlap && samples > 0 ? yield* controls.buyer.resealed : true;
      yield* note('buyer A unchanged once resealed', controls.buyer !== null, resealed, buyerNeed);
      yield* note(
        'English answer unchanged',
        controls.english !== null,
        english,
        'ENROLL en on the Demo storefront and supply a published English --article-query',
      );
      const ready = denied && controls.absent !== null;
      yield* note(
        'withdrawn throughout rebuild',
        ready,
        clean,
        'a visible run probe and a committed Assortment DENY while REBUILD is open',
      );
      yield* note(
        'withdrawn after activation',
        ready && activated,
        activeClean,
        'a committed DENY and successful configuration activation',
      );
      yield* note(
        'withdrawn after rollback',
        ready && activated && restored,
        restoredClean,
        'the denied probe absent after configuration restoration',
      );
    });
  return { afterActivation, afterRollback, finish, sample, withdraw };
};

export interface RebuildActivationInput<E, R> {
  /** The configuration lifecycle on the same storefront: change, activate, see it, restore. */
  readonly activate: Effect.Effect<void, E, R>;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly race?: ReturnType<typeof raceChecks>;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
  readonly tuple: ProjectionTuple;
}

export const runRebuildActivation = <E, R>(input: RebuildActivationInput<E, R>) =>
  Effect.gen(function* rebuildActivation() {
    const label = REBUILD_ACTIVATION;
    const baseline = yield* Effect.result(input.operator.status);
    if (Result.isFailure(baseline)) {
      yield* record(
        check(PHASE, `${label}: projection status before the drill`, 'BLOCKED', {
          expected: 'demo-owner reads search-projection-status in the selling company',
          fields: refusalFields(baseline.failure),
        }),
      );
      return;
    }
    const before = knownRuns(baseline.success);
    const step = `${label}: Search queues REBUILD`;
    const queued = yield* Effect.result(input.operator.request('REBUILD', step));
    if (Result.isFailure(queued)) {
      yield* record(
        check(PHASE, step, 'FAIL', {
          expected: 'the projection integration key admitted and the request queued',
          fields: refusalFields(queued.failure),
        }),
      );
      return;
    }
    yield* record(check(PHASE, step, 'PASS', { fields: { requestId: queued.success, runsBefore: before.size } }));
    const scope = { kind: 'tuple', tuple: input.tuple } as const;
    const states: string[] = [];
    const done = yield* Ref.make(false);
    const drive = Effect.gen(function* activateWhileRebuilding() {
      const begun = yield* awaitSettled(
        input.operator,
        scope,
        before,
        input.timeout,
        (reading) => reading.running || isSettled(reading),
      );
      let overlapped = begun.settled && Option.exists(begun.last, ({ running }) => running);
      if (input.race) {
        yield* input.race.sample;
        yield* input.race.withdraw;
        const current = yield* Effect.option(input.operator.status);
        overlapped &&= Option.exists(current, (status) => readSettle(status, scope, before).running);
      }
      yield* input.activate;
      const settled = yield* awaitSettled(input.operator, scope, before, input.timeout);
      return { overlapped, settled };
    }).pipe(Effect.ensuring(Ref.set(done, true)));
    const [tally, { overlapped, settled }] = yield* Effect.all(
      [
        observeWindow(input.read, input.product, done, Duration.times(input.timeout, 4), (answer) => {
          Option.map(categoryGroupOf(answer), (state) => states.push(state));
        }),
        Effect.all(
          [
            drive,
            Effect.gen(function* watch() {
              if (input.race) {
                while (!(yield* Ref.get(done))) {
                  yield* input.race.sample;
                  yield* Effect.sleep('1 second');
                }
              }
            }),
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.map(([result]) => result)),
      ],
      { concurrency: 'unbounded' },
    );
    yield* record(
      check(
        PHASE,
        `${label}: the activation began while the storefront was rebuilding`,
        overlapped ? 'PASS' : 'BLOCKED',
        {
          expected: 'a run of the REBUILD still open when the activation began; this rebuild ended first',
          fields: settleFields(settled),
        },
      ),
    );
    yield* record(
      check(
        PHASE,
        `${label}: every slice of the storefront serves again from the rebuilt generation`,
        settled.settled ? 'PASS' : 'FAIL',
        {
          expected: 'every slice ACTIVE and READY, serving the lane a run begun after the request ACTIVATED',
          fields: settleFields(settled),
        },
      ),
    );
    if (input.race) {
      yield* input.race.finish(overlapped);
    }
    const switches = switchesOf(states);
    let verdict: ProofVerdict = 'BLOCKED';
    if (switches > ACTIVATION_SWITCHES) {
      verdict = 'FAIL';
    } else if (states.length > 0) {
      verdict = 'PASS';
    }
    yield* record(
      check(PHASE, `${label}: every answer is wholly old or wholly new`, verdict, {
        expected:
          verdict === 'BLOCKED'
            ? 'strict full search answers during the window'
            : 'the Category group following the activation and its rollback in order, never flipping back and forth',
        fields: {
          answers: states.length,
          sequence: states.filter((state, index) => states[index - 1] !== state).join('>'),
          switches,
        },
      }),
    );
    yield* recordWindow(label, tally);
  });
