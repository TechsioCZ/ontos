import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { AssortmentOwnerFailure } from '../../shared/domain/ports/owner-evidence.ts';
import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import { purchaseEvidenceBindings } from '../database/schema.ts';
import { cannotVerify } from './purchase-decision-source.ts';

const DecisionEvidenceIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('AssortmentDecisionEvidenceId'),
);

/** One issuance of a stored PURCHASE decision to one exact candidate, as the owner keeps it. */
export const PurchaseEvidenceBindingSchema = Schema.Struct({
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  componentEvidenceIds: Schema.Array(DecisionEvidenceIdSchema),
  contextDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  decisionEvidenceId: DecisionEvidenceIdSchema,
  issuedAt: Schema.DateTimeUtcFromDate,
  issuedToKind: Schema.Literals(['PRINCIPAL', 'GUEST']),
  issuedToRef: Schema.String.check(Schema.isMinLength(1)),
  operation: Schema.Literals(['READ', 'PREPARE']),
  outcome: Schema.Literals(['ELIGIBLE', 'INELIGIBLE']),
  /** The exact Selection issued for, as the wire states it (a stored decision of a component cannot name the Set). */
  selection: AssortmentCatalogSelectionSchema,
  subjectKind: Schema.Literals(['GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY']),
  subjectRef: Schema.String.check(Schema.isMinLength(1)),
  validUntil: Schema.DateTimeUtcFromDate,
});
export type PurchaseEvidenceBinding = typeof PurchaseEvidenceBindingSchema.Type;

const decodeBinding = Schema.decodeUnknownEffect(PurchaseEvidenceBindingSchema);

/** The binding of exactly this tenant and legal entity; nothing for another or an unknown identifier. */
export const findPurchaseEvidenceBinding = Effect.fn('PurchaseEvidenceBinding.find')(function* find(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  bindingId: string,
): Effect.fn.Return<Option.Option<PurchaseEvidenceBinding>, AssortmentOwnerFailure> {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* Effect.fail(cannotVerify());
  }
  const [row] = yield* transaction
    .select()
    .from(purchaseEvidenceBindings)
    .where(
      and(
        eq(purchaseEvidenceBindings.purchaseEvidenceBindingId, bindingId),
        eq(purchaseEvidenceBindings.tenantId, scope.tenantId),
        eq(purchaseEvidenceBindings.legalEntityId, legalEntityId),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(cannotVerify));
  if (row === undefined) {
    return Option.none<PurchaseEvidenceBinding>();
  }
  return Option.some(yield* decodeBinding(row).pipe(Effect.mapError(cannotVerify)));
});

/** Appends one binding and answers its identifier, which is the opaque part of the evidence reference. */
export const insertPurchaseEvidenceBinding = Effect.fn('PurchaseEvidenceBinding.insert')(function* insert(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  binding: PurchaseEvidenceBinding,
): Effect.fn.Return<string, AssortmentOwnerFailure> {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* Effect.fail(cannotVerify());
  }
  const [inserted] = yield* transaction
    .insert(purchaseEvidenceBindings)
    .values({
      candidateDigest: binding.candidateDigest,
      componentEvidenceIds: [...binding.componentEvidenceIds],
      contextDigest: binding.contextDigest,
      decisionEvidenceId: binding.decisionEvidenceId,
      issuedAt: DateTime.toDateUtc(binding.issuedAt),
      issuedToKind: binding.issuedToKind,
      issuedToRef: binding.issuedToRef,
      legalEntityId,
      operation: binding.operation,
      outcome: binding.outcome,
      selection: yield* Schema.encodeEffect(Schema.toCodecJson(AssortmentCatalogSelectionSchema))(
        binding.selection,
      ).pipe(Effect.mapError(cannotVerify)),
      subjectKind: binding.subjectKind,
      subjectRef: binding.subjectRef,
      tenantId: scope.tenantId,
      validUntil: DateTime.toDateUtc(binding.validUntil),
    })
    .returning({ id: purchaseEvidenceBindings.purchaseEvidenceBindingId })
    .pipe(Effect.mapError(cannotVerify));
  return inserted === undefined ? yield* Effect.fail(cannotVerify()) : inserted.id;
});
