import { Effect, Redacted } from 'effect';

import type { CommunicationResourceRef, MessageTypeId, RecipientRole } from '../domain/catalog/vocabulary.ts';
import { assessDocumentDisclosure, DocumentDisclosure, stopIsProven } from '../domain/documents/disclosure.ts';
import type { DocumentDisclosureQuery, DocumentStopReason } from '../domain/documents/disclosure.ts';
import { pinStillHolds } from '../domain/documents/document-pin.ts';
import type { DocumentPin } from '../domain/documents/document-pin.ts';
import type { DocumentPolicy } from '../domain/documents/document-policy.ts';
import { formOfReference } from '../domain/documents/document-reference.ts';
import type { DocumentReference } from '../domain/documents/document-reference.ts';
import type { RecoveryStopReason } from '../domain/recovery/vocabulary.ts';

/**
 * The document disclosure of the pre-handoff step (#1409). It runs AFTER the recipient and Privacy gates cleared and BEFORE the
 * handoff is submitted, and only for a message whose request names documents; a request that names none never reaches it, so a
 * message type without documents behaves exactly as it always did. The step reads the Current gates again after it, once for
 * the whole message, and then asks it once more as the last question before anything is prepared (#1667).
 *
 * The owner is asked about every document at every evaluation (a retry is the same decision, so it can never bypass one), but a
 * document that was already PINNED, or answered earlier in this evaluation, keeps its Asset: a later answer may confirm
 * that Asset or stop the message, never repoint it. An answer that names another Asset or form is a proven stop (`DOCUMENT_PIN_NOT_CURRENT`): new bytes
 * are a new Asset and a new source request, and an already sent link is never recalled by anything here. One stopped document
 * stops them all.
 */

export interface DocumentStepInput {
  /** The Delivery Attempt being prepared. */
  readonly attemptId: string;
  readonly documents: readonly DocumentReference[];
  readonly intentId: string;
  readonly legalEntityId?: string | undefined;
  /** The body slot of the pinned text the links fill; absent when the type or its text has none. */
  readonly linkSlot?: string | undefined;
  /** The pins stored by an earlier evaluation of this intent, by position. */
  readonly pinned: readonly DocumentPin[];
  readonly policy: DocumentPolicy | undefined;
  readonly recipient: { readonly recipientRef: CommunicationResourceRef; readonly role: RecipientRole };
  readonly tenantId: string;
  readonly typeId: MessageTypeId;
}

export type DocumentVerdict =
  /** Every document may travel: `existing` keep their stored pin and `toPin` are the owner's first answer, to store before the handoff. */
  | {
      readonly existing: readonly DocumentPin[];
      readonly kind: 'CLEARED';
      /** Transient values for owner slots of the body that a document owner fills; never stored. */
      readonly slotValues?: readonly { readonly slot: string; readonly value: Redacted.Redacted }[];
      readonly toPin: readonly DocumentPin[];
    }
  | { readonly kind: 'STOPPED'; readonly reasons: readonly RecoveryStopReason[] };

export const documentStopOf = (reason: DocumentStopReason): RecoveryStopReason => ({
  category: reason,
  cause: reason,
  proven: stopIsProven(reason),
});

type OneDocument =
  | { readonly kind: 'EXISTING'; readonly openLink: Redacted.Redacted | undefined; readonly pin: DocumentPin }
  | { readonly kind: 'NEW'; readonly openLink: Redacted.Redacted | undefined; readonly pin: DocumentPin }
  | { readonly kind: 'STOP'; readonly reason: DocumentStopReason };

const assessOne = Effect.fn('Communications.assessOneDocument')(function* assess(
  input: DocumentStepInput,
  reference: DocumentReference,
  position: number,
) {
  const form = formOfReference(reference);
  const query = {
    attemptId: input.attemptId,
    classification: reference.classification,
    document: reference.document,
    form,
    intentId: input.intentId,
    linkSlot: input.linkSlot,
    policy: input.policy,
    recipient: input.recipient,
    recipientScope: reference.recipientScope,
    tenantId: input.tenantId,
    typeId: input.typeId,
  } satisfies DocumentDisclosureQuery;
  const disclosure = yield* assessDocumentDisclosure(
    input.legalEntityId === undefined ? query : { ...query, legalEntityId: input.legalEntityId },
  );
  if (DocumentDisclosure.$is('Stop')(disclosure)) {
    return { kind: 'STOP', reason: disclosure.reason } satisfies OneDocument;
  }
  const { openLink } = disclosure;
  const stored = input.pinned.find((pin) => pin.position === position);
  if (stored !== undefined) {
    return pinStillHolds(stored, { document: reference.document, form: disclosure.form, link: disclosure.link })
      ? ({ kind: 'EXISTING', openLink, pin: stored } satisfies OneDocument)
      : ({ kind: 'STOP', reason: 'DOCUMENT_PIN_NOT_CURRENT' } satisfies OneDocument);
  }
  return {
    kind: 'NEW',
    openLink,
    pin: {
      assetRef: disclosure.link.assetRef,
      classification: reference.classification,
      document: reference.document,
      form: disclosure.form,
      position,
      revision: disclosure.link.revision,
    },
  } satisfies OneDocument;
});

/** The links of the cleared documents as the one value of the type's link slot, one per line in their canonical order. */
const slotValuesOf = (slot: string | undefined, links: readonly Redacted.Redacted[]) =>
  slot === undefined || links.length === 0
    ? []
    : [{ slot, value: Redacted.make(links.map((link) => Redacted.value(link)).join('\n')) }];

/** Asks the owner about every named document, in their canonical order, and answers with the pins to use or every stop reason. */
export const discloseDocuments = Effect.fn('Communications.discloseDocuments')(function* disclose(
  input: DocumentStepInput,
) {
  const answers = yield* Effect.forEach(
    input.documents,
    (reference, position) => assessOne(input, reference, position),
    {
      concurrency: 1,
    },
  );
  const stops = answers.flatMap((answer) => (answer.kind === 'STOP' ? [documentStopOf(answer.reason)] : []));
  if (stops.length > 0) {
    // proven reasons first, so the stop that is final is the one the history names first
    return {
      kind: 'STOPPED',
      reasons: stops.toSorted((left, right) => Number(right.proven) - Number(left.proven)),
    } satisfies DocumentVerdict;
  }
  return {
    existing: answers.flatMap((answer) => (answer.kind === 'EXISTING' ? [answer.pin] : [])),
    kind: 'CLEARED',
    slotValues: slotValuesOf(
      input.linkSlot,
      answers.flatMap((answer) => (answer.kind !== 'STOP' && answer.openLink !== undefined ? [answer.openLink] : [])),
    ),
    toPin: answers.flatMap((answer) => (answer.kind === 'NEW' ? [answer.pin] : [])),
  } satisfies DocumentVerdict;
});
