import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { Effect } from 'effect';

export const fixtureOutput = Effect.acquireRelease(
  Effect.sync(() => createWriteStream('', { autoClose: false, fd: 5 })),
  (stream) =>
    Effect.tryPromise(async () => {
      const completion = finished(stream, { cleanup: true });
      stream.end();
      await completion;
    }).pipe(Effect.orDie, Effect.ensuring(Effect.sync(() => stream.destroy()))),
);
