import type { Reporter, TestResult } from '@rstest/core';
import { Effect, FileSystem } from 'effect';
import path from 'node:path';

import { scaffoldingRuntime as runtime } from '../scaffolding-runtime.mts';

const failureReason = ({ errors }: TestResult) => {
  if (
    (errors ?? []).some(({ message, name }) => name === 'TimeoutError' || /^test timed out in \d+ms\b/u.test(message))
  ) {
    return 'timeout';
  }
  return (errors ?? []).some(({ name }) => name === 'AssertionError' || name === 'JestAssertionError')
    ? 'assertion'
    : 'other';
};

// Native results have no source location. Count all cases, including passes and skips, from one.
export const integrationReporter = (output: string, app: string) => {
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
    onTestFileResult({ results, status, testPath }) {
      if (status !== 'fail' || !path.isAbsolute(testPath)) {
        return;
      }
      const file = path.relative(app, testPath);
      if (/^(?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) {
        const failures: string[] = [];
        for (const [index, result] of results.entries()) {
          if (result.status !== 'fail') {
            continue;
          }
          const ms = Math.round(result.duration ?? -1);
          const duration = Number.isSafeInteger(ms) && ms >= 0 ? ` duration_ms=${ms}` : '';
          failures.push(`${file} case=${index + 1}${duration} reason=${failureReason(result)}`);
        }
        // Concurrent appends can reorder cases even within one file. Emit each native result in order.
        record(failures.length === 0 ? file : failures.join('\n'));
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
  } satisfies Reporter;
};
