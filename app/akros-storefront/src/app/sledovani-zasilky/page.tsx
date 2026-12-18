import { Schema } from "effect";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import StoreLink from "@/components/store-link";
import { AccountShell } from "@/components/account-shell";
import { AccountHeading, AccountPanel } from "@/features/account/account-content";
import { OrderShipments } from "@/features/account/order-erp-follow-up";
import { requireCustomerAccount } from "@/ontos/account";
import { getDictionary } from "@/ontos/active-market";
import { readCustomerOrders } from "@/ontos/customer-orders";
import type { Dictionary } from "@/i18n";
import { orderHref, orderStatuses } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";

export const dynamic = "force-dynamic";
export const generateMetadata = async (): Promise<Metadata> => {
  const { tracking } = await getDictionary();
  return { title: tracking.title };
};

const isOrderStatus = Schema.is(Schema.Literals(orderStatuses));
const statusLabel = (copy: Dictionary["tracking"], status: string) =>
  isOrderStatus(status) ? copy.statuses[status] : status;

const renderHistory = (order: CustomerOrder, copy: Dictionary["tracking"]) => {
  const seen = new Map<string, number>();
  const entries = [];
  for (const event of order.history ?? []) {
    if (event.kind !== "CREATED" && event.kind !== "STATUS") {
      continue;
    }
    const { after, at, before, kind, reason } = event;
    const identity = JSON.stringify([at, kind, before, after, reason]);
    const occurrence = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, occurrence);
    entries.push(
      <li
        className="border-b border-(--sf-account-list-divider) pb-6"
        key={`${identity}:${occurrence}`}
      >
        <time className="font-bold" dateTime={at}>
          {new Date(at).toLocaleString(copy.dateLocale, { timeZone: "Europe/Prague" })}
        </time>
        <p>
          {before !== undefined && before !== "" ? `${statusLabel(copy, before)} → ` : ""}
          {after !== undefined && after !== "" ? statusLabel(copy, after) : ""}
        </p>
        {reason !== undefined && reason !== "" && <p>{reason}</p>}
      </li>,
    );
  }
  return entries;
};

const TrackingPage = async ({ searchParams }: { searchParams: Promise<{ order?: string }> }) => {
  const [account, dictionary] = await Promise.all([requireCustomerAccount(), getDictionary()]);
  const copy = dictionary.tracking;
  const { order: id } = await searchParams;
  const { orders } = await readCustomerOrders(account, id);
  const order = orders.at(0);
  if (id !== undefined && id !== "" && order === undefined) {
    notFound();
  }
  const history = order === undefined ? [] : renderHistory(order, copy);
  return (
    <AccountShell active="tracking">
      <AccountHeading
        description={
          order === undefined
            ? copy.noOrders
            : `${order.number} · ${statusLabel(copy, order.status)}`
        }
        title={copy.title}
      >
        {order !== undefined && (
          <StoreLink className="underline" href={orderHref(order)}>
            {copy.details}
          </StoreLink>
        )}
      </AccountHeading>
      {order !== undefined && (order.erpState?.shipments?.length ?? 0) > 0 && (
        <div className="mb-(--dimension-32)">
          <OrderShipments
            copy={dictionary.account.orderDetail}
            locale={copy.dateLocale}
            order={order}
          />
        </div>
      )}
      {order !== undefined && (
        <AccountPanel title={copy.historyHeading}>
          <p className="mb-6">{copy.historyNote}</p>
          <ol className="grid gap-6">{history}</ol>
          {history.length === 0 && <p>{copy.noHistory}</p>}
        </AccountPanel>
      )}
    </AccountShell>
  );
};

export default TrackingPage;
