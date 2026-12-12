import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OntosDeploymentAppIdSchema } from '../packages/core-runtime/src/modules/manifest.ts';
import { shellRecordPageIssue } from '../packages/core-runtime/src/modules/shell-contribution.ts';
import { deriveOntosModuleRecordPages } from './generate-ontos-module-contract.mts';

const ReleaseIntentSchema = Schema.Struct({
  modules: Schema.Array(Schema.Struct({ appId: OntosDeploymentAppIdSchema })),
});

/**
 * Every record staff search finds opens where its owner declared: the record page of its resource type, which must be
 * the module's own page taking the record parameter, or `none` with the reason the module has no such page (the Shell
 * then opens its record view when the owner contributes a detail read for the type).
 */
const recordPageGaps = Effect.fn('StaffSearchRecordPages.gaps')(function* recordPageGaps() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, '..');
  const intent = yield* fileSystem
    .readFileString(path.join(root, 'topology', 'application-release-intent.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIntentSchema))));
  const modules = yield* Effect.forEach(
    intent.modules,
    ({ appId }) => deriveOntosModuleRecordPages({ vertical: appId, workspaceRoot: root }),
    { concurrency: 2 },
  );
  return modules.flatMap(({ moduleId, pages, resourceTypes, searchableUnits }) =>
    searchableUnits.flatMap((resourceType) => {
      const { recordPage } = resourceTypes.find(({ key }) => key === resourceType) ?? {};
      if (recordPage === undefined) {
        return [`${moduleId} ${resourceType}: declares no record page`];
      }
      const issue = shellRecordPageIssue(recordPage, pages);
      return issue === undefined ? [] : [`${moduleId} ${resourceType}: ${issue}`];
    }),
  );
});

it.live(
  'every searchable staff search unit opens its record page, or declares why it has none',
  () =>
    recordPageGaps().pipe(
      Effect.map((gaps) => expect(gaps).toEqual([])),
      Effect.provide(NodeServices.layer),
    ),
  600_000,
);
