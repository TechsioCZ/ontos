import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { activeFacetUpdate, stagedFacetUpdate } from '../../src/search/persistence.ts';
import { CoreSearchGenerationKeySchema } from '../../src/search/projection.ts';
import { CoreSearchFacetDictionarySchema } from '../../src/search/structured/contracts.ts';
import {
  emptyFacetManifest,
  facetManifestEntries,
  updateFacetManifest,
} from '../../src/search/structured/facet-manifest.ts';

const binding = 'a'.repeat(64);
const dictionary = (term: string, payload = term) =>
  Schema.decodeUnknownSync(CoreSearchFacetDictionarySchema)({
    binding,
    entries: [{ facet: 'colour', payload, term }],
  });
const red = dictionary('red');
const blue = dictionary('blue');
const indexed = (facetDictionary: typeof red) => ({
  deleted: false,
  facetsJson: { archived: false, facetDictionary, facets: [], metadata: [], schemaVersion: '1' },
});
const first = updateFacetManifest(emptyFacetManifest(binding), [], [red, red]);

it('keeps a shared term only until the last live document leaves, without publishing frequencies', () => {
  const replaced = updateFacetManifest(first, [red], [blue]);
  const withdrawn = updateFacetManifest(replaced, [red], []);
  expect(facetManifestEntries(first, binding)).toEqual(red.entries);
  expect(facetManifestEntries(replaced, binding)).toEqual([...red.entries, ...blue.entries]);
  expect(facetManifestEntries(withdrawn, binding)).toEqual(blue.entries);
  expect(facetManifestEntries(updateFacetManifest(withdrawn, [blue], []), binding)).toEqual([]);
});

it('never returns partial terms for missing, mixed, contradictory or stale owner evidence', () => {
  const other = 'b'.repeat(64);
  expect(facetManifestEntries(undefined, binding)).toBeNull();
  expect(facetManifestEntries(first, other)).toBeNull();
  for (const invalid of [
    updateFacetManifest(first, [blue], []),
    updateFacetManifest(first, [], [undefined]),
    updateFacetManifest(first, [], [{ ...blue, binding: other }]),
    updateFacetManifest(first, [], [dictionary('red', 'different')]),
  ]) {
    expect(facetManifestEntries(updateFacetManifest(invalid, [], [red]), binding)).toBeNull();
  }
});

it('retains the document layout on overflow without claiming an empty vocabulary', () => {
  const over = updateFacetManifest(first, [], [dictionary('large', 'x'.repeat(2 * 1024 * 1024))]);
  expect(over).toEqual({ binding, kind: 'overflow' });
  expect(facetManifestEntries(updateFacetManifest(over, [], [blue]), binding)).toBeNull();
});

it.effect(
  'a serving deletion during rebuild changes the active vocabulary only, a patch changes the staged side only',
  () =>
    Effect.gen(function* isolatedManifests() {
      const generationKey = yield* Schema.decodeUnknownEffect(CoreSearchGenerationKeySchema)(
        '3b00bdb6-28fb-43e8-849c-61c735296319',
      );
      const activeFacetManifest = updateFacetManifest(first, [red], []);
      const facetManifest = updateFacetManifest(emptyFacetManifest(binding), [], [blue]);
      const stagingJson = {
        activeFacetManifest,
        digest: binding,
        documentCount: 1,
        expectedActiveRevision: '3',
        expectedInvalidationRevision: '10',
        facetManifest,
        generationKey,
        nextPage: 1,
        rebuildVersion: '21',
      };
      const active = yield* activeFacetUpdate({ activeGenerationKey: 'live', stagingJson }, [indexed(red)], []);
      expect(active).toEqual({ stagingJson: { ...stagingJson, activeFacetManifest: emptyFacetManifest(binding) } });
      expect(stagedFacetUpdate(stagingJson, [indexed(blue)], [])).toEqual({
        facetManifest: emptyFacetManifest(binding),
      });
      const promoted = yield* activeFacetUpdate(
        { activeGenerationKey: generationKey, stagingJson },
        [indexed(blue)],
        [],
      );
      expect(promoted).toEqual({ stagingJson: { ...stagingJson, facetManifest: emptyFacetManifest(binding) } });
    }),
);
