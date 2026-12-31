/**
 * The two short-lived records a signed-in customer's Voucher choice needs at Promotion (E29, #1957, ADR-0041):
 *
 * - the customer's own first hop (`admit-purchase-candidate`): who asked, for which candidate and context;
 * - the storefront workload's confirmation (`confirm-voucher-choices`): exactly these choices of exactly that holder.
 *
 * Both are this owner's private records. Tenant, company, Storefront and Principal come from the operation's verified
 * scope and never from a request; the context reference is kept only as a digest; a row is useless after 300 seconds.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable, trustedNow } from '@app/core-runtime';
import type { VoucherChoices } from '@app/promotion-contracts/resources/voucher';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, eq, gt, lte } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { promotionPersistenceFactory } from './persistence.service.ts';
import { purchaseCandidateAdmissions, voucherChoiceConfirmations } from './persistence-schema.service.ts';

/** The longest an admission or a confirmation stays usable; the edge asks again for a later request. */
export const PURCHASE_CANDIDATE_ADMISSION_SECONDS = 300;

const sha256Hex = (value: string): string => Hex.encode(sha256(utf8ToBytes(value)));

/** The context reference is kept only as its digest: the owner never stores the reference itself. */
export const purchaseContextRefHash = (contextRef: string): string => sha256Hex(contextRef);

/**
 * A canonical hash of the choices, independent of the order of the Product slots: two requests state the same choices
 * exactly when every slot (each original occurrence, Cart, Shipping) names the same Voucher. Occurrence identities are
 * length-prefixed, so no identity can imitate a delimiter.
 */
export const voucherChoicesHash = (choices: VoucherChoices): string =>
  sha256Hex(
    [
      `cart:${choices.cartVoucherId ?? ''}`,
      `shipping:${choices.shippingVoucherId ?? ''}`,
      ...choices.product
        .map(({ occurrenceId, voucherId }) => `product:${occurrenceId.length}:${occurrenceId}:${voucherId}`)
        .toSorted((left, right) => left.localeCompare(right)),
    ].join('\n'),
  );

/** Whether the choices hold at least one Voucher, in any slot. */
export const holdsVoucherChoice = (choices: VoucherChoices): boolean =>
  choices.cartVoucherId !== undefined || choices.shippingVoucherId !== undefined || choices.product.length > 0;

export interface PurchaseCandidateAdmissionKey {
  readonly candidateDigest: string;
  readonly contextRef: string;
  readonly principalId: string;
}

export interface VoucherChoiceConfirmationKey {
  readonly candidateDigest: string;
  readonly choicesHash: string;
  readonly holderPrincipalId: string;
}

/** One of this owner's own short-lived records could not be read or written now: a retryable absence, never a verdict. */
export class VoucherChoiceRecordUnavailable extends Schema.TaggedError<VoucherChoiceRecordUnavailable>()(
  'VoucherChoiceRecordUnavailable',
  { cause: Schema.optionalKey(Schema.Unknown), reason: Schema.String },
) {}

const unavailable = (reason: string, cause?: unknown) =>
  Object.defineProperty(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason }), 'cause', {
    value: cause,
  });

const admissionUnavailable = (cause?: unknown) =>
  unavailable('The purchase candidate admission cannot be recorded or read safely', cause);
const confirmationUnavailable = (cause?: unknown) =>
  unavailable('The Voucher choice confirmation cannot be recorded or read safely', cause);

/**
 * The admission table of this owner, bound to the operation's own verified scope. A scope without a company or a
 * trusted Storefront has no admission at all.
 */
export const purchaseCandidateAdmissionsFor = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const { legalEntityId, principalId, tenantId, trustedStorefrontId } = scope;
  return {
    admit: Effect.fn('PromotionPurchaseCandidateAdmission.admit')(function* admit({
      candidateDigest,
      contextRef,
    }: {
      readonly candidateDigest: string;
      readonly contextRef: string;
    }) {
      if (legalEntityId === undefined || trustedStorefrontId === undefined) {
        return yield* admissionUnavailable();
      }
      const now = yield* trustedNow;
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
      // An admission is useless after its expiry: the next admission of the same Tenant and company removes what expired.
      yield* transaction
        .delete(purchaseCandidateAdmissions)
        .where(
          and(
            eq(purchaseCandidateAdmissions.tenantId, tenantId),
            eq(purchaseCandidateAdmissions.legalEntityId, legalEntityId),
            lte(purchaseCandidateAdmissions.expiresAt, DateTime.toDateUtc(now)),
          ),
        )
        .pipe(Effect.mapError(admissionUnavailable));
      yield* transaction
        .insert(purchaseCandidateAdmissions)
        .values(row)
        .onConflictDoUpdate({
          set: { admittedAt: row.admittedAt, expiresAt: row.expiresAt },
          target: [
            purchaseCandidateAdmissions.tenantId,
            purchaseCandidateAdmissions.legalEntityId,
            purchaseCandidateAdmissions.storefrontId,
            purchaseCandidateAdmissions.principalId,
            purchaseCandidateAdmissions.candidateDigest,
            purchaseCandidateAdmissions.contextRefHash,
          ],
        })
        .pipe(Effect.mapError(admissionUnavailable));
      return expiresAt;
    }),
    isAdmitted: Effect.fn('PromotionPurchaseCandidateAdmission.isAdmitted')(function* isAdmitted(
      key: PurchaseCandidateAdmissionKey,
    ) {
      if (legalEntityId === undefined || trustedStorefrontId === undefined) {
        return false;
      }
      const now = DateTime.toDateUtc(yield* trustedNow);
      const rows = yield* transaction
        .select({ principalId: purchaseCandidateAdmissions.principalId })
        .from(purchaseCandidateAdmissions)
        .where(
          and(
            eq(purchaseCandidateAdmissions.tenantId, tenantId),
            eq(purchaseCandidateAdmissions.legalEntityId, legalEntityId),
            eq(purchaseCandidateAdmissions.storefrontId, trustedStorefrontId),
            eq(purchaseCandidateAdmissions.principalId, key.principalId),
            eq(purchaseCandidateAdmissions.candidateDigest, key.candidateDigest),
            eq(purchaseCandidateAdmissions.contextRefHash, purchaseContextRefHash(key.contextRef)),
            gt(purchaseCandidateAdmissions.expiresAt, now),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(admissionUnavailable));
      return rows.length === 1;
    }),
  };
};

