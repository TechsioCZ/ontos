import "server-only";
import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import type { OperationOptions } from "@ontos/storefront-runtime";
import {
  OrderPaymentStatusSchema,
  StorefrontPaymentProviderSchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import { Option, Schema } from "effect";
import { storefrontAction, storefrontRead } from "./gateway";
import { paymentRefusalOf } from "./mock-payment";
import type { PaymentRefusal } from "./mock-payment";

/** One storefront order's payment attempt as the owner answers it for a verified gateway notify. */
const PaymentOrderSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  id: Schema.String,
  number: Schema.String,
  payment: Schema.Struct({
    provider: Schema.optionalKey(StorefrontPaymentProviderSchema),
    providerRef: Schema.optionalKey(Schema.String),
    status: OrderPaymentStatusSchema,
  }),
  totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type PaymentOrder = typeof PaymentOrderSchema.Type;

const decodePaymentOrder = Schema.decodeUnknownOption(
  Schema.Struct({ paymentOrder: Schema.NullOr(PaymentOrderSchema) }),
);

/**
 * The owner resolves the order number and transaction together. The returned total and currency are for that
 * registered card attempt, not a later payment method. No customer data or attempt ledger crosses this boundary.
 */
export const readPaymentOrderByNumber = async (
  orderNumber: string,
  providerRef: string,
  options: OperationOptions = {},
): Promise<PaymentOrder | null> => {
  const raw = await storefrontRead(
    "/currency-aware/merchandise/records",
    { view: { storefront: true, storefrontPaymentOrder: { orderNumber, providerRef } } },
    options,
  );
  if (raw === null) {
    throw new Error("OntOS payment order response is missing");
  }
  const decoded = Option.getOrUndefined(decodePaymentOrder(raw));
  if (decoded === undefined) {
    throw new Error("OntOS payment order response is malformed");
  }
  return decoded.paymentOrder;
};

export interface StorefrontPaymentRecord {
  readonly orderId: string;
  readonly outcome: "CANCELLED" | "FAILED" | "PAID" | "PENDING";
  readonly provider: "COMGATE" | "MOCK_HOSTED";
  readonly providerRef: string;
}

const decodeRejected = Schema.decodeUnknownOption(
  Schema.Struct({
    issues: Schema.Array(Schema.Struct({ code: Schema.String })),
    outcome: Schema.Literal("REJECTED"),
  }),
);
const decodeRecorded = Schema.decodeUnknownOption(
  Schema.Struct({
    orderId: Schema.String,
    outcome: Schema.Literal("PAYMENT_RECORDED"),
    payment: Schema.optionalKey(PaymentOrderSchema.fields.payment),
    paymentStatus: Schema.optionalKey(OrderPaymentStatusSchema),
  }),
);

/**
 * Records a hosted gateway attempt or outcome through the owner's governed Action. The invocation key is stable for
 * one event, so an owner replay answers the same without a second change.
 */
export const recordStorefrontPayment = async (
  command: StorefrontPaymentRecord,
  invocationKey: string,
  options: OperationOptions = {},
): Promise<{ readonly recorded: true } | { readonly refused: PaymentRefusal }> => {
  const answer = await storefrontAction(
    "/currency-aware/orders",
    { command: { _tag: "RecordStorefrontPayment" as const, ...command }, expectedRevision: 0 },
    invocationKey,
    options,
  );
  const rejected = Option.getOrUndefined(decodeRejected(answer));
  if (rejected !== undefined) {
    const refused = paymentRefusalOf(rejected.issues.map((issue) => issue.code));
    if (refused === undefined) {
      throw new Error("OntOS refused the payment record for an unknown reason");
    }
    return { refused };
  }
  const receipt = Option.getOrUndefined(decodeRecorded(answer));
  // An accounting-only receipt after cancellation has no sale payment to return.
  if (
    receipt?.orderId !== command.orderId ||
    (receipt.paymentStatus !== undefined && receipt.paymentStatus !== command.outcome) ||
    (receipt.payment !== undefined &&
      (receipt.payment.provider !== command.provider ||
        receipt.payment.providerRef !== command.providerRef ||
        receipt.payment.status !== command.outcome))
  ) {
    throw new Error("OntOS did not confirm the recorded payment");
  }
  return { recorded: true };
};
