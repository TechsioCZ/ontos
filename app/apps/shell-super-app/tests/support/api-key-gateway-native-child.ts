import { runMain } from '@effect/platform-node/NodeRuntime';
import { Effect, Schema } from 'effect';

import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';

// Describe the same built Shell before the parent sends credentials, without loading the entire
// authentication and API runtime in a process that will never serve a request.
const describe = Effect.gen(function* describeOwnedShellBundle() {
  const descriptionSchema = Schema.Struct({ appId: Schema.Literal('shell-super-app'), buildMarker: Schema.String });
  const text = yield* Schema.decodeUnknownEffect(descriptionSchema)(ultramodernDeliveryUnit).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(descriptionSchema))),
  );
  yield* Effect.sync(() => process.stdout.write(`${text}\n`));
});

if (process.argv.includes('--describe')) {
  runMain(describe, { disableErrorReporting: true });
} else {
  await import('./api-key-gateway-native-server.ts');
}
