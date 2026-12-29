import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { startProductWorker } from '../integration/support/symmy-c14-product-runtime.mts';

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('waits for the native worker to install its SIGTERM handler before handing it back', () =>
    Effect.gen(function* workerReadiness() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-worker-readiness-' });
      const artifact = path.join(directory, 'worker.mjs');
      yield* fs.writeFileString(
        artifact,
        `import { setTimeout } from 'node:timers/promises';
process.stdout.write('starting worker\\n');
await setTimeout(50);
process.once('SIGTERM', () => process.exit(0));
process.stdout.write('{"type":"ready"}\\n');
setInterval(() => {}, 1000);
`,
      );
      const worker = yield* startProductWorker(artifact, {});
      yield* worker.child.kill({ forceKillAfter: '5 seconds', killSignal: 'SIGTERM' });
      expect(yield* worker.child.exitCode).toBe(0);
      expect(yield* worker.child.isRunning).toBe(false);
    }),
  );
});
