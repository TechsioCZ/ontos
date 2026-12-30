"use client";

import { useState } from "react";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { Table } from "@techsio/ui-kit/organisms/table";
import StoreLink from "@/components/store-link";
import { useDictionary, useMarket } from "@/ontos/market-context";
import { orderHref } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";
import { OrderAmount } from "./account-order-amount";
import { ReorderAction } from "./reorder-action";

export const orderLinkClass = "underline underline-offset-4 hover:no-underline";

const natural = new Intl.Collator("cs", { numeric: true });
const comparisons = {
  createdAt: (a: CustomerOrder, b: CustomerOrder) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt),
  items: (a: CustomerOrder, b: CustomerOrder) => a.lines.length - b.lines.length,
  number: (a: CustomerOrder, b: CustomerOrder) => natural.compare(a.number, b.number),
  status: (a: CustomerOrder, b: CustomerOrder) => natural.compare(a.status, b.status),
  totalMinor: (a: CustomerOrder, b: CustomerOrder) => a.totalMinor - b.totalMinor,
};
interface Sorting {
  readonly column: keyof typeof comparisons;
  readonly descending: boolean;
}

/** An amount sorts from the largest, anything else upwards; the third press returns to the newest orders first. */
const nextSorting = (
  current: Sorting | null,
  column: Sorting["column"],
  amount: boolean,
): Sorting | null => {
  if (current?.column !== column) {
    return { column, descending: amount };
  }
  return current.descending === amount ? { column, descending: !amount } : null;
};

const sortLook = (sorting: Sorting | null, column: Sorting["column"]) => {
  if (sorting?.column !== column) {
    return { icon: "icon-[mdi--unfold-more-horizontal]", order: "none" } as const;
  }
  return sorting.descending
    ? ({ icon: "token-icon-chevron-down", order: "descending" } as const)
    : ({ icon: "token-icon-chevron-up", order: "ascending" } as const);
};

const SortHeader = ({
  amount = false,
  column,
  label,
  onSort,
  sorting,
}: {
  amount?: boolean;
  column: Sorting["column"];
  label: string;
  onSort: (sorting: Sorting | null) => void;
  sorting: Sorting | null;
}) => {
  const { icon, order } = sortLook(sorting, column);
  return (
    <Table.ColumnHeader align={amount ? "end" : undefined} aria-sort={order}>
      <button
        className="inline-flex cursor-pointer items-center gap-100 whitespace-nowrap bg-transparent text-start select-none"
        onClick={() => {
          onSort(nextSorting(sorting, column, amount));
        }}
        type="button"
      >
        {label}
        <Icon
          className="text-data-table-sort-icon-fg data-[active=true]:text-data-table-sort-icon-fg-active"
          data-active={order !== "none"}
          icon={icon}
          size="current"
        />
      </button>
    </Table.ColumnHeader>
  );
};

/** The desktop table of one history page: at most 50 orders, so it needs no table engine. */
export const AccountOrdersTable = ({
  orders,
  totalLabel,
}: {
  orders: readonly CustomerOrder[];
  totalLabel: string;
}) => {
  const { orders: text, orderStatus } = useDictionary().account;
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  const [sorting, setSorting] = useState<Sorting | null>(null);
  const sort = { onSort: setSorting, sorting };
  const direction = sorting?.descending === true ? -1 : 1;
  const rows =
    sorting === null
      ? orders
      : orders.toSorted((a, b) => comparisons[sorting.column](a, b) * direction);
  return (
    <div className="isolate flex w-full flex-col overflow-hidden rounded-data-table border-(length:--border-width-data-table) border-data-table-border">
      <section aria-label={text.title} className="relative w-full overflow-auto">
        <Table appearance="line" size="sm">
          <Table.Header>
            <Table.Row>
              <SortHeader column="number" label={text.number} {...sort} />
              <SortHeader column="createdAt" label={text.date} {...sort} />
              <SortHeader amount column="items" label={text.items} {...sort} />
              <SortHeader amount column="totalMinor" label={totalLabel} {...sort} />
              <SortHeader column="status" label={text.state} {...sort} />
              <Table.ColumnHeader className="whitespace-nowrap">{text.actions}</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((order) => (
              <Table.Row key={order.id}>
                <Table.Cell>
                  <StoreLink className={orderLinkClass} href={orderHref(order)}>
                    {order.number}
                  </StoreLink>
                </Table.Cell>
                <Table.Cell>
                  {new Date(order.createdAt).toLocaleDateString(locale, {
                    timeZone: "Europe/Prague",
                  })}
                </Table.Cell>
                <Table.Cell align="end">
                  <span className="tabular-nums">{order.lines.length}</span>
                </Table.Cell>
                <Table.Cell align="end">
                  <OrderAmount order={order} />
                </Table.Cell>
                <Table.Cell>{orderStatus[order.status]}</Table.Cell>
                <Table.Cell>
                  <div className="sf-order-actions">
                    <ReorderAction
                      lineCount={order.lines.length}
                      orderId={order.id}
                      orderNumber={order.number}
                    />
                    <StoreLink className={orderLinkClass} href={orderHref(order)}>
                      {text.open}
                      <span className="sr-only"> {text.openOrder(order.number)}</span>
                    </StoreLink>
                  </div>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </section>
    </div>
  );
};
