import { createHash } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Effect, FileSystem, Option, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { validateEmittedContract } from '../check-ontos-module-contracts.mts';
import { moduleContractArtifactBuildMarker } from '../module-contract-artifact-identity.mts';

const generationMarker = '19c1c4375b709fbd';
const compiledMarker = 'b'.repeat(64);
const workspace = {
  compiledIdentity: { buildMarker: compiledMarker, sourceRevision: 'workspace' },
  derivedBuildMarker: generationMarker,
  nodeTarget: true,
  sourceRevision: 'workspace',
};

it('validates a workspace Node contract against the same compiled identity used by its generator', () => {
  expect(moduleContractArtifactBuildMarker(workspace)).toBe(compiledMarker);
});

it('does not accept a compiled identity from a different source revision', () => {
  expect(
    moduleContractArtifactBuildMarker({
      ...workspace,
      compiledIdentity: { buildMarker: compiledMarker, sourceRevision: 'a'.repeat(40) },
    }),
  ).toBe(generationMarker);
});

it('keeps the authored release identity for clean source revisions and non-Node output', () => {
  expect(moduleContractArtifactBuildMarker({ ...workspace, sourceRevision: 'a'.repeat(40) })).toBe(generationMarker);
  expect(moduleContractArtifactBuildMarker({ ...workspace, nodeTarget: false })).toBe(generationMarker);
});

it('does not invent a compiled identity when the artifact metadata is missing', () => {
  expect(
    moduleContractArtifactBuildMarker({ ...workspace, compiledIdentity: Option.getOrUndefined(Option.none()) }),
  ).toBe(generationMarker);
});

const emittedFixture = Effect.gen(function* emittedFixture() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const expected = makeModuleContractFixture({
    appId: 'test-module',
    buildMarker: generationMarker,
    moduleId: 'test.module',
  });
  const emitted = { ...expected, deployment: { ...expected.deployment, buildMarker: compiledMarker } };
  const publicDirectory = path.join(directory, 'dist/public/.well-known');
  yield* fs.makeDirectory(publicDirectory, { recursive: true });
  yield* fs.writeFileString(
    path.join(directory, 'dist/ultramodern-build.json'),
    JSON.stringify({
      deliveryUnit: {
        appId: 'test-module',
        build: compiledMarker,
        buildMarker: compiledMarker,
        sourceRevision: 'workspace',
        unitId: 'app/test-module',
      },
    }),
  );
  const writeContract = (contract: typeof emitted) =>
    Effect.gen(function* writeEmittedContract() {
      const serialized = JSON.stringify(contract);
      yield* fs.writeFileString(path.join(publicDirectory, 'ontos-module-manifest.json'), serialized);
      yield* fs.writeFileString(
        path.join(directory, 'dist/public/_headers'),
        `/.well-known/ontos-module-manifest.json\n  Cache-Control: no-cache\n  Content-Type: application/json\n  ETag: "${createHash('sha256').update(serialized).digest('hex')}"\n`,
      );
    });
  return { emitted, validate: validateEmittedContract(directory, 'dist', expected, 'workspace'), writeContract };
});

it.layer(NodeServices.layer)('emitted development Node contracts', (suite) => {
  suite.effect('accepts the real emitted file with its independently recorded compiled marker', () =>
    Effect.gen(function* acceptsEmittedFile() {
      const fixture = yield* emittedFixture;
      yield* fixture.writeContract(fixture.emitted);
      yield* fixture.validate;
    }),
  );

  suite.effect('rejects a corrupt marker in the emitted file', () =>
    Effect.gen(function* rejectsCorruptMarker() {
      const fixture = yield* emittedFixture;
      yield* fixture.writeContract({
        ...fixture.emitted,
        deployment: { ...fixture.emitted.deployment, buildMarker: '0'.repeat(64) },
      });
      expect((yield* fixture.validate.pipe(Effect.flip)).message).toContain(
        'stale relative to its authored module contract',
      );
    }),
  );

  suite.effect('still rejects authored contract drift when the compiled marker matches', () =>
    Effect.gen(function* rejectsContractDrift() {
      const fixture = yield* emittedFixture;
      yield* fixture.writeContract({
        ...fixture.emitted,
        manifest: {
          ...fixture.emitted.manifest,
          module: { ...fixture.emitted.manifest.module, description: 'stale description' },
        },
      });
      expect((yield* fixture.validate.pipe(Effect.flip)).message).toContain(
        'stale relative to its authored module contract',
      );
    }),
  );
});
