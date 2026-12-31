import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Console, Effect, Match, Option } from 'effect';
import { systemError } from 'effect/PlatformError';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { TestConsole } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { bootstrapStageSymmyDemo, demoFixtureCustomerSource, processEnvironment } from '../zerops/app-host.mts';

import { workspaceRoot } from '../zerops/hosted-units.mts';
import { n1StorefrontOrigin } from '../zerops/deployment-profile.mts';

const INVENTORY_SCRIPT = 'scripts/demo/symmy-demo-inventory-authority.mts';
const POLICY_SCRIPT = 'scripts/demo/symmy-demo-source-policies.mts';
const SCRIPTS = [
  [INVENTORY_SCRIPT],
  [POLICY_SCRIPT],
  ['scripts/demo/symmy-demo-customer-authority.mts', '--mode', 'apply'],
  ['scripts/demo/symmy-demo-exchange-authority.mts'],
];
const ADMIN_URL = 'postgres://admin:never-log-this@db/stage';

const UNRELATED_SECRET = 'never-inherit-this';
const SQL_TEXT = 'select secret_value from private_table';
const CUSTOMER_SETTINGS = {
  DATABASE_URL: 'postgres://ontos_runtime:never-log-runtime@db/stage',
  ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: '[]',
  ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS: '[]',
};
const STAGE = {
  ...CUSTOMER_SETTINGS,
  DATABASE_ADMIN_URL: ADMIN_URL,
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://not-published-yet/composition',
  ONTOS_DEMO_FIXTURES_ENABLED: 'true',
  ONTOS_OWNER_SECRETS_JSON: '{"shell-super-app":{"unrelated":"never-inherit-this"}}',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
};
/** A fresh deployment of the same stage release: every credential, but no demo fixtures. */
const FRESH_STAGE = { ...STAGE, ONTOS_DEMO_FIXTURES_ENABLED: 'false' };
const FIXTURES_ONLY = { ONTOS_DEMO_FIXTURES_ENABLED: 'true', ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' };

it.effect(
  'reads the demo customer source before migrations only with the demo fixtures, never on a fresh database',
  () =>
    Effect.gen(function* customerSourceDiscovery() {
      let discoveries = 0;
      const discovered = {
        ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: '[]',
        ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true',
      };
      const discover = Effect.sync(() => {
        discoveries += 1;
        return { environment: discovered };
      });
      const resolve = (environment: Readonly<Record<string, string>>) =>
        demoFixtureCustomerSource(discover).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        );
      const freshDeployments: readonly Readonly<Record<string, string>>[] = [
        {},
        FRESH_STAGE,
        { ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' },
      ];
      for (const fresh of freshDeployments) {
        expect(yield* resolve(fresh)).toEqual({ demoFixturesEnabled: false, environment: {} });
      }
      expect(discoveries).toBe(0);
      expect(yield* resolve(STAGE)).toEqual({ demoFixturesEnabled: true, environment: discovered });
      expect(discoveries).toBe(1);
      expect(yield* resolve({ ONTOS_DEMO_FIXTURES_ENABLED: 'not-a-flag' }).pipe(Effect.flip)).toBeDefined();
      expect(discoveries).toBe(1);
    }),
);

const readN1Origin = (environment: Readonly<Record<string, string>>) =>
  n1StorefrontOrigin.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
  );

it.effect('accepts only a bare HTTPS N1 storefront origin and admits none when unset', () =>
  Effect.gen(function* n1Origin() {
    expect(yield* readN1Origin({})).toEqual(Option.none());
    expect(yield* readN1Origin({ ONTOS_N1_STOREFRONT_ORIGIN: 'https://n1.stable.example' })).toEqual(
      Option.some('https://n1.stable.example'),
    );
    for (const rejected of ['http://localhost:3071', 'https://n1.example/path', 'https://user@n1.example', '*']) {
      expect(yield* readN1Origin({ ONTOS_N1_STOREFRONT_ORIGIN: rejected }).pipe(Effect.flip)).toBeDefined();
    }
  }),
);

