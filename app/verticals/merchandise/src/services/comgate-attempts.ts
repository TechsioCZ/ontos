import { orderCurrency, storefrontPaymentMethods } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { OrderPayment } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { RecordStorefrontPaymentCommand } from '@app/merchandise-storefront-contracts/storefront-order';
import type { StaffOrder, StoredOrder } from '../../shared/apis/records.ts';
import { orderTotals } from '../../shared/domain/order-totals.ts';

type Attempt = NonNullable<StoredOrder['comgateAttempts']>[number];

/** The one change to the original amount that a shopper can make is the actual COD fee, possibly zero. */
const matchesAmount = (order: StoredOrder, attempt: Attempt) => {
  const fee = order.payment?.method === 'CASH_ON_DELIVERY' ? order.payment.priceMinor : 0;
  return attempt.currency === orderCurrency(order) && attempt.totalMinor + fee === order.totalMinor;
};

export const beforeHandoff = (order: StoredOrder) =>
  (order.status === 'NEW' || order.status === 'CONFIRMED' || order.status === 'PACKING') &&
  order.erpImport === undefined &&
  order.erpState === undefined &&
  order.payment?.erp === undefined;

const unsuccessful = (attempt: Attempt | undefined) => attempt?.status === 'FAILED' || attempt?.status === 'CANCELLED';
const accountingOnly = (attempt: Attempt) =>
  attempt.paidAfterCancellationAt !== undefined || attempt.paidForReviewAt !== undefined;

/** No change while a retry could still charge the shopper, or on a failure without its registered transaction. */
export const mayChangeComgatePayment = (order: StoredOrder) => {
  const active = order.payment;
  const attempts = order.comgateAttempts ?? [];
  return (
    beforeHandoff(order) &&
    order.pricesIncludeVat === false &&
    orderCurrency(order) === 'CZK' &&
    active?.method === 'ONLINE_GATEWAY' &&
    active.provider === 'COMGATE' &&
    active.priceMinor === 0 &&
    attempts.every(unsuccessful) &&
    attempts.some(
      (attempt) =>
        attempt.providerRef === active.providerRef && attempt.status === active.status && matchesAmount(order, attempt),
    )
  );
};

/** A retry can supersede an unsuccessful attempt, not a payment still in flight. Only an authenticated
 * success for the original amount can bring an earlier transaction back into consideration. */
export const acceptsComgateRecord = (order: StoredOrder, { outcome, providerRef }: RecordStorefrontPaymentCommand) => {
  const active = order.payment;
  const previous = order.comgateAttempts?.find((attempt) => attempt.providerRef === providerRef);
  if (previous !== undefined && !matchesAmount(order, previous)) {
    return false;
  }
  if (previous !== undefined && accountingOnly(previous)) {
    return outcome === 'PAID';
  }
  if (active?.method !== 'ONLINE_GATEWAY') {
    return outcome === 'PAID' && unsuccessful(previous);
  }
  if (active.providerRef === undefined) {
    return previous === undefined;
  }
  if (active.providerRef === providerRef) {
    return outcome === 'PAID' || active.status === outcome || active.status === 'PENDING';
  }
  if (outcome === 'PENDING') {
    return previous === undefined && (active.status === 'FAILED' || active.status === 'CANCELLED');
  }
  return outcome === 'PAID' && (unsuccessful(previous) || (active.status === 'PAID' && previous?.status === 'PENDING'));
};

export const withComgateRecord = (order: StoredOrder, command: RecordStorefrontPaymentCommand): StoredOrder => {
  if (command.provider !== 'COMGATE') {
    return order;
  }
  const { outcome: status, providerRef } = command;
  const attempts = order.comgateAttempts ?? [];
  const prior = attempts.find((attempt) => attempt.providerRef === providerRef);
  const comgateAttempts =
    prior === undefined
      ? [...attempts, { currency: orderCurrency(order), providerRef, status, totalMinor: order.totalMinor }]
      : attempts.map((attempt) => (attempt === prior ? { ...attempt, status } : attempt));
  return { ...order, comgateAttempts };
};

