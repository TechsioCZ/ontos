import type { OrderPayment } from '@app/merchandise-storefront-contracts/merchandise-model';

/** A verified transaction uses the same identifier grammar when it is recorded and when it is handed off. */
export const comgateTransactionId = /^[A-Za-z0-9._~-]{1,64}$/u;

/** Transfers, offline payments and historical orders without a method do not depend on the card gateway. */
export const paymentAllowsErpExport = (payment: OrderPayment | undefined): boolean =>
  payment?.method !== 'ONLINE_GATEWAY' ||
  (payment.status === 'PAID' && payment.provider === 'COMGATE' && comgateTransactionId.test(payment.providerRef ?? ''));
