import { PageRefusedError, releaseGate } from '@app/storefront-foundation/bff';
import type { MandatoryReadFailure } from '@app/storefront-foundation/bff';
import { OwnerUnavailableError } from '@app/storefront-foundation/resolution';
import { Layer, Duration, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { decodeProfile } from '../support/deployment.ts';
import { getRequest, okOutcome, outcomeOf, recordingResolution } from '../support/gate.ts';
import { application } from '../support/page.ts';

const profile = decodeProfile();
const floor = Duration.seconds(1);
const unknown = outcomeOf({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' });

/** The gate of one request under the floor, whose page reads end as stated. */
const gate = (reads: Effect.Effect<string, MandatoryReadFailure>, outcome = okOutcome(application)) =>
  Effect.flatMap(Layer.build(recordingResolution(outcome).layer), (resolution) =>
    Effect.provideContext(
      releaseGate({ notFoundFloor: floor, profile, reads: () => reads, request: getRequest() }),
      resolution,
    ),
  );

const refused = Effect.fail(new PageRefusedError({ refusal: { outcome: 'NOT_DISCLOSED' } }));

it.effect('releases a hidden and an unknown address at the same time, however long their reads took', () =>
  Effect.gen(function* check() {
    const hidden = yield* Effect.forkChild(gate(refused.pipe(Effect.delay(Duration.millis(400)))));
    const absent = yield* Effect.forkChild(gate(Effect.succeed('VIEW'), unknown));
    yield* TestClock.adjust(Duration.millis(999));
    expect(hidden.pollUnsafe()).toBeUndefined();
    expect(absent.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(Duration.millis(1));
    for (const fiber of [hidden, absent]) {
      const decision = yield* Fiber.join(fiber);
      expect(decision.kind === 'ANSWER' && decision.response.status).toBe(404);
    }
  }),
);

it.effect('adds nothing to a refusal that already took longer than the floor', () =>
  Effect.gen(function* check() {
    const slow = yield* Effect.forkChild(gate(refused.pipe(Effect.delay(Duration.millis(1500)))));
    yield* TestClock.adjust(Duration.millis(1500));
    expect(slow.pollUnsafe()).toBeDefined();
  }),
);

it.effect('holds back neither a page nor an outage', () =>
  Effect.gen(function* check() {
    const page = yield* gate(Effect.succeed('VIEW'));
    expect(page.kind).toBe('RENDER');
    const outage = yield* gate(Effect.fail(new OwnerUnavailableError({ reason: 'down' })));
    expect(outage.kind === 'ANSWER' && outage.response.status).toBe(503);
  }),
);
