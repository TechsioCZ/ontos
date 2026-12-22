import { Effect, Fiber, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { awaitEligiblePrivacyFixtureDelivery } from '../integration/support/pending-privacy-delivery.mts';

const unmatched = { delivery_status: Option.none(), matched: false };
const pending = { delivery_status: Option.some('pending'), matched: true };

it.effect('waits for the exact eligible delivery after a matcher pass skips the admitted message', () =>
  Effect.gen(function* matchAfterSkippedPass() {
    let matches = 0;
    const waiter = yield* awaitEligiblePrivacyFixtureDelivery(
      Effect.sync(() => [matches < 2 ? unmatched : pending]),
      Effect.sync(() => {
        matches += 1;
      }),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('100 millis');
    yield* Fiber.join(waiter);
    expect(matches).toBe(2);
  }),
);

it.effect('retains the original hold eligibility for a processing delivery', () =>
  awaitEligiblePrivacyFixtureDelivery(
    Effect.succeed([{ delivery_status: Option.some('processing'), matched: true }]),
    Effect.die('an already eligible delivery does not require the matcher'),
  ),
);

for (const [label, rows, expected] of [
  ['a missing admitted message', [], 'missing-message'],
  ['duplicate deliveries', [pending, pending], 'duplicate'],
  ['a match without its worker', [{ delivery_status: Option.none(), matched: true }], 'missing-worker'],
  ['a finished delivery', [{ delivery_status: Option.some('done'), matched: true }], 'not-eligible'],
] as const) {
  it.effect(`rejects ${label} without retrying the matcher`, () =>
    awaitEligiblePrivacyFixtureDelivery(Effect.succeed(rows), Effect.die('invalid states may not be retried')).pipe(
      Effect.flip,
      Effect.map((outcome) => expect(outcome.reason).toBe(expected)),
    ),
  );
}

it.effect('bounds a still-unmatched admitted message even if the matcher makes no progress', () =>
  Effect.gen(function* boundMatcherWithoutProgress() {
    const waiter = yield* awaitEligiblePrivacyFixtureDelivery(Effect.succeed([unmatched]), Effect.void).pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust('10 seconds');
    expect((yield* Fiber.join(waiter)).reason).toBe('matcher-timeout');
  }),
);
