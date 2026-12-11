import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { asc, gt } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import type { PaymentUnavailable } from '../../shared/domain/payment-unavailable.ts';
import { paymentUnavailable } from '../../shared/domain/payment-unavailable.ts';
import { payments } from '../database/schema.ts';
import {
  backfillPaymentStaffIndexEntry,
  paymentStaffIndexUnit,
  upsertPaymentStaffIndexEntry,
} from '../search/payment.staff-index.ts';
import type { PaymentStaffIndexEntry } from '../search/payment.staff-index.ts';

/*
 * The Payment unit of the OntOS Search staff corpus (`payment.core.payment`), decided by Core under the governed
 * current-payment read (`payment.core.payment.read`) in the Payment's Selling Legal Entity. A Payment is found by the
 * references staff are given (its payment id, purchase correlation and intent key: as exact codes and as text, so a
 * typed prefix finds them), its method and its amount. Every one of them is fixed when the Payment is created, so the
 * create-payment Action writes the entry in its own transaction and nothing changes it afterwards (version 1).
 */

/** The facts of one Payment the staff entry is built from, exactly as the current-payment read shows them. */
export interface PaymentStaffFacts {
  readonly amountMinor: number;
  readonly currency: string;
  readonly intentKey: string;
  readonly legalEntityId: string;
  readonly method: string;
  readonly paymentId: string;
  readonly purchaseCorrelationId: string;
}

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const MINOR_UNITS = 100;

/** The amount as staff read it: major units with two decimals and the currency (`1210.00 CZK`). */
const amountText = ({ amountMinor, currency }: Pick<PaymentStaffFacts, 'amountMinor' | 'currency'>) =>
  `${(amountMinor / MINOR_UNITS).toFixed(2)} ${currency}`;

/** The staff entry of one Payment in its Selling Legal Entity. */
export const paymentStaffIndexEntry = (payment: PaymentStaffFacts): PaymentStaffIndexEntry => ({
  fields: {
    intentKey: [shown(payment.intentKey)],
    method: shown(payment.method),
    paymentId: [shown(payment.paymentId)],
    purchaseCorrelation: [shown(payment.purchaseCorrelationId)],
    references: [
      { grants: SHOWN, locus: 'purchase-correlation', value: payment.purchaseCorrelationId },
      { grants: SHOWN, locus: 'intent-key', value: payment.intentKey },
    ],
    summary: shown(amountText(payment)),
  },
  legalEntityId: payment.legalEntityId,
  listAccess: { recordKey: payment.paymentId },
  resourceId: payment.paymentId,
  title: `${amountText(payment)} · ${payment.purchaseCorrelationId}`,
  version: '1',
});

/**
 * Writes the staff entry of the Payment the business transaction `transaction` just created; a refused write fails the
 * creation, so the Payment and its entry commit together.
 */
export const writePaymentStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  payment: PaymentStaffFacts,
): Effect.Effect<void, PaymentUnavailable, CoreSearchStaffWriters> =>
  withStaffWriterOf(transaction, upsertPaymentStaffIndexEntry(paymentStaffIndexEntry(payment), scope)).pipe(
    Effect.tapError((refusal: { readonly _tag: string }) =>
      Effect.logWarning('A Payment staff search write failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
      ),
    ),
    Effect.mapError((refusal) => paymentUnavailable('The Payment staff search entry was refused', refusal)),
    Effect.asVoid,
  );

/** Payments backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The first build of the Payment unit in every Tenant Core provisioned it in, company by company. */
export const PaymentStaffFirstBuildLive = Layer.mergeAll(
  staffOwnerFirstBuildSweep({
    backfill: (payment: PaymentStaffFacts, rebuildEpoch, scope) =>
      backfillPaymentStaffIndexEntry(paymentStaffIndexEntry(payment), rebuildEpoch, scope),
    // The session of a company sees only that company's Payments.
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c014',
    readPage: (transaction, afterId, limit) =>
      transaction
        .select({
          amountMinor: payments.amountMinor,
          currency: payments.currency,
          intentKey: payments.intentKey,
          legalEntityId: payments.legalEntityId,
          method: payments.method,
          paymentId: payments.paymentId,
          purchaseCorrelationId: payments.purchaseCorrelationId,
        })
        .from(payments)
        .where(afterId === undefined ? undefined : gt(payments.paymentId, afterId))
        .orderBy(asc(payments.paymentId))
        .limit(limit),
    resourceId: ({ paymentId }) => paymentId,
    unit: paymentStaffIndexUnit,
  }),
);
