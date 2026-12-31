import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { Effect, Result, Schema } from 'effect';
import { Base64 } from 'effect/encoding';

import { mediaAssetRenditions as renditions, mediaAssets as assets } from '../src/db/schema.ts';
import { refuseInsideDatabaseTransaction } from '../src/db/transaction-io-guard.ts';
import type { CoreDatabaseExecutor } from '../src/db/types.ts';
import { isImageProvider } from '../src/media/asset-storage.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema } from '../src/media/identity.ts';
import { adoptImageStage, imageStageFields, matchesImageStage } from '../src/media/image-stage.ts';
import { MEDIA_IMAGE_LIMITS, MEDIA_IMAGE_MIME_TYPES, detectImageMimeType } from '../src/media/media-image-contract.ts';
import type { ObjectStorageService } from '../src/media/object-storage.ts';
import { sha256Hex, storeMediaRenditionObject } from '../src/media/rendition-object.ts';
import { MediaRestoreHold } from '../src/media/restore-hold.ts';

// A page retains IDs only. Transfer at most one full image and one thumbnail at a time.
export const ImageMigrationPage = Schema.Struct({
  after: Schema.optional(MediaAssetIdSchema),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  tenantId: MediaTenantIdSchema,
});

export class ImageMigrationError extends Schema.TaggedError<ImageMigrationError>()('ImageMigrationError', {
  reason: Schema.Literals(['invalid_source', 'concurrent_change', 'transfer_failed']),
}) {}

const changed = () => new ImageMigrationError({ reason: 'concurrent_change' });
const invalid = () => new ImageMigrationError({ reason: 'invalid_source' });
const eligible = (tenantId: string) =>
  and(
    eq(assets.tenantId, tenantId),
    inArray(assets.mimeType, [...MEDIA_IMAGE_MIME_TYPES]),
    eq(assets.storageProvider, 'database'),
    eq(assets.processingStatus, 'ready'),
    isNotNull(assets.sealedAt),
    isNull(assets.storageObjectVersionRef),
    isNull(assets.contentDisposalRequestedAt),
  );

type MigrationDatabase = Pick<CoreDatabaseExecutor, 'select' | 'transaction'>;

interface AssetKey {
  readonly mediaAssetId: string;
  readonly tenantId: string;
}

const forAsset = ({ mediaAssetId, tenantId }: AssetKey) =>
  and(eq(renditions.tenantId, tenantId), eq(renditions.mediaAssetId, mediaAssetId));

// Bound the bytes before they leave PostgreSQL, even for a corrupt length declaration.
const content = sql<string | null>`case when ${renditions.storageKey} is null and ${renditions.storageProvider} is null
  and octet_length(${renditions.bytes}) = ${renditions.byteSize}
  and ${renditions.byteSize} <= case when ${renditions.rendition} = 'full' then ${MEDIA_IMAGE_LIMITS.fullMaxBytes}::int
    else ${MEDIA_IMAGE_LIMITS.thumbnailMaxBytes}::int end then encode(${renditions.bytes}, 'base64') end`;

