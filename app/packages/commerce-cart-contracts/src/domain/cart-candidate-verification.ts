/**
 * How a customer Cart write proves its owner evidence (E29 AD-1, ADR-0041, #1946, #1972).
 *
 * The edge cannot make the Cart act as a signed-in customer towards the owners, so the Cart verifies the owner evidence
 * of one exact candidate once, as the storefront workload of the request, in the Read `verify-purchase-candidate`. It
 * answers with a short-lived receipt only the Cart can open: the customer's own write Action recomputes the digest of
 * its candidate from its own payload, opens the receipt and decides on the sealed answers, never on a verdict the
 * edge states. A receipt proves nothing by itself outside the candidate, scope and moment it was sealed for.
 */
import { CheckoutChoicesSchema } from './checkout.ts';
import { AssortmentPurchaseEvidenceRefSchema } from '@app/assortment-contracts/purchase-evidence-wire';
import { AvailabilityCartEvidenceRefSchema } from '@app/availability-contracts/current-availability-values';
import {
  CurrencyEvidenceRefSchema,
  PaymentTermsEvidenceRefSchema,
  QuantityEvidenceRefSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { PurchasePurposePricingVerificationRequestSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PurchasePurposeTaxVerificationRequestSchema } from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { Duration, Effect, Schema } from 'effect';
import {
  CartCandidateReceiptSchema,
  CartChangeCandidateMaterialSchema,
  CartOwnerKeySchema,
  encodeCartChangeCandidateMaterial,
} from './cart-evaluation.ts';
import type { CartChangeCandidateMaterial } from './cart-evaluation.ts';
import { CartTransferChoiceSchema, encodeCartTransferCandidateMaterial } from './cart-transfer.ts';
import type { CartTransferCandidateMaterial } from './cart-transfer.ts';
import { CartPreWriteBaseSchema, CartScopeSchema } from './cart-scope.ts';
import {
  RepeatHistoricalLineSchema,
  RepeatPurchaseIntentSchema,
  RepeatResolvedLineSchema,
  encodeCartRepeatCandidateMaterial,
} from './cart-repeat.ts';
import type { CartRepeatCandidateMaterial, RepeatHistoricalLine, RepeatRecordRef } from './cart-repeat.ts';

/** The longest a receipt lives: the owner checks it states are at most this old when the write decides on them. */
export const CART_CANDIDATE_RECEIPT_LIFETIME_SECONDS = 30;

export { CART_CANDIDATE_RECEIPT_PREFIX, CartCandidateReceiptSchema } from './cart-evaluation.ts';
export type { CartCandidateReceipt } from './cart-evaluation.ts';

const hex = (bytes: Uint8Array): string => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

/**
 * SHA-256 (lowercase hexadecimal) over the canonical JSON text of the candidate material: the `candidateDigest` every
 * owner binds its evidence to. The edge and the Cart compute it the same way, from the same material.
 */
export const candidateDigestOf = (material: CartChangeCandidateMaterial) =>
  encodeCartChangeCandidateMaterial(material).pipe(
    Effect.flatMap((text) => sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), Duration.seconds(2))),
    Effect.map(hex),
  );

/**
 * SHA-256 (lowercase hexadecimal) over the canonical JSON text of one side of a transfer: the `candidateDigest` the
 * purchasing context of that side and every owner of the transferred content are bound to.
 */
export const cartTransferCandidateDigestOf = (material: CartTransferCandidateMaterial) =>
  encodeCartTransferCandidateMaterial(material).pipe(
    Effect.flatMap((text) => sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), Duration.seconds(2))),
    Effect.map(hex),
  );

/**
 * SHA-256 (lowercase hexadecimal) over the canonical JSON text of a repeat: the `candidateDigest` the purchasing context
 * and every owner of the repeated content are bound to. The material names the source lines by their own digest.
 */
export const cartRepeatCandidateDigestOf = (material: CartRepeatCandidateMaterial) =>
  encodeCartRepeatCandidateMaterial(material).pipe(
    Effect.flatMap((text) => sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), Duration.seconds(2))),
    Effect.map(hex),
  );

const encodeRepeatLines = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(RepeatHistoricalLineSchema)));

/** The digest of the source lines of one repeat, as the edge, the verification and the Action all compute it. */
export const repeatLinesDigestOf = (lines: readonly RepeatHistoricalLine[]) =>
  encodeRepeatLines(lines).pipe(
    Effect.flatMap((text) => sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), Duration.seconds(2))),
    Effect.map(hex),
  );

/**
 * The identity of one deliberate repeat: derived from the idempotency key of the public request, the customer and the
 * source Order, so a retry of a lost reply names the very same repeat and a new deliberate repeat, which carries a new
 * key, names another. It is no secret and no authority: every use proves the customer's own right again.
 */
