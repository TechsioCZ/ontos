import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { storefrontRead } from "./gateway";

import { Option, Schema } from "effect";
import { flow } from "effect/Function";
import { orderStatusLabels, orderStatuses } from "./order-model";
import type { OntosOrderStatus } from "./order-model";

const OrderStatusRequestSchema = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)),
  orderId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,120}$/u)),
});
export type OrderStatusRequest = typeof OrderStatusRequestSchema.Type;

export interface LiveOrderStatus {
  /** DELIVERED or CANCELLED: the browser stops polling. */
  final: boolean;
  id: string;
  number: string;
  payment?: {
    label: string;
    method: string;
    status: "UNPAID" | "PENDING" | "PAID" | "FAILED" | "CANCELLED";
  };
  status: OntosOrderStatus;
  statusLabel: string;
  updatedAt: string;
}

export const parseOrderStatusRequest = flow(
  Schema.decodeUnknownOption(OrderStatusRequestSchema),
  Option.getOrNull,
);

const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    orderStatus: Schema.Struct({
      id: Schema.String,
      number: Schema.String,
      payment: Schema.optionalKey(
        Schema.Struct({
          label: Schema.String,
          method: Schema.String,
          status: Schema.Literals(["UNPAID", "PENDING", "PAID", "FAILED", "CANCELLED"]),
        }),
      ),
      status: Schema.Literals(orderStatuses),
      updatedAt: Schema.String,
    }),
  }),
);

/** Owner read `view.storefrontOrderStatus` (no PII). Null when OntOS does not know this pair. */
export const readOrderStatus = async (
  request: OrderStatusRequest,
  options: OperationOptions = {},
): Promise<LiveOrderStatus | null> => {
  const raw = await storefrontRead(
    "/merchandise/records",
    {
      view: { storefront: true, storefrontOrderStatus: request },
    },
    options,
  );
  if (raw === null) {
    throw new Error("OntOS order status response is missing");
  }
  const value = Option.getOrUndefined(decodeStatus(raw))?.orderStatus;
  if (value === undefined || value.id !== request.orderId) {
    return null;
  }
  const { number, payment, status, updatedAt } = value;
  const result: LiveOrderStatus = {
    final: status === "DELIVERED" || status === "CANCELLED",
    id: request.orderId,
    number,
    status,
    statusLabel: orderStatusLabels[status],
    updatedAt,
  };
  if (payment !== undefined) {
    result.payment = payment;
  }
  return result;
};
