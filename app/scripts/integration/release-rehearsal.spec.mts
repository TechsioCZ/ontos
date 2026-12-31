import { it } from 'effect-rstest';
import { Config, Effect } from 'effect';
import { ChildProcess } from 'effect/process';
import { nativeHttpScenario } from './support/native-http-platform.mts';

// Native Node, not an Rstest bundle: every workspace import in the running installation must resolve in OLD.
it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  for (const scenario of [
    'planned',
    'worker-crash',
    'customer',
    'closed',
    'draining',
    'promoted',
    'failed-start',
    'rollback',
    'rollback-new',
    'worker-crash-drain',
  ]) {
    suite.effect(
      `installed release: ${scenario}`,
      () =>
        Effect.gen(function* rehearse() {
          const cwd = yield* Config.String('REHEARSAL_OLD');
          const child = yield* ChildProcess.make(
            process.execPath,
            ['scripts/integration/support/rehearsal-installed.spec.mts'],
            {
              cwd,
              env: {
                REHEARSAL_INSTALLED_REVISION: '0dd46a5e35ca703b350ca09550a8eb9df6c94112',
                REHEARSAL_MODE: scenario === 'worker-crash-drain' ? 'drain' : 'demo',
                REHEARSAL_SCENARIO: scenario,
                // Resolve each native gateway from its own checkout, not the other installation’s SHA.
                ULTRAMODERN_SOURCE_REVISION: 'workspace',
              },
              extendEnv: true,
              stderr: 'inherit',
              stdout: 'inherit',
            },
          );
          if (Number(yield* child.exitCode) !== 0) {
            return yield* Effect.die(`Release rehearsal failed: ${scenario}`);
          }
          return yield* Effect.void;
        }),
      900_000,
    );
  }
});
