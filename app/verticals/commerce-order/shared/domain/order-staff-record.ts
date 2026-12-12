import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { Schema } from 'effect';

import { OrderRefSchema } from '../resources/order.ts';
import { OrderCommitmentIdSchema, OrderCommitmentInstantSchema } from './order-commitment.ts';

const text = Schema.String.check(Schema.isMaxLength(2000));
const AmountSchema = Schema.Struct({ amount: text, currency: text });
const AddressSchema = Schema.Record(Schema.String, text);

/**
 * One committed Order as a staff member of its selling Legal Entity opens it: its number, state, the buyer's
 * counterparty and the delivery and invoice addresses and totals the buyer accepted.
 */
export const OrderStaffRecordSchema = Schema.Struct({
  committedAt: OrderCommitmentInstantSchema,
  counterpartyRef: CoreSearchResourceRefSchema,
  deliveryAddress: AddressSchema,
  invoiceAddress: AddressSchema,
  /** The Order number: the Order id without its `order:` prefix. */
  number: text,
  orderRef: OrderRefSchema,
  /** `COMMITTED` until the purchase approval is consumed, then `COMPLETED`. */
  status: Schema.Literals(['COMMITTED', 'COMPLETED']),
  storefrontId: OrderCommitmentIdSchema,
  totals: Schema.Struct({ subtotal: AmountSchema, tax: AmountSchema, total: AmountSchema }),
});
export type OrderStaffRecord = typeof OrderStaffRecordSchema.Type;
