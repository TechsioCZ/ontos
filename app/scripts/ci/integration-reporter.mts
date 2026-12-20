import type { Reporter } from '@rstest/core';
import { Effect, FileSystem } from 'effect';
import path from 'node:path';

import { scaffoldingRuntime as runtime } from '../scaffolding-runtime.mts';

// Record only native file events, never the assertion, console output or full result.
export const integrationReporter = (output: string, app: string): Reporter => {
  const writes: Promise<void>[] = [];
  const record = (line: string) => {
    writes.push(
      runtime.runPromise(
        Effect.gen(function* recordEvent() {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(output, `${line}\n`, { flag: 'a' });
        }).pipe(Effect.catchCause(() => Effect.void)),
      ),
    );
  };
  let started = false;
  return {
    flushOutputStreams: false,
    onTestFileResult({ status, testPath }) {
      if (status !== 'fail' || !path.isAbsolute(testPath)) {
        return;
      }
      const file = path.relative(app, testPath);
      if (/^(?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) {
        record(file);
      }
    },
    onTestFileStart() {
      if (!started) {
        started = true;
        record('started');
      }
    },
    onTestRunEnd(): ReturnType<NonNullable<Reporter['onTestRunEnd']>> {
      return runtime.runPromise(Effect.asVoid(Effect.promise(async () => await Promise.all(writes))));
    },
  };
};
