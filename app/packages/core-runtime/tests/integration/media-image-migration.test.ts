import { NodeCrypto } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Data, Effect, Exit, Layer, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { migrateMediaImages } from '../../scripts/media-image-migration.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import {
  coreRelations,
  mediaAssetRenditions,
  mediaAssets,
  mediaLinks,
  mediaPublicGrants,
  tenants,
} from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { ObjectStorageObjectExists, ObjectStorageTimeout } from '../../src/media/object-storage.ts';
import { deriveMediaRenditionKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { mediaRestoreHoldReleasedLayer } from '../../src/testing/media-restore-hold.ts';
import { makeTestDatabaseFromClient, makeTestPgSession } from '../support/database.ts';
import { purgeFixtureRows } from '../support/fixture-cleanup.ts';

class RollbackFixture extends Data.TaggedError('RollbackFixture') {}

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 1);
const pdf = new TextEncoder().encode('%PDF-1.7');

const insertAsset = Effect.fn('ImageMigrationTest.insert')(function* insert(
  tx: CoreTransaction,
  owner: string,
  document: boolean,
  thumbnail = jpeg,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const mediaAssetId = yield* crypto.uuidV4();
  const bytes = document ? pdf : jpeg;
  const mimeType = document ? 'application/pdf' : 'image/jpeg';
  const identity = {
    contentSha256: Hex.encode(sha256(bytes)),
    mediaAssetId,
    mimeType,
    tenantId: owner,
  };
  yield* tx.insert(mediaAssets).values({
    ...identity,
    byteSize: BigInt(bytes.length),
    displayFilename: 'fixture',
    ingestionSource: 'system',
    processingStatus: 'ready',
    sealedAt: sql`now()`,
    storageKey: `media-asset/${mediaAssetId}`,
    storageProvider: 'database',
  });
  yield* tx.insert(mediaAssetRenditions).values(
    (document ? ['full'] : ['full', 'thumbnail']).map((rendition) => {
      const content = rendition === 'thumbnail' ? thumbnail : bytes;
      return {
        ...identity,
        bytes: sql`decode(${Hex.encode(content)}, 'hex')`,
        byteSize: content.length,
        contentSha256: Hex.encode(sha256(content)),
        rendition,
        width: 1,
      };
    }),
  );
  return mediaAssetId;
});

const seedTenants = Effect.fn('ImageMigrationTest.seedTenants')(function* seedTenants(tx: CoreTransaction) {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const other = yield* crypto.uuidV4();
  yield* tx.insert(tenants).values(
    [tenantId, other].map((id) => ({
      defaultLocale: 'cs',
      name: 'Image fixture',
      slug: `image-${id}`,
      status: 'active' as const,
      tenantId: id,
    })),
  );
  return { other, tenantId };
});

