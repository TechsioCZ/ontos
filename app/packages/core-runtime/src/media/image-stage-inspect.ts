import { and, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import {
  accessProposals,
  actionInvocations as owner,
  evidenceReferences,
  mediaAssetDisposals,
  mediaAssetRenditions,
  mediaAssets as assets,
  mediaLinks,
  mediaPublicGrants,
  mediaProposalImages,
} from '../db/schema.ts';
import { refuseInsideDatabaseTransaction } from '../db/transaction-io-guard.ts';
import type { CoreDatabaseExecutor } from '../db/types.ts';
import { isImageProvider } from './asset-storage.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema } from './identity.ts';
import type { ObjectStorageService } from './object-storage.ts';
import { mediaRecoveryRef } from './recovery-log.ts';
import { MediaRestoreHold } from './restore-hold.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey } from './storage-key.ts';

const Page = Schema.Struct({
  after: Schema.optional(MediaAssetIdSchema),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  tenantId: MediaTenantIdSchema,
});

// Only a candidate for *review*. Even a failed owner and no visible references cannot establish that an
// opaque proposal, a different owner or a legal hold has no claim on the content. Never use as a DELETE guard.
const dueForStageReview = (db: Pick<CoreDatabaseExecutor, 'select'>) => {
  const cutoff = sql`statement_timestamp() - interval '24 hours'`;
  const absent = (
    table:
      | typeof mediaLinks
      | typeof mediaAssetRenditions
      | typeof evidenceReferences
      | typeof mediaPublicGrants
      | typeof mediaAssetDisposals,
  ) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(table)
        .where(and(eq(table.tenantId, assets.tenantId), eq(table.mediaAssetId, assets.mediaAssetId))),
    );
  return (
    and(
      eq(assets.processingStatus, 'uploaded'),
      isNull(assets.sealedAt),
      isNull(assets.contentDisposalRequestedAt),
      eq(assets.storageProvider, assets.imageStageProvider),
      ne(assets.imageStageOwner, 'migration'),
      eq(assets.imageStageRepeated, false),
      isNotNull(assets.imageStageWriterId),
      isNotNull(assets.imageStageVerifiedAt),
      sql`${assets.imageStageVerifiedAt} <= ${cutoff}`,
      exists(
        db
          .select({ one: sql`1` })
          .from(owner)
          .where(
            and(
              eq(owner.tenantId, assets.tenantId),
              eq(owner.actionInvocationId, assets.imageStageInvocationId),
              sql`${owner.legalEntityId} is not distinct from ${assets.legalEntityId}`,
              inArray(owner.status, ['failed', 'rejected']),
              sql`${owner.completedAt} <= ${cutoff}`,
            ),
          ),
      ),
      notExists(
        db
          .select({ one: sql`1` })
          .from(accessProposals)
          .where(
            and(
              eq(accessProposals.tenantId, assets.tenantId),
              or(
                eq(accessProposals.actionInvocationId, assets.imageStageInvocationId),
                eq(accessProposals.executionOperationId, assets.imageStageInvocationId),
              ),
            ),
          ),
      ),
      notExists(
        db
          .select({ one: sql`1` })
          .from(mediaProposalImages)
          .where(
            and(
              eq(mediaProposalImages.tenantId, assets.tenantId),
              eq(mediaProposalImages.mediaAssetId, assets.mediaAssetId),
              isNull(mediaProposalImages.releasedAt),
            ),
          ),
      ),
      absent(mediaAssetRenditions),
      absent(mediaLinks),
      absent(mediaPublicGrants),
      absent(evidenceReferences),
      absent(mediaAssetDisposals),
    ) ?? sql`false`
  );
};

/** A bounded observation, not a deletion or adoption decision. A provider can finish a PUT after any probe,
 * and no probe can grant the lost owner authorization. Restart at the beginning to pick up concurrent stages. */
export const inspectImageStages = Effect.fn('CoreMedia.inspectImageStages')(function* inspectImageStages(
  db: Pick<CoreDatabaseExecutor, 'select'>,
  page: typeof Page.Encoded,
  storage: Pick<ObjectStorageService, 'providerId' | 'holds' | 'stat'>,
) {
  yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media stage inspection');
  const { after, limit, tenantId } = yield* Schema.decodeUnknownEffect(Page)(page);
  const hold = yield* MediaRestoreHold;
  yield* hold.assertReleased(tenantId);
  const rows = yield* db
    .select({
      disposed: assets.contentDisposalRequestedAt,
      expectsThumbnail: assets.imageStageThumbnailSha256,
      mediaAssetId: assets.mediaAssetId,
      provider: assets.imageStageProvider,
      repeated: assets.imageStageRepeated,
      review: sql<boolean>`(${dueForStageReview(db)}) is true`,
      source: assets.storageProvider,
      storageKey: assets.storageKey,
    })
    .from(assets)
    .where(
      and(
        eq(assets.tenantId, tenantId),
        isNotNull(assets.imageStageProvider),
        after === undefined ? undefined : gt(assets.mediaAssetId, after),
      ),
    )
    .orderBy(assets.mediaAssetId)
    .limit(limit + 1);
  const batch = rows.slice(0, limit);
  const reports = yield* Effect.forEach(
    batch,
    Effect.fn('CoreMedia.observeImageStage')(function* observeStage(row: (typeof rows)[number]) {
      yield* hold.assertReleased(tenantId);
      const identity = { mediaAssetId: row.mediaAssetId, tenantId };
      const full = deriveMediaRenditionKey({ ...identity, rendition: 'full' });
      const matches = isImageProvider(storage.providerId) && storage.providerId === row.provider;
      const content = (key: typeof full) =>
        matches
          ? storage.holds(key).pipe(
              Effect.map((held) => (held ? ('present' as const) : ('not_observed' as const))),
              Effect.orElseSucceed(() => 'unknown' as const),
            )
          : Effect.succeed('wrong_provider' as const);
      const marker = matches
        ? yield* storage.stat(deriveMediaDisposalMarkerKey(identity)).pipe(
            Effect.as('present' as const),
            Effect.catchTag('ObjectStorageObjectMissing', () => Effect.succeed('not_observed' as const)),
            Effect.orElseSucceed(() => 'unknown' as const),
          )
        : ('wrong_provider' as const);
      const [fullContent, thumbnail] = yield* Effect.all(
        [content(full), content(deriveMediaRenditionKey({ ...identity, rendition: 'thumbnail' }))],
        { concurrency: 1 },
      );
      const review =
        row.review &&
        !row.repeated &&
        row.disposed === null &&
        row.storageKey === full &&
        matches &&
        row.source === row.provider &&
        marker === 'not_observed' &&
        fullContent === 'present' &&
        thumbnail === (row.expectsThumbnail === null ? 'not_observed' : 'present');
      return {
        disposalRequested: row.disposed !== null,
        expectsThumbnail: row.expectsThumbnail !== null,
        full: fullContent,
        legacy: row.source === 'database',
        marker,
        ref: mediaRecoveryRef(full),
        repeated: row.repeated,
        retention: review ? ('review_required' as const) : ('held' as const),
        thumbnail,
      };
    }),
    { concurrency: 1 },
  );
  return { nextAfter: rows.length > limit ? batch.at(-1)?.mediaAssetId : null, pending: reports };
});
