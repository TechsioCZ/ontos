import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { BUILD_DRIVER, buildEnvironment, unitInputDigest, unitInputGraph } from './delivery-plan.mts';

const APP_ROOT = path.resolve(import.meta.dirname, '../..');
const NORMALIZE = '. scripts/zerops/build-environment.sh >&2';
/** What zerops.yaml's app build and the stage workflow's build job declare. */
const DECLARED = {
  ONTOS_PUBLIC_ORIGIN: 'https://shell.example',
  ONTOS_SHOP_STOREFRONT_ORIGIN: 'https://shop.example',
  ONTOS_STOREFRONT_ORIGIN: 'https://storefront.example',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
};
/** Project variables the Zerops build container carries and the runner does not. */
const AMBIENT = {
  MODERN_PUBLIC_SITE_URL: 'https://site.example',
  NODE_ENV: 'development',
  ULTRAMODERN_MF_DEV_ORIGIN: 'https://dev-origin.example',
  ULTRAMODERN_PUBLIC_URL_NOT_A_UNIT: 'https://stray.example',
};

/** Runs `script` under sh with only the given variables (and PATH/HOME), as build-app.sh's environment. */
const shell = (script: string, variables: Readonly<Record<string, string>>) =>
  Effect.gen(function* runShell() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // The child finds sh and its utilities exactly as this test process does.
    const [home, executables] = yield* Effect.all([Config.String('HOME'), Config.String('PATH')], { concurrency: 1 });
    const handle = yield* spawner.spawn(
      ChildProcess.make('sh', ['-c', script], {
        cwd: APP_ROOT,
        env: { HOME: home, PATH: executables, ...variables },
        extendEnv: false,
      }),
    );
    const [stdout, stderr, code] = yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode,
      ],
      { concurrency: 'unbounded' },
    );
    expect({ code: Number(code), stderr: Number(code) === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    return { stderr, stdout };
  }).pipe(Effect.scoped);

/** Hold the commit fixed: only the normalized environment varies between builds. */
const packages = ['crm', 'party'].map((name) => ({
  directory: `app/verticals/${name}`,
  name: `@app/${name}`,
  runtimeDependencies: [],
  workspaceDependencies: [],
}));
const sources = new Map<string, string>([[BUILD_DRIVER, 'pnpm build']]);
for (const { directory, name } of packages) {
  sources.set(`${directory}/package.json`, JSON.stringify({ name, scripts: { build: 'modern build' } }));
  sources.set(`${directory}/src/index.ts`, 'export {};');
}
const graph = unitInputGraph({
  entries: [...sources.keys()].map((filepath) => ({ identity: `100644 blob ${filepath}`, path: filepath })),
  packages,
  sources,
});
const identities = (variables: Readonly<Record<string, string>>) =>
  Effect.gen(function* normalizedIdentities() {
    const { stdout } = yield* shell(`${NORMALIZE}; env`, variables);
    const environment = buildEnvironment(
      stdout
        .trimEnd()
        .split('\n')
        .map((line) => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)] as const;
        }),
    );
    return yield* Effect.all(
      packages.map(({ directory }) => unitInputDigest(directory, { environment, graph })),
      { concurrency: 1 },
    );
  });

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'drops undeclared build variables by name and keeps declared ones and the release-identity overrides',
    () =>
      Effect.gen(function* normalizedEnvironment() {
        const overrides = { ULTRAMODERN_BUILD_MARKER: 'marker', ULTRAMODERN_SOURCE_REVISION: 'a'.repeat(40) };
        const { stderr, stdout } = yield* shell(`${NORMALIZE}; env`, {
          ...DECLARED,
          ...AMBIENT,
          ...overrides,
          ONTOS_MAPLE_INGEST_KEY: 'synthetic-runtime-key',
          UNRELATED_VARIABLE: 'kept',
        });
        const names = new Set(stdout.split('\n').map((line) => line.split('=')[0] ?? ''));
        expect(names.has('ONTOS_MAPLE_INGEST_KEY')).toBe(false);
        expect(stderr).not.toContain('synthetic-runtime-key');
        for (const name of Object.keys(AMBIENT)) {
          expect({ name, present: names.has(name) }).toEqual({ name, present: false });
          expect(stderr).toContain(`build environment: dropped undeclared ${name}\n`);
        }
        for (const name of [...Object.keys(DECLARED), ...Object.keys(overrides), 'UNRELATED_VARIABLE']) {
          expect({ name, present: names.has(name) }).toEqual({ name, present: true });
        }
        // Names only: no dropped value reaches the log.
        for (const value of Object.values(AMBIENT)) {
          expect(stderr).not.toContain(value);
        }
      }),
    30_000,
  );

  suite.effect(
    'computes the same identities with the Zerops ambient variables, and new ones when a declared input changes',
    () =>
      Effect.gen(function* identitiesIgnoreAmbientVariables() {
        const declared = yield* identities(DECLARED);
        expect(declared.length).toBeGreaterThan(1);
        expect(yield* identities({ ...DECLARED, ...AMBIENT })).toEqual(declared);
        const changed = yield* identities({ ...DECLARED, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' });
        expect(changed.filter((row) => declared.includes(row))).toEqual([]);
      }),
    60_000,
  );
});
