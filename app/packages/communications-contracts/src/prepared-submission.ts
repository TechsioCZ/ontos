import { Schema } from 'effect';
import type { Effect, Redacted } from 'effect';

import type {
  CommunicationPurposeKey,
  CommunicationRequestScope,
  CommunicationResourceRef,
  OriginalRecipientBinding,
} from './communication-request.ts';
import { ProviderKeySchema, SafeIdentitySchema } from './message-handoff.ts';
import type { MessageHandoffOutcome, MessageHandoffResult } from './message-handoff.ts';

/**
 * The published outgoing boundary between Communications and the Messaging Adapter (#1617): the PREPARED transport input of
 * one Delivery Attempt and the two steps the adapter offers for it. Communications prepares and releases everything first;
 * the adapter validates and submits. Nothing here asks an owner, chooses content or renders.
 *
 * The prepared input is protected content in memory. It has NO Schema on purpose: it can never be an Action input or
 * result, an outbox or HTTP payload, a stored row, a log, a span attribute or an error. It is no bearer value either:
 * identities alone permit nothing, and the only way to submit is the closure `bind` returned for exactly this message.
 */

/** One pinned document of the message, as a link reference. An attachment cannot be expressed. */
export interface PreparedDocumentLink {
  readonly assetRef: CommunicationResourceRef;
  readonly classification: string;
  readonly documentRef: CommunicationResourceRef;
  readonly form: 'LINK';
  readonly position: number;
  readonly recipientScope: 'ORIGINAL_RECIPIENT';
  readonly revision: 1;
}

/** The exact Template Revision the content was rendered from, kept for correlation and never to render again. */
export interface PreparedTemplate {
  readonly contentDigest: string;
  readonly language: 'cs' | 'en';
  readonly revisionId: string;
  readonly revisionNumber: number;
}

export interface PreparedSubmission {
  readonly attemptId: MessageHandoffResult['attemptId'];
  readonly channel: 'email';
  readonly documents: readonly PreparedDocumentLink[];
  readonly html?: Redacted.Redacted;
  readonly intentId: MessageHandoffResult['intentId'];
  /** Present only for a request whose source operated in a Legal Entity. */
  readonly legalEntityId?: Exclude<CommunicationRequestScope['legalEntityId'], undefined>;
  readonly purpose: CommunicationPurposeKey;
  readonly recipientRef: CommunicationResourceRef;
  readonly recipientRole: OriginalRecipientBinding['role'];
  readonly subject: Redacted.Redacted;
  readonly template: PreparedTemplate;
  readonly tenantId: MessageHandoffResult['tenantId'];
  readonly text: Redacted.Redacted;
  /** The original delivery endpoint, as its owner released it for exactly this attempt. */
  readonly to: Redacted.Redacted;
  readonly typeId: string;
}

/** Which attempt the caller is authorized to call for; it must be exactly the bound one. */
export type CallAuthorization = Pick<PreparedSubmission, 'attemptId' | 'intentId' | 'tenantId'>;

const AccountPartSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,64}$/u));

/**
 * The provider, account and idempotency facts one attempt is bound to before it is called: references, a content digest
 * and the digest key's name. Safe to store; no secret, URL, address or content has a field, and the safe alphabets leave
 * no way to put one in.
 */
export const ProviderBindingSchema = Schema.Struct({
  accountRef: AccountPartSchema,
  configurationRef: SafeIdentitySchema,
  contentDigest: SafeIdentitySchema,
  digestKeyRef: SafeIdentitySchema,
  environment: AccountPartSchema,
  idempotencyKey: SafeIdentitySchema,
  providerKey: ProviderKeySchema,
});
export type ProviderBinding = typeof ProviderBindingSchema.Type;

/** A message bound to a provider: the only handle that can submit exactly its content. */
export interface BoundSubmission {
  readonly binding: ProviderBinding;
  /**
   * The longest the transport's one request may take, as the transport itself bounds it. Communications starts no call with
   * less time left than this, so a call is never cut short into an unknown effect by its own caller (#1605).
   */
  readonly callTimeoutMs: number;
  readonly kind: 'BOUND';
  /** One submission attempt; an authorization for any other identity reaches no provider (`CALL_NOT_AUTHORIZED`). */
  readonly submit: (authorization: CallAuthorization) => Effect.Effect<MessageHandoffResult>;
}

/**
 * The only outcomes a binding can prove, because binding does no I/O: no adapter is configured, the configuration cannot
 * make a request, or the message is invalid. Nothing a provider answers, no unknown effect and no refusal of the call
 * boundary can be claimed here; Communications records any other claim as an unreadable answer.
 */
export type NotSubmittedOutcome =
  | Extract<MessageHandoffOutcome, { readonly kind: 'MESSAGE_INVALID' }>
  | { readonly kind: 'NOT_ATTEMPTED'; readonly reason: 'NO_ADAPTER_CONFIGURED' }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: 'configuration' };
export type NotSubmittedResult = Omit<MessageHandoffResult, 'outcome'> & { readonly outcome: NotSubmittedOutcome };

export type BindResult =
  | BoundSubmission
  /** The adapter proves no request was or will be made for this message, and says why. */
  | { readonly kind: 'NOT_SUBMITTED'; readonly result: NotSubmittedResult };

export interface MessageTransport {
  /** Binds one prepared message without any I/O; it never fails, because every answer is data. */
  readonly bind: (message: PreparedSubmission) => Effect.Effect<BindResult>;
}