const readSource = Effect.fn('ImageMigration.readSource')(function* readSource(db: MigrationDatabase, key: AssetKey) {
  const rows = yield* db
    .select({
      assetHash: assets.contentSha256,
      assetKey: assets.storageKey,
      assetMimeType: assets.mimeType,
      assetSize: assets.byteSize,
      assetVersion: sql<string>`${assets}.xmin::text`,
      byteSize: renditions.byteSize,
      content,
      contentSha256: renditions.contentSha256,
      mimeType: renditions.mimeType,
      rendition: renditions.rendition,
      version: sql<string>`${renditions}.xmin::text`,
    })
    .from(assets)
    .innerJoin(
      renditions,
      and(eq(assets.tenantId, renditions.tenantId), eq(assets.mediaAssetId, renditions.mediaAssetId)),
    )
    .where(and(eligible(key.tenantId), forAsset(key)))
    .orderBy(renditions.rendition);
  const full = rows.find((row) => row.rendition === 'full');
  if (rows.length === 0) {
    return yield* changed();
  }
  if (
    full === undefined ||
    !full.assetKey.startsWith('media-asset/') ||
    full.assetKey.toLowerCase() !== `media-asset/${key.mediaAssetId}` ||
    full.assetHash !== full.contentSha256 ||
    full.assetMimeType !== full.mimeType ||
    full.assetSize !== BigInt(full.byteSize)
  ) {
    return yield* invalid();
  }
  const images = [];
  for (const row of rows) {
    if (row.content === null || (row.rendition !== 'full' && row.rendition !== 'thumbnail')) {
      return yield* invalid();
    }
    const decoded = Base64.decode(row.content.replaceAll('\n', ''));
    if (Result.isFailure(decoded)) {
      return yield* invalid();
    }
    const mimeType = detectImageMimeType(decoded.success);
    if (
      mimeType === undefined ||
      mimeType !== row.mimeType ||
      decoded.success.byteLength !== row.byteSize ||
      (yield* sha256Hex(decoded.success)) !== row.contentSha256
    ) {
      return yield* invalid();
    }
    images.push({
      ...key,
      bytes: decoded.success,
      contentSha256: row.contentSha256,
      mimeType,
      rendition: row.rendition,
      version: row.version,
    } as const);
  }
  return {
    assetVersion: full.assetVersion,
    fullSha256: full.contentSha256,
    images,
    thumbnailSha256: rows.find((row) => row.rendition === 'thumbnail')?.contentSha256 ?? null,
  };
});

type Stage = Parameters<typeof matchesImageStage>[0];

// Commit the exact destination before object I/O. Only the same transfer may resume; a second attempt
// keeps the original intent visible to reconciliation even after its own successful adoption.
const reserveTransfer = (db: MigrationDatabase, key: AssetKey, assetVersion: string, stage: Stage) =>
  db.transaction((tx) =>
    Effect.gen(function* reserveImageTransfer() {
      const [reserved] = yield* tx
        .update(assets)
        .set({ ...imageStageFields(stage), imageStageRepeated: sql`${assets.imageStageProvider} is not null` })
        .where(
          and(
            eligible(key.tenantId),
            eq(assets.mediaAssetId, key.mediaAssetId),
            eq(assets.contentSha256, stage.fullSha256),
            sql`xmin::text = ${assetVersion}`,
            or(isNull(assets.imageStageProvider), matchesImageStage(stage)),
          ),
        )
        .returning({ version: sql<string>`xmin::text` });
      if (reserved === undefined) {
        return yield* changed();
      }
      return { stage, version: reserved.version };
    }),
  );

interface VerifiedRendition {
  readonly rendition: string;
  readonly storageKey: string;
  readonly storageProvider: string;
  readonly version: string;
}

