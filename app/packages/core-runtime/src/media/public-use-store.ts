import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import { mediaAssets, mediaPublicGrants } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { mediaUnavailable } from './errors.ts';
import type { MediaAssetId } from './identity.ts';

const persistenceUnavailable = (cause: unknown) =>
  mediaUnavailable('Media public use persistence is temporarily unavailable', cause);

/** The grants of one application, or without one those for every application. */
const forApplication = (storefrontApplicationId: string | undefined) =>
  storefrontApplicationId === undefined
    ? isNull(mediaPublicGrants.storefrontApplicationId)
    : eq(mediaPublicGrants.storefrontApplicationId, storefrontApplicationId);

/** The public-use grants of one Core-owned scoped transaction. The Tenant comes from that scope alone. */
export const mediaPublicUseStoreFromTransaction = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;
  const currentOf = (mediaAssetId: MediaAssetId) =>
    and(
      eq(mediaPublicGrants.tenantId, tenantId),
      eq(mediaPublicGrants.mediaAssetId, mediaAssetId),
      isNull(mediaPublicGrants.revokedAt),
    );

  const current = Effect.fn('MediaPublicUseStore.current')(function* current(
    mediaAssetId: MediaAssetId,
    storefrontApplicationId?: string,
  ) {
    const [row] = yield* transaction
      .select({ publicId: mediaPublicGrants.publicId })
      .from(mediaPublicGrants)
      .where(and(currentOf(mediaAssetId), forApplication(storefrontApplicationId)))
      .limit(1)
      .pipe(Effect.mapError(persistenceUnavailable));
    return row?.publicId;
  });

  /** Keeps the current grant when there is one: a repeated grant never changes the public address. */
  const grant = Effect.fn('MediaPublicUseStore.grant')(function* grant(input: {
    readonly mediaAssetId: MediaAssetId;
    readonly principalId: string;
    readonly publicId: string;
    readonly storefrontApplicationId?: string | undefined;
  }) {
    yield* transaction
      .insert(mediaPublicGrants)
      .values({
        grantedByPrincipalId: input.principalId,
        mediaAssetId: input.mediaAssetId,
        publicId: input.publicId,
        storefrontApplicationId: input.storefrontApplicationId ?? null,
        tenantId,
      })
      .onConflictDoNothing()
      .pipe(Effect.mapError(persistenceUnavailable));
    return yield* current(input.mediaAssetId, input.storefrontApplicationId);
  });

  const revoke = Effect.fn('MediaPublicUseStore.revoke')(function* revoke(
    mediaAssetId: MediaAssetId,
    principalId: string,
    storefrontApplicationId?: string,
  ) {
    yield* transaction
      .update(mediaPublicGrants)
      .set({ revokedAt: DateTime.toDateUtc(yield* DateTime.now), revokedByPrincipalId: principalId })
      .where(
        and(
          currentOf(mediaAssetId),
          storefrontApplicationId === undefined ? undefined : forApplication(storefrontApplicationId),
        ),
      )
      .pipe(Effect.mapError(persistenceUnavailable));
  });

  /**
   * The public id of each of these assets that is ready, not disposed and granted, for the named application its own
   * grant before one for every application. A grant of another application never answers. No company narrows what
   * anyone may read.
   */
  const publicIds = Effect.fn('MediaPublicUseStore.publicIds')(function* publicIds(
    mediaAssetIds: readonly MediaAssetId[],
    storefrontApplicationId?: string,
  ) {
    if (mediaAssetIds.length === 0) {
      return new Map<string, string>();
    }
    const rows = yield* transaction
      .select({
        mediaAssetId: mediaPublicGrants.mediaAssetId,
        publicId: mediaPublicGrants.publicId,
        storefrontApplicationId: mediaPublicGrants.storefrontApplicationId,
      })
      .from(mediaPublicGrants)
      .innerJoin(
        mediaAssets,
        and(
          eq(mediaAssets.tenantId, mediaPublicGrants.tenantId),
          eq(mediaAssets.mediaAssetId, mediaPublicGrants.mediaAssetId),
        ),
      )
      .where(
        and(
          eq(mediaPublicGrants.tenantId, tenantId),
          inArray(mediaPublicGrants.mediaAssetId, [...mediaAssetIds]),
          isNull(mediaPublicGrants.revokedAt),
          storefrontApplicationId === undefined
            ? isNull(mediaPublicGrants.storefrontApplicationId)
            : or(isNull(mediaPublicGrants.storefrontApplicationId), forApplication(storefrontApplicationId)),
          eq(mediaAssets.processingStatus, 'ready'),
          isNull(mediaAssets.contentDisposalRequestedAt),
        ),
      )
      .pipe(Effect.mapError(persistenceUnavailable));
    // The application's own grant is taken last, so it is the one that stands.
    const ownLast = [
      ...rows.filter((row) => row.storefrontApplicationId === null),
      ...rows.filter((row) => row.storefrontApplicationId !== null),
    ];
    return new Map<string, string>(ownLast.map((row) => [row.mediaAssetId, row.publicId]));
  });

  /** Grants are never deleted, so the two grant counts only grow; the third follows the assets' readiness. */
  const revision = Effect.fn('MediaPublicUseStore.revision')(function* revision() {
    const [row] = yield* transaction
      .select({
        granted: sql<string>`count(*)::text`,
        revoked: sql<string>`count(${mediaPublicGrants.revokedAt})::text`,
        served: sql<string>`(count(*) filter (where ${mediaPublicGrants.revokedAt} is null and ${mediaAssets.processingStatus} = 'ready' and ${mediaAssets.contentDisposalRequestedAt} is null))::text`,
      })
      .from(mediaPublicGrants)
      .innerJoin(
        mediaAssets,
        and(
          eq(mediaAssets.tenantId, mediaPublicGrants.tenantId),
          eq(mediaAssets.mediaAssetId, mediaPublicGrants.mediaAssetId),
        ),
      )
      .where(eq(mediaPublicGrants.tenantId, tenantId))
      .pipe(Effect.mapError(persistenceUnavailable));
    return `${row?.granted ?? '0'}.${row?.revoked ?? '0'}.${row?.served ?? '0'}`;
  });

  return { current, grant, publicIds, revision, revoke };
};
