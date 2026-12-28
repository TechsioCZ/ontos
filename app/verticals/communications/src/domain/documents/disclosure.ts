import { Data, Effect, Match, Option, Redacted, Schema } from 'effect';

import { resourceRefKey } from '../catalog/vocabulary.ts';
import type { CommunicationResourceRef, MessageTypeId, RecipientRole } from '../catalog/vocabulary.ts';
import { containDefect } from '../handoff/defect-containment.ts';
import { DocumentOwnerUnavailable } from './document-owner-errors.ts';
import {
  CURRENT_MEDIA_REVISION,
  DocumentLinkOwner,
  DocumentResolution,
  isCoreMediaAssetRef,
} from './document-owner.ts';
import type { DocumentResolutionCase, DocumentResolveQuery, ExactDocumentLink } from './document-owner.ts';
import { formAllowedByPolicy } from './document-policy.ts';
import type { DisclosureRecipientScope, DocumentForm, DocumentPolicy } from './document-policy.ts';

/**
 * The disclosure decision of ONE document of a message (#1409, #1667). It answers with either the exact pinned reference and
 * the owner's transient link, or one TRUTHFUL stop reason; it never sends, stores or deletes anything, and a retry is the
 * same decision asked again, so a retry can never bypass it (ACC-09).
 *
 * Order matters and is part of the contract: the type's own approval is checked first, so an unapproved form never even asks
 * an owner; then the policy is enforced end to end against what is being disclosed (the document owner, the owner's
 * classification and the recipient scope must each equal what the type approved), so a document the type never approved is a
 * proven stop that asks no owner, as is a link the message has no body slot for; only then the owner's approval of the exact
 * Asset discloses. A fact that is PROVEN against the disclosure stops it for good; a fact that could not be established holds
 * it, with its reason, for a new evaluation: nothing is ever delivered on a guess.
 *
 * The Current recipient, source and Privacy questions are NOT asked here: every document of a message shares the one
 * pre-reading and the one final reading of its evaluation, and their refusals keep their own reasons (D22-R5).
 */

export const DocumentStopReasonSchema = Schema.Literals([
  'ATTACHMENT_NOT_APPROVED_FOR_TYPE',
  'DOCUMENT_ASSET_NOT_CORE_MEDIA',
  // the prepared transport input carries link references only, so an attachment is never handed off, dropped or converted
  'DOCUMENT_ATTACHMENT_UNSUPPORTED',
  'DOCUMENT_CLASSIFICATION_MISMATCH',
  // a link has no body slot to travel in: the policy names none, or the pinned text does not carry it
  'DOCUMENT_FORM_UNSUPPORTED',
  // a released value was left out and took the paragraph of the link slot with it, so this attempt's text has no link
  'DOCUMENT_LINK_SLOT_OMITTED',
  'DOCUMENT_MEDIA_UNAVAILABLE',
  'DOCUMENT_NOT_APPROVED_FOR_TYPE',
  'DOCUMENT_OWNER_FORBIDDEN',
  'DOCUMENT_OWNER_MISMATCH',
  'DOCUMENT_OWNER_UNAVAILABLE',
  'DOCUMENT_PIN_NOT_CURRENT',
  // the owner approved the document for another recipient than the one asked about
  'DOCUMENT_RECIPIENT_MISMATCH',
  'DOCUMENT_RECIPIENT_SCOPE_MISMATCH',
  'DOCUMENT_REVISION_NOT_CURRENT',
]);
export type DocumentStopReason = typeof DocumentStopReasonSchema.Type;

/**
 * A reason that only could not be established, or that rests on what an owner released this time, holds the document; every
 * other one is proven and final for this decision.
 */
const UNPROVEN = new Set<DocumentStopReason>([
  'DOCUMENT_LINK_SLOT_OMITTED',
  'DOCUMENT_MEDIA_UNAVAILABLE',
  'DOCUMENT_OWNER_UNAVAILABLE',
]);
export const stopIsProven = (reason: DocumentStopReason) => !UNPROVEN.has(reason);

