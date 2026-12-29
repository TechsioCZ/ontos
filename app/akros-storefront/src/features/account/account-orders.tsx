"use client";

import { useState } from "react";
import StoreLink from "@/components/store-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { FormInput } from "@/components/form-controls";
import { DataTable } from "@techsio/ui-kit/organisms/data-table";
import type { ColumnDef } from "@techsio/ui-kit/organisms/data-table";
import { useBrand } from "@/brand/brand-context";
import { receiptFreight } from "@/features/checkout/receipt-freight";
import { AccountHeading } from "./account-content";
import { ReorderAction } from "./reorder-action";
import { CheckoutSelect } from "@/features/checkout/checkout-select";
import type { Dictionary } from "@/i18n";
import { OrderAmount } from "./account-order-amount";
import { useDictionary, useMarket } from "@/ontos/market-context";
import { orderHref, orderStatuses } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";

const PAGE_SIZE = 50;
const linkClass = "underline underline-offset-4 hover:no-underline";
/** Calendar month of an order in the browser's time zone (`2026-10`), matching the shown date. */
const orderMonth = (order: CustomerOrder) => {
  const date = new Date(order.createdAt);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};

type OrderCellProps = Parameters<Exclude<ColumnDef<CustomerOrder>["cell"], string | undefined>>[0];

const OrderNumberCell = ({ row: { original: order } }: OrderCellProps) => (
  <StoreLink className={linkClass} href={orderHref(order)}>
    {order.number}
  </StoreLink>
);

const OrderDateCell = ({ row: { original: order } }: OrderCellProps) => {
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  return new Date(order.createdAt).toLocaleDateString(locale, { timeZone: "Europe/Prague" });
};

const OrderItemsCell = ({ row: { original: order } }: OrderCellProps) => (
  <span className="tabular-nums">{order.lines.length}</span>
);

const OrderTotalCell = ({ row: { original: order } }: OrderCellProps) => (
  <OrderAmount order={order} />
);

const OrderStatusCell = ({ row: { original: order } }: OrderCellProps) =>
  useDictionary().account.orderStatus[order.status];

const OrderActionsCell = ({ row: { original: order } }: OrderCellProps) => {
  const text = useDictionary().account.orders;
  return (
    <div className="sf-order-actions">
      <ReorderAction lineCount={order.lines.length} orderId={order.id} orderNumber={order.number} />
      <StoreLink className={linkClass} href={orderHref(order)}>
        {text.open}
        <span className="sr-only"> {text.openOrder(order.number)}</span>
      </StoreLink>
    </div>
  );
};

const orderMonths = (orders: CustomerOrder[], locale: string) => {
  const monthLabel = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" });
  return [...new Set(orders.map(orderMonth))]
    .toSorted()
    .toReversed()
    .map((value) => {
      const [year, monthNumber] = value.split("-").map(Number);
      const label = monthLabel.format(new Date(year, monthNumber - 1, 1));
      return { label: label.charAt(0).toLocaleUpperCase(locale) + label.slice(1), value };
    });
};

const orderColumns = (text: Dictionary["account"]["orders"]): ColumnDef<CustomerOrder>[] => [
  { accessorKey: "number", cell: OrderNumberCell, header: text.number },
  { accessorKey: "createdAt", cell: OrderDateCell, header: text.date },
  {
    accessorFn: (order) => order.lines.length,
    cell: OrderItemsCell,
    header: text.items,
    id: "items",
    meta: { align: "end" },
  },
  {
    accessorKey: "totalMinor",
    cell: OrderTotalCell,
    header: text.total,
    meta: { align: "end" },
  },
  { accessorKey: "status", cell: OrderStatusCell, header: text.state },
  { cell: OrderActionsCell, enableSorting: false, header: text.actions, id: "actions" },
];

