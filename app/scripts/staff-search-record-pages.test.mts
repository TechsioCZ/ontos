import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { shellRecordPageIssue } from '../packages/core-runtime/src/modules/shell-contribution.ts';
import { deriveOntosModuleRecordPages } from './generate-ontos-module-contract.mts';

/**
 * Every record staff search finds opens where its owner declared: the module's own record page of its resource type,
 * or the Shell's record view through the owner's detail read (whose input the read proved when the module declared
 * it), or neither with the reason the owner has no read of the record alone.
 */
const recordPageGaps = Effect.fn('StaffSearchRecordPages.gaps')(function* recordPageGaps() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, '..');
  const verticals = yield* fileSystem.readDirectory(path.join(root, 'verticals'));
  const owners = yield* Effect.filter(verticals.toSorted(), (vertical) =>
    fileSystem.readFileString(path.join(root, 'verticals', vertical, 'vertical.manifest.ts')).pipe(
      Effect.map((manifest) => manifest.includes('staffSearch')),
      Effect.orElseSucceed(() => false),
    ),
  );
  const modules = yield* Effect.forEach(
    owners,
    (vertical) => deriveOntosModuleRecordPages({ vertical, workspaceRoot: root }),
    { concurrency: 2 },
  );
  return modules.flatMap(({ moduleId, pages, recordViews, resourceTypes, searchableUnits }) =>
    searchableUnits.flatMap((resourceType) => {
      const label = `${moduleId} ${resourceType}`;
      const { recordPage } = resourceTypes.find(({ key }) => key === resourceType) ?? {};
      const opensRecordView = recordViews.some((view) => view.resourceType === resourceType);
      if (recordPage !== undefined && 'page' in recordPage) {
        const issue = shellRecordPageIssue(recordPage, pages);
        return issue === undefined ? [] : [`${label}: ${issue}`];
      }
      if (opensRecordView) {
        return recordPage === undefined ? [] : [`${label}: says it opens nowhere although its record view opens it`];
      }
      return recordPage === undefined ? [`${label}: opens nowhere and does not say why`] : [];
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'every searchable staff search unit opens its record page or its record view, or says why it opens neither',
    () => recordPageGaps().pipe(Effect.map((gaps) => expect(gaps).toEqual([]))),
    600_000,
  );
});
