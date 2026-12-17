#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { Effect, FileSystem, Layer, Option, Path, Schema } from 'effect';
import { accessCatalogOwnerPin } from '../packages/core-runtime/src/access/catalog/approval.ts';
import { Command, Flag } from 'effect/cli';

import {
  ONTOS_SHELL_RUNTIME_CONTRACT_PATH,
  OntosShellRuntimeContractSchema,
} from '../packages/core-runtime/src/modules/application-composition.ts';

import { createShellRuntimeContract, readCompiledNodeShellIdentity } from './ontos-shell-runtime-contract.ts';

export { createShellRuntimeContract } from './ontos-shell-runtime-contract.ts';

export class ShellRuntimeContractGenerationError extends Schema.TaggedError<ShellRuntimeContractGenerationError>()(
  'ShellRuntimeContractGenerationError',
  { cause: Schema.optional(Schema.Defect()), message: Schema.String },
) {}

const ShellRuntimeContractJsonSchema = Schema.fromJsonString(OntosShellRuntimeContractSchema, { space: 2 });
const ShellTopologySchema = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({
      deliveryUnit: Schema.Struct({
        buildMarker: Schema.NonEmptyString,
        unitId: Schema.Literal('app/shell-super-app'),
      }),
      id: Schema.Literal('shell-super-app'),
      path: Schema.Literal('apps/shell-super-app'),
    }),
  }),
);

export const ShellRuntimeContractTargetSchema = Schema.Literals(['cloudflare-dist', 'dist']);
type ShellRuntimeContractTarget = typeof ShellRuntimeContractTargetSchema.Type;

const outputRootByTarget: Readonly<Record<ShellRuntimeContractTarget, string>> = Object.freeze({
  'cloudflare-dist': 'dist-cloudflare',
  dist: 'dist',
});

export const generateOntosShellRuntimeContract = Effect.fn('generateOntosShellRuntimeContract')(
  function* generate(input: { readonly shellDirectory: string; readonly target: ShellRuntimeContractTarget }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const shellDirectory = platformPath.resolve(input.shellDirectory);
    const workspaceRoot = platformPath.resolve(shellDirectory, '../..');
    const { shell } = yield* Schema.decodeUnknownEffect(ShellTopologySchema)(
      yield* fileSystem.readFileString(platformPath.join(workspaceRoot, 'topology/reference-topology.json')),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ShellRuntimeContractGenerationError({ cause, message: 'unable to read the Shell delivery identity' }),
      ),
    );
    if (platformPath.resolve(workspaceRoot, shell.path) !== shellDirectory) {
      return yield* new ShellRuntimeContractGenerationError({ message: 'the Shell directory does not match topology' });
    }
    const release = yield* Effect.try({
      catch: (cause) =>
        new ShellRuntimeContractGenerationError({ cause, message: 'unable to resolve the Shell release identity' }),
      try: () =>
        resolveUltramodernReleaseIdentity({
          generationBuildMarker: shell.deliveryUnit.buildMarker,
          unitId: shell.deliveryUnit.unitId,
          workspaceRoot,
        }),
    });
    const compiled =
      input.target === 'dist'
        ? yield* readCompiledNodeShellIdentity(shellDirectory).pipe(
            Effect.mapError(
              (cause) => new ShellRuntimeContractGenerationError({ cause, message: 'invalid compiled Shell identity' }),
            ),
          )
        : Option.none();
    if (
      Option.isSome(compiled) &&
      (compiled.value.sourceRevision !== release.sourceRevision ||
        (release.sourceRevision !== 'workspace' && compiled.value.buildMarker !== release.buildMarker))
    ) {
      return yield* new ShellRuntimeContractGenerationError({
        message: 'the compiled Shell identity does not match the current release',
      });
    }
    const buildMarker = Option.match(compiled, {
      onNone: () => release.buildMarker,
      onSome: (identity) => identity.buildMarker,
    });
    const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(workspaceRoot, 'shell-super-app').pipe(
      Effect.mapError(
        (cause) => new ShellRuntimeContractGenerationError({ cause, message: 'cannot pin the Shell access catalog' }),
      ),
    );
    const encoded = yield* Schema.encodeEffect(ShellRuntimeContractJsonSchema)({
      ...createShellRuntimeContract(buildMarker),
      accessCatalogSha256,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ShellRuntimeContractGenerationError({ cause, message: 'unable to encode the Shell runtime contract' }),
      ),
    );
    const outputPath = platformPath.join(
      shellDirectory,
      outputRootByTarget[input.target],
      'public',
      ONTOS_SHELL_RUNTIME_CONTRACT_PATH.slice(1),
    );
    yield* fileSystem.makeDirectory(platformPath.dirname(outputPath), { recursive: true });
    yield* fileSystem.writeFileString(outputPath, `${encoded}\n`);
    return outputPath;
  },
);

const generateCommand = Command.make(
  'generate-ontos-shell-runtime-contract',
  {
    shellDirectory: Flag.String('shell-directory'),
    target: Flag.Literals('target', ['cloudflare-dist', 'dist']),
  },
  ({ shellDirectory, target }) =>
    generateOntosShellRuntimeContract({ shellDirectory, target }).pipe(
      Effect.flatMap((outputPath) => Effect.logInfo(`Generated ${outputPath}`)),
    ),
);

export const main = Command.run({ version: '1.0.0' })(generateCommand);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
