import { StorefrontOrderStatusSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type { StorefrontOrderStatus } from "@app/merchandise-storefront-contracts/storefront-records";
import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { getBrandId } from "@/brand/market-policy";
import { storefrontRead } from "./gateway";

import { OrderErpDocumentKindSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import type { OrderErpDocumentKind } from "@app/merchandise-storefront-contracts/merchandise-model";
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
  /** The ERP documents of the order with a PDF the guest can download. */
  documents?: {
    file: { byteSize: number; filename: string };
    kind: OrderErpDocumentKind;
    number: string;
  }[];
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
  toptrans?: StorefrontOrderStatus["toptrans"];
  updatedAt: string;
}

export const parseOrderStatusRequest = flow(
  Schema.decodeUnknownOption(OrderStatusRequestSchema),
  Option.getOrNull,
);

const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    orderStatus: Schema.Struct({
      documents: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            file: Schema.Struct({ byteSize: Schema.Int, filename: Schema.String }),
            kind: OrderErpDocumentKindSchema,
            number: Schema.String,
          }),
        ),
      ),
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
      toptrans: StorefrontOrderStatusSchema.fields.toptrans,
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
    "/currency-aware/merchandise/records",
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
  const { documents, number, payment, status, toptrans, updatedAt } = value;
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
  const brand = getBrandId();
  if (brand === "akros" && toptrans !== undefined) {
    result.toptrans = toptrans;
  }
  if (brand === "sroubshop" && documents !== undefined && documents.length > 0) {
    result.documents = documents.map(({ file, kind, number: documentNumber }) => ({
      file: { ...file },
      kind,
      number: documentNumber,
    }));
  }
  return result;
};
