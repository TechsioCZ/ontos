/**
 * The purchase-purpose Commerce Purchasing Context before a Cart exists (E29 #1930, #1959, #1935).
 *
 * A display context (ADR-0036) states what a visitor may be shown. It is not this: this context is issued by Customer
 * Context for exactly one purpose, `PURCHASE`, one operation (`READ` or `PREPARE`) and one exact purchase candidate,
 * identified by the digest of the Cart pre-write candidate's canonical material. It is issued after Customer Context
 * has verified, from its own facts, the Guest continuity, or the Principal with the exact Purchasing Subject and the
 * Cart permission, in the exact Tenant, Selling Legal Entity, Channel, Storefront and Commerce Market. It is verified
 * again, from the same facts, at every use; a revoked right, an ended Guest session, another candidate, another
 * operation or another Storefront end it. Holding the reference proves nothing by itself.
 *
 * Replay: a reference is not single-use. It is verified again from the owner facts at every use within its five
 * minutes, and what it authorizes is one idempotent operation for one exact candidate; a consumer's own idempotency
 * (the Cart's operation key) is what makes a repeated use harmless. This owner keeps no consumption record.
 *
 * `scope` is structurally a Commerce Cart `CartScope`, so a Cart passes its own scope without translation. No schema
 * here names a field of Cart, Pricing, Promotion, Tax or Inventory beyond the scope they share.
 */
import { Schema } from 'effect';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The Guest session reference and its evidence reference exactly as Customer Context issues them (#1931). */
export const PurchaseGuestSessionRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^ccc:guest-session:${UUID_TEXT}$`, 'u')),
);
export const PurchaseGuestEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^ccc:guest-evidence:${UUID_TEXT}$`, 'u')),
);
const uuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const PurchasePrincipalIdSchema = uuid.pipe(Schema.brand('PurchasePurposePrincipalId'), Schema.decodeTo(uuid));
export const PurchaseTenantIdSchema = uuid.pipe(Schema.brand('PurchasePurposeTenantId'), Schema.decodeTo(uuid));
export const PurchaseSellingLegalEntityIdSchema = uuid.pipe(
  Schema.brand('PurchasePurposeSellingLegalEntityId'),
  Schema.decodeTo(uuid),
);
export const PurchaseStorefrontIdSchema = uuid.pipe(Schema.brand('PurchasePurposeStorefrontId'), Schema.decodeTo(uuid));
export const PurchaseMarketIdSchema = uuid.pipe(Schema.brand('PurchasePurposeMarketId'), Schema.decodeTo(uuid));
export const PurchaseProfileResourceIdSchema = reference.pipe(
  Schema.brand('PurchasePurposeProfileResourceId'),
  Schema.decodeTo(reference),
);
export const PurchaseCounterpartyResourceIdSchema = reference.pipe(
  Schema.brand('PurchasePurposeCounterpartyResourceId'),
  Schema.decodeTo(reference),
);
export const PurchaseSubjectResourceIdSchema = reference.pipe(
  Schema.brand('PurchasePurposeSubjectResourceId'),
  Schema.decodeTo(reference),
);

export const PURCHASE_PURPOSE_CONTEXT_REFERENCE_PREFIX = 'ccc:purchase:';
export const PURCHASE_PURPOSE_CONTEXT_REVISION = 'purchase-purpose.v1';

export const PurchasePurposeSchema = Schema.Literal('PURCHASE');
export const PurchasePurposeOperationSchema = Schema.Literals(['READ', 'PREPARE']);
export type PurchasePurposeOperation = typeof PurchasePurposeOperationSchema.Type;

/** SHA-256 over the canonical material of the Cart pre-write candidate, lowercase hexadecimal. */
export const PurchaseCandidateDigestSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

export const PurchasePurposeContextRefSchema = Schema.String.check(
  Schema.isPattern(/^ccc:purchase:[A-Za-z0-9._-]{20,1500}$/u),
);

const PurchasePurposeHolderSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('PRINCIPAL'),
    principalId: PurchasePrincipalIdSchema,
    purchasingSubject: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('RETAIL_PROFILE'), profileResourceId: PurchaseProfileResourceIdSchema }),
      Schema.Struct({
        counterpartyResourceId: PurchaseCounterpartyResourceIdSchema,
        kind: Schema.Literal('COUNTERPARTY'),
      }),
    ]),
  }),
  Schema.Struct({
    continuity: Schema.Struct({
      guestEvidenceRef: PurchaseGuestEvidenceRefSchema,
      guestSessionRef: PurchaseGuestSessionRefSchema,
    }),
    kind: Schema.Literal('GUEST'),
  }),
]);
export type PurchasePurposeHolder = typeof PurchasePurposeHolderSchema.Type;

export const PurchasePurposeScopeSchema = Schema.Struct({
  channelId: Schema.Literals(['B2C', 'B2B']),
  holder: PurchasePurposeHolderSchema,
  marketId: PurchaseMarketIdSchema,
  sellingLegalEntityId: PurchaseSellingLegalEntityIdSchema,
  storefrontId: PurchaseStorefrontIdSchema,
  tenantId: PurchaseTenantIdSchema,
});
export type PurchasePurposeScope = typeof PurchasePurposeScopeSchema.Type;