// xmin is compared only across this short transfer, never retained as a checkpoint. Lock the parent first to
// fence new FK references, then compare the complete set of rendition versions, including deletions/additions.
const cutOver = (
  db: MigrationDatabase,
  key: AssetKey,
  reservation: Effect.Success<ReturnType<typeof reserveTransfer>>,
  verified: readonly VerifiedRendition[],
) =>
  db.transaction((tx) =>
    Effect.gen(function* commitVerifiedAsset() {
      const full = verified.find((row) => row.rendition === 'full');
      const reserved = and(
        eligible(key.tenantId),
        eq(assets.mediaAssetId, key.mediaAssetId),
        matchesImageStage(reservation.stage),
        sql`xmin::text = ${reservation.version}`,
      );
      const [asset] = yield* tx.select({ id: assets.mediaAssetId }).from(assets).where(reserved).for('update');
      if (
        asset === undefined ||
        full === undefined ||
        verified.some((row) => row.storageProvider !== reservation.stage.provider)
      ) {
        return yield* changed();
      }
      const current = yield* tx
        .select({ rendition: renditions.rendition, version: sql<string>`xmin::text` })
        .from(renditions)
        .where(forAsset(key))
        .for('update');
      const versions = new Map(current.map((row) => [row.rendition, row.version]));
      if (current.length !== verified.length || verified.some((v) => versions.get(v.rendition) !== v.version)) {
        return yield* changed();
      }
      for (const row of verified) {
        const updated = yield* tx
          .update(renditions)
          .set({ bytes: null, storageKey: row.storageKey, storageProvider: row.storageProvider })
          .where(and(forAsset(key), eq(renditions.rendition, row.rendition), isNotNull(renditions.bytes)))
          .returning({ id: renditions.mediaAssetId });
        if (updated.length !== 1) {
          return yield* changed();
        }
      }
      const updated = yield* tx
        .update(assets)
        .set({ ...adoptImageStage, storageKey: full.storageKey, storageProvider: full.storageProvider })
        .where(reserved)
        .returning({ id: assets.mediaAssetId });
      if (updated.length !== 1) {
        return yield* changed();
      }
      return updated.length;
    }),
  );

/** No transaction spans object I/O. Restart from the same cursor: committed assets leave the candidate set;
 * prior uploads without a commit are create-only and must pass the same GET verification on retry. */
export const migrateMediaImages = Effect.fn('ImageMigration.page')(function* migrateMediaImages(
  db: MigrationDatabase,
  page: typeof ImageMigrationPage.Encoded,
  target: { readonly mode: 'dry-run' } | { readonly mode: 'apply'; readonly storage: ObjectStorageService },
) {
  const { after, limit, tenantId } = yield* Schema.decodeUnknownEffect(ImageMigrationPage)(page);
  if (target.mode === 'apply') {
    yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media image migration');
  }
  const hold = yield* MediaRestoreHold;
  yield* hold.assertReleased(tenantId);
  if (
    target.mode === 'apply' &&
    (target.storage.conditionalCreate !== true || !isImageProvider(target.storage.providerId))
  ) {
    return yield* new ImageMigrationError({ reason: 'transfer_failed' });
  }
  const candidates = yield* db
    .select({ mediaAssetId: assets.mediaAssetId })
    .from(assets)
    .where(and(eligible(tenantId), after === undefined ? undefined : gt(assets.mediaAssetId, after)))
    .orderBy(assets.mediaAssetId)
    .limit(limit + 1);
  const batch = candidates.slice(0, limit);
  let variants = 0;
  let bytes = 0;
  for (const { mediaAssetId } of batch) {
    const key = { mediaAssetId, tenantId };
    yield* hold.assertReleased(tenantId);
    const { assetVersion, fullSha256, images, thumbnailSha256 } = yield* readSource(db, key);
    variants += images.length;
    bytes += images.reduce((sum, image) => sum + image.bytes.byteLength, 0);
    if (target.mode === 'apply') {
      yield* hold.assertReleased(tenantId);
      const reservation = yield* reserveTransfer(db, key, assetVersion, {
        fullSha256,
        owner: 'migration',
        provider: target.storage.providerId,
        thumbnailSha256,
      });
      const verified = yield* Effect.forEach(
        images,
        (image) =>
          hold.assertReleased(tenantId).pipe(
            Effect.andThen(() => storeMediaRenditionObject(target.storage, image)),
            Effect.mapError(() => new ImageMigrationError({ reason: 'transfer_failed' })),
            Effect.map((stored) => ({ ...stored, rendition: image.rendition, version: image.version })),
          ),
        { concurrency: 1 },
      );
      yield* hold.assertReleased(tenantId);
      yield* cutOver(db, key, reservation, verified);
    }
  }
  return {
    assets: batch.length,
    bytes,
    mode: target.mode,
    nextAfter: candidates.length > limit ? batch.at(-1)?.mediaAssetId : null,
    variants,
  };
});
