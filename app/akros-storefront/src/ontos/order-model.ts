import type {
  OrderCutSnapshotSchema,
  OrderErpDocumentKind,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import type { AkrosPickupBranch } from "@app/merchandise-storefront-contracts/akros-shipping";
import type { BrandId } from "@/brand/types";
import { currencyOf } from "@app/merchandise-storefront-contracts/market-offers";
import { requireCurrency } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";

export const orderStatuses = [
  "NEW",
  "CONFIRMED",
  "PACKING",
  "SHIPPED",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OntosOrderStatus = (typeof orderStatuses)[number];

export const orderStatusLabels = {
  CANCELLED: "Stornovaná",
  CONFIRMED: "Zpracovává se",
  DELIVERED: "Dokončená",
  NEW: "Nová",
  PACKING: "Připravená k předání",
  SHIPPED: "Předáno dopravci",
} satisfies Record<OntosOrderStatus, string>;

/** A follow-up document the ERP issued for the order (invoice, advance invoice, credit note, delivery note). */
export interface CustomerOrderDocument {
  dueAt?: string;
  /** The ERP's PDF of the document, once the integrator delivered it: downloadable by the order's shopper. */
  file?: { byteSize: number; filename: string };
  issuedAt?: string;
  kind: OrderErpDocumentKind;
  number: string;
  /** In the order's currency. */
  paidMinor?: number;
  totalMinor?: number;
  variableSymbol?: string;
}

/** Account-only document URL; order proofs never travel in links. */
export const orderDocumentHref = (
  orderId: string,
  document: { kind: OrderErpDocumentKind; number: string },
  view: "inline" | "attachment" = "attachment",
) => {
  const key = encodeURIComponent(`${document.kind}~${document.number}`);
  const path = `/api/ontos/orders/${encodeURIComponent(orderId)}/documents/${key}`;
  return view === "inline" ? `${path}?view=inline` : path;
};

/** A parcel of the order as the ERP reported it; the tracking link is https only. */
export interface CustomerOrderShipment {
  carrier?: string;
  packageState?: string;
  shippedAt?: string;
  trackingNumber?: string;
  trackingUrl?: string;
}

/** Historical amounts are the saved order receipt, not a quote for a new purchase. */
export interface CustomerOrder {
  /** The order's secret submission id: the proof its documents are downloaded with. */
  clientRequestId?: string;
  contact?: { email: string; name: string; phone?: string };
  createdAt: string;
  customerAccountId: string;
  deliveryAddress?: { city: string; country?: string; postalCode: string; street: string };
  /** What the ERP reported back once it imported the order: its documents and parcels. */
  erpState?: {
    documents?: CustomerOrderDocument[];
    observedAt: string;
    shipments?: CustomerOrderShipment[];
  };
  history?: { after?: string; at: string; before?: string; kind: string; reason?: string }[];
  id: string;
  lines: {
    cut?: typeof OrderCutSnapshotSchema.Type;
    productId: string;
    productName: string;
    quantity: number;
    sku: string;
    unitPriceMinor: number;
    variantId?: string;
    variantName?: string;
    vatRate: number;
  }[];
  /** Market the order was placed in (merchandise snapshot); orders without it are CZK. */
  market?: { currency: string; marketCode: string; marketId: string };
  /** The shopper's note from checkout. */
  note?: string;
  number: string;
  payment?: {
    label: string;
    method: string;
    priceMinor: number;
    status?: "UNPAID" | "PENDING" | "PAID" | "FAILED" | "CANCELLED";
  };
  pricesIncludeVat?: boolean;
  shipping?: {
    fromMinor?: number;
    label: string;
    method: string;
    pickupBranch?: AkrosPickupBranch;
    priceMinor: number;
    vatRate: number;
  };
  status: OntosOrderStatus;
  totalMinor: number;
  totalVatMinor: number;
  updatedAt: string;
}

/** AKROS announces a transfer or COD settlement only once the owner has confirmed it. */
export const showPaymentStatus = (brand: BrandId, method: string, status: string) =>
  brand !== "akros" ||
  status === "PAID" ||
  (method !== "BANK_TRANSFER_ADVANCE" && method !== "CASH_ON_DELIVERY");

/** What decides whether an order still has an online payment to make, and what its gateway session shows. */
export interface OnlinePaymentOrder {
  currency?: MoneyFormat["currency"] | undefined;
  orderId: string;
  orderNumber: string;
  payer?: { email: string; name: string } | undefined;
  payment?:
    | {
        method: string;
        provider?: string | undefined;
        providerRef?: string | undefined;
        status?: string | undefined;
      }
    | undefined;
  /** The order status; a placement answer carries none (a new order is never cancelled). */
  status?: string | undefined;
  totalMinor: number;
}

/**
 * The online card payment can still be made: the order is paid by card, its payment is not paid, and the order itself
 * is not cancelled (the owner refuses a payment for it, ORDER_NOT_PAYABLE). A payment attempt the shopper cancelled
 * on the gateway, one that failed, or one still pending leaves the order payable. The one rule for every signed
 * gateway link: the placement answer, a settled or found order, and the confirmation's "pay" action.
 */
export const isOnlinePaymentDue = ({
  payment,
  status,
}: Pick<OnlinePaymentOrder, "payment" | "status">) =>
  payment?.method === "ONLINE_GATEWAY" &&
  payment.status !== "PAID" &&
  status !== "CANCELLED" &&
  status !== "SHIPPED" &&
  status !== "DELIVERED";

/** Amounts of a saved order are in the currency of the market it was placed in. */
export const orderMoney = (order: Pick<CustomerOrder, "market">): MoneyFormat => ({
  currency:
    order.market === undefined ? currencyOf(order.market) : requireCurrency(order.market?.currency),
  locale: "cs-CZ",
});

export const orderHref = (order: Pick<CustomerOrder, "id">) =>
  `/detail-objednavky?order=${encodeURIComponent(order.id)}`;
