import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { readAccessCatalogRetirements } from '../access-catalog-retirements.mts';

it.layer(NodeServices.layer)((suite) => {
  suite.effect('reads only explicit, versioned retirements from the promoted app root', () =>
    Effect.gen(function* readPromotedRetirements() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, 'topology'));
      const file = path.join(root, 'topology', 'access-catalog-retirements.json');
      const retirement = { key: 'alpha.core.old.read', moduleKey: 'alpha.core', reason: 'Removed', retiredIn: 'v2' };
      yield* Effect.flip(readAccessCatalogRetirements(root));
      for (const invalid of [
        '{',
        '{"schemaVersion":1}',
        '{"schemaVersion":2,"retired":[]}',
        '{"schemaVersion":1,"retired":[{}]}',
      ]) {
        yield* fs.writeFileString(file, invalid);
        yield* Effect.flip(readAccessCatalogRetirements(root));
      }
      for (const retired of [[], [retirement]]) {
        yield* fs.writeFileString(file, JSON.stringify({ retired, schemaVersion: 1 }));
        expect(yield* readAccessCatalogRetirements(root)).toStrictEqual(retired);
      }
    }),
  );
});
