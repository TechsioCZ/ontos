#!/usr/bin/env node
/**
 * Writes or checks the staff search composition artifact (`topology/staff-search-composition.json`): for each module
 * the release intent names, the staff search registrations its module contract publishes, derived exactly as the
 * contract derives them (`deriveOntosModuleStaffSearch`). The migrator's release step reads it, so a deploy never
 * builds a module to learn its registrations.
 *
 *   pnpm staff-search:composition           # write
 *   pnpm staff-search:composition --check   # fail when the committed artifact is stale
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Layer, Path, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import {
  STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH,
  StaffSearchCompositionArtifactSchema,
} from '../packages/core-runtime/src/install/staff-search-composition-artifact.ts';
import type { StaffSearchCompositionArtifact } from '../packages/core-runtime/src/install/staff-search-composition-artifact.ts';
import { ModuleKeySchema } from '../packages/core-runtime/src/access/ids.ts';
import { OntosDeploymentAppIdSchema } from '../packages/core-runtime/src/modules/manifest.ts';
import { deriveOntosModuleStaffSearch } from './generate-ontos-module-contract.mts';

class StaffSearchCompositionArtifactError extends Schema.TaggedError<StaffSearchCompositionArtifactError>()(
  'StaffSearchCompositionArtifactError',
  { reason: Schema.String },
) {}

const ReleaseIntentSchema = Schema.Struct({
  modules: Schema.Array(Schema.Struct({ appId: OntosDeploymentAppIdSchema })),
});

/** The artifact the workspace's owners pin, as bytes with a trailing newline. */
const renderArtifact = Effect.fn('StaffSearchCompositionArtifact.render')(function* renderArtifact(root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const intent = yield* fileSystem
    .readFileString(path.join(root, 'topology', 'application-release-intent.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIntentSchema))));
  const contracts = yield* Effect.forEach(
    intent.modules,
    ({ appId }) => deriveOntosModuleStaffSearch({ vertical: appId, workspaceRoot: root }),
    { concurrency: 1 },
  );
  const artifact: StaffSearchCompositionArtifact = {
    modules: contracts
      .flatMap(({ manifest }) =>
        manifest.publicSurface.staffSearch === undefined
          ? []
          : [{ moduleId: ModuleKeySchema.make(manifest.module.id), staffSearch: manifest.publicSurface.staffSearch }],
      )
      .toSorted((left, right) => left.moduleId.localeCompare(right.moduleId)),
    schemaVersion: 1,
  };
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(StaffSearchCompositionArtifactSchema, { space: 2 }))(
    artifact,
  );
  return `${encoded}\n`;
});

const command = Command.make(
  'staff-search-composition-artifact',
  { check: Flag.Boolean('check').pipe(Flag.withDefault(false)) },
  ({ check }) =>
    Effect.gen(function* staffSearchCompositionArtifact() {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, '..');
      const artifactPath = path.join(root, STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH);
      const current = yield* renderArtifact(root);
      if (!check) {
        yield* fileSystem.writeFileString(artifactPath, current);
        return yield* Console.log(`Wrote the staff search composition artifact to ${artifactPath}.`);
      }
      const committed = yield* fileSystem.readFileString(artifactPath).pipe(Effect.orElseSucceed(() => ''));
      if (committed !== current) {
        return yield* new StaffSearchCompositionArtifactError({
          reason: `${STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH} is stale; run "pnpm staff-search:composition" and commit the result`,
        });
      }
      return yield* Console.log(
        `The staff search composition artifact is current (${STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH}).`,
      );
    }),
);

if (import.meta.main) {
  const mainLayer = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(Effect.scoped(Layer.build(mainLayer)).pipe(Effect.asVoid));
}
