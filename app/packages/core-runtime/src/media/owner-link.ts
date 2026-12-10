import { and, eq, isNull } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import { mediaLinks } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { CATALOG_DOCUMENT_OWNER_MODULE_ID } from './linked-owner.ts';
import { mediaUnavailable } from './errors.ts';
import type { MediaUnavailable } from './errors.ts';
import type { MediaAssetId } from './identity.ts';

/*
 * The per-asset condition of a document owner's download (#1791). A document owner is admitted by its registered
 * workload binding AND by an active link of the exact asset to the exact document it names; neither is enough alone,
 * and neither reaches another asset of the Tenant. Documents of one asset share no grant. The link is a
 * `core.media_links` row that only `core.media.change-document-link` writes and ends, run by a person: the owner
 * workload can neither create nor widen it. A link is not a grant (ADR-0031): without the workload binding it admits
 * nobody.
 */

const DOCUMENT_OWNER_LINK_KIND = 'document_owner_download';

export interface DocumentLinkTarget {
  readonly resourceId: string;
  readonly resourceType: string;
}

const persistenceUnavailable = (cause: unknown): MediaUnavailable =>
  mediaUnavailable('Media document links are temporarily unavailable', cause);

export const mediaDocumentLinksFromTransaction = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;
  const activeLinksTo = (mediaAssetId: MediaAssetId, document: DocumentLinkTarget) =>
    and(
      eq(mediaLinks.tenantId, tenantId),
      eq(mediaLinks.mediaAssetId, mediaAssetId),
      eq(mediaLinks.targetModuleKey, CATALOG_DOCUMENT_OWNER_MODULE_ID),
      eq(mediaLinks.linkKind, DOCUMENT_OWNER_LINK_KIND),
      eq(mediaLinks.targetResourceType, document.resourceType),
      eq(mediaLinks.targetResourceId, document.resourceId),
      isNull(mediaLinks.deletedAt),
    );

  /** Whether the asset is linked to exactly this document: a link of another document of the same asset never counts. */
  const isLinked = Effect.fn('MediaDocumentLinks.isLinked')(function* isLinked(
    mediaAssetId: MediaAssetId,
    document: DocumentLinkTarget,
  ) {
    const rows = yield* transaction
      .select({ mediaLinkId: mediaLinks.mediaLinkId })
      .from(mediaLinks)
      .where(activeLinksTo(mediaAssetId, document))
      .limit(1)
      .pipe(Effect.mapError(persistenceUnavailable));
    return rows.length > 0;
  });

  /** One active link per asset and document: linking an already linked pair changes nothing. */
  const link = Effect.fn('MediaDocumentLinks.link')(function* link(input: {
    readonly actionInvocationId: string;
    readonly document: DocumentLinkTarget;
    readonly linkedByPrincipalId: string;
    readonly mediaAssetId: MediaAssetId;
  }) {
    const existing = yield* transaction
      .select({ mediaLinkId: mediaLinks.mediaLinkId })
      .from(mediaLinks)
      .where(activeLinksTo(input.mediaAssetId, input.document))
      .limit(1)
      .pipe(Effect.mapError(persistenceUnavailable));
    if (existing.length > 0) {
      return;
    }
    yield* transaction
      .insert(mediaLinks)
      .values({
        actionInvocationId: input.actionInvocationId,
        linkedByPrincipalId: input.linkedByPrincipalId,
        linkKind: DOCUMENT_OWNER_LINK_KIND,
        linkSource: 'user',
        mediaAssetId: input.mediaAssetId,
        targetModuleKey: CATALOG_DOCUMENT_OWNER_MODULE_ID,
        targetResourceId: input.document.resourceId,
        targetResourceType: input.document.resourceType,
        tenantId,
      })
      .pipe(Effect.mapError(persistenceUnavailable));
  });

  /** Ends the link of this one document; links of the asset to other documents stay. History is kept. */
  const end = Effect.fn('MediaDocumentLinks.end')(function* end(
    mediaAssetId: MediaAssetId,
    document: DocumentLinkTarget,
  ) {
    const endedAt = yield* DateTime.nowAsDate;
    yield* transaction
      .update(mediaLinks)
      .set({ deletedAt: endedAt })
      .where(activeLinksTo(mediaAssetId, document))
      .pipe(Effect.mapError(persistenceUnavailable));
  });

  return { end, isLinked, link };
};
