"use client";

import NextImage from "next/image";
import NextLink from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Link } from "@/features/plain-link";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { ProductCard } from "@techsio/ui-kit/molecules/product-card";
import { TotalsSummary } from "@techsio/ui-kit/molecules/totals-summary";
import type { Dictionary } from "@/i18n";
import type { CustomerOrder, CustomerOrdersView } from "@/ontos/customer-orders";
import { customerOrderKey, customerOrdersHref, readOrders } from "@/ontos/customer-orders-client";
import { usePortalAuth } from "./auth-view";
import { useAccountRead } from "./account-reads";
import { CustomerOrderStatus } from "./customer-orders-panel";
import { customerOrderDate } from "./customer-order-date";
import { formatMarketAmount } from "./price-props";

type Detail = NonNullable<CustomerOrder["detail"]>;
const OrderAddress = ({ address }: { address: NonNullable<Detail["deliveryAddress"]> }) => (
  <p className="text-sm text-fg-secondary">
    {address.street}
    <br />
    {address.postalCode} {address.city}
    <br />
    {address.country}
  </p>
);
export const CustomerOrderContent = ({
  dictionary: d,
  locale,
  order,
}: {
  dictionary: Dictionary;
  locale: string;
  order: CustomerOrder;
}) => {
  const { detail } = order;
  if (detail === null) {
    return <p>{d.accountPage.notFound}</p>;
  }
  const money = (amount: number) => formatMarketAmount(amount, locale, order.currency);
  const { shipping } = order;
  return (
    <>
      <div className="flex flex-col flex-wrap items-start justify-between gap-2 md:flex-row">
        <div className="min-w-0">
          <h1 className="text-xl leading-n1-copy font-bold wrap-break-word">
            {d.accountPage.orderNumber} {order.number}
          </h1>
          <p className="text-sm text-fg-secondary">
            {customerOrderDate(order.createdAt, locale, d.accountPage.unknown, "longDate")}
          </p>
        </div>
        <CustomerOrderStatus dictionary={d} status={order.status} />
      </div>
      <section className="flex flex-col gap-3">
        <h2 className="text-lg leading-n1-copy font-bold">{d.accountPage.orderedProducts}</h2>
        <div className="n1-order-items grid min-w-0 gap-3 md:grid-cols-3">
          {detail.lines.map((line) => {
            const product = order.productPresentation?.find(
              (item) => item.productId === line.productId,
            );
            const image = product?.image ?? "";
            const quantity = <Badge severity="secondary" size="sm">{`${line.quantity}×`}</Badge>;
            return (
              <ProductCard
                key={`${line.productId}-${line.variantId ?? ""}-${line.sku}`}
                layout="column"
                shadow={false}
              >
                {image === "" ? (
                  <div>{quantity}</div>
                ) : (
                  <div className="relative -mx-2 -mt-2 aspect-square">
                    <ProductCard.Image
                      alt=""
                      as={NextImage}
                      fill
                      objectFit="contain"
                      sizes="(max-width: 767px) calc(100vw - 64px), 320px"
                      src={image}
                    />
                    <div className="absolute top-2 right-2">{quantity}</div>
                  </div>
                )}
                <ProductCard.Name>
                  {product === undefined ? (
                    line.productName
                  ) : (
                    <Link
                      as={NextLink}
                      className="underline"
                      href={`/${locale}/produkt/${encodeURIComponent(product.slug)}`}
                    >
                      {line.productName}
                    </Link>
                  )}
                </ProductCard.Name>
                {line.variantName !== undefined && line.variantName !== "" && (
                  <p className="text-sm text-fg-secondary">{line.variantName}</p>
                )}
                <div>
                  <p className="text-xs text-fg-secondary">{d.accountPage.unitPrice}</p>
                  <ProductCard.Price>
                    {order.pricesIncludeVat === true
                      ? money(line.unitPriceMinor)
                      : d.priceExcludingVat.replace("{amount}", () => money(line.unitPriceMinor))}
                  </ProductCard.Price>
                </div>
              </ProductCard>
            );
          })}
        </div>
      </section>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <section className="n1-order-totals flex min-w-0 flex-col gap-2 rounded-xs border border-border-secondary p-4">
          <h2 className="text-lg leading-n1-copy font-semibold">{d.accountPage.paymentSummary}</h2>
          <TotalsSummary
            rows={[
              {
                id: "net",
                label: d.accountPage.net,
                value: money(order.totalMinor - order.totalVatMinor),
              },
              { id: "vat", label: d.accountPage.vat, value: money(order.totalVatMinor) },
              {
                id: "shipping",
                label:
                  shipping === null || shipping.label.trim() === ""
                    ? d.accountPage.shipping
                    : d.accountPage.shippingWithMethod.replace("{method}", () => shipping.label),
                value:
                  order.shipping === null
                    ? d.accountPage.unknown
                    : money(order.shipping.priceMinor),
              },
            ]}
            totalLabel={d.accountPage.total}
            totalValue={money(order.totalMinor)}
          />
        </section>
        <section className="flex min-w-0 flex-col gap-2 rounded-xs border border-border-secondary p-4">
          <h2 className="text-lg leading-n1-copy font-semibold">{d.accountPage.orderDetails}</h2>
          <div>
            <p className="text-xs text-fg-secondary">{d.accountPage.orderId}</p>
            <p className="text-sm wrap-break-word">{order.id}</p>
          </div>
          <div>
            <p className="text-xs text-fg-secondary">{d.accountPage.createdAtDetail}</p>
            <p className="text-sm">
              {customerOrderDate(order.createdAt, locale, d.accountPage.unknown, "dateTime")}
            </p>
          </div>
          {order.updatedAt !== null && (
            <div>
              <p className="text-xs text-fg-secondary">{d.accountPage.updatedAt}</p>
              <p className="text-sm">
                {customerOrderDate(order.updatedAt, locale, d.accountPage.unknown, "dateTime")}
              </p>
            </div>
          )}
          {detail.contact !== null && (
            <div>
              <p className="text-xs text-fg-secondary">{d.accountPage.contact}</p>
              <p className="text-sm wrap-break-word">
                {detail.contact.name}
                <br />
                {detail.contact.email}
                {detail.contact.phone !== undefined && detail.contact.phone !== "" && (
                  <>
                    <br />
                    {detail.contact.phone}
                  </>
                )}
              </p>
            </div>
          )}
        </section>
        {detail.billingAddress !== null && (
          <section className="flex min-w-0 flex-col gap-2 rounded-xs border border-border-secondary p-4">
            <h2 className="text-lg leading-n1-copy font-semibold">
              {d.accountPage.billingAddress}
            </h2>
            <OrderAddress address={detail.billingAddress} />
          </section>
        )}
        {detail.deliveryAddress !== null && (
          <section className="flex min-w-0 flex-col gap-2 rounded-xs border border-border-secondary p-4">
            <h2 className="text-lg leading-n1-copy font-semibold">
              {d.accountPage.deliveryAddress}
            </h2>
            <OrderAddress address={detail.deliveryAddress} />
          </section>
        )}
        {detail.note !== null && detail.note !== "" && (
          <section className="flex min-w-0 flex-col gap-2 rounded-xs border border-border-secondary p-4">
            <h2 className="text-lg leading-n1-copy font-semibold">{d.accountPage.note}</h2>
            <p className="text-sm whitespace-pre-wrap wrap-break-word">{detail.note}</p>
          </section>
        )}
      </div>
    </>
  );
};