const verifyMigration = Effect.fn('ImageMigrationTest.verify')(function* verifyMigration(tx: CoreTransaction) {
  const crypto = yield* SecureRandom.SecureRandom;
  const { other, tenantId } = yield* seedTenants(tx);
  const { service } = yield* makeInMemoryObjectStorage({ providerId: 'r2-image:0123456789abcdef' });
  const storage = { ...service, conditionalCreate: true as const };
  const mediaAssetId = yield* insertAsset(tx, tenantId, false);
  const documentId = yield* insertAsset(tx, tenantId, true);
  const foreignId = yield* insertAsset(tx, other, false);
  const key = { mediaAssetId, tenantId };
  const link = {
    ...key,
    linkKind: 'gallery',
    linkSource: 'system',
    mediaLinkId: yield* crypto.uuidV4(),
    targetModuleKey: 'fixture',
    targetResourceId: 'item',
    targetResourceType: 'product',
  };
  yield* tx.insert(mediaLinks).values(link);
  const grant = { ...key, publicId: yield* crypto.uuidV4() };
  yield* tx.insert(mediaPublicGrants).values(grant);
  const own = and(eq(mediaAssetRenditions.tenantId, tenantId), eq(mediaAssetRenditions.mediaAssetId, mediaAssetId));
  for (const invalid of [
    { bytes: null },
    { storageKey: 'stray' },
    { bytes: null, storageKey: 'key' },
    { bytes: null, storageKey: ' ', storageProvider: 'test' },
  ]) {
    const attempt = yield* Effect.exit(
      tx.transaction((nested) => nested.update(mediaAssetRenditions).set(invalid).where(own)),
    );
    expect(Exit.isFailure(attempt)).toBe(true);
  }
  const page = { limit: 10, tenantId };
  const migrate = migrateMediaImages(tx, page, { mode: 'apply', storage });
  expect(yield* migrate).toMatchObject({ assets: 1, variants: 2 });
  expect((yield* migrate).assets).toBe(0);
  const rows = yield* tx.select().from(mediaAssetRenditions).where(own).orderBy(mediaAssetRenditions.rendition);
  const expected = (['full', 'thumbnail'] as const).map((rendition) => ({
    ...key,
    bytes: null,
    rendition,
    storageKey: deriveMediaRenditionKey({ ...key, rendition }),
    storageProvider: storage.providerId,
    width: 1,
  }));
  expect(rows).toMatchObject(expected);
  const [asset] = yield* tx.select().from(mediaAssets).where(eq(mediaAssets.mediaAssetId, mediaAssetId));
  expect(asset).toMatchObject({
    ...key,
    imageStageOwner: null,
    imageStageProvider: null,
    imageStageRepeated: false,
    imageStageThumbnailSha256: null,
    storageKey: expected[0]?.storageKey,
    storageProvider: storage.providerId,
  });
  expect(yield* tx.select().from(mediaLinks).where(eq(mediaLinks.mediaAssetId, mediaAssetId))).toMatchObject([link]);
  expect(
    yield* tx.select().from(mediaPublicGrants).where(eq(mediaPublicGrants.publicId, grant.publicId)),
  ).toMatchObject([{ ...grant, revokedAt: null }]);
  const untouched = yield* tx
    .select({
      hex: sql<string>`encode(${mediaAssetRenditions.bytes}, 'hex')`,
      id: mediaAssetRenditions.mediaAssetId,
      storageKey: mediaAssetRenditions.storageKey,
    })
    .from(mediaAssetRenditions)
    .where(inArray(mediaAssetRenditions.mediaAssetId, [documentId, foreignId]));
  expect(untouched).toHaveLength(3);
  for (const row of untouched) {
    expect(row.storageKey).toBeNull();
    expect(row.hex).toBe(Hex.encode(row.id === documentId ? pdf : jpeg));
  }
  return yield* new RollbackFixture();
});

