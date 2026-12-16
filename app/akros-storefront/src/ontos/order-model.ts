import type { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { CZK_MONEY, isStoreCurrency } from "@/lib/format";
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

/** Historical amounts are the saved order receipt, not a quote for a new purchase. */
export interface CustomerOrder {
  contact?: { email: string; name: string; phone?: string };
  createdAt: string;
  customerAccountId: string;
  deliveryAddress?: { city: string; country?: string; postalCode: string; street: string };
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
  number: string;
  payment?: {
    label: string;
    method: string;
    priceMinor: number;
    status?: "UNPAID" | "PENDING" | "PAID" | "FAILED" | "CANCELLED";
  };
  pricesIncludeVat?: boolean;
  shipping?: { label: string; method: string; priceMinor: number; vatRate: number };
  status: OntosOrderStatus;
  totalMinor: number;
  totalVatMinor: number;
  updatedAt: string;
}

/** Amounts of a saved order are in the currency of the market it was placed in. */
export const orderMoney = (order: Pick<CustomerOrder, "market">): MoneyFormat =>
  isStoreCurrency(order.market?.currency)
    ? { currency: order.market.currency, locale: CZK_MONEY.locale }
    : CZK_MONEY;

export const orderHref = (order: Pick<CustomerOrder, "id">) =>
  `/detail-objednavky?order=${encodeURIComponent(order.id)}`;
