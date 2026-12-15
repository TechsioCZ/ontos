import { Effect, FileSystem, Path, Schema } from 'effect';

import { CatalogRetirementSchema } from '../packages/core-runtime/src/access/model.ts';

const decodeRetirements = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ retired: Schema.Array(CatalogRetirementSchema), schemaVersion: Schema.Literal(1) }),
  ),
);

/** Only an explicit empty list means the promoted build retires nothing. */
export const readAccessCatalogRetirements = Effect.fn('readAccessCatalogRetirements')(
  function* readAccessCatalogRetirements(root: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(root, 'topology', 'access-catalog-retirements.json');
    const source = yield* fileSystem.readFileString(file);
    const declared = yield* decodeRetirements(source).pipe(
      Effect.mapError((error) => new Error(`${file}: ${error.message}`)),
    );
    return declared.retired;
  },
);