/** Exercise the real child boundary without running the database-writing demo commands. */
const fixture = (failAt = 0, exitCode = 7) =>
  Effect.gen(function* bootstrapFixture() {
    const native = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* TestConsole.make;
    const calls: ChildProcess.StandardCommand[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Match.value(command).pipe(
        Match.tag('StandardCommand', (standard) => {
          calls.push(standard);
          // Both streams carry sensitive text. Since 0db7495031 the hook forwards the children's output to the stage app
          // log (the bootstrap scripts redact their own database URLs), but never into the supervisor's own Console.
          return native.spawn(
            ChildProcess.make(
              process.execPath,
              [
                '--eval',
                `console.log(process.env.DATABASE_ADMIN_URL); console.error(process.env.DATABASE_ADMIN_URL, ${JSON.stringify(SQL_TEXT)}); process.exit(${calls.length === failAt ? String(exitCode) : '0'});`,
              ],
              standard.options,
            ),
          );
        }),
        Match.tag('PipedCommand', () => Effect.die('unexpected piped bootstrap')),
        Match.exhaustive,
      ),
    );
    const run = (environment: Readonly<Record<string, string>>) =>
      bootstrapStageSymmyDemo.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        Effect.provideService(Console.Console, output),
      );
    return { calls, output, run };
  });

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('enrolls the native receiver before all source bootstraps with only supervisor bootstrap settings', () =>
    Effect.gen(function* repeatedStageBoots() {
      const { calls, run } = yield* fixture();
      yield* run(STAGE);
      yield* run(STAGE);
      expect(calls.map(({ args }) => args)).toEqual([...SCRIPTS, ...SCRIPTS]);
      for (const command of calls) {
        expect(command.command).toBe(process.execPath);
        expect(command.options).toMatchObject({
          cwd: workspaceRoot,
          extendEnv: false,
          stderr: 'inherit',
          stdout: 'inherit',
        });
        const compileCache = command.options.env?.['NODE_COMPILE_CACHE'];
        expect(compileCache).toEqual(expect.any(String));
        const expected: NonNullable<ChildProcess.CommandOptions['env']> = {
          DATABASE_ADMIN_URL: ADMIN_URL,
          NODE_COMPILE_CACHE: compileCache,
          ONTOS_DATABASE_POOL_SHARED: 'false',
          ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
        };
        if (command.args.length > 1) {
          Object.assign(expected, CUSTOMER_SETTINGS);
        }
        if (command.args[0] === INVENTORY_SCRIPT || command.args[0] === POLICY_SCRIPT) {
          expected['DATABASE_URL'] = CUSTOMER_SETTINGS.DATABASE_URL;
        }
        expect(command.options.env).toEqual(expected);
      }
    }),
  );

  suite.effect('does nothing without the demo fixture opt-in, even on a fully configured stage deployment', () =>
    Effect.gen(function* withoutDemoFixtures() {
      const { calls, run } = yield* fixture();
      yield* run({});
      for (const environment of ['production', 'development', 'stage']) {
        yield* run({ ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: environment });
      }
      yield* run(FRESH_STAGE);
      yield* run(Object.fromEntries(Object.entries(STAGE).filter(([key]) => key !== 'ONTOS_DEMO_FIXTURES_ENABLED')));
      expect(calls).toEqual([]);
    }),
  );

  for (const failAt of [1, 2, 3, 4]) {
    suite.effect(`finishes enrollment before publication and queues only failure of command ${failAt}`, () =>
      Effect.gen(function* failedBootstrap() {
        const exitCode = failAt + 6;
        const { calls, output, run } = yield* fixture(failAt, exitCode);
        const failed = yield* run(STAGE);
        expect(calls.map(({ args }) => args)).toEqual(SCRIPTS);
        expect(failed.map(({ script }) => script)).toEqual([SCRIPTS[failAt - 1]?.[0]]);
        const errors = yield* output.errorLines;
        expect(errors).toHaveLength(1);
        const logs = JSON.stringify([...(yield* output.logLines), ...errors]);
        for (const secret of [ADMIN_URL, CUSTOMER_SETTINGS.DATABASE_URL, UNRELATED_SECRET, SQL_TEXT]) {
          expect(logs).not.toContain(secret);
        }
      }),
    );
  }

  suite.effect('fails stage configuration before starting any command and does not expose configuration values', () =>
    Effect.gen(function* missingAdmin() {
      const { calls, output, run } = yield* fixture();
      const failed = yield* run(FIXTURES_ONLY);
      expect(failed).toHaveLength(4);
      expect(calls).toEqual([]);
      expect(yield* output.errorLines).toHaveLength(4);
    }),
  );
});

it.effect('sanitizes a process-start error instead of reporting its command details', () =>
  Effect.gen(function* failedSpawn() {
    const output = yield* TestConsole.make;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.fail(
        systemError({
          _tag: 'PermissionDenied',
          description: `${ADMIN_URL}; ${SQL_TEXT}`,
          method: 'spawn',
          module: 'ChildProcessSpawner',
        }),
      ),
    );
    const failed = yield* bootstrapStageSymmyDemo.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(STAGE)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Console.Console, output),
    );
    expect(failed).toHaveLength(4);
    const errors = yield* output.errorLines;
    expect(errors).toHaveLength(4);
    const logs = JSON.stringify([...(yield* output.logLines), ...errors]);
    for (const secret of [ADMIN_URL, CUSTOMER_SETTINGS.DATABASE_URL, UNRELATED_SECRET, SQL_TEXT]) {
      expect(logs).not.toContain(secret);
    }
  }),
);

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('identifies native receiver configuration failure before starting a child or publishing secrets', () =>
    Effect.gen(function* missingCustomerRuntime() {
      const { calls, output, run } = yield* fixture();
      const failed = yield* run({ ...FIXTURES_ONLY, DATABASE_ADMIN_URL: ADMIN_URL });
      expect(failed).toHaveLength(3);
      // Only exchange authority can run without the runtime login.
      expect(calls.map(({ args }) => args)).toEqual([SCRIPTS[3]]);
      expect(yield* output.errorLines).toHaveLength(3);
      const logs = JSON.stringify([...(yield* output.logLines), ...(yield* output.errorLines)]);
      for (const secret of [ADMIN_URL, CUSTOMER_SETTINGS.DATABASE_URL, UNRELATED_SECRET, SQL_TEXT]) {
        expect(logs).not.toContain(secret);
      }
    }),
  );
});

it('does not make the supervisor admin URL available to owners, even through their stored secrets', () => {
  const { environment } = processEnvironment(
    ['shell-super-app', 'symmy-integration'],
    {
      'shell-super-app': { DATABASE_ADMIN_URL: ADMIN_URL },
      'symmy-integration': { DATABASE_ADMIN_URL: ADMIN_URL },
    },
    {},
  );
  expect(environment['DATABASE_ADMIN_URL']).toBeUndefined();
});
