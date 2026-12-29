import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, gt } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import { purchaseAdmissions } from '../database/schema.ts';

/** What identifies one admission: the customer, the Storefront, the exact candidate and the context reference's hash. */
export interface PurchaseAdmissionKey {
  readonly candidateDigest: string;
  readonly contextRefHash: string;
  readonly principalId: string;
  readonly storefrontId: string;
}

/** Records the admission, or moves the expiry of the one already there. Tenant and company come from the scope. */
export const upsertPurchaseAdmission = Effect.fn('AvailabilityPurchaseAdmission.upsert')(function* upsert(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope & { readonly legalEntityId: string },
  key: PurchaseAdmissionKey,
  expiresAt: DateTime.Utc,
) {
  const expires = DateTime.toDateUtc(expiresAt);
  yield* transaction
    .insert(purchaseAdmissions)
    .values({ ...key, expiresAt: expires, legalEntityId: scope.legalEntityId, tenantId: scope.tenantId })
    .onConflictDoUpdate({
      set: { expiresAt: expires },
      target: [
        purchaseAdmissions.tenantId,
        purchaseAdmissions.legalEntityId,
        purchaseAdmissions.storefrontId,
        purchaseAdmissions.principalId,
        purchaseAdmissions.candidateDigest,
        purchaseAdmissions.contextRefHash,
      ],
    });
});

/** Whether exactly this customer admitted exactly this candidate and context for this company and Storefront, still. */
export const hasLivePurchaseAdmission = Effect.fn('AvailabilityPurchaseAdmission.find')(function* find(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope & { readonly legalEntityId: string },
  key: PurchaseAdmissionKey,
  now: DateTime.Utc,
) {
  const rows = yield* transaction
    .select({ principalId: purchaseAdmissions.principalId })
    .from(purchaseAdmissions)
    .where(
      and(
        eq(purchaseAdmissions.tenantId, scope.tenantId),
        eq(purchaseAdmissions.legalEntityId, scope.legalEntityId),
        eq(purchaseAdmissions.storefrontId, key.storefrontId),
        eq(purchaseAdmissions.principalId, key.principalId),
        eq(purchaseAdmissions.candidateDigest, key.candidateDigest),
        eq(purchaseAdmissions.contextRefHash, key.contextRefHash),
        gt(purchaseAdmissions.expiresAt, DateTime.toDateUtc(now)),
      ),
    )
    .limit(1);
  return rows.length === 1;
});
