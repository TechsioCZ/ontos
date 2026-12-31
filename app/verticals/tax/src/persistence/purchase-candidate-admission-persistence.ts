import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable, trustedNow } from '@app/core-runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, eq, gt, lte } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';
import { Hex } from 'effect/encoding';

import { taxPurchaseCandidateAdmissions } from '../database/schema.ts';

/** The longest an admission stays usable: the customer's own first hop is asked again for a later request. */
export const PURCHASE_CANDIDATE_ADMISSION_SECONDS = 300;

/** The context reference is kept only as its digest: the owner never stores the reference itself. */
export const purchaseContextRefHash = (contextRef: string): string => Hex.encode(sha256(utf8ToBytes(contextRef)));

/** Whether a caller was admitted: the first hop of the workload asks it of the verified holder, never of itself. */
export type IsPurchaseCandidateAdmitted = (
  key: PurchaseCandidateAdmissionKey,
) => Effect.Effect<boolean, ReadHandlerUnavailable>;

export interface PurchaseCandidateAdmissionKey {
  readonly candidateDigest: string;
  readonly contextRef: string;
  readonly principalId: string;
}

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The purchase candidate admission cannot be recorded or read safely',
    }),
    'cause',
    { value: cause },
  );

/**
 * The admission table of this owner, bound to the operation's own verified scope: Tenant, company, Storefront and
 * Principal are taken from the scope and never from a request. A scope without a company or a trusted Storefront has
 * no admission at all.
 */
export const taxPurchaseCandidateAdmissionsFor = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const { legalEntityId, principalId, tenantId, trustedStorefrontId } = scope;
  return {
    admit: Effect.fn('PurchaseCandidateAdmission.admit')(function* admit({
      candidateDigest,
      contextRef,
    }: {
      readonly candidateDigest: string;
      readonly contextRef: string;
    }) {
      if (legalEntityId === undefined || trustedStorefrontId === undefined) {
        return yield* unavailable();
      }
      const now = yield* trustedNow.pipe(Effect.mapError(unavailable));
      const expiresAt = DateTime.add(now, { seconds: PURCHASE_CANDIDATE_ADMISSION_SECONDS });
      const row = {
        admittedAt: DateTime.toDateUtc(now),
        candidateDigest,
        contextRefHash: purchaseContextRefHash(contextRef),
        expiresAt: DateTime.toDateUtc(expiresAt),
        legalEntityId,
        principalId,
        storefrontId: trustedStorefrontId,
        tenantId,
      };
      // Retention: an admission is useless after its expiry, so the next admission of the same Tenant and company
      // removes what has expired (the table is Tenant and company scoped by row-level security).
      yield* transaction
        .delete(taxPurchaseCandidateAdmissions)
        .where(
          and(
            eq(taxPurchaseCandidateAdmissions.tenantId, tenantId),
            eq(taxPurchaseCandidateAdmissions.legalEntityId, legalEntityId),
            lte(taxPurchaseCandidateAdmissions.expiresAt, DateTime.toDateUtc(now)),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      yield* transaction
        .insert(taxPurchaseCandidateAdmissions)
        .values(row)
        .onConflictDoUpdate({
          set: { admittedAt: row.admittedAt, expiresAt: row.expiresAt },
          target: [
            taxPurchaseCandidateAdmissions.tenantId,
            taxPurchaseCandidateAdmissions.legalEntityId,
            taxPurchaseCandidateAdmissions.storefrontId,
            taxPurchaseCandidateAdmissions.principalId,
            taxPurchaseCandidateAdmissions.candidateDigest,
            taxPurchaseCandidateAdmissions.contextRefHash,
          ],
        })
        .pipe(Effect.mapError(unavailable));
      return expiresAt;
    }),
    isAdmitted: Effect.fn('PurchaseCandidateAdmission.isAdmitted')(function* isAdmitted(
      key: PurchaseCandidateAdmissionKey,
    ) {
      if (legalEntityId === undefined || trustedStorefrontId === undefined) {
        return false;
      }
      const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
      const rows = yield* transaction
        .select({ principalId: taxPurchaseCandidateAdmissions.principalId })
        .from(taxPurchaseCandidateAdmissions)
        .where(
          and(
            eq(taxPurchaseCandidateAdmissions.tenantId, tenantId),
            eq(taxPurchaseCandidateAdmissions.legalEntityId, legalEntityId),
            eq(taxPurchaseCandidateAdmissions.storefrontId, trustedStorefrontId),
            eq(taxPurchaseCandidateAdmissions.principalId, key.principalId),
            eq(taxPurchaseCandidateAdmissions.candidateDigest, key.candidateDigest),
            eq(taxPurchaseCandidateAdmissions.contextRefHash, purchaseContextRefHash(key.contextRef)),
            gt(taxPurchaseCandidateAdmissions.expiresAt, now),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      return rows.length === 1;
    }),
  };
};
