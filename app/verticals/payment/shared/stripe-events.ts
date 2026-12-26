/** The operator subscribes the endpoint to exactly the snapshot events the adapter routes. */
export const STRIPE_CHECKOUT_SESSION_EVENT_TYPES = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
] as const;
export const STRIPE_PAYMENT_INTENT_EVENT_TYPES = [
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
  'payment_intent.processing',
] as const;
export const STRIPE_REFUND_EVENT_TYPES = ['refund.created', 'refund.updated', 'refund.failed'] as const;
const STRIPE_CHARGE_EVENT_TYPES = ['charge.refunded'] as const;

export const STRIPE_MAPPED_EVENT_TYPES = [
  ...STRIPE_CHECKOUT_SESSION_EVENT_TYPES,
  ...STRIPE_PAYMENT_INTENT_EVENT_TYPES,
  ...STRIPE_REFUND_EVENT_TYPES,
  ...STRIPE_CHARGE_EVENT_TYPES,
] as const;
