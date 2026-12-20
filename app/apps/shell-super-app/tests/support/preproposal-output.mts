import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { Effect } from 'effect';

export const fixtureOutput = Effect.acquireRelease(
  Effect.sync(() => {
    const stream = createWriteStream('', { fd: 5 });
    const completion = Promise.allSettled([finished(stream, { cleanup: true })]);
    return { completion, stream };
  }),
  ({ completion, stream }) =>
    Effect.tryPromise(async () => {
      stream.end();
      const [result] = await completion;
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }).pipe(Effect.orDie),
).pipe(Effect.map(({ stream }) => stream));
