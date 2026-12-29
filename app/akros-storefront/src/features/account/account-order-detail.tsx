"use client";

import { orderDocumentCopy } from "./order-document-copy";

import { grossUnitPriceMinor, orderLineGrossesMinor } from "@app/merchandise/domain/order-totals";
import StoreLink from "@/components/store-link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Table } from "@techsio/ui-kit/organisms/table";
import { AccountHeading, AccountPanel } from "./account-content";
import { OrderErpFollowUp } from "./order-erp-follow-up";
import { ReorderAction } from "./reorder-action";
import { methodName } from "@/features/checkout/method-name";
import { receiptFreight, toptransPrice } from "@/features/checkout/receipt-freight";
import { cartLineKey, formatCartCut, formatQuantity } from "@/features/cart/cart-state";
import { formatPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import { useDictionary, useMarket } from "@/ontos/market-context";
import { useBrand } from "@/brand/brand-context";
import { akrosPickupBranches } from "@app/merchandise-storefront-contracts/akros-shipping";
import { orderMoney, showPaymentStatus } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";

const lineName = ({ productName, variantName }: CustomerOrder["lines"][number]) =>
  (variantName ?? "") === "" ? productName : `${productName} – ${variantName}`;

const AccountPaymentRow = ({
  methodNames,
  money,
  order,
  paymentLabel,
  statusLabels,
}: {
  methodNames: ReturnType<typeof useDictionary>["checkout"]["methods"];
  money: MoneyFormat;
  order: CustomerOrder;
  paymentLabel: string;
  statusLabels: ReturnType<typeof useDictionary>["account"]["paymentStatus"];
}) => {
  const brand = useBrand();
  if (order.payment === undefined) {
    return null;
  }
  const { label, method, priceMinor, status = "UNPAID" } = order.payment;
  return (
    <div className="flex flex-wrap justify-between gap-(--dimension-16)">
      <dt>{paymentLabel}</dt>
      <dd>
        {methodName(methodNames, "payment", method, label)}
        {priceMinor > 0 && <span> · {formatPrice(priceMinor, money)}</span>}
        {showPaymentStatus(brand.id, method, status) ? ` · ${statusLabels[status]}` : null}
      </dd>
    </div>
  );
};

const accountShippingName = (
  shipping: NonNullable<CustomerOrder["shipping"]>,
  names: ReturnType<typeof useDictionary>["checkout"]["methods"],
) => {
  const method = methodName(names, "shipping", shipping.method, shipping.label);
  const branch =
    shipping.method === "OSOBNI_ODBER"
      ? akrosPickupBranches.find(({ code }) => code === shipping.pickupBranch)
      : undefined;
  return branch === undefined ? method : `${method} – ${branch.title}`;
};

/** The shopper's note from checkout; nothing when the order has none. */
const OrderNote = ({ label, note = "" }: { label: string; note?: string }) =>
  note === "" ? null : (
    <div className="mt-(--dimension-16) wrap-anywhere">
      <p className="font-bold">{label}</p>
      <p className="whitespace-pre-line">{note}</p>
    </div>
  );

const AccountOrderSummary = ({ order }: { order: CustomerOrder }) => {
  const cs = useDictionary();
  const text = cs.account.orderDetail;
  const money = orderMoney(order);
  const freight = receiptFreight(useBrand().id, order);
  const pending = freight?.pending === true;
  const savedAmounts = freight ? "Celková cena zahrnuje potvrzené dopravné." : text.savedAmounts;
  return (
    <AccountPanel title={text.summary}>
      <dl className="grid gap-(--dimension-16)">
        <div className="flex flex-wrap justify-between gap-(--dimension-16)">
          <dt>{text.status}</dt>
          <dd className="font-bold">{cs.account.orderStatus[order.status]}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-(--dimension-16)">
          <dt>{text.lineCount}</dt>
          <dd className="tabular-nums">{order.lines.length}</dd>
        </div>
        <AccountPaymentRow
          methodNames={cs.checkout.methods}
          money={money}
          order={order}
          paymentLabel={text.payment}
          statusLabels={cs.account.paymentStatus}
        />
        {order.shipping && (
          <div className="flex flex-wrap justify-between gap-(--dimension-16)">
            <dt>{accountShippingName(order.shipping, cs.checkout.methods)}</dt>
            <dd className="tabular-nums">
              {freight ? toptransPrice(freight, cs) : formatPrice(order.shipping.priceMinor, money)}
            </dd>
          </div>
        )}
        <div className="flex flex-wrap justify-between gap-(--dimension-16)">
          <dt>{pending ? "DPH za zboží" : text.vat}</dt>
          <dd className="tabular-nums">{formatPrice(order.totalVatMinor, money)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-(--dimension-16)">
          <dt>{pending ? cs.checkout.summary.goodsWithVat : text.totalWithVat}</dt>
          <dd className="font-bold tabular-nums">{formatPrice(order.totalMinor, money)}</dd>
        </div>
      </dl>
      <p className="mt-(--dimension-16) text-(length:--dimension-16) text-(--sf-account-muted)">
        {pending ? cs.checkout.delivery.estimateNote : savedAmounts}
      </p>
    </AccountPanel>
  );
};

export const AccountOrderDetail = ({
  cutReorders,
  order,
  repeatable = true,
}: {
  cutReorders?: readonly {
    cut: NonNullable<CustomerOrder["lines"][number]["cut"]>;
    href: string;
    title: string;
  }[];
  order: CustomerOrder;
  /** „Objednat znovu“ in the account; the order confirmation right after checkout hides it. */
  repeatable?: boolean;
}) => {
  const hasCutReorders = (cutReorders?.length ?? 0) > 0;
  const cs = useDictionary();
  const text = cs.account.orderDetail;
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  const address = order.deliveryAddress;
  const money = orderMoney(order);
  const status = cs.account.orderStatus[order.status];
  const lineQuantity = (line: CustomerOrder["lines"][number]) =>
    line.cut === undefined ? formatQuantity(line.quantity) : formatCartCut(line.cut, locale);
  // Net first: a line's net plus its share of the order's VAT, so the lines, the shipping and the fee add up to the
  // total; an order stored gross first shows its stored line gross.
  const lineGrosses = orderLineGrossesMinor(order);
  const lineTotal = (index: number) => formatPrice(lineGrosses[index] ?? 0, money);
  // The gross unit price shown next to a net one is information only; an order stored gross first stored it.
  const unitPrice = (line: CustomerOrder["lines"][number]) =>
    formatPrice(
      order.pricesIncludeVat === true
        ? line.unitPriceMinor
        : grossUnitPriceMinor(line.unitPriceMinor, line.vatRate),
      money,
    );
  return (
    <>
      <AccountHeading
        description={text.created(
          new Date(order.createdAt).toLocaleDateString(locale, { timeZone: "Europe/Prague" }),
          status,
        )}
        title={text.title(order.number)}
      >
        {repeatable && (!hasCutReorders || order.lines.some((line) => line.cut === undefined)) && (
          <ReorderAction
            lineCount={order.lines.length}
            orderId={order.id}
            orderNumber={order.number}
          />
        )}
        <LinkButton
          appearance="outline"
          as={StoreLink}
          data-account-action
          href="/historie-objednavek"
          severity="secondary"
          size="sm"
        >
          {text.back}
        </LinkButton>
        <LinkButton
          appearance="outline"
          as={StoreLink}
          data-account-action
          href={`/sledovani-zasilky?order=${encodeURIComponent(order.id)}`}
          severity="secondary"
          size="sm"
        >
          {order.status === "SHIPPED" ? text.trackShipment : text.orderState}
        </LinkButton>
      </AccountHeading>
      <div className="mb-(--dimension-32) grid gap-(--dimension-24) md:grid-cols-2">
        <AccountPanel title={text.contact}>
          {order.contact && (
            <p className="wrap-anywhere">
              {order.contact.name}
              <br />
              {order.contact.email}
              {(order.contact.phone ?? "") !== "" && (
                <>
                  <br />
                  {order.contact.phone}
                </>
              )}
            </p>
          )}
          {address && (
            <p className="mt-(--dimension-16)">
              {address.street}
              <br />
              {address.postalCode} {address.city}
              {(address.country ?? "") !== "" && (
                <>
                  <br />
                  {address.country}
                </>
              )}
            </p>
          )}
          <OrderNote label={text.note} note={order.note} />
        </AccountPanel>
        <AccountOrderSummary order={order} />
      </div>
      <OrderErpFollowUp copy={orderDocumentCopy(cs)} locale={locale} money={money} order={order} />
      {repeatable && hasCutReorders && (
        <div className="mb-(--dimension-24)">
          <AccountPanel title={text.cutReorderTitle}>
            <ul className="grid gap-(--dimension-16)">
              {cutReorders?.map(({ cut, href, title }) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-(--dimension-16)"
                  key={href}
                >
                  <div>
                    <p className="font-bold">
                      {title} · {formatCartCut(cut, locale)}
                    </p>
                    <p className="text-(--sf-account-muted)">{text.cutReorderHint}</p>
                  </div>
                  <LinkButton
                    appearance="outline"
                    as={StoreLink}
                    href={href}
                    severity="secondary"
                    size="sm"
                  >
                    {text.cutReorderAction}
                  </LinkButton>
                </li>
              ))}
            </ul>
          </AccountPanel>
        </div>
      )}
      <section aria-labelledby="account-order-lines">
        <h2
          className="mb-(--dimension-24) text-(length:--sf-account-section-size) font-bold leading-(--sf-account-heading-leading)"
          id="account-order-lines"
        >
          {text.lines}
        </h2>
        <div className="hidden xl:block" data-account-table>
          <Table appearance="line" size="sm">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>{text.product}</Table.ColumnHeader>
                <Table.ColumnHeader numeric>{text.quantity}</Table.ColumnHeader>
                <Table.ColumnHeader numeric>{text.unitPrice}</Table.ColumnHeader>
                <Table.ColumnHeader numeric>{text.lineTotal}</Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {order.lines.map((line, index) => (
                <Table.Row key={cartLineKey(line)}>
                  <Table.Cell>
                    <p>{lineName(line)}</p>
                    <p className="text-(length:--dimension-16) text-(--sf-account-muted)">
                      {text.code(line.sku)}
                    </p>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap tabular-nums" numeric>
                    {lineQuantity(line)}
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap tabular-nums" numeric>
                    {line.cut === undefined ? unitPrice(line) : "—"}
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap font-bold tabular-nums" numeric>
                    {lineTotal(index)}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
        <ul className="grid gap-(--dimension-24) xl:hidden">
          {order.lines.map((line, index) => (
            <li
              className="min-w-0 wrap-anywhere rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24) max-sm:p-(--dimension-16)"
              key={cartLineKey(line)}
            >
              <h3 className="font-bold">{lineName(line)}</h3>
              <p className="mt-(--dimension-8) text-(length:--dimension-16) text-(--sf-account-muted)">
                {text.code(line.sku)}
              </p>
              <dl className="mt-(--dimension-24) grid gap-(--dimension-8)">
                <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                  <dt>{text.quantity}</dt>
                  <dd className="tabular-nums">{lineQuantity(line)}</dd>
                </div>
                {line.cut === undefined && (
                  <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                    <dt>{text.unitPrice}</dt>
                    <dd className="tabular-nums">{unitPrice(line)}</dd>
                  </div>
                )}
                <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                  <dt>{text.lineTotal}</dt>
                  <dd className="font-bold tabular-nums">{lineTotal(index)}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
};