const useOrderDetail = (
  initial: CustomerOrdersView | null,
  locale: string,
  orderId: string | undefined,
) => {
  const auth = usePortalAuth({ mode: "login" });
  const router = useRouter();
  const ready = initial?.state === "ready" ? initial : undefined;
  const viewerEmail = ready?.viewerEmail ?? null;
  const email = auth.outcome.state === "admitted" ? auth.outcome.email : null;
  const id = orderId ?? ready?.data.orders[0]?.id ?? "";
  const authReady = auth.loaded && !auth.pending;
  const orderRead = useAccountRead(
    auth.accountReads.orders,
    customerOrderKey(locale, id),
    id !== "" && email !== null && authReady,
    () => readOrders(locale, { orderId: id }, email ?? ""),
    viewerEmail === email ? ready : undefined,
  );
  const state =
    orderRead.state.state === "loading" && initial?.state !== "ready"
      ? (initial ?? orderRead.state)
      : orderRead.state;
  useEffect(() => {
    if (
      authReady &&
      ((viewerEmail !== null && viewerEmail !== email) ||
        (initial?.state === "anonymous" && email !== null))
    ) {
      router.refresh();
    }
  }, [authReady, email, initial?.state, router, viewerEmail]);
  const handleReload = id === "" ? () => router.refresh() : orderRead.refresh;
  return { auth, email, handleReload, state, viewerEmail };
};

export const CustomerOrderDetailView = ({
  dictionary: d,
  initial,
  locale,
  orderId,
}: {
  dictionary: Dictionary;
  initial: CustomerOrdersView | null;
  locale: string;
  orderId?: string;
}) => {
  const { auth, email, handleReload, state, viewerEmail } = useOrderDetail(
    initial,
    locale,
    orderId,
  );
  let body;
  if (
    !auth.loaded ||
    auth.pending ||
    (initial?.state === "ready" && email !== null && email !== viewerEmail)
  ) {
    body = <output>{d.accountPage.loading}</output>;
  } else if (email === null) {
    body = (
      <div className="flex flex-col items-start gap-4">
        <p>{d.accountPage.anonymous}</p>
        <LinkButton
          appearance="solid"
          as={NextLink}
          href={`/${locale}/prihlaseni`}
          severity="primary"
          size="md"
        >
          {d.accountPage.login}
        </LinkButton>
      </div>
    );
  } else if (state.state === "loading") {
    body = <output>{d.accountPage.loading}</output>;
  } else if (state.state === "ready") {
    const [order] = state.data.orders;
    body =
      order === undefined ? (
        <p>{d.accountPage.notFound}</p>
      ) : (
        <CustomerOrderContent dictionary={d} locale={locale} order={order} />
      );
  } else {
    body = (
      <div className="flex flex-col items-start gap-4">
        <output>
          {state.state === "forbidden" ? d.accountPage.forbidden : d.accountPage.ordersUnavailable}
        </output>
        <Button appearance="outline" onClick={handleReload} severity="secondary" size="md">
          {d.accountPage.reload}
        </Button>
      </div>
    );
  }
  return (
    <article className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-8 py-4 md:py-8">
      <div className="flex items-center gap-2">
        <Icon icon="icon-[mdi--arrow-left]" size="sm" />
        <Link as={NextLink} href={customerOrdersHref(locale)} prefetch>
          {d.accountPage.backToOrders}
        </Link>
      </div>
      {body}
    </article>
  );
};