export const repeatPurchaseIntentIdOf = (input: {
  readonly idempotencyKey: string;
  readonly principalId: string;
  readonly sourceOrderRef: RepeatRecordRef;
  readonly tenantId: string;
}) =>
  sha256Bytes(
    globalThis.crypto,
    new TextEncoder().encode(
      [
        'repeat-intent:v1',
        input.tenantId,
        input.principalId,
        input.sourceOrderRef.moduleId,
        input.sourceOrderRef.resourceType,
        input.sourceOrderRef.resourceId,
        input.idempotencyKey,
      ].join('\u0000'),
    ),
    Duration.seconds(2),
  ).pipe(
    Effect.map((digest) => {
      const bytes = digest.slice(0, 16);
      bytes[6] = ((bytes[6] ?? 0) % 16) + 64;
      bytes[8] = ((bytes[8] ?? 0) % 64) + 128;
      const text = hex(bytes);
      return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
    }),
  );

/**
 * The identities a candidate gives its new occurrences, derived from its digest so that the owners, the edge, the
 * verification Read and the write Action all name the same occurrence before the Cart has written anything. The
 * digest covers the scope, the base revision and the change, so an identity belongs to exactly one write.
 */
export const newOccurrenceIdsOf = (candidateDigest: string, count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) =>
      sha256Bytes(
        globalThis.crypto,
        new TextEncoder().encode(`cart-occurrence:v1:${candidateDigest}:${index}`),
        Duration.seconds(2),
      ).pipe(
        Effect.map((digest) => {
          const bytes = digest.slice(0, 16);
          // Version 4 and the RFC 4122 variant, set arithmetically on the high bits of bytes 6 and 8.
          bytes[6] = ((bytes[6] ?? 0) % 16) + 64;
          bytes[8] = ((bytes[8] ?? 0) % 64) + 128;
          const text = hex(bytes);
          return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
        }),
      ),
    { concurrency: 1 },
  );

/** The most owner references of one kind a candidate carries: one per distinct Selection of a Cart. */
const MAX_EVIDENCE_REFERENCES = 100;

/**
 * The owner evidence the edge presents for the candidate. The Cart states every claim itself (the candidate, the context,
 * the operation and the scope), so the edge presents only the references the owners issued, and the Pricing
 * request whose own inputs only the edge holds. Each reference is verified by its own owner; an owner that is absent
 * here, or that publishes no verification, gave no answer, and an answer is never taken from the edge.
 */
export const CartOwnerEvidenceSchema = Schema.Struct({
  /** One Assortment PURCHASE reference per exact Selection of the candidate. */
  assortment: Schema.optionalKey(
    Schema.Array(Schema.Struct({ evidenceRef: AssortmentPurchaseEvidenceRefSchema })).check(
      Schema.isMaxLength(MAX_EVIDENCE_REFERENCES),
    ),
  ),
  /** The Purchase Currency Resolution reference of the candidate; asked only of a candidate that holds a choice. */
  currency: Schema.optionalKey(Schema.Struct({ evidenceRef: CurrencyEvidenceRefSchema })),
  /** The Payment Terms Resolution reference of the candidate; asked only of a candidate that holds a Payment Term. */
  paymentTerms: Schema.optionalKey(Schema.Struct({ evidenceRef: PaymentTermsEvidenceRefSchema })),
  /** One Availability Cart-preparation reference per exact Selection, over the summed demand of its occurrences. */
  availability: Schema.optionalKey(
    Schema.Array(Schema.Struct({ evidenceRef: AvailabilityCartEvidenceRefSchema })).check(
      Schema.isMaxLength(MAX_EVIDENCE_REFERENCES),
    ),
  ),
  pricing: Schema.optionalKey(PurchasePurposePricingVerificationRequestSchema),
  /**
   * The merchandise Tax TAX issued for the priced terms, with the very Pricing request it stands on. TAX is asked to
   * decide the same Tax again; the Cart takes the display mode and Tax from that answer and from nothing the edge states.
   */
  tax: Schema.optionalKey(PurchasePurposeTaxVerificationRequestSchema),
  /** The one Commerce Quantity Resolution reference of the whole candidate. */
  quantity: Schema.optionalKey(Schema.Struct({ evidenceRef: QuantityEvidenceRefSchema })),
});
export type CartOwnerEvidence = typeof CartOwnerEvidenceSchema.Type;