export const AccountOrders = ({
  offset = 0,
  orders,
  total,
}: {
  offset?: number;
  orders: CustomerOrder[];
  total: number;
}) => {
  const cs = useDictionary();
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  const text = cs.account.orders;
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [month, setMonth] = useState("all");
  const formatDate = (order: CustomerOrder) =>
    new Date(order.createdAt).toLocaleDateString(locale, { timeZone: "Europe/Prague" });
  const months = orderMonths(orders, locale);
  const brand = useBrand();
  const hasPendingFreight = orders.some(
    (order) => receiptFreight(brand.id, order)?.pending === true,
  );
  const columns = orderColumns(hasPendingFreight ? { ...text, total: cs.product.price } : text);
  const visible = orders.filter(
    (order) =>
      order.number.toLowerCase().includes(query.trim().toLowerCase()) &&
      (status === "all" || status === order.status) &&
      (month === "all" || orderMonth(order) === month),
  );
  const filtered = Boolean(query || status !== "all" || month !== "all");
  const clear = () => {
    setQuery("");
    setStatus("all");
    setMonth("all");
  };
  const latest = offset === 0 ? orders[0] : undefined;
  return (
    <>
      <AccountHeading description={text.description} title={text.title}>
        {latest && (
          <LinkButton
            appearance="outline"
            as={StoreLink}
            data-account-action
            href={`/sledovani-zasilky?order=${encodeURIComponent(latest.id)}`}
            severity="secondary"
            size="sm"
          >
            {text.trackLatest}
          </LinkButton>
        )}
      </AccountHeading>
      {orders.length > 0 && (
        <div className="grid gap-(--dimension-24) rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24) md:grid-cols-3 max-sm:p-(--dimension-16)">
          <FormInput
            id="account-order-search"
            label={text.search}
            onChange={(event) => setQuery(event.target.value)}
            size="sm"
            type="search"
            value={query}
          />
          <CheckoutSelect
            id="account-order-month"
            items={[{ label: text.allPeriods, value: "all" }, ...months]}
            label={text.period}
            onChange={setMonth}
            value={month}
          />
          <CheckoutSelect
            id="account-order-status"
            items={[
              { label: text.allStatuses, value: "all" },
              ...orderStatuses.map((value) => ({ label: cs.account.orderStatus[value], value })),
            ]}
            label={text.status}
            onChange={setStatus}
            value={status}
          />
        </div>
      )}
      <div className="my-(--dimension-24) flex flex-wrap items-center justify-between gap-(--dimension-16)">
        <output className="text-(length:--dimension-16) text-(--sf-account-muted)">
          {text.shown(visible.length, total)}
          {total > orders.length && ` · ${text.pageFiltersNote}`}
        </output>
        {filtered && (
          <Button className="underline" onClick={clear} size="sm" unstyled>
            {text.clearFilters}
          </Button>
        )}
      </div>
      {orders.length === 0 && (
        <p className="rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24)">
          {text.empty}
        </p>
      )}
      {orders.length > 0 && visible.length === 0 && (
        <div className="rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24)">
          <h2 className="font-bold">{text.noMatchTitle}</h2>
          <p className="mt-(--dimension-8)">{text.noMatchText}</p>
        </div>
      )}
      {visible.length > 0 && (
        <>
          <div className="hidden min-w-0 xl:block" data-account-table>
            <DataTable
              appearance="line"
              columns={columns}
              data={visible}
              enableSorting
              size="sm"
              translations={{ emptyTitle: text.noMatchTitle }}
            />
          </div>
          <ul
            className="grid gap-(--dimension-24) md:grid-cols-2 xl:hidden"
            data-account-order-cards
          >
            {visible.map((order) => (
              <li
                className="min-w-0 rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-24) max-sm:p-(--dimension-16)"
                key={order.id}
              >
                <h2 className="font-bold">
                  <StoreLink className={linkClass} href={orderHref(order)}>
                    {order.number}
                  </StoreLink>
                </h2>
                <p className="mt-(--dimension-8) text-(--sf-account-muted)">{formatDate(order)}</p>
                <dl className="my-(--dimension-24) grid gap-(--dimension-8)">
                  <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                    <dt>{text.items}</dt>
                    <dd className="tabular-nums">{order.lines.length}</dd>
                  </div>
                  <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                    <OrderAmount label={text.total} order={order} />
                  </div>
                  <div className="flex flex-wrap justify-between gap-(--dimension-8)">
                    <dt>{text.state}</dt>
                    <dd>{cs.account.orderStatus[order.status]}</dd>
                  </div>
                </dl>
                <div className="sf-order-actions">
                  <ReorderAction
                    lineCount={order.lines.length}
                    orderId={order.id}
                    orderNumber={order.number}
                  />
                  <LinkButton
                    appearance="outline"
                    as={StoreLink}
                    data-account-action
                    href={orderHref(order)}
                    severity="secondary"
                    size="sm"
                  >
                    {text.detail}
                  </LinkButton>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {(offset > 0 || offset + orders.length < total) && (
        <nav aria-label={text.pages} className="mt-(--dimension-24) flex gap-(--dimension-24)">
          {offset > 0 && (
            <StoreLink
              className={linkClass}
              href={`/historie-objednavek?offset=${Math.max(0, offset - PAGE_SIZE)}`}
            >
              {text.newer}
            </StoreLink>
          )}
          {offset + orders.length < total && (
            <StoreLink
              className={linkClass}
              href={`/historie-objednavek?offset=${offset + PAGE_SIZE}`}
            >
              {text.older}
            </StoreLink>
          )}
        </nav>
      )}
    </>
  );
};
