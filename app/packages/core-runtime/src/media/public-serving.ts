import { and, eq, isNull } from 'drizzle-orm';
import { Effect, Schema, Stream } from 'effect';

import { CoreDatabase } from '../db/client.ts';
import { mediaAssets, mediaPublicGrants, tenants } from '../db/schema.ts';
import { downloadContentType } from './download-headers.ts';
import { MediaDownloadAborted } from './download.ts';
import { mediaAssetNotFound, mediaUnavailable } from './errors.ts';
import { PUBLIC_MEDIA_MIME_TYPES, PublicMediaIdSchema } from './public-use-contract.ts';
import { logMediaRecovery, mediaRecoveryRef } from './recovery-log.ts';
import { MediaRestoreHold } from './restore-hold.ts';
import { openVerifiedMediaStream, statRecordedObject } from './verified-read.ts';

/*
 * The anonymous delivery of a published Media Asset (D27, #1722, #1730). The only input is a public id; the Tenant and
 * the asset follow from a current grant of a ready image of an active Tenant, so a revoked grant, an unknown id, a
 * failed, unsealed or disposed asset and a suspended or archived Tenant are one answer: not found. A Tenant under a
 * media restore hold is temporarily unavailable. Every request checks the grant. HEAD checks the size and GET verifies the bytes.
 * Nothing is cached that a revocation could not take back. An anonymous request records no integrity verdict.
 */

const decodePublicId = Schema.decodeUnknownEffect(PublicMediaIdSchema);

const bytesUnavailable = (cause?: unknown) => mediaUnavailable('The published image is temporarily unavailable', cause);

const findPublished = Effect.fn('PublicMedia.find')(function* findPublished(publicId: string) {
  const id = yield* decodePublicId(publicId).pipe(Effect.mapError(mediaAssetNotFound));
  const { executor } = yield* CoreDatabase;
  const [row] = yield* (
    executor
      .select({ asset: mediaAssets })
      .from(mediaPublicGrants)
      .innerJoin(
        mediaAssets,
        and(
          eq(mediaAssets.tenantId, mediaPublicGrants.tenantId),
          eq(mediaAssets.mediaAssetId, mediaPublicGrants.mediaAssetId),
        ),
      )
      // No principal is admitted here, so no credential check asks whether the Tenant is still served.
      .innerJoin(tenants, and(eq(tenants.tenantId, mediaPublicGrants.tenantId), eq(tenants.status, 'active')))
      .where(
        and(
          eq(mediaPublicGrants.publicId, id),
          isNull(mediaPublicGrants.revokedAt),
          // A disposal revokes the grants itself; a current grant that came back with old rows still answers nothing.
          isNull(mediaAssets.contentDisposalRequestedAt),
          eq(mediaAssets.processingStatus, 'ready'),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => bytesUnavailable(cause)))
  );
  if (row === undefined || !PUBLIC_MEDIA_MIME_TYPES.includes(row.asset.mimeType)) {
    return yield* mediaAssetNotFound();
  }
  // The restored bytes of a held Tenant are withheld here as on every other byte and metadata path (#1792).
  const restoreHold = yield* MediaRestoreHold;
  yield* restoreHold.assertReleased(row.asset.tenantId);
  return row.asset;
});

const headersOf = (mimeType: string, byteSize: bigint) => ({
  'cache-control': 'no-cache',
  'content-length': String(byteSize),
  'content-security-policy': "default-src 'none'; sandbox",
  'content-type': downloadContentType(mimeType),
  'cross-origin-resource-policy': 'cross-origin',
  'x-content-type-options': 'nosniff',
});

/** The answer to `HEAD`: the grant and the stored object's stat, no byte. */
export const checkPublicMedia = Effect.fn('PublicMedia.check')(function* checkPublicMedia(publicId: string) {
  const asset = yield* findPublished(publicId);
  yield* statRecordedObject(asset).pipe(
    Effect.catchTag('MediaVerifiedReadInterrupted', () => Effect.fail(bytesUnavailable())),
  );
  return { headers: headersOf(asset.mimeType, asset.byteSize) };
});

/** The published bytes behind the verifier: a clean end means the whole confirmed object was delivered. */
export const openPublicMedia = Effect.fn('PublicMedia.open')(function* openPublicMedia(publicId: string) {
  const asset = yield* findPublished(publicId);
  const report = () =>
    logMediaRecovery({
      category: 'unavailable',
      operation: 'verified_read',
      ref: mediaRecoveryRef(asset.storageKey),
    });
  const opened = yield* openVerifiedMediaStream(asset).pipe(
    Effect.catchTag('MediaVerifiedReadInterrupted', () =>
      report().pipe(Effect.andThen(Effect.fail(bytesUnavailable()))),
    ),
  );
  const body = opened.body.pipe(
    Stream.catchTag('MediaVerifiedReadInterrupted', () =>
      report().pipe(
        Effect.andThen(
          Effect.fail(new MediaDownloadAborted({ code: 'media_download_aborted', reason: 'unavailable' })),
        ),
        Stream.fromEffect,
        Stream.drain,
      ),
    ),
  );
  return { body, headers: headersOf(asset.mimeType, asset.byteSize) };
});