export type DocumentDisclosureCase = Data.TaggedEnum<{
  /**
   * The document may be disclosed in this form, as exactly this pinned reference. `openLink` is the owner's transient link of
   * a LINK disclosure; it is never stored.
   */
  Disclose: { readonly form: DocumentForm; readonly link: ExactDocumentLink; readonly openLink?: Redacted.Redacted };
  /** Nothing is disclosed. `proven` is false when only an unavailable fact stopped it. */
  Stop: { readonly proven: boolean; readonly reason: DocumentStopReason };
}>;
export const DocumentDisclosure = Data.taggedEnum<DocumentDisclosureCase>();

const stopped = (reason: DocumentStopReason) => DocumentDisclosure.Stop({ proven: stopIsProven(reason), reason });

export interface DocumentDisclosureQuery {
  readonly attemptId: string;
  readonly classification: NonNullable<DocumentPolicy>['classification'];
  readonly document: CommunicationResourceRef;
  readonly form: DocumentForm;
  readonly intentId: string;
  readonly legalEntityId?: string;
  /** The body slot of the pinned text a link fills; absent when the type or its text has none. */
  readonly linkSlot?: string | undefined;
  readonly policy: DocumentPolicy | undefined;
  readonly recipient: { readonly recipientRef: CommunicationResourceRef; readonly role: RecipientRole };
  /** What the handoff is disclosing to: only the ORIGINAL recipient is ever approved (ACC-04, ACC-13). */
  readonly recipientScope: DisclosureRecipientScope;
  readonly tenantId: string;
  readonly typeId: MessageTypeId;
}

/**
 * The policy enforced end to end against what is asked: the document must be the approved owner's own resource, carry the
 * classification the type approved, and go to the scope the type approved. Each mismatch is PROVEN, so it stops for good
 * and no owner is asked about a document the type never approved (ACC-13).
 */
const policyMismatch = (policy: DocumentPolicy, query: DocumentDisclosureQuery): Option.Option<DocumentStopReason> => {
  if (query.document.moduleId !== policy.documentOwner) {
    return Option.some('DOCUMENT_OWNER_MISMATCH');
  }
  if (query.classification !== policy.classification) {
    return Option.some('DOCUMENT_CLASSIFICATION_MISMATCH');
  }
  return query.recipientScope === policy.recipientScope
    ? Option.none()
    : Option.some('DOCUMENT_RECIPIENT_SCOPE_MISMATCH');
};

/** The reason an owner that could not answer holds the document: what it could not establish, never a guess. */
const stopReasonOfOwnerFailure = ({ reason }: DocumentOwnerUnavailable): DocumentStopReason =>
  Match.value(reason).pipe(
    Match.when('OWNER_UNAVAILABLE', () => 'DOCUMENT_OWNER_UNAVAILABLE' as const),
    Match.exhaustive,
  );

interface ResolveQueryDraft {
  attemptId: DocumentResolveQuery['attemptId'];
  classification: DocumentResolveQuery['classification'];
  document: DocumentResolveQuery['document'];
  form: DocumentResolveQuery['form'];
  intentId: DocumentResolveQuery['intentId'];
  legalEntityId?: string;
  recipient: DocumentResolveQuery['recipient'];
  tenantId: string;
  typeId: DocumentResolveQuery['typeId'];
}

const resolveQueryOf = (query: DocumentDisclosureQuery): DocumentResolveQuery => {
  const resolve: ResolveQueryDraft = {
    attemptId: query.attemptId,
    classification: query.classification,
    document: query.document,
    form: query.form,
    intentId: query.intentId,
    recipient: query.recipient,
    tenantId: query.tenantId,
    typeId: query.typeId,
  };
  if (query.legalEntityId !== undefined) {
    resolve.legalEntityId = query.legalEntityId;
  }
  return resolve;
};

