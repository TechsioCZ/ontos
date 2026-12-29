import type { CommunicationRequest } from '@app/communications-contracts/communication-request';
import { CommunicationResourceRefSchema } from '@app/communications-contracts/communication-request';
import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import type {
  BindResult,
  CallAuthorization,
  PreparedDocumentLink,
  PreparedSubmission,
} from '@app/communications-contracts/prepared-submission';
import { Effect, Option, Redacted, Result, Schema } from 'effect';

import type { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { isStaleSourceReason } from '../domain/catalog/decision.ts';
import type { CommunicationDecisionRequest } from '../domain/catalog/decision-request.ts';
import type { CommunicationResourceRef } from '../domain/catalog/vocabulary.ts';
import type { TransactionalMessageType } from '../domain/catalog/message-type.ts';
import { templateContractOf } from '../domain/catalog/template-contract.ts';
import type { DocumentStopReason } from '../domain/documents/disclosure.ts';
import { CURRENT_MEDIA_REVISION, isCoreMediaAssetRef } from '../domain/documents/document-owner.ts';
import type { DocumentPin } from '../domain/documents/document-pin.ts';
import { containDefect } from '../domain/handoff/defect-containment.ts';
import { MessageHandoff } from '../domain/handoff/message-handoff.ts';
import { ProtectedRelease, ProtectedReleaseAnswer, releaseSnapshot } from '../domain/handoff/protected-release.ts';
import type { ProtectedReleaseCase, ProtectedReleaseRequest } from '../domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../domain/handoff/protected-release-errors.ts';
import {
  RELEASE_INCOMPLETE,
  RELEASE_UNAVAILABLE,
  releaseStopOf,
  releaseUnavailableStopOf,
} from '../domain/handoff/release-checks.ts';
import { ownerSuppliedNames, renderPinnedRevision } from '../domain/language/handoff-render.ts';
import type { RenderRefusal } from '../domain/language/interpolation.ts';
import { fillOwnerSlots } from '../domain/language/owner-slots.ts';
import type { CompletedContent } from '../domain/language/owner-slots.ts';
import type { GenericValue } from '../domain/language/values.ts';
import type { SelectedLanguageDecision } from '../domain/language/vocabulary.ts';
import type { BoundEndpoint, OriginalRecipientBinding } from '../domain/recipient/original-binding.ts';
import type { RecoveryStopReason } from '../domain/recovery/vocabulary.ts';
import type { TemplateRevisionRecord } from '../services/template-revision-port.service.ts';
import { documentStopOf } from './document-disclosure-step.ts';
import type { DocumentVerdict } from './document-disclosure-step.ts';
import { storeUnavailable } from './handoff-errors.ts';

/**
 * The preparation of ONE Delivery Attempt (#1617): what the source owner is asked to release for it, and the prepared
 * transport input built from the pinned revision, the release and the cleared documents. It all happens BEFORE the attempt
 * is recorded, so every way it can end is an ordinary pre-handoff stop and no provider was ever near. The result is protected
 * content in memory: it is handed to the transport and nowhere else.
 */

/** A reference of this owner in the published shape. The rules are the same, so a refusal is a defect of this build. */
const publishedRef = (ref: CommunicationResourceRef) =>
  Schema.decodeEffect(CommunicationResourceRefSchema)(ref).pipe(Effect.orDie);

/** The identities and pins of the attempt being prepared; nothing here is looked up again. */
export interface AttemptContent {
  readonly attemptId: typeof DeliveryAttemptIdSchema.Type;
  readonly binding: OriginalRecipientBinding;
  readonly decisionRequest: CommunicationDecisionRequest;
  readonly intentId: typeof MessageIntentIdSchema.Type;
  readonly language: SelectedLanguageDecision;
  readonly request: CommunicationRequest;
  /** The pinned revision as this evaluation loaded it. */
  readonly revision: TemplateRevisionRecord;
  /** The endpoint mask the decision stored with the intent. */
  readonly storedMask: string | undefined;
  readonly tenantId: string;
  readonly type: TransactionalMessageType;
}

/** What the source owner was asked, and what it answered or failed to answer. */
interface AskedRelease {
  readonly answer: Result.Result<ProtectedReleaseCase, ProtectedReleaseUnavailable>;
  readonly asked: ProtectedReleaseRequest;
}

const releaseRequestOf = (content: AttemptContent, boundEndpoint: BoundEndpoint): ProtectedReleaseRequest => {
  const { attemptId, binding, decisionRequest, intentId, revision, tenantId, type } = content;
  const { legalEntityId } = content.request.scope;
  const contract = templateContractOf(type);
  const request = {
    binding: { attemptId, intentId, templateContentDigest: revision.contentDigest },
    boundEndpoint,
    occurrence: decisionRequest.occurrence,
    // the document link slot is the document owner's: the source owner is never asked for it, and may not fill it
    ownerSlots: contract.placeholders.flatMap(({ kind, name }) =>
      kind === 'owner-rendered' && name !== type.documents?.linkSlot ? [name] : [],
    ),
    // exactly what the pinned revision declares: a value it does not declare would refuse the render
    ownerValueNames: ownerSuppliedNames(contract, revision),
    purpose: decisionRequest.purpose,
    recipientRef: binding.recipientRef,
    recipientScope: binding.scope,
    sourceModule: decisionRequest.source.moduleKey,
    tenantId,
    typeId: type.typeId,
  };
  return legalEntityId === undefined ? request : { ...request, legalEntityId };
};

/** Asks the source owner to release for exactly this attempt; an owner that cannot answer is data, not a failed step. */
export const askRelease = Effect.fn('Communications.askProtectedRelease')(function* ask(
  content: AttemptContent,
  boundEndpoint: BoundEndpoint,
) {
  const asked = releaseRequestOf(content, boundEndpoint);
  const owner = yield* ProtectedRelease;
  // the answer is read inside the containment too, so a value that throws when read is a defect of the owner like any other
  const answer = yield* Effect.suspend(() => owner.release(asked)).pipe(
    Effect.map(releaseSnapshot),
    containDefect('PROTECTED_RELEASE_DEFECT', () => new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
    Effect.result,
  );
  return { answer, asked } satisfies AskedRelease;
});

const preparedLinkOf = ({
  assetRef,
  classification,
  document,
  form,
  position,
  revision,
}: DocumentPin & { form: 'LINK' }) =>
  Effect.all({ assetRef: publishedRef(assetRef), documentRef: publishedRef(document) }, { concurrency: 1 }).pipe(
    Effect.map((refs): PreparedDocumentLink => ({
      ...refs,
      classification,
      form,
      position,
      recipientScope: 'ORIGINAL_RECIPIENT',
      revision,
    })),
  );

/**
 * The cleared documents as the link references the transport input can express, in their order; none when one of them is an
 * attachment, which is never dropped or turned into a link.
 */
export const preparedLinksOf = Effect.fn('Communications.preparedLinks')(function* linksOf(
  pins: readonly DocumentPin[],
) {
  const links = pins.flatMap((pin) => (pin.form === 'LINK' ? [{ ...pin, form: pin.form }] : []));
  return links.length === pins.length
    ? Option.some(
        yield* Effect.forEach(
          links.toSorted((left, right) => left.position - right.position),
          preparedLinkOf,
          { concurrency: 1 },
        ),
      )
    : Option.none<readonly PreparedDocumentLink[]>();
});

const sameReference = (left: CommunicationResourceRef, right: CommunicationResourceRef) =>
  left.moduleId === right.moduleId && left.resourceType === right.resourceType && left.resourceId === right.resourceId;

/** Why one prepared document is not what its pin allows, or nothing. */
const linkMismatchOf = (link: PreparedDocumentLink, pin: DocumentPin | undefined): DocumentStopReason | undefined => {
  // read as plain values: a value forged past the published type is exactly what this check is for
  const { form, recipientScope, revision }: { form: string; recipientScope: string; revision: number } = link;
  if (revision !== CURRENT_MEDIA_REVISION) {
    return 'DOCUMENT_REVISION_NOT_CURRENT';
  }
  if (!isCoreMediaAssetRef(link.assetRef)) {
    return 'DOCUMENT_ASSET_NOT_CORE_MEDIA';
  }
  if (recipientScope !== 'ORIGINAL_RECIPIENT') {
    return 'DOCUMENT_RECIPIENT_SCOPE_MISMATCH';
  }
  if (form !== 'LINK') {
    return 'DOCUMENT_ATTACHMENT_UNSUPPORTED';
  }
  return pin !== undefined &&
    pin.form === form &&
    pin.classification === link.classification &&
    sameReference(pin.document, link.documentRef) &&
    sameReference(pin.assetRef, link.assetRef)
    ? undefined
    : 'DOCUMENT_PIN_NOT_CURRENT';
};

/**
 * Whether the prepared documents are exactly the pinned ones (#1666 addendum AC-D2), checked last before the transport is
 * given the message: revision 1, a Core Media Asset, the original recipient, one document per slot, and for every slot the
 * very document and Asset that was pinned there, no more and no fewer. The link a document owner prepared travels only for
 * the Asset whose pin it was asked about (`pinStillHolds`), so holding the Asset to its pin holds the link to it too.
 */
export const documentMismatchOf = (
  pins: readonly DocumentPin[],
  documents: readonly PreparedDocumentLink[],
): DocumentStopReason | undefined => {
  const positions = new Set(documents.map(({ position }) => position));
  const verdicts = documents.map((link) =>
    linkMismatchOf(
      link,
      pins.find(({ position }) => position === link.position),
    ),
  );
  const first = verdicts.find((reason) => reason !== undefined && reason !== 'DOCUMENT_PIN_NOT_CURRENT');
  if (first !== undefined) {
    return first;
  }
  return positions.size === documents.length &&
    documents.length === pins.length &&
    verdicts.every((reason) => reason === undefined)
    ? undefined
    : 'DOCUMENT_PIN_NOT_CURRENT';
};

export interface SubmissionPreparation {
  /** The endpoint of the latest Current reading. */
  readonly boundEndpoint: BoundEndpoint;
  readonly content: AttemptContent;
  readonly documents: readonly PreparedDocumentLink[];
  /** The pins the documents were prepared from: the stored ones and those stored with this attempt. */
  readonly pins: readonly DocumentPin[];
  readonly release: AskedRelease;
  readonly slotValues: Extract<DocumentVerdict, { readonly kind: 'CLEARED' }>['slotValues'];
}

/** The render refusals that say a value is absent. */
const MISSING_VALUE: ReadonlySet<RenderRefusal['code']> = new Set([
  'optional_omission_not_approved',
  'required_value_missing',
]);

/** The text an owner released for a value, in whatever kind it is: everything but the kind. */
const releasedTexts = ({ kind: _kind, ...texts }: GenericValue): readonly string[] => Object.values(texts);

/**
 * The released values as the renderer gets them, or none while one is not usable yet. A blank value is a missing one, as a
 * blank owner slot is, so the revision's own rule for a missing value decides. A value with surrounding space is never
 * trimmed or sent: the owner can correct both, so neither may end the intent for good (#1631).
 */
const releasedValues = (
  values: Readonly<Record<string, Redacted.Redacted<GenericValue>>>,
): Option.Option<Readonly<Record<string, GenericValue>>> => {
  const present = Object.entries(values).flatMap(([name, value]) => {
    const revealed = Redacted.value(value);
    return releasedTexts(revealed).every((text) => text.trim() !== '') ? [[name, revealed] as const] : [];
  });
  return present.every(([, value]) => releasedTexts(value).every((text) => text.trim() === text))
    ? Option.some(Object.fromEntries(present))
    : Option.none();
};

/**
 * The content of the attempt, or the one reason there is none: the release is checked first, the pinned revision is then
 * rendered with the released values and every owner slot is filled. Pure.
 */
const preparedContentOf = ({
  boundEndpoint,
  content,
  release: { answer, asked },
  slotValues = [],
}: SubmissionPreparation): Result.Result<
  CompletedContent & { readonly to: PreparedSubmission['to'] },
  RecoveryStopReason
> => {
  if (Result.isFailure(answer)) {
    return answer.failure.pipe(releaseUnavailableStopOf, Result.fail);
  }
  if (ProtectedReleaseAnswer.$is('Refused')(answer.success)) {
    const { reason } = answer.success;
    // the reason is stored with the stop, so only a closed one is one: anything else is an owner that did not answer
    return Result.fail(
      isStaleSourceReason(reason) ? { category: 'SOURCE_STALE', cause: reason, proven: true } : RELEASE_UNAVAILABLE,
    );
  }
  const released = answer.success;
  const stop = releaseStopOf(released, {
    asked,
    boundEndpoint,
    originalContact: content.binding.originalContact,
    storedMask: content.storedMask,
  });
  if (stop !== undefined) {
    return Result.fail(stop);
  }
  const values = releasedValues(released.ownerValues);
  if (Option.isNone(values)) {
    return Result.fail(RELEASE_INCOMPLETE);
  }
  const { language, revision, type } = content;
  const rendered = renderPinnedRevision({
    contract: templateContractOf(type),
    language: language.language,
    revision,
    values: values.value,
  });
  if (Result.isFailure(rendered)) {
    const { code } = rendered.failure;
    // the revision rendered with a value for every owner-supplied placeholder before the owner was asked, so a value that is
    // missing now is one the release left out
    return Result.fail(
      MISSING_VALUE.has(code) ? RELEASE_INCOMPLETE : { category: 'TEMPLATE_CONTENT', cause: code, proven: true },
    );
  }
  // a value left out takes its whole paragraph, so the link is looked for in the finished text, not in the pinned one
  const reached = new Set(rendered.success.ownerSlots);
  if (slotValues.some(({ slot }) => !reached.has(slot))) {
    return Result.fail(documentStopOf('DOCUMENT_LINK_SLOT_OMITTED'));
  }
  const completed = fillOwnerSlots(
    rendered.success,
    new Map([...released.ownerSlots, ...slotValues.map(({ slot, value }) => [slot, value] as const)]),
  );
  return Option.isNone(completed)
    ? Result.fail(RELEASE_INCOMPLETE)
    : Result.succeed({
        ...completed.value,
        // the transport gets the address exactly as the release checks read it, without surrounding space
        to: Redacted.make(Redacted.value(released.endpoint.address).trim()),
      });
};

const decodeCallTimeout = Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)));
const decodeBinding = Schema.decodeUnknownEffect(ProviderBindingSchema, { onExcessProperty: 'error' });