/** Resolve exactly one prior transaction. Never expose the attempt ledger or the current COD total on the storefront. */
export const notificationPayment = (order: StoredOrder, providerRef?: string) => {
  const active = order.payment;
  if (active === undefined) {
    return null;
  }
  const prior = order.comgateAttempts?.find((attempt) => attempt.providerRef === providerRef);
  if (prior === undefined) {
    return active.method === 'ONLINE_GATEWAY' && (providerRef === undefined || active.providerRef === providerRef)
      ? { ...active, totalMinor: order.totalMinor }
      : null;
  }
  if (!matchesAmount(order, prior) || (active.provider !== undefined && active.provider !== 'COMGATE')) {
    return null;
  }
  return {
    ...storefrontPaymentMethods.ONLINE_GATEWAY,
    method: 'ONLINE_GATEWAY' as const,
    provider: 'COMGATE' as const,
    providerRef: prior.providerRef,
    status: prior.status,
    totalMinor: prior.totalMinor,
  };
};

/** Remove only a booked COD charge. Other settlements, handoffs or inconsistent VAT totals require human review. */
const paidInsteadOfCod = (order: StoredOrder): OrderPayment | undefined => {
  const { payment } = order;
  if (
    payment?.method !== 'CASH_ON_DELIVERY' ||
    payment.status !== 'UNPAID' ||
    !beforeHandoff(order) ||
    order.pricesIncludeVat !== false ||
    (order.shipping?.method !== 'DPD' && order.shipping?.method !== 'PPL')
  ) {
    return undefined;
  }
  const booked = orderTotals(order);
  const card = { ...storefrontPaymentMethods.ONLINE_GATEWAY, method: 'ONLINE_GATEWAY' as const };
  return booked.totalMinor === order.totalMinor &&
    booked.totalVatMinor === order.totalVatMinor &&
    orderTotals({ ...order, payment: card }).totalMinor === order.totalMinor - payment.priceMinor
    ? card
    : undefined;
};

/** Decide at write time, under the order lock. A prior read cannot prove that the carrier still has not taken it. */
export const comgateDisposition = (order: StoredOrder, command: RecordStorefrontPaymentCommand) => {
  const previous = order.comgateAttempts?.find((attempt) => attempt.providerRef === command.providerRef);
  if (previous === undefined && command.outcome !== 'PENDING') {
    return 'unregistered';
  }
  if (command.outcome !== 'PAID') {
    return 'active';
  }
  if (previous?.paidForReviewAt !== undefined || order.payment?.status === 'PAID' || !beforeHandoff(order)) {
    return 'accounting';
  }
  return order.payment?.method === 'ONLINE_GATEWAY' ? 'active' : (paidInsteadOfCod(order) ?? 'accounting');
};

/** A verified receipt is not a second sale, a carrier instruction, or a refund. Keep its original disposition on replay. */
export const accountingReceipt = (
  order: StoredOrder,
  command: RecordStorefrontPaymentCommand,
  now: StoredOrder['updatedAt'],
): StoredOrder | undefined => {
  if (command.provider !== 'COMGATE' || command.outcome !== 'PAID') {
    return undefined;
  }
  const attempts = order.comgateAttempts ?? [];
  const paid = attempts.find((attempt) => attempt.providerRef === command.providerRef);
  if (paid === undefined || !matchesAmount(order, paid)) {
    return undefined;
  }
  if (accountingOnly(paid)) {
    return order;
  }
  const receipt = order.status === 'CANCELLED' ? { paidAfterCancellationAt: now } : { paidForReviewAt: now };
  return {
    ...order,
    comgateAttempts: attempts.map((attempt) =>
      attempt === paid ? { ...attempt, ...receipt, status: command.outcome } : attempt,
    ),
    updatedAt: now,
  };
};

/** Only the staff read projects an accounting handoff. No placement identity or attempt list leaves the owner. */
export const staffOrderOf = ({
  checkoutFingerprint: _fingerprint,
  comgateAttempts,
  ...order
}: StoredOrder): StaffOrder => {
  const receipts = (key: 'paidAfterCancellationAt' | 'paidForReviewAt') =>
    (comgateAttempts ?? []).flatMap((attempt) => {
      const paidAt = attempt[key];
      const { currency, providerRef, status, totalMinor } = attempt;
      return paidAt === undefined || status !== 'PAID' ? [] : [{ currency, paidAt, providerRef, totalMinor }];
    });
  const paymentsAfterCancellation = receipts('paidAfterCancellationAt');
  const paymentsForReview = receipts('paidForReviewAt');
  const checked = paymentsAfterCancellation.length === 0 ? order : { ...order, paymentsAfterCancellation };
  return paymentsForReview.length === 0 ? checked : { ...checked, paymentsForReview };
};
