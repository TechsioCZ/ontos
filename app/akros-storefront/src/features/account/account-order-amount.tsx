import { useBrand } from "@/brand/brand-context";
import { receiptFreight, toptransPrice } from "@/features/checkout/receipt-freight";
import { formatPrice } from "@/lib/format";
import { useDictionary } from "@/ontos/market-context";
import { orderMoney } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";

/** The history table has a shared header; cards and the overview have their own amount label. */
export const OrderAmount = ({ label, order }: { label?: string; order: CustomerOrder }) => {
  const t = useDictionary();
  const goodsOnlyLabel = t.checkout.summary.goodsWithVat;
  const freight = receiptFreight(useBrand().id, order);
  const pending = freight?.pending === true;
  const amount = (
    <>
      <strong className="whitespace-nowrap tabular-nums">
        {formatPrice(order.totalMinor, orderMoney(order))}
      </strong>
      {freight && (
        <span className="block whitespace-normal text-sm text-(--sf-account-muted)">
          {freight.pending
            ? `TOPTRANS ${toptransPrice(freight, t)}. ${t.checkout.delivery.estimateNote}`
            : `Z toho TOPTRANS: ${toptransPrice(freight, t)}`}
        </span>
      )}
    </>
  );
  if (label === undefined) {
    return (
      <>
        {pending && <span className="block">{goodsOnlyLabel}</span>}
        {amount}
      </>
    );
  }
  return (
    <>
      <dt>{pending ? goodsOnlyLabel : label}</dt>
      <dd>{amount}</dd>
    </>
  );
};
