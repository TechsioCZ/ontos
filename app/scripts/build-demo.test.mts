import { NodeServices } from '@effect/platform-node';
import { presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import intent from '../topology/application-release-intent.json' with { type: 'json' };
import { demoBuildPlan, portableDemoApi, verifyDemoManifest } from './build-demo.mts';

const origin = 'https://demo.example';
const revision = 'a'.repeat(40);

it.effect('Node preset builds Shell at root and each browser remote under its own host route', () =>
  Effect.gen(function* checkDemoPlan() {
    const plan = yield* demoBuildPlan(origin, revision);
    expect(plan.map(({ unit }) => unit.id)).toEqual(['shell-super-app', ...intent.modules.map(({ appId }) => appId)]);
    for (const { env, unit } of plan) {
      const { ULTRAMODERN_SOURCE_REVISION: plannedRevision, ...environment } = env;
      expect(plannedRevision).toBe(revision);
      if (unit.moduleFederation === undefined) {
        continue;
      }
      const config = presetUltramodernWorkspace(
        {},
        {
          appId: unit.id,
          deployTarget: 'node',
          environment,
          from: new URL(`../${unit.path}/modern.config.ts`, import.meta.url),
        },
      );
      expect(config.output?.assetPrefix).toBe(unit.id === 'shell-super-app' ? '/' : `${origin}/_m/${unit.id}/`);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('rejects a path-bearing origin or a non-release revision before compiling', () =>
  Effect.gen(function* checkBuildInputs() {
    expect((yield* demoBuildPlan(`${origin}/demo`, revision).pipe(Effect.flip)).message).toContain(
      'ONTOS_PUBLIC_ORIGIN',
    );
    expect((yield* demoBuildPlan(origin, 'workspace').pipe(Effect.flip)).message).toContain('source SHA');
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('checks the staged root manifest and rejects a development publicPath', () =>
  Effect.gen(function* checkStagedManifest() {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* fs.makeTempDirectoryScoped();
    const prefix = `${origin}/_m/catalog/`;
    const write = (publicPath: string) =>
      fs.writeFileString(
        `${runtime}/mf-manifest.json`,
        JSON.stringify({ metaData: { publicPath }, name: 'verticalCatalog' }),
      );
    yield* write(prefix);
    yield* verifyDemoManifest(runtime, prefix);
    yield* write('http://localhost:4105/');
    expect((yield* verifyDemoManifest(runtime, prefix).pipe(Effect.flip)).message).toContain(prefix);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it('relocates only the ESM build metadata lookup, leaving unrelated requires alone', () => {
  const directory = '/build/source/app/verticals/symmy-integration';
  const lookup = `__rspack_createRequire("file://${directory}/dist/shared/ultramodern-build.js")`;
  const other = '__rspack_createRequire(import.meta.url)';
  expect(portableDemoApi(`${lookup}; ${other}`, directory)).toBe(
    `__rspack_createRequire(new URL("../shared/ultramodern-build.js", import.meta.url)); ${other}`,
  );
});
