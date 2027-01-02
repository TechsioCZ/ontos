import { Effect, Exit, Fiber } from 'effect';
import { expect, it } from 'effect-rstest';

import { localCrypto } from '../../src/crypto/local-crypto.ts';

it.live('stops at once when its caller leaves, although the step never answers', () =>
  Effect.gen(function* abandonedStep() {
    const step = yield* localCrypto({ catch: () => 'failed', try: () => Promise.withResolvers<never>().promise }).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Fiber.interrupt(step);
    expect(Exit.hasInterrupts(yield* Fiber.await(step))).toBe(true);
  }),
);
