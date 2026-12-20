import type { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { randomUUID } from 'node:crypto';

/*
 * Core Media rows written by the administrator: a ready image and its public-use grants. The grant Actions of Core are
 * not run here, so this is evidence of what Content reads and answers, never of how Core Media grants or revokes.
 */
export const publicMedia = Effect.fnUntraced(function* publicMedia(administrator: PgClient.PgClient, tenantId: string) {
  // The Tenant cannot be removed while a row of it stands, so these go first.
  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        administrator`delete from core.media_public_grants where tenant_id = ${tenantId}`,
        administrator`delete from core.media_assets where tenant_id = ${tenantId}`,
      ],
      { concurrency: 1 },
    ).pipe(Effect.orDie),
  );

  const readyImage = Effect.fnUntraced(function* readyImage() {
    const resourceId = randomUUID();
    yield* administrator`insert into core.media_assets (media_asset_id, tenant_id, ingestion_source, storage_provider,
        storage_key, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
      values (${resourceId}, ${tenantId}, 'integration', 'in-memory-test-double', ${resourceId}, 'photo', 'image/png',
        1, ${'0'.repeat(64)}, now(), 'ready')`.pipe(Effect.orDie);
    return { moduleId: 'core.media', resourceId, resourceType: 'core.media.asset', tenantId } as const;
  });

  /** Publishes the image for every application of the Tenant, or for the named one alone. */
  const grant = Effect.fnUntraced(function* grant(asset: { readonly resourceId: string }, applicationId?: string) {
    const publicId = randomUUID();
    yield* administrator`insert into core.media_public_grants (public_id, tenant_id, media_asset_id,
        storefront_application_id)
      values (${publicId}, ${tenantId}, ${asset.resourceId}, ${applicationId ?? null})`.pipe(Effect.orDie);
    return publicId;
  });

  const revokeAll = (asset: { readonly resourceId: string }) =>
    administrator`update core.media_public_grants set revoked_at = now()
      where tenant_id = ${tenantId} and media_asset_id = ${asset.resourceId} and revoked_at is null`.pipe(
      Effect.asVoid,
      Effect.orDie,
    );

  return { grant, readyImage, revokeAll };
});
