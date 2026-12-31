import { NodeRuntime } from '@effect/platform-node';
import { Config, Console, Effect, Layer, Schema } from 'effect';

import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { stepOver } from './history-world.ts';
import { intakeWorld } from './intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from './persistence.fixture.ts';
import { recoverableType } from './recovery-world.ts';
import { resendAdapter, senderOf, sentText, TagsSchema, variablesOf } from './resend-adapter-world.ts';
import { standInDatabaseClock } from './trusted-clock.ts';

/** One handoff in its own Node process. Only the fictional correlation tags cross back to the test. */
const worker = Effect.gen(function* run() {
  const tenantId = yield* Config.String('HANDOFF_TEST_TENANT');
  const intentId = yield* Config.schema(MessageIntentIdSchema, 'HANDOFF_TEST_INTENT');
  const world = yield* intakeWorld(yield* makeRuntimeDatabase(), {
    tenantId,
    types: [recoverableType()],
    withTemplates: false,
  });
  // The provider double reports each request to the parent and withholds its answer until the process is killed.
  const adapter = resendAdapter((request) =>
    Console.log(
      `request=${Schema.encodeSync(TagsSchema)(Schema.decodeUnknownSync(TagsSchema)(sentText(request)))}`,
    ).pipe(Effect.andThen(Effect.never)),
  );
  const result = yield* stepOver(world, adapter.deployed(variablesOf(senderOf(tenantId))), intentId);
  yield* Console.log(`result=${result.kind}`);
});

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* runWorker() {
      const platform = yield* Layer.build(Layer.merge(nativePlatform, standInDatabaseClock));
      return yield* worker.pipe(Effect.provideContext(platform));
    }),
  ),
);