/** What a caller states and asks Customer Context to verify. Every field is a claim, never a proof. */
export const PurchasePurposeContextRequestSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  operation: PurchasePurposeOperationSchema,
  purpose: PurchasePurposeSchema,
  scope: PurchasePurposeScopeSchema,
});
export type PurchasePurposeContextRequest = typeof PurchasePurposeContextRequestSchema.Type;

/**
 * What the verified holder may do with this purchase in Checkout (E33 #2111–#2115), stated by Customer Context from its
 * own facts read at this use, never sealed and never taken from the caller:
 *
 * - `SUBMIT`: the Guest's continuity is verified, or the Principal holds the read, prepare and submit permissions of the
 *   exact Retail profile or Counterparty in this Storefront (`retail.cart.read`, `retail.cart.prepare`,
 *   `retail.purchase.submit`; `counterparty.cart.read`, `counterparty.purchase.prepare`,
 *   `counterparty.purchase.submit`);
 * - `PREPARE`: read and prepare, no submit;
 * - `READ`: read alone.
 *
 * Only a `READ` context states it; the request is unchanged. A revoked permission lowers it at the next verification.
 * An absent value never means `SUBMIT`.
 */
export const PurchaseCheckoutAuthoritySchema = Schema.Literals(['SUBMIT', 'PREPARE', 'READ']);
export type PurchaseCheckoutAuthority = typeof PurchaseCheckoutAuthoritySchema.Type;

export const PurchasePurposeContextEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  checkoutAuthority: Schema.optionalKey(PurchaseCheckoutAuthoritySchema),
  contextRef: PurchasePurposeContextRefSchema,
  contextRevision: Schema.Literal(PURCHASE_PURPOSE_CONTEXT_REVISION),
  currentness: Schema.Struct({
    evaluatedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
    validFrom: Schema.toEncoded(Schema.DateTimeUtcFromString),
    validTo: Schema.toEncoded(Schema.DateTimeUtcFromString),
  }),
  operation: PurchasePurposeOperationSchema,
  purpose: PurchasePurposeSchema,
  scope: PurchasePurposeScopeSchema,
  /** The owner facts the decision rests on; references only. */
  subjectAuthority: Schema.Union([
    Schema.Struct({
      guestSessionRef: PurchaseGuestSessionRefSchema,
      kind: Schema.Literal('GUEST'),
      revision: Schema.Int,
    }),
    Schema.Struct({
      kind: Schema.Literal('PROFILE'),
      permission: reference,
      principalId: PurchasePrincipalIdSchema,
      subjectResourceId: PurchaseSubjectResourceIdSchema,
    }),
  ]),
});
export type PurchasePurposeContextEvidence = typeof PurchasePurposeContextEvidenceSchema.Type;

export const PurchasePurposeMismatchReasonSchema = Schema.Literals([
  'NOT_A_PURCHASE_CONTEXT',
  'SCOPE_MISMATCH',
  'ACTOR_MISMATCH',
  'CANDIDATE_MISMATCH',
  'OPERATION_MISMATCH',
]);
export const PurchasePurposeNotAuthorizedReasonSchema = Schema.Literals([
  'GUEST_CONTINUITY_NOT_CURRENT',
  'PROFILE_NOT_CURRENT',
  'PERMISSION_NOT_HELD',
  'CONTEXT_EXPIRED',
  'MARKET_NOT_ELIGIBLE',
  'MARKET_SELECTION_REQUIRED',
]);

/**
 * Known refusals (`MISMATCH`, `NOT_AUTHORIZED`) stay distinct from an owner that cannot answer (`UNAVAILABLE`,
 * which never carries a refusal and is retryable). A malformed claim never reaches an outcome: the request schema
 * refuses it as invalid, which is not retryable.
 */
export const PurchasePurposeContextOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('PURCHASE_CONTEXT_VERIFIED', { evidence: PurchasePurposeContextEvidenceSchema }),
  Schema.TaggedStruct('PURCHASE_CONTEXT_MISMATCH', { reason: PurchasePurposeMismatchReasonSchema }),
  Schema.TaggedStruct('PURCHASE_CONTEXT_NOT_AUTHORIZED', { reason: PurchasePurposeNotAuthorizedReasonSchema }),
  Schema.TaggedStruct('PURCHASE_CONTEXT_UNAVAILABLE', {
    reason: Schema.Literals(['OWNER_UNAVAILABLE', 'MARKET_UNVERIFIABLE', 'KEY_UNAVAILABLE']),
    retryable: Schema.Literal(true),
  }),
]);
export type PurchasePurposeContextOutcome = typeof PurchasePurposeContextOutcomeSchema.Type;

/** What issuing returns: the sealed reference with the evidence it was issued on, or a refusal. */
export const PurchasePurposeContextIssuedSchema = Schema.Union([
  Schema.TaggedStruct('PURCHASE_CONTEXT_ISSUED', {
    contextRef: PurchasePurposeContextRefSchema,
    evidence: PurchasePurposeContextEvidenceSchema,
  }),
  ...PurchasePurposeContextOutcomeSchema.members.slice(1),
]);
export type PurchasePurposeContextIssued = typeof PurchasePurposeContextIssuedSchema.Type;
