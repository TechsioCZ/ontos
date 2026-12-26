import { NodeRuntime } from '@effect/platform-node';
import { Config, Console, Effect, Layer, Schema } from 'effect';

import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import { scopedIn } from './history-world.ts';
import { intakeWorld } from './intake-world.ts';
import { makeRuntimeDatabase, nativeServices } from './persistence.fixture.ts';
import { recoverableType } from './recovery-world.ts';
import { resendAdapter, senderOf, sentText, TagsSchema, variablesOf } from './resend-adapter-world.ts';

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
  const result = yield* processIntentHandoff({ intentId, tenantId }, scopedIn(world)).pipe(
    Effect.provide(Layer.merge(world.portsFor(world.types), adapter.deployed(variablesOf(senderOf(tenantId))))),
  );
  yield* Console.log(`result=${result.kind}`);
});

NodeRuntime.runMain(worker.pipe(Effect.scoped, Effect.provide(nativeServices)));
