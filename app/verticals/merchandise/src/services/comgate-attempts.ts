import { orderCurrency } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { RecordStorefrontPaymentCommand } from '@app/merchandise-storefront-contracts/storefront-order';
import type { StaffOrder, StoredOrder } from '../../shared/apis/records.ts';

type Attempt = NonNullable<StoredOrder['comgateAttempts']>[number];

const matchesAmount = (order: StoredOrder, attempt: Attempt) =>
  attempt.currency === orderCurrency(order) && attempt.totalMinor === order.totalMinor;

/** A retry can supersede an unsuccessful attempt, not a payment still in flight. Only an authenticated
 * success for the original amount can bring an earlier transaction back into consideration. */
export const acceptsComgateRecord = (order: StoredOrder, { outcome, providerRef }: RecordStorefrontPaymentCommand) => {
  const active = order.payment;
  const previous = order.comgateAttempts?.find((attempt) => attempt.providerRef === providerRef);
  if (previous !== undefined && !matchesAmount(order, previous)) {
    return false;
  }
  if (previous?.paidAfterCancellationAt !== undefined) {
    return outcome === 'PAID';
  }
  if (active?.providerRef === undefined) {
    return previous === undefined;
  }
  if (active.providerRef === providerRef) {
    return outcome !== 'PENDING' || active.status === 'PENDING';
  }
  if (outcome === 'PENDING') {
    return previous === undefined && (active.status === 'FAILED' || active.status === 'CANCELLED');
  }
  return outcome === 'PAID' && (previous?.status === 'FAILED' || previous?.status === 'CANCELLED');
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

/** Resolve exactly one prior transaction. Never expose the attempt ledger on the storefront. */
export const notificationPayment = (order: StoredOrder, providerRef: string | undefined) => {
  const active = order.payment;
  if (active?.method !== 'ONLINE_GATEWAY') {
    return null;
  }
  if (providerRef === undefined) {
    return active;
  }
  const prior = order.comgateAttempts?.find((attempt) => attempt.providerRef === providerRef);
  if (prior !== undefined && !matchesAmount(order, prior)) {
    return null;
  }
  if (prior?.paidAfterCancellationAt !== undefined && prior.status === 'PAID') {
    return { ...active, providerRef, status: prior.status };
  }
  if (active.providerRef === providerRef) {
    return active;
  }
  if (
    active.provider !== 'COMGATE' ||
    active.status === 'PAID' ||
    (prior?.status !== 'FAILED' && prior?.status !== 'CANCELLED')
  ) {
    return null;
  }
  return { ...active, providerRef, status: prior.status };
};

/** Record a confirmed receipt against the registered attempt only. The cancelled order stays unpaid and closed. */
export const paymentAfterCancellation = (
  order: StoredOrder,
  command: RecordStorefrontPaymentCommand,
  now: StoredOrder['updatedAt'],
): StoredOrder | undefined => {
  if (order.status !== 'CANCELLED' || command.provider !== 'COMGATE' || command.outcome !== 'PAID') {
    return undefined;
  }
  const attempts = order.comgateAttempts ?? [];
  const paid = attempts.find((attempt) => attempt.providerRef === command.providerRef);
  if (paid === undefined || !matchesAmount(order, paid)) {
    return undefined;
  }
  if (paid.paidAfterCancellationAt !== undefined) {
    return order;
  }
  return {
    ...order,
    comgateAttempts: attempts.map((attempt) =>
      attempt === paid ? { ...attempt, paidAfterCancellationAt: now, status: command.outcome } : attempt,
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
  if (order.status !== 'CANCELLED' || comgateAttempts === undefined) {
    return order;
  }
  const paymentsAfterCancellation = comgateAttempts.flatMap(
    ({ currency, paidAfterCancellationAt, providerRef, status, totalMinor }) =>
      paidAfterCancellationAt === undefined || status !== 'PAID'
        ? []
        : [{ currency, paidAt: paidAfterCancellationAt, providerRef, totalMinor }],
  );
  return paymentsAfterCancellation.length === 0 ? order : { ...order, paymentsAfterCancellation };
};