/** One bare https URL: nothing that could add text, a second link or markup to the body it is put into. */
const isOneHttpsLink = (value: string) =>
  !/[\s\p{Cc}\p{Cf}<>"{}]/u.test(value) && URL.canParse(value) && new URL(value).protocol === 'https:';

/** What the exact Asset V1 an owner approved discloses: the reference, and for a LINK also the link the recipient opens. */
const disclosureOfApproval = (
  query: DocumentDisclosureQuery,
  link: ExactDocumentLink,
  openLink: Redacted.Redacted | undefined,
) => {
  if (query.form !== 'LINK') {
    return DocumentDisclosure.Disclose({ form: query.form, link });
  }
  // an approval without a usable link is not an answer to the question: nothing is invented in its place
  return openLink !== undefined && openLink.pipe(Redacted.value, isOneHttpsLink)
    ? DocumentDisclosure.Disclose({ form: query.form, link, openLink })
    : stopped('DOCUMENT_OWNER_UNAVAILABLE');
};

/** The disclosure an owner's answer allows, or the truthful stop it forces. */
const disclosureOfResolution = (query: DocumentDisclosureQuery, resolution: DocumentResolutionCase) =>
  DocumentResolution.$match(resolution, {
    Approved: ({ asset, attemptId, link: openLink, recipientRef }) => {
      // the echo, as the protected release has it: an answer for another attempt is no answer to this question, and one
      // for another recipient is a proven fact against using it
      if (attemptId !== query.attemptId) {
        return stopped('DOCUMENT_OWNER_UNAVAILABLE');
      }
      if (resourceRefKey(recipientRef) !== resourceRefKey(query.recipient.recipientRef)) {
        return stopped('DOCUMENT_RECIPIENT_MISMATCH');
      }
      // a pinned link names a Core Media Asset and nothing else: no business document, Order or foreign resource
      if (!isCoreMediaAssetRef(asset.ref)) {
        return stopped('DOCUMENT_ASSET_NOT_CORE_MEDIA');
      }
      // only V1 is Current: another claimed revision is never trusted or substituted
      return asset.revision === CURRENT_MEDIA_REVISION
        ? disclosureOfApproval(query, { assetRef: asset.ref, revision: CURRENT_MEDIA_REVISION }, openLink)
        : stopped('DOCUMENT_REVISION_NOT_CURRENT');
    },
    DisclosureForbidden: () => stopped('DOCUMENT_OWNER_FORBIDDEN'),
    MediaUnavailable: () => stopped('DOCUMENT_MEDIA_UNAVAILABLE'),
  });

/** Decides whether ONE document may be disclosed in ONE form. The owner is asked only when the type's own approval allows it. */
export const assessDocumentDisclosure = Effect.fn('Communications.assessDocumentDisclosure')(function* assess(
  query: DocumentDisclosureQuery,
) {
  const { policy } = query;
  if (policy === undefined || formAllowedByPolicy(policy, query.form) === 'NOT_ALLOWED') {
    // an approved link says nothing about an attachment, and neither says anything about another type (ACC-13)
    return stopped(query.form === 'ATTACHMENT' ? 'ATTACHMENT_NOT_APPROVED_FOR_TYPE' : 'DOCUMENT_NOT_APPROVED_FOR_TYPE');
  }
  const mismatch = policyMismatch(policy, query);
  if (Option.isSome(mismatch)) {
    return stopped(mismatch.value);
  }
  if (query.form === 'LINK' && query.linkSlot === undefined) {
    // never silently left out of the message
    return stopped('DOCUMENT_FORM_UNSUPPORTED');
  }
  const owner = yield* DocumentLinkOwner;
  return yield* Effect.suspend(() => owner.resolve(resolveQueryOf(query))).pipe(
    // the answer is read inside the containment too, so a value that throws when read is a defect of the owner like any other
    Effect.map((resolution) => disclosureOfResolution(query, resolution)),
    containDefect('DOCUMENT_OWNER_DEFECT', () => new DocumentOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
    // an owner that could not answer holds the document; it never discloses on a guess
    Effect.catchTag('DocumentOwnerUnavailable', (failure) =>
      Effect.succeed(failure.pipe(stopReasonOfOwnerFailure, stopped)),
    ),
  );
});
