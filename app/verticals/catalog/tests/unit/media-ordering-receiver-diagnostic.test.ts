import { NodeServices } from '@effect/platform-node';
import { Effect, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';
import { mediaOrderingReceiverFailure } from '../support/media-ordering-native-failure.ts';

it.effect('retains the receiver exit and first stderr cause without disclosing credentials', () =>
  Effect.scoped(
    Effect.gen(function* receiverExitDiagnostic() {
      const stderr = [
        'Actual owner startup failed: postgres://dbuser:dbpass@localhost/catalog',
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.fixtureSig',
        'client_secret="fixture secret"',
        'stack '.repeat(1000),
      ].join('\n');
      const child = yield* ChildProcess.make(
        process.execPath,
        ['-e', `process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(23))`],
        { stderr: 'pipe', stdin: 'ignore', stdout: 'ignore' },
      );
      const captured = yield* child.stderr.pipe(Stream.decodeText(), Stream.runCollect);
      yield* child.exitCode;
      const diagnostic = yield* mediaOrderingReceiverFailure(
        'receiver-eof',
        child,
        new TextEncoder().encode(captured.join('')),
        false,
      );
      expect(diagnostic).toMatchObject({ exitCode: 23, stage: 'receiver-eof', stderrTruncated: true });
      expect(diagnostic.stderr).toContain('Actual owner startup failed: postgres://[redacted]@localhost/catalog');
      expect(diagnostic.stderr).toContain('Authorization: Bearer [redacted]');
      expect(diagnostic.stderr).toContain('client_secret=[redacted]');
      expect(diagnostic.stderr).not.toMatch(/dbuser|dbpass|fixtureSig|fixture secret/u);
      expect(diagnostic.stderr).toHaveLength(4096);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('reports a signal instead of inventing an exit code', () =>
  Effect.scoped(
    Effect.gen(function* receiverSignalDiagnostic() {
      const child = yield* ChildProcess.make(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")'], {
        stderr: 'ignore',
        stdin: 'ignore',
        stdout: 'ignore',
      });
      yield* Effect.result(child.exitCode);
      const diagnostic = yield* mediaOrderingReceiverFailure('receiver-protocol', child, new Uint8Array(), false);
      expect(diagnostic).toMatchObject({ signal: 'SIGTERM', stage: 'receiver-protocol' });
      expect(diagnostic.exitCode).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
