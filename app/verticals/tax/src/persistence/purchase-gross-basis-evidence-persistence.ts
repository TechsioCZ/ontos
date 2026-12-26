import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { and, eq, lte } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';

import type { TaxGrossBasisStatedSchema } from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import { taxPurchaseGrossBasisEvidence } from '../database/schema.ts';

/** What TAX stated, as the JSON it keeps: the instants are ISO strings and the holder is the verified subject. */
export type StoredGrossBasis = typeof TaxGrossBasisStatedSchema.Encoded;

export interface RecordedGrossBasis {
  readonly candidateDigest: string;
  readonly evidenceRef: string;
  readonly holderHash: string;
  readonly issuedAt: DateTime.Utc;
  readonly stated: StoredGrossBasis;
  readonly validUntil: DateTime.Utc;
}

export interface FoundGrossBasis {
  readonly candidateDigest: string;
  readonly holderHash: string;
  /** The stored JSON, to be decoded by the caller with the contract schema: nothing here vouches for its shape. */
  readonly payload: unknown;
  readonly validUntil: DateTime.Utc;
}

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The GROSS basis evidence cannot be recorded or read safely',
    }),
    'cause',
    { value: cause },
  );

/**
 * TAX's own record of the GROSS bases it stated, bound to the operation's verified scope: Tenant and company are the
 * scope's and never a request's. A scope without a company has no record at all.
 */
export const taxGrossBasisEvidenceFor = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const { legalEntityId, tenantId } = scope;
  return {
    find: Effect.fn('GrossBasisEvidence.find')(function* find(evidenceRef: string) {
      if (legalEntityId === undefined) {
        return Option.none<FoundGrossBasis>();
      }
      const rows = yield* transaction
        .select({
          candidateDigest: taxPurchaseGrossBasisEvidence.candidateDigest,
          holderHash: taxPurchaseGrossBasisEvidence.holderHash,
          payload: taxPurchaseGrossBasisEvidence.payload,
          validUntil: taxPurchaseGrossBasisEvidence.validUntil,
        })
        .from(taxPurchaseGrossBasisEvidence)
        .where(
          and(
            eq(taxPurchaseGrossBasisEvidence.tenantId, tenantId),
            eq(taxPurchaseGrossBasisEvidence.legalEntityId, legalEntityId),
            eq(taxPurchaseGrossBasisEvidence.evidenceRef, evidenceRef),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      const [row] = rows;
      return row === undefined
        ? Option.none<FoundGrossBasis>()
        : Option.some<FoundGrossBasis>({
            candidateDigest: row.candidateDigest,
            holderHash: row.holderHash,
            payload: row.payload,
            validUntil: DateTime.toUtc(DateTime.fromDateUnsafe(row.validUntil)),
          });
    }),
    record: Effect.fn('GrossBasisEvidence.record')(function* record(recorded: RecordedGrossBasis) {
      const company = legalEntityId ?? (yield* unavailable());
      // Retention: what has expired is useless, so the next issue of the same Tenant and company removes it.
      yield* transaction
        .delete(taxPurchaseGrossBasisEvidence)
        .where(
          and(
            eq(taxPurchaseGrossBasisEvidence.tenantId, tenantId),
            eq(taxPurchaseGrossBasisEvidence.legalEntityId, company),
            lte(taxPurchaseGrossBasisEvidence.validUntil, DateTime.toDateUtc(recorded.issuedAt)),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      yield* transaction
        .insert(taxPurchaseGrossBasisEvidence)
        .values({
          candidateDigest: recorded.candidateDigest,
          evidenceRef: recorded.evidenceRef,
          holderHash: recorded.holderHash,
          issuedAt: DateTime.toDateUtc(recorded.issuedAt),
          legalEntityId: company,
          payload: recorded.stated,
          tenantId,
          validUntil: DateTime.toDateUtc(recorded.validUntil),
        })
        .onConflictDoNothing()
        .pipe(Effect.mapError(unavailable));
    }),
  };
};