/**
 * The adapter's answer to `bind` as this owner keeps it: the binding is decoded against the published shape, with nothing
 * beside it, because it is stored before the call (#1656). A binding that is not that shape is a defect of the adapter.
 */
const boundSnapshot = (bound: BindResult): Effect.Effect<BindResult> => {
  if (bound.kind === 'NOT_SUBMITTED') {
    return Effect.succeed({ kind: bound.kind, result: bound.result });
  }
  // the adapter's own object, whatever it is: a binding or a call timeout outside the contract is a defect of the
  // adapter, never a planning answer such as no time left
  return Effect.all([decodeBinding(bound.binding), decodeCallTimeout(bound.callTimeoutMs)], {
    concurrency: 1,
  }).pipe(
    Effect.orDie,
    Effect.map(([binding, callTimeoutMs]) => ({
      binding,
      callTimeoutMs,
      kind: bound.kind,
      submit: (call: CallAuthorization) => bound.submit(call),
    })),
  );
};

/**
 * The prepared transport input bound by the Messaging Adapter, or the one reason there is no input. Binding does no I/O: the
 * content is fixed in the returned handle, and only the identities of the call authorization are given back with it.
 */
export const bindPreparedSubmission = Effect.fn('Communications.bindPreparedSubmission')(function* bind(
  preparation: SubmissionPreparation,
) {
  const prepared = preparedContentOf(preparation);
  if (Result.isFailure(prepared)) {
    return Result.fail(prepared.failure);
  }
  const mismatch = documentMismatchOf(preparation.pins, preparation.documents);
  if (mismatch !== undefined) {
    return Result.fail(documentStopOf(mismatch));
  }
  const { attemptId, binding, intentId, language, request, revision, tenantId, type } = preparation.content;
  const authorization = {
    attemptId,
    intentId,
    tenantId: ObservationTenantIdSchema.make(tenantId),
  } satisfies CallAuthorization;
  const submission = {
    ...prepared.success,
    ...authorization,
    channel: 'email',
    documents: preparation.documents,
    purpose: request.purpose,
    recipientRef: yield* publishedRef(binding.recipientRef),
    recipientRole: binding.role,
    template: {
      contentDigest: revision.contentDigest,
      language: language.language,
      revisionId: language.pin.revisionId,
      revisionNumber: language.pin.revisionNumber,
    },
    typeId: type.typeId,
  } satisfies PreparedSubmission;
  const { legalEntityId } = request.scope;
  const transport = yield* MessageHandoff;
  // a binding that dies has the whole message in hand: the transaction rolls back and Core delivers the intent again
  const bound = yield* Effect.suspend(() =>
    transport.bind(legalEntityId === undefined ? submission : { ...submission, legalEntityId }),
  ).pipe(
    Effect.flatMap(boundSnapshot),
    containDefect('MESSAGE_BINDING_DEFECT', () => storeUnavailable('The prepared message could not be bound')),
  );
  return Result.succeed({ authorization, bound });
});
