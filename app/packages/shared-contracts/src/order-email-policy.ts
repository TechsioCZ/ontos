import { Schema } from 'effect';

export const OrderEmailEventSchema = Schema.Literals([
  'ORDER_CREATED',
  'CONFIRMED',
  'PAYMENT_PENDING',
  'PAYMENT_CONFIRMED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'ERP_DOCUMENT',
]);
export type OrderEmailEvent = typeof OrderEmailEventSchema.Type;
export const OrderEmailsSchema = Schema.Array(OrderEmailEventSchema).check(Schema.isUnique());

// Only offer events that the storefront's order source actually produces. ABRA owns AKROS shipping and documents.
const commonEvents = OrderEmailEventSchema.pick(['ORDER_CREATED', 'CONFIRMED']);
const akrosEvents = OrderEmailEventSchema.pick(['ORDER_CREATED', 'CONFIRMED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED']);
const shopEvents = OrderEmailEventSchema.pick([
  'ORDER_CREATED',
  'CONFIRMED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'ERP_DOCUMENT',
]);
export const availableOrderEmails = (appId: string): readonly OrderEmailEvent[] => {
  if (appId === 'akros-storefront' || appId === 'akros-b2b') {
    return akrosEvents.literals;
  }
  return appId === 'sroubshop-storefront' ? shopEvents.literals : commonEvents.literals;
};
export const defaultOrderEmails = (appId: string): readonly OrderEmailEvent[] =>
  appId === 'sroubshop-storefront' ? shopEvents.literals : ['ORDER_CREATED'];
