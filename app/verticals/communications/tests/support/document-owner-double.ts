import { Context, Effect, Redacted, Schema } from 'effect';

import { CommunicationResourceRefSchema } from '../../src/domain/catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../../src/domain/catalog/vocabulary.ts';
import { DocumentOwnerUnavailable } from '../../src/domain/documents/document-owner-errors.ts';
import { DocumentLinkOwner, DocumentResolution } from '../../src/domain/documents/document-owner.ts';
import type { DocumentResolutionCase, DocumentResolveQuery } from '../../src/domain/documents/document-owner.ts';

/**
 * TEST-ONLY LABELLED DOUBLE of the document owner port (#1409). It stands in for an owner that does not exist: no document
 * owner publishes the resolution of its document to a Media Asset or the approval of its disclosure, and Core Media's Reads
 * admit no Communications caller. It proves how Communications ASKS and how it reads an answer, never that a real Media Asset
 * is stored, available or authorized, and #1409 AC-05, AC-06, AC-07 and AC-10 are proven only against it. Nothing here is a published document, an Order document or
 * an invoice, and no byte is stored.
 */

const decodeRef = Schema.decodeUnknownSync(CommunicationResourceRefSchema);
export const assetRef = (id: string): CommunicationResourceRef =>
  decodeRef({ moduleId: 'core.media', resourceId: id, resourceType: 'core.media.asset' });
/** A reference of ANOTHER module's resource: never a Core Media Asset, whatever an owner claims. */
export const foreignAssetRef = (id: string): CommunicationResourceRef =>
  decodeRef({ moduleId: 'fixture.documents', resourceId: id, resourceType: 'fixture.documents.document' });
/** A Core Media reference of a resource type that is not an Asset (for example a derived rendition). */
export const wrongTypeAssetRef = (id: string): CommunicationResourceRef =>
  decodeRef({ moduleId: 'core.media', resourceId: id, resourceType: 'core.media.rendition' });
/** The business document of ANOTHER module than the one the fixture policy approved as document owner. */
export const foreignDocumentRef = (id: string): CommunicationResourceRef =>
  decodeRef({ moduleId: 'fixture.other-module', resourceId: id, resourceType: 'fixture.other-module.document' });
export const documentRef = (id: string): CommunicationResourceRef =>
  decodeRef({ moduleId: 'fixture.documents', resourceId: id, resourceType: 'fixture.documents.document' });

/** The text every fictional open link carries, so a stored, logged or shown copy of one can be found. */
export const LINK_CANARY = 'CANARY-DOCUMENT-LINK';
/** The fictional protected link the double prepares for an Asset and one attempt. */
export const openLinkOf = (assetId: string, attemptId: string) =>
  `https://documents.invalid/${LINK_CANARY}/${assetId}/${attemptId}`;

export interface Assignment {
  asset: CommunicationResourceRef;
  /** The revision the owner CLAIMS; only 1 is a Current Media revision. */
  claimedRevision: number;
  disclosure: 'APPROVED' | 'FORBIDDEN';
  /** What the owner prepares to be opened: the link of the Asset by default, `NONE` for an approval without one. */
  link: 'NONE' | 'PREPARED' | { readonly raw: string };
  media: 'AVAILABLE' | 'UNAVAILABLE';
  /** The only recipient the owner disclosed the document to; every recipient when absent. */
  onlyRecipient?: string | undefined;
  /** A faulty owner: it answers for another attempt or recipient than the one it was asked about. */
  preparedFor?: { readonly attemptId?: string; readonly recipientRef?: CommunicationResourceRef } | undefined;
}

const resolutionOf = (assignment: Assignment | undefined, query: DocumentResolveQuery): DocumentResolutionCase => {
  const otherRecipient =
    assignment?.onlyRecipient !== undefined && assignment.onlyRecipient !== query.recipient.recipientRef.resourceId;
  if (assignment === undefined || assignment.disclosure === 'FORBIDDEN' || otherRecipient) {
    return DocumentResolution.DisclosureForbidden();
  }
  if (assignment.media === 'UNAVAILABLE') {
    return DocumentResolution.MediaUnavailable();
  }
  const { attemptId = query.attemptId, recipientRef = query.recipient.recipientRef } = assignment.preparedFor ?? {};
  const approved = { asset: { ref: assignment.asset, revision: assignment.claimedRevision }, attemptId, recipientRef };
  if (assignment.link === 'NONE' || query.form !== 'LINK') {
    return DocumentResolution.Approved(approved);
  }
  const link =
    assignment.link === 'PREPARED' ? openLinkOf(assignment.asset.resourceId, attemptId) : assignment.link.raw;
  return DocumentResolution.Approved({ ...approved, link: Redacted.make(link) });
};

export const documentOwnerDouble = () => {
  const assignments = new Map<string, Assignment>();
  const state = { afterResolve: Effect.void, outage: false };
  const asked: { readonly kind: 'resolve'; readonly subject: string }[] = [];
  const queries: DocumentResolveQuery[] = [];
  const resolve = (query: DocumentResolveQuery) =>
    Effect.suspend((): Effect.Effect<DocumentResolutionCase, DocumentOwnerUnavailable> => {
      asked.push({ kind: 'resolve', subject: `${query.form}:${query.document.resourceId}` });
      queries.push(query);
      const assignment = assignments.get(query.document.resourceId);
      if (state.outage) {
        return Effect.fail(new DocumentOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }));
      }
      // a concurrent evaluation may act between the owner's answer and the caller's next step (the first-write race of a pin)
      return state.afterResolve.pipe(Effect.as(resolutionOf(assignment, query)));
    });
  return {
    asked,
    /** The owner assigns the business document to an Asset (new bytes are a NEW Asset and an explicit assignment). */
    assign: (
      documentId: string,
      asset: CommunicationResourceRef,
      overrides: Partial<Omit<Assignment, 'asset'>> = {},
    ) => {
      assignments.set(documentId, {
        asset,
        claimedRevision: 1,
        disclosure: 'APPROVED',
        link: 'PREPARED',
        media: 'AVAILABLE',
        ...overrides,
      });
    },
    context: Context.make(DocumentLinkOwner, { resolve }),
    /** Every question as it was asked, with the identities and the recipient it named. */
    queries,
    /** Runs `action` right after the owner answered a resolve and before the caller goes on, once; the next answers are plain. */
    afterNextResolve: (action: Effect.Effect<void>) => {
      state.afterResolve = action.pipe(
        Effect.andThen(
          Effect.sync(() => {
            state.afterResolve = Effect.void;
          }),
        ),
      );
    },
    setOutage: (outage: boolean) => {
      state.outage = outage;
    },
  };
};
