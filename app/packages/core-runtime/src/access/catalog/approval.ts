import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { InstalledModuleCatalog } from '../../modules/catalog.ts';
import { releaseRefusal } from './errors.ts';
import { AccessCatalogArtifactModulesSchema, AccessCatalogArtifactSchema } from './module-schema.ts';
import type { AccessCatalogArtifactModule } from './module-schema.ts';

const shell = 'shell-super-app';
const document = Schema.fromJsonString(AccessCatalogArtifactSchema);
const ownerDocument = Schema.fromJsonString(
  Schema.Struct({
    modules: AccessCatalogArtifactModulesSchema,
    owner: Schema.NonEmptyString,
  }),
);
const invalid = (reason: string) => releaseRefusal('access_catalog_release_declarations_refused', reason);

interface CatalogPin {
  readonly accessCatalogSha256?: string | undefined;
  readonly owner: string;
}

export const readAccessCatalogArtifact = Effect.fn('AccessCatalog.readArtifact')(function* readArtifactEffect(
  location: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs
    .readFileString(location)
    .pipe(Effect.catchTag('PlatformError', () => Effect.fail(invalid('catalog artifact unavailable'))));
  const artifact = yield* Schema.decodeEffect(document, { onExcessProperty: 'error' })(source).pipe(
    Effect.mapError((cause) => invalid(`invalid catalog artifact (${cause._tag})`)),
  );
  if (new Set(artifact.modules.map(({ moduleId }) => moduleId)).size !== artifact.modules.length) {
    return yield* invalid('duplicate catalog module');
  }
  return artifact.modules;
});

/** A deployment pins its own declarations, including an explicit empty set. Core ships with Shell. */
const ownerSlice = Effect.fn('AccessCatalog.ownerSlice')(function* ownerSliceEffect(
  artifact: readonly AccessCatalogArtifactModule[],
  owner: string,
) {
  const modules = artifact.filter(
    ({ moduleId }) => (moduleId === shell || moduleId.startsWith('core.') ? shell : moduleId) === owner,
  );
  const bytes = yield* Schema.encodeEffect(ownerDocument)({ modules, owner }).pipe(
    Effect.mapError((cause) => invalid(`cannot encode catalog declarations (${cause._tag})`)),
  );
  return { accessCatalogSha256: Hex.encode(sha256(utf8ToBytes(bytes))), modules };
});

/** One build may pin several owners. All of its pins must describe the same decoded artifact. */
export const readAccessCatalogOwnerPins = Effect.fn('AccessCatalog.readOwnerPins')(function* readOwnerPins(
  root: string,
) {
  const path = yield* Path.Path;
  const artifact = yield* readAccessCatalogArtifact(path.join(root, 'topology', 'authorization-catalog.json'));
  return (owner: string) =>
    ownerSlice(artifact, owner).pipe(Effect.map(({ accessCatalogSha256 }) => ({ accessCatalogSha256, owner })));
});

export const accessCatalogOwnerPin = Effect.fn('AccessCatalog.ownerPin')(function* accessCatalogOwnerPinEffect(
  root: string,
  owner: string,
) {
  const pin = yield* readAccessCatalogOwnerPins(root);
  return yield* pin(owner);
});

/** Select exactly the approved owners. A retained build can ship its original artifact separately. */
export const readApprovedAccessCatalog = Effect.fn('AccessCatalog.readApproved')(function* readApprovedEffect(
  root: string,
  pins: readonly CatalogPin[],
) {
  const path = yield* Path.Path;
  const current = yield* readAccessCatalogArtifact(path.join(root, 'topology', 'authorization-catalog.json'));
  if (!pins.some(({ owner }) => owner === shell) || new Set(pins.map(({ owner }) => owner)).size !== pins.length) {
    return yield* invalid('a unique Shell and exactly one pin per owner are required');
  }
  const groups = yield* Effect.forEach(
    pins,
    Effect.fnUntraced(function* approvedOwner({ accessCatalogSha256, owner }) {
      if (accessCatalogSha256 === undefined || !/^[a-f0-9]{64}$/u.test(accessCatalogSha256)) {
        return yield* invalid(`the approved deployment of ${owner} has no catalog pin`);
      }
      const candidate = yield* ownerSlice(current, owner);
      if (candidate.accessCatalogSha256 === accessCatalogSha256) {
        return candidate.modules;
      }
      const retained = yield* readAccessCatalogArtifact(
        path.join(root, 'topology', 'authorization-catalog', `${accessCatalogSha256}.json`),
      ).pipe(
        Effect.mapError((cause) =>
          invalid(`missing retained declarations for ${owner} (${accessCatalogSha256}): ${cause.reason}`),
        ),
      );
      const original = yield* ownerSlice(retained, owner);
      if (original.accessCatalogSha256 !== accessCatalogSha256) {
        return yield* invalid(`retained declarations for ${owner} do not match the approved deployment`);
      }
      return original.modules;
    }),
    { concurrency: 4 },
  );
  return groups.flat();
});

export const approvedCatalogPins = (
  contracts: InstalledModuleCatalog['contracts'],
  shellPin: string | undefined,
): readonly CatalogPin[] => [
  { accessCatalogSha256: shellPin, owner: shell },
  ...contracts.map(({ accessCatalogSha256, manifest }) => ({ accessCatalogSha256, owner: manifest.module.id })),
];