// A rollback-only fixture cannot demonstrate publication to a separate backend. Each session below owns one
// native connection; the observer must see the intent before even the first disposal-marker probe reaches storage.
const verifyDurability = Effect.gen(function* verifyDurability() {
  const { connectionString } = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const writer = yield* makeTestDatabaseFromClient(yield* makeTestPgSession(connectionString), coreRelations);
  const observer = yield* makeTestDatabaseFromClient(yield* makeTestPgSession(connectionString), coreRelations);
  const [writerSession] = yield* writer.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`, 'objects');
  expect(writerSession?.pid).toBeGreaterThan(0);
  const thumbnail = Uint8Array.of(0xff, 0xd8, 0xff, 2);
  const { mediaAssetId, other, tenantId } = yield* Effect.acquireRelease(
    writer.transaction((tx) =>
      Effect.gen(function* seed() {
        const ids = yield* seedTenants(tx);
        return { ...ids, mediaAssetId: yield* insertAsset(tx, ids.tenantId, false, thumbnail) };
      }),
    ),
    (ids) =>
      purgeFixtureRows([
        writer
          .delete(mediaAssetRenditions)
          .where(
            and(
              eq(mediaAssetRenditions.tenantId, ids.tenantId),
              eq(mediaAssetRenditions.mediaAssetId, ids.mediaAssetId),
            ),
          ),
        writer
          .delete(mediaAssets)
          .where(and(eq(mediaAssets.tenantId, ids.tenantId), eq(mediaAssets.mediaAssetId, ids.mediaAssetId))),
        writer.delete(tenants).where(inArray(tenants.tenantId, [ids.tenantId, ids.other])),
      ]).pipe(Effect.orDie),
  );
  const { calls, peek, service } = yield* makeInMemoryObjectStorage({ providerId: 'r2-image:0123456789abcdef' });
  const storage: ObjectStorageService = {
    ...service,
    conditionalCreate: true,
    put: (request) =>
      peek(request.key).pipe(
        Effect.flatMap((stored) =>
          Option.isSome(stored)
            ? Effect.fail(
                new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'already created' }),
              )
            : service.put(request),
        ),
      ),
  };
  const key = { mediaAssetId, tenantId };
  const variants = (['full', 'thumbnail'] as const).map((rendition) => ({
    rendition,
    storageKey: deriveMediaRenditionKey({ ...key, rendition }),
  }));
  const page = { limit: 1, tenantId };
  const own = and(eq(mediaAssets.tenantId, tenantId), eq(mediaAssets.mediaAssetId, mediaAssetId));
  const ownBytes = and(
    eq(mediaAssetRenditions.tenantId, tenantId),
    eq(mediaAssetRenditions.mediaAssetId, mediaAssetId),
  );
  const stage = {
    imageStageOwner: 'migration',
    imageStageProvider: storage.providerId,
    imageStageThumbnailSha256: Hex.encode(sha256(thumbnail)),
  };
  const assertSource = Effect.gen(function* assertSource() {
    const [session] = yield* observer.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`, 'objects');
    expect(session?.pid).toBeGreaterThan(0);
    expect(session?.pid).not.toBe(writerSession?.pid);
    expect(yield* observer.select().from(mediaAssets).where(own)).toMatchObject([
      {
        ...stage,
        contentSha256: Hex.encode(sha256(jpeg)),
        imageStageRepeated: false,
        storageKey: `media-asset/${mediaAssetId}`,
        storageProvider: 'database',
      },
    ]);
    const retained = yield* observer
      .select({
        hex: sql<string>`encode(${mediaAssetRenditions.bytes}, 'hex')`,
        rendition: mediaAssetRenditions.rendition,
        storageKey: mediaAssetRenditions.storageKey,
        storageProvider: mediaAssetRenditions.storageProvider,
      })
      .from(mediaAssetRenditions)
      .where(ownBytes)
      .orderBy(mediaAssetRenditions.rendition);
    expect(retained).toEqual([
      { hex: Hex.encode(jpeg), rendition: 'full', storageKey: null, storageProvider: null },
      { hex: Hex.encode(thumbnail), rendition: 'thumbnail', storageKey: null, storageProvider: null },
    ]);
  });
  const timeout = new ObjectStorageTimeout({ code: 'object_storage_timeout', reason: 'lost PUT response' });
  const interrupted = migrateMediaImages(writer, page, {
    mode: 'apply',
    storage: {
      ...storage,
      put: (request) => storage.put(request).pipe(Effect.andThen(Effect.fail(timeout))),
      stat: (id) =>
        assertSource.pipe(
          Effect.orDie,
          Effect.andThen(() => storage.stat(id)),
        ),
    },
  });
  expect(yield* Effect.flip(interrupted)).toMatchObject({ reason: 'transfer_failed' });
  const before = yield* calls;
  expect(before[0]?.operation).toBe('stat');
  expect(before.filter((call) => call.operation === 'put')).toEqual([
    { key: variants[0]?.storageKey, operation: 'put' },
  ]);
  yield* assertSource;
  expect((yield* migrateMediaImages(observer, { ...page, tenantId: other }, { mode: 'apply', storage })).assets).toBe(
    0,
  );
  const wrongProvider = migrateMediaImages(observer, page, {
    mode: 'apply',
    storage: { ...storage, providerId: 'r2-image:ffffffffffffffff' },
  });
  expect(yield* Effect.flip(wrongProvider)).toMatchObject({ reason: 'concurrent_change' });
  expect(yield* calls).toEqual(before);
  yield* assertSource;
  expect(yield* migrateMediaImages(observer, page, { mode: 'apply', storage })).toMatchObject({
    assets: 1,
    variants: 2,
  });
  const after = yield* calls;
  for (const operation of ['put', 'get']) {
    expect(after.filter((call) => call.operation === operation).map((call) => call.key)).toEqual(
      variants.map((row) => row.storageKey),
    );
  }
  expect(yield* writer.select().from(mediaAssets).where(own)).toMatchObject([
    { ...stage, imageStageRepeated: true, storageKey: variants[0]?.storageKey, storageProvider: storage.providerId },
  ]);
  expect(
    yield* writer.select().from(mediaAssetRenditions).where(ownBytes).orderBy(mediaAssetRenditions.rendition),
  ).toMatchObject(variants.map((row) => ({ ...row, bytes: null, storageProvider: storage.providerId })));
  expect((yield* migrateMediaImages(writer, page, { mode: 'apply', storage })).assets).toBe(0);
  expect(yield* calls).toEqual(after);
});

// Real PostgreSQL constraints, bytea, xmin and nested transactions; synthetic object store only.
it.layer(Layer.merge(NodeCrypto.layer, mediaRestoreHoldReleasedLayer), { excludeTestServices: true })(
  'Core image migration',
  (suite) => {
    suite.effect('commits intent before storage and resumes a lost PUT once from a different session', () =>
      Effect.scoped(verifyDurability),
    );
    suite.effect('switches linked variants together, preserving documents and other tenants', () =>
      Effect.scoped(
        Effect.gen(function* migrateTenant() {
          const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
          const { executor } = yield* makeCoreDatabase(configuration, DATABASE_POOLS.operator);
          yield* executor.transaction(verifyMigration).pipe(Effect.catchTag('RollbackFixture', () => Effect.void));
        }),
      ),
    );
  },
);