/**
 * The confirmation table of this owner. A confirmation is written only by the storefront workload for the holder the
 * context owner verified, and read only for exactly that holder, candidate and choices; a confirmation never outlives
 * the verified context.
 */
export const voucherChoiceConfirmationsFor = (transaction: ScopedTransactionExecutor, scope: OperationalScope) => {
  const { legalEntityId, tenantId, trustedStorefrontId } = scope;
  return {
    confirm: Effect.fn('PromotionVoucherChoiceConfirmation.confirm')(function* confirm(
      key: VoucherChoiceConfirmationKey,
      contextValidTo: DateTime.Utc,
    ) {
      if (legalEntityId === undefined || trustedStorefrontId === undefined) {
        return yield* confirmationUnavailable();
      }
      const now = yield* trustedNow;
      const byWindow = DateTime.add(now, { seconds: PURCHASE_CANDIDATE_ADMISSION_SECONDS });
      const expiresAt = DateTime.isLessThan(contextValidTo, byWindow) ? contextValidTo : byWindow;
      if (!DateTime.isGreaterThan(expiresAt, now)) {
        return yield* confirmationUnavailable();
      }
      const row = {
        candidateDigest: key.candidateDigest,
        choicesHash: key.choicesHash,
        confirmedAt: DateTime.toDateUtc(now),
        expiresAt: DateTime.toDateUtc(expiresAt),
        holderPrincipalId: key.holderPrincipalId,
        legalEntityId,
        storefrontId: trustedStorefrontId,
        tenantId,
      };
      yield* transaction
        .delete(voucherChoiceConfirmations)
        .where(
          and(
            eq(voucherChoiceConfirmations.tenantId, tenantId),
            eq(voucherChoiceConfirmations.legalEntityId, legalEntityId),
            lte(voucherChoiceConfirmations.expiresAt, DateTime.toDateUtc(now)),
          ),
        )
        .pipe(Effect.mapError(confirmationUnavailable));
      yield* transaction
        .insert(voucherChoiceConfirmations)
        .values(row)
        .onConflictDoUpdate({
          set: { confirmedAt: row.confirmedAt, expiresAt: row.expiresAt },
          target: [
            voucherChoiceConfirmations.tenantId,
            voucherChoiceConfirmations.legalEntityId,
            voucherChoiceConfirmations.storefrontId,
            voucherChoiceConfirmations.holderPrincipalId,
            voucherChoiceConfirmations.candidateDigest,
            voucherChoiceConfirmations.choicesHash,
          ],
        })
        .pipe(Effect.mapError(confirmationUnavailable));
      return expiresAt;
    }),
    /**
     * Whether the holder's exact choices were confirmed for this candidate and are still current. The Storefront is part
     * of the key whenever the receiving scope names one.
     */
    isConfirmed: Effect.fn('PromotionVoucherChoiceConfirmation.isConfirmed')(function* isConfirmed(
      key: VoucherChoiceConfirmationKey,
    ) {
      if (legalEntityId === undefined) {
        return false;
      }
      const now = DateTime.toDateUtc(yield* trustedNow);
      const rows = yield* transaction
        .select({ holderPrincipalId: voucherChoiceConfirmations.holderPrincipalId })
        .from(voucherChoiceConfirmations)
        .where(
          and(
            eq(voucherChoiceConfirmations.tenantId, tenantId),
            eq(voucherChoiceConfirmations.legalEntityId, legalEntityId),
            ...(trustedStorefrontId === undefined
              ? []
              : [eq(voucherChoiceConfirmations.storefrontId, trustedStorefrontId)]),
            eq(voucherChoiceConfirmations.holderPrincipalId, key.holderPrincipalId),
            eq(voucherChoiceConfirmations.candidateDigest, key.candidateDigest),
            eq(voucherChoiceConfirmations.choicesHash, key.choicesHash),
            gt(voucherChoiceConfirmations.expiresAt, now),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(confirmationUnavailable));
      return rows.length === 1;
    }),
  };
};

/** The services of the Voucher-choice Reads: the owner's persistence beside both short-lived records. */
export const voucherChoiceServicesFactory = Effect.fn('PromotionVoucherChoices.services')(function* services(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  return {
    admissions: purchaseCandidateAdmissionsFor(transaction, scope),
    confirmations: voucherChoiceConfirmationsFor(transaction, scope),
    persistence: yield* promotionPersistenceFactory(transaction, scope),
  };
});
export type VoucherChoiceServices = Effect.Success<ReturnType<typeof voucherChoiceServicesFactory>>;
