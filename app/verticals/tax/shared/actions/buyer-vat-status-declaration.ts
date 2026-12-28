import { Schema } from 'effect';

import { RevisionSchema } from '@app/tax-contracts/domain/tax-kernel/tax-domain-primitives';

import { BuyerVatStatusDeclarationRefSchema } from '../resources/buyer-vat-status-declaration.ts';

const InstantSchema = Schema.DateTimeUtcFromString;

/**
 * The buyer's own VAT status as TAX holds it (#2284, #907, product-owner decision D-D): a TAX-owned declaration about one
 * Counterparty, never derived from a DIČ, an IČO, the B2B channel or anything a caller says at preview time.
 */
export const BuyerVatStatusSchema = Schema.Literals(['VAT_PAYER', 'NON_PAYER']);
export type BuyerVatStatus = typeof BuyerVatStatusSchema.Type;

/**
 * The single source that may state the buyer's VAT status for a Selling Legal Entity at an instant (#2395, PO Q1 B and
 * Q6 A): manual administration in OntOS, or the authorized ERP through Symmy. Tenant configuration decides which one
 * holds; an outage of the source never switches it.
 */
export const BuyerVatStatusSourceSchema = Schema.Literals(['ONTOS_MANUAL', 'ERP_VIA_SYMMY']);
export type BuyerVatStatusSource = typeof BuyerVatStatusSourceSchema.Type;

/** The Party Registry Counterparty the declaration is about; an opaque owner reference, never parsed. */
export const BuyerCounterpartyRefSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
);

/** The reference of the evidence note the administrator relied on (a document, a register extract, a ticket). */
export const BuyerVatStatusEvidenceNoteRefSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
);

/** `0` means "nothing declared for this Counterparty yet". */
const ExpectedCurrentRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const DeclareBuyerVatStatusFields = {
  counterpartyRef: BuyerCounterpartyRefSchema,
  evidenceNoteRef: BuyerVatStatusEvidenceNoteRefSchema,
  expectedCurrentRevision: ExpectedCurrentRevisionSchema,
} as const;

/**
 * Declares or revises (the latest revision supersedes every earlier one) the VAT status of one Counterparty for the
 * validity `[validFrom, validTo)`; an open `validTo` never expires. `withdraw` ends the declaration: the Counterparty is
 * then undeclared again. `expectedCurrentRevision` is the optimistic-concurrency basis.
 */
export const DeclareBuyerVatStatusPayloadSchema = Schema.Union([
  Schema.TaggedStruct('declare', {
    ...DeclareBuyerVatStatusFields,
    status: BuyerVatStatusSchema,
    validFrom: InstantSchema,
    validTo: Schema.optionalKey(InstantSchema),
  }),
  Schema.TaggedStruct('withdraw', DeclareBuyerVatStatusFields),
]);
export type DeclareBuyerVatStatusPayload = typeof DeclareBuyerVatStatusPayloadSchema.Type;

/**
 * `RECORDED` is the stored (or recovered, idempotent-replay) revision. `DECLARATION_REJECTED` stores nothing:
 * - `VALID_TO_NOT_AFTER_VALID_FROM`: the validity is empty;
 * - `VALID_FROM_IN_THE_FUTURE`: a declaration states a fact that already holds, never one that has not begun;
 * - `NOTHING_TO_WITHDRAW`: the Counterparty has no live declaration;
 * - `SOURCE_NOT_AUTHORITATIVE`: the tenant configuration names another source than manual administration at the
 *   operation time, so a manual declaration or withdrawal cannot take its authority (#2395).
 */
export const DeclareBuyerVatStatusResultSchema = Schema.Union([
  Schema.TaggedStruct('RECORDED', {
    created: Schema.Boolean,
    declarationRef: BuyerVatStatusDeclarationRefSchema,
    revision: RevisionSchema,
  }),
  Schema.TaggedStruct('DECLARATION_REJECTED', {
    reason: Schema.Literals([
      'VALID_TO_NOT_AFTER_VALID_FROM',
      'VALID_FROM_IN_THE_FUTURE',
      'NOTHING_TO_WITHDRAW',
      'SOURCE_NOT_AUTHORITATIVE',
    ]),
  }),
]);
export type DeclareBuyerVatStatusResult = typeof DeclareBuyerVatStatusResultSchema.Type;