export const VerifyChangeCandidateRequestSchema = Schema.Struct({
  /** Customer choices to recheck. The edge never supplies an owner's verdict. */
  base: CartChangeCandidateMaterialSchema.fields.base,
  change: CartChangeCandidateMaterialSchema.fields.change,
  checkoutChoices: Schema.optionalKey(Schema.Union([CheckoutChoicesSchema, Schema.Literal('SAVED')])),
  contextRef: Schema.String.check(Schema.isPattern(/^ccc:purchase:[A-Za-z0-9._-]{20,1500}$/u)),
  /** Names the change variant of the operation's request; absent is the same, so the edge states none. */
  kind: Schema.optionalKey(Schema.Literal('CHANGE')),
  operation: CartChangeCandidateMaterialSchema.fields.operation,
  ownerEvidence: CartOwnerEvidenceSchema,
  /**
   * The edge states that the Cart's own record of this change's Idempotency-Key says the request was already sent (#1973):
   * the receipt that answers carries no owner evidence and the candidate is not judged against the Cart as it is now. It
   * can only authorize the replay of a recorded reply: every write that runs the Action (not a replay) finds every owner
   * unavailable and a changed Cart conflicting, so a receipt of this kind writes nothing.
   */
  replay: Schema.optionalKey(Schema.Literal(true)),
  scope: CartChangeCandidateMaterialSchema.fields.scope,
});
export type VerifyChangeCandidateRequest = typeof VerifyChangeCandidateRequestSchema.Type;

const CONTEXT_REF_PATTERN = /^ccc:purchase:[A-Za-z0-9._-]{20,1500}$/u;

/** One side of a transfer as the verification states it: the context issued for it and the revision it was judged on. */
const VerifyTransferSideSchema = Schema.Struct({
  base: CartPreWriteBaseSchema,
  contextRef: Schema.String.check(Schema.isPattern(CONTEXT_REF_PATTERN)),
  scope: CartScopeSchema,
});

/**
 * The verification of a Guest-to-Retail transfer (#1934): each side's context, the revision each Cart was judged on and
 * the owner evidence of the content the Retail Cart would hold. The content itself is the Guest Cart's own, which the
 * Cart reads; the owners were asked about occurrences whose identities follow from the digest of the target side.
 */
export const VerifyTransferCandidateRequestSchema = Schema.Struct({
  choice: Schema.optionalKey(CartTransferChoiceSchema),
  kind: Schema.Literal('TRANSFER'),
  ownerEvidence: CartOwnerEvidenceSchema,
  source: VerifyTransferSideSchema,
  target: VerifyTransferSideSchema,
});
export type VerifyTransferCandidateRequest = typeof VerifyTransferCandidateRequestSchema.Type;

/**
 * The Cart's resolution of the source lines of one repeat for today (#1976): each line becomes a native selection with
 * Catalog's own quantity, or is skipped with its reason. The owners are then asked about exactly these selections.
 */
export const ResolveRepeatLinesRequestSchema = Schema.Struct({
  contextRef: Schema.String.check(Schema.isPattern(CONTEXT_REF_PATTERN)),
  intent: RepeatPurchaseIntentSchema,
  kind: Schema.Literal('REPEAT_LINES'),
  scope: CartScopeSchema,
});
export type ResolveRepeatLinesRequest = typeof ResolveRepeatLinesRequestSchema.Type;

/** The verification of one repeat: its context, its source lines, and the owner evidence of the lines that resolved. */
export const VerifyRepeatCandidateRequestSchema = Schema.Struct({
  contextRef: Schema.String.check(Schema.isPattern(CONTEXT_REF_PATTERN)),
  intent: RepeatPurchaseIntentSchema,
  kind: Schema.Literal('REPEAT'),
  ownerEvidence: CartOwnerEvidenceSchema,
  scope: CartScopeSchema,
});
export type VerifyRepeatCandidateRequest = typeof VerifyRepeatCandidateRequestSchema.Type;

/** What the operation accepts: the verification of one change of a Cart, of one transfer between two, or of one repeat. */
export const VerifyPurchaseCandidateRequestSchema = Schema.Union([
  VerifyChangeCandidateRequestSchema,
  VerifyTransferCandidateRequestSchema,
  ResolveRepeatLinesRequestSchema,
  VerifyRepeatCandidateRequestSchema,
]);
export type VerifyPurchaseCandidateRequest = typeof VerifyPurchaseCandidateRequestSchema.Type;

/**
 * `VERIFIED` carries the receipt and nothing of the Cart or of an owner. A refusal names only the owner that stopped
 * the candidate and whether it is a known refusal or an answer that could not be had.
 */
export const VerifyPurchaseCandidateResponseSchema = Schema.Union([
  Schema.Struct({
    candidateReceipt: CartCandidateReceiptSchema,
    expiresAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
    status: Schema.Literal('VERIFIED'),
  }),
  /** The Cart is no longer at the revision the candidate was based on, or does not hold the occurrence it names. */
  Schema.Struct({ status: Schema.Literal('CONFLICT') }),
  /** The answer to `REPEAT_LINES`: one result per source line; it carries no receipt and proves nothing by itself. */
  Schema.Struct({ lines: Schema.Array(RepeatResolvedLineSchema), status: Schema.Literal('RESOLVED') }),
  Schema.Struct({ owner: CartOwnerKeySchema, status: Schema.Literal('REJECTED') }),
  Schema.Struct({ owner: CartOwnerKeySchema, status: Schema.Literal('UNVERIFIABLE') }),
]);
export type VerifyPurchaseCandidateResponse = typeof VerifyPurchaseCandidateResponseSchema.Type;
