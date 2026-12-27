import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEffectApiImportResolver,
  strictEffectRuntimeTopologyViolation,
} from '@modern-js/code-tools/strict-effect-runtime';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));

const expressionRuntimeFixture = `
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { fixtureApi } from '../shared/api.ts';
const groupLayer = HttpApiBuilder.group(fixtureApi, 'fixture', handlers => handlers.handle('reachable', () => undefined));
const handlers = Layer.mergeAll(groupLayer);
export const makeRuntime = () => assembleEffectBffRuntime({ api: fixtureApi, handlers: handlers });
const apiRuntime = makeRuntime();
export default apiRuntime;
`;
const untracedLayerFixture = (options: { declarations: string; imports?: string; merged: string }): string => `
  import { defineEffectBff, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
  import { HttpMiddleware } from 'effect/http';
  ${options.imports ?? ''}
  import { fixtureApi } from '../shared/api.ts';
  const groupLayer = HttpApiBuilder.group(fixtureApi, 'fixture', (handlers) => handlers.handle('reachable', () => undefined));
  const fixtureHandlers = Layer.mergeAll(groupLayer);
  ${options.declarations}
  const fixtureLayer = HttpApiBuilder.layer(fixtureApi).pipe(
    Layer.provide(fixtureHandlers),
    ${options.merged},
  );
  export default defineEffectBff({ api: fixtureApi, layer: fixtureLayer });
`;

const telemetryFixture = `
  import { Logger, References, Tracer } from 'effect';
  import { makeTelemetryLive as createTelemetry } from '@app/core-runtime/observability/telemetry';
  import { requestTelemetryMiddleware as middleware } from '@app/core-runtime/observability/request-telemetry';
  const local = Layer.mergeAll(
    Logger.layer([Logger.defaultLogger]),
    Layer.effect(Tracer.Tracer, Tracer.Tracer),
    Layer.succeed(References.MinimumLogLevel, 'Info'),
  );
  const live = createTelemetry('fixture').pipe(Layer.provideMerge(local));
`;

it('proves native request telemetry in direct and assembled BFFs without admitting arbitrary layers', () => {
  const direct = untracedLayerFixture({
    declarations: telemetryFixture,
    merged: 'Layer.merge(middleware), Layer.provideMerge(live)',
  });
  const assembled =
    telemetryFixture +
    expressionRuntimeFixture.replace(
      'handlers: handlers',
      'handlers: handlers, transport: middleware.pipe(Layer.provideMerge(live))',
    );
  for (const source of [direct, assembled]) {
    expect(strictEffectRuntimeTopologyViolation(source)).toBeUndefined();
    for (const [before, after] of [
      ['@app/core-runtime/observability/request-telemetry', './foreign.ts'],
      ['makeTelemetryLive as', 'otherLayer as'],
      ['Layer.provideMerge(live)', 'Layer.provideMerge(Layer.empty)'],
      ['Tracer.Tracer, Tracer.Tracer', 'Tracer.Tracer, arbitraryEffect'],
      ['References.MinimumLogLevel', 'arbitraryKey'],
      ['Layer.provideMerge(local)', 'Layer.provideMerge(local), arbitraryTransform'],
      ['Layer.mergeAll(groupLayer)', 'Layer.empty'],
    ] as const) {
      expect(strictEffectRuntimeTopologyViolation(source.replace(before, after)), after).toBeDefined();
    }
  }
  expect(strictEffectRuntimeTopologyViolation(direct.replace('Layer.provide(fixtureHandlers),', ''))).toBeDefined();
  expect(strictEffectRuntimeTopologyViolation(direct.replace('Layer.merge(middleware),', ''))).toBeDefined();
});

it.live(
  'checks the four native telemetry POST bindings inside the Shell transport',
  () =>
    Effect.gen(function* verifyIntakeTopology() {
      const filename = path.join(workspaceRoot, 'apps/shell-super-app/api/index.ts');
      const source = yield* Effect.promise(() => readFile(filename, 'utf-8'));
      const resolve = createEffectApiImportResolver(filename);
      expect(strictEffectRuntimeTopologyViolation(source, resolve)).toBeUndefined();
      for (const [before, after] of [
        ["'POST', '/telemetry/enabled'", "'GET', '/telemetry/enabled'"],
        ["'/telemetry/v1/logs'", "'/other'"],
        ["route('metrics')", "route('traces')"],
        ["route('logs')", 'foreignHandler'],
      ] as const) {
        expect(
          strictEffectRuntimeTopologyViolation(source, (specifier) => {
            const owner = resolve(specifier);
            return specifier === './telemetry.ts' && owner !== undefined
              ? { ...owner, source: owner.source.replace(before, after) }
              : owner;
          }),
          after,
        ).toBeDefined();
      }
    }),
  30_000,
);
