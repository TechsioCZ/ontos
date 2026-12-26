import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { CartEvidenceBindingSchema } from '../../shared/domain/availability-cart-evidence-binding.ts';
import type { CartEvidenceBinding } from '../../shared/domain/availability-cart-evidence-binding.ts';
import { cartEvidenceBindings } from '../database/schema.ts';
import { ownerFailures } from './availability-owner-failures.ts';

const { unavailable } = ownerFailures('AVAILABILITY_POLICY');

const decodeBinding = Schema.decodeUnknownEffect(CartEvidenceBindingSchema);

/** The binding of exactly this Tenant and legal entity; nothing for another or an unknown identifier. */
export const findCartEvidenceBinding = Effect.fn('AvailabilityCartEvidence.find')(function* find(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  bindingId: string,
) {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('A Cart evidence binding belongs to a Selling Legal Entity');
  }
  const [row] = yield* transaction
    .select()
    .from(cartEvidenceBindings)
    .where(
      and(
        eq(cartEvidenceBindings.cartEvidenceBindingId, bindingId),
        eq(cartEvidenceBindings.tenantId, scope.tenantId),
        eq(cartEvidenceBindings.legalEntityId, legalEntityId),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (row === undefined) {
    return Option.none<CartEvidenceBinding>();
  }
  return Option.some(yield* decodeBinding(row).pipe(Effect.mapError(unavailable)));
});

/** Appends one binding and answers its identifier, the opaque part of the evidence reference. */
export const insertCartEvidenceBinding = Effect.fn('AvailabilityCartEvidence.insert')(function* insert(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  binding: CartEvidenceBinding,
) {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('A Cart evidence binding belongs to a Selling Legal Entity');
  }
  const [inserted] = yield* transaction
    .insert(cartEvidenceBindings)
    .values({
      candidateDigest: binding.candidateDigest,
      contextDigest: binding.contextDigest,
      issuedAt: DateTime.toDateUtc(binding.issuedAt),
      legalEntityId,
      operation: binding.operation,
      outcome: binding.outcome,
      request: binding.request,
      subjectKind: binding.subjectKind,
      subjectRef: binding.subjectRef,
      tenantId: scope.tenantId,
      validUntil: DateTime.toDateUtc(binding.validUntil),
    })
    .returning({ id: cartEvidenceBindings.cartEvidenceBindingId })
    .pipe(Effect.mapError(unavailable));
  return inserted === undefined ? yield* unavailable('The Cart evidence binding was not stored') : inserted.id;
});
