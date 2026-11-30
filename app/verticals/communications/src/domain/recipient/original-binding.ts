import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { Redacted, Schema } from 'effect';

import {
  CommunicationResourceRefSchema,
  CommunicationTenantIdSchema,
  RecipientRoleSchema,
  resourceRefKey,
  RevisionSchema,
} from '../catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../catalog/vocabulary.ts';

/**
 * Original Recipient binding (#1395, PO 1B): the Message Recipient and the contact that were valid at the source
 * event, exactly as the source owner evidenced them. These schemas mirror the public Communication Request
 * contract (`@app/communications-contracts`) field for field, so the intake Action decodes the contract payload
 * straight onto them. A Message Recipient is neither a Privacy Recipient, a Party, a Principal, a Customer Profile
 * nor an e-mail address; nothing here is an address, and no Current contact can ever stand in for a missing one.
 */

/** How the owner evidences the original contact; each kind names a reference or revision, never an address. */
export const OriginalContactEvidenceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('HISTORICAL_SNAPSHOT'), snapshotRef: CommunicationResourceRefSchema }),
  Schema.Struct({ contactRevision: RevisionSchema, kind: Schema.Literal('VERSIONED_SNAPSHOT') }),
  Schema.Struct({ kind: Schema.Literal('AUTHORITATIVE_REFERENCE') }),
]);
export type OriginalContactEvidence = typeof OriginalContactEvidenceSchema.Type;

export const OriginalContactBindingSchema = Schema.Struct({
  contactRef: CommunicationResourceRefSchema,
  evidence: OriginalContactEvidenceSchema,
});
export type OriginalContactBinding = typeof OriginalContactBindingSchema.Type;

/**
 * Trusted scope a request operated in, or a binding was evidenced in. Tenant is required; the other dimensions are
 * present only when the source fact has them. Two scopes are the same only when every dimension is.
 */
export const RecipientScopeSchema = Schema.Struct({
  counterpartyRef: Schema.optionalKey(CommunicationResourceRefSchema),
  legalEntityId: Schema.optionalKey(LegalEntityRefSchema.fields.resourceId),
  profileRef: Schema.optionalKey(CommunicationResourceRefSchema),
  storefrontRef: Schema.optionalKey(CommunicationResourceRefSchema),
  tenantId: CommunicationTenantIdSchema,
});
export type RecipientScope = typeof RecipientScopeSchema.Type;

/** One recipient as the source event fixed it. `originalContact` is absent when the source cannot evidence it. */
export const OriginalRecipientBindingSchema = Schema.Struct({
  originalContact: Schema.optionalKey(OriginalContactBindingSchema),
  recipientRef: CommunicationResourceRefSchema,
  role: RecipientRoleSchema,
  scope: RecipientScopeSchema,
  validAt: Schema.DateTimeUtcFromString,
});
export type OriginalRecipientBinding = typeof OriginalRecipientBindingSchema.Type;

const optionalRefKey = (ref: CommunicationResourceRef | undefined) => (ref === undefined ? '' : resourceRefKey(ref));

/** Stable text identity of a scope: equal exactly when every dimension is, whatever the key order or absence. */
export const scopeKey = (scope: RecipientScope) =>
  [
    scope.tenantId,
    scope.legalEntityId ?? '',
    optionalRefKey(scope.profileRef),
    optionalRefKey(scope.counterpartyRef),
    optionalRefKey(scope.storefrontRef),
  ].join('|');

export const sameScope = (a: RecipientScope, b: RecipientScope) => scopeKey(a) === scopeKey(b);

const evidenceDetail = (evidence: OriginalContactEvidence) => {
  if (evidence.kind === 'HISTORICAL_SNAPSHOT') {
    return resourceRefKey(evidence.snapshotRef);
  }
  return evidence.kind === 'VERSIONED_SNAPSHOT' ? String(evidence.contactRevision) : '';
};

/** Stable text identity of an original contact binding; it carries the reference and evidence, never an address. */
export const contactBindingKey = (contact: OriginalContactBinding | undefined) =>
  contact === undefined
    ? ''
    : `${resourceRefKey(contact.contactRef)}#${contact.evidence.kind}#${evidenceDetail(contact.evidence)}`;

/** Channel of an endpoint, for example `email`. A message never changes channel from the original one. */
export const EndpointChannelSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(40),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u),
);

/**
 * Which endpoint an owner answered for: `contactRef`, `contactRevision` and `snapshotRef` echo which contact and which
 * revision or snapshot it resolved, so an answer for another contact, revision or snapshot is caught.
 */
export interface EndpointIdentity {
  readonly channel: typeof EndpointChannelSchema.Type;
  readonly contactRef: CommunicationResourceRef;
  readonly contactRevision?: typeof RevisionSchema.Type;
  readonly snapshotRef?: CommunicationResourceRef;
}

/**
 * The original endpoint as the Current gates BIND it: which one it is and the mask that may be stored. It holds no address:
 * the address exists only once the owner releases it for one attempt (`ReleasedEndpoint`).
 */
export interface BoundEndpoint extends EndpointIdentity {
  readonly mask: string;
}

/**
 * The original endpoint as its owner RELEASES it for one attempt (`ProtectedRelease`). The address is `Redacted`: it prints
 * as `<redacted>`, is never part of evidence, history or a log, and only the transport unwraps it. There is deliberately no
 * Schema of it, so nothing can encode it.
 */
export interface ReleasedEndpoint extends EndpointIdentity {
  readonly address: Redacted.Redacted;
}

/** A word that still reads as a whole e-mail style address: it hides nothing, whatever mask characters follow it. */
const looksLikeWholeAddress = (value: string) => {
  const parts = /^[^\s@*\u2022]+@(?<domain>[^\s@*\u2022]+)[*\u2022]*$/u.exec(value);
  const domain = parts?.groups?.['domain'];
  return domain !== undefined && domain.slice(1, -1).includes('.');
};

/** What separates the words of a mask: space, brackets, quotes and list punctuation. */
const maskWordBoundary = /[\s()[\]{}<>"'`,;|]+/u;

/**
 * A mask is storable only if it hides the endpoint: no word of it may read as a whole address and, where the released
 * address is at hand, it must not equal or contain it. The address is read only to compare and is never returned, stored
 * or logged.
 */
export const endpointMaskIsSafe = (mask: string, address?: Redacted.Redacted) => {
  const shown = mask.trim().toLowerCase();
  const secret = address === undefined ? '' : Redacted.value(address).trim().toLowerCase();
  return !shown.split(maskWordBoundary).some(looksLikeWholeAddress) && (secret.length === 0 || !shown.includes(secret));
};
