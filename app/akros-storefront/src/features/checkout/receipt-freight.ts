import type { StorefrontOrderStatus } from "@app/merchandise-storefront-contracts/storefront-records";
import type { BrandId } from "@/brand/types";
import type { Dictionary } from "@/i18n";
import type { CustomerOrder } from "@/ontos/order-model";
import { orderMoney } from "@/ontos/order-model";
import { formatCheckoutPrice, formatShippingEstimate } from "./checkout-format";

type Toptrans = NonNullable<StorefrontOrderStatus["toptrans"]>;

/** A minimum describes freight only. The saved order total already includes every booked charge. */
export const receiptFreight = (brand: BrandId, order: CustomerOrder): Toptrans | undefined => {
  const { shipping } = order;
  if (brand !== "akros" || shipping?.method !== "TOPTRANS") {
    return undefined;
  }
  const pending = shipping.priceMinor === 0;
  const amountMinor = pending ? shipping.fromMinor : shipping.priceMinor;
  if (amountMinor === undefined || amountMinor <= 0) {
    return undefined;
  }
  return { amountMinor, currency: orderMoney(order).currency, pending };
};

export const toptransPrice = ({ amountMinor, currency, pending }: Toptrans, t: Dictionary) => {
  const money = { currency, locale: "cs-CZ" };
  return pending
    ? formatShippingEstimate(amountMinor, money, t)
    : formatCheckoutPrice(amountMinor, money);
};
