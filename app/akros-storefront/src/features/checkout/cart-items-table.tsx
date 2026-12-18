"use client";

import StoreLink from "@/components/store-link";
import type { CSSProperties } from "react";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Link } from "@techsio/ui-kit/atoms/link";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Table } from "@techsio/ui-kit/organisms/table";
import { CartRemovalNotice } from "@/features/cart/cart-notifications";
import { useCart } from "@/features/cart/cart-provider";
import { cartLineKey, formatCartCut, getLineTotal } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { OrderQuantityField } from "@/features/cart/order-quantity-field";
import { isValidQuantity, quantityRule } from "@/features/cart/order-quantity";
import { formatCheckoutPrice } from "./checkout-format";
import { formatCartProductName } from "./cart-product-name";
import { useCartQuote } from "@/ontos/cart-revalidation";
import type { CartQuoteState } from "@/ontos/cart-revalidation";
import { useDictionary, useMoney } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { stockStatusLabel } from "@/lib/product-stock";

interface QuoteLineIssueBelowPackage {
  firstOrderableQuantity: number;
  stockOnHand: number;
  unit: string;
}

/** A blocked line in the shop's stock words where the issue is a stock state, else the issue's own short name. */
const blockedLabel = (
  cs: Dictionary,
  { belowPackage, code }: { belowPackage?: QuoteLineIssueBelowPackage; code: string },
) => {
  if (code === "AVAILABILITY_UNKNOWN") {
    return stockStatusLabel(cs, "unknown");
  }
  if (code === "OUT_OF_STOCK") {
    return belowPackage === undefined
      ? stockStatusLabel(cs, "out-of-stock")
      : stockStatusLabel(cs, "below-package", belowPackage, belowPackage.unit);
  }
  return (
    Object.entries(cs.cart.issue).find(([issueCode]) => issueCode === code)?.[1] ??
    cs.cart.lineState.blocked
  );
};

const quantityCharacterFormat = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 6 });

const LineAvailability = ({ line, quote }: { line: CartLine; quote: CartQuoteState | null }) => {
  const cs = useDictionary();
  const base =
    "text-(length:--sf-cart-secondary-size) font-(weight:--sf-cart-primary-weight) uppercase";
  if (line.cut !== undefined && line.cutQuote === undefined) {
    return <StatusText status="warning">{cs.cart.lineState.unchecked}</StatusText>;
  }
  if (quote?.enabled !== true) {
    return (
      <span className={`${base} text-(--color-fg-status-success)`}>
        {stockStatusLabel(cs, "in-stock")}
      </span>
    );
  }
  if (quote.status !== "ready") {
    return (
      <span className={`${base} text-(--color-fg-secondary)`} data-sf-line-state="unverified">
        {quote.status === "error" ? cs.cart.lineState.unchecked : cs.cart.lineState.checking}
      </span>
    );
  }
  const [issue] = quote.lineIssues(line.productId, line.variantId);
  if (issue !== undefined) {
    return (
      <span className={`${base} text-(--color-danger)`} data-sf-line-state="blocked">
        {blockedLabel(cs, issue)}
      </span>
    );
  }
  return (
    <span className={`${base} text-(--color-fg-status-success)`} data-sf-line-state="verified">
      {stockStatusLabel(cs, "in-stock")}
    </span>
  );
};

/** Quantity issues the line's own control already explains with its one-tap fix. */
const fixedByControl = new Set(["MINIMUM_QUANTITY", "PACKAGE_QUANTITY", "INSUFFICIENT_STOCK"]);

const lineMessages = <Issue extends { code: string }>(line: CartLine, issues: Issue[]) =>
  line.cut === undefined && !isValidQuantity(quantityRule(line), line.quantity)
    ? issues.filter((issue) => !fixedByControl.has(issue.code))
    : issues;

/** A cart line's quantity: the shared control, so an off-rule line gets its one-tap fix here. */
const CartQuantity = ({ line }: { line: CartLine }) => {
  const { dispatch } = useCart();
  const quantityStyle: CSSProperties & { "--sf-cart-quantity-characters": number } = {
    "--sf-cart-quantity-characters": Math.max(2, quantityCharacterFormat.format(line.quantity).length),
  };
  return (
    <div data-sf-cart-line-quantity style={quantityStyle}>
      <OrderQuantityField
        label={line.variantLabel ?? line.name}
        layout="cart"
        onValueChange={(quantity) =>
          dispatch({
            productId: line.productId,
            quantity,
            type: "set-quantity",
            variantId: line.variantId,
          })
        }
        rule={quantityRule(line)}
        value={line.quantity}
      />
    </div>
  );
};

interface ConfirmedLine {
  line: CartLine;
  /** The price OntOS confirmed for an earlier cart, shown while the current one is re-quoted. */
  updating: boolean;
}

/** `confirmed`: the owner confirmed this price for the current cart; `updating`: last confirmed, being re-quoted. */
const priceState = (confirmed: ConfirmedLine | null) => {
  if (confirmed === null) {
    return "unconfirmed";
  }
  return confirmed.updating ? "updating" : "confirmed";
};

/** The customer's own (Price Group) unit price excluding VAT, as OntOS confirmed it; blank space while it has none. */
const YourPrice = ({ confirmed }: { confirmed: ConfirmedLine | null }) => {
  const cs = useDictionary();
  const money = useMoney();
  const net = confirmed?.line.priceExcludingVatMinor;
  const shown = confirmed !== null && net !== undefined;
  return (
    <span
      aria-busy={confirmed?.updating === true}
      aria-hidden={!shown}
      className={`min-h-[1lh] basis-full text-(length:--sf-cart-secondary-size) text-(--color-fg-secondary) transition-opacity ${confirmed?.updating === true ? "opacity-60" : ""}`}
      data-sf-your-price={shown ? priceState(confirmed) : undefined}
    >
      {shown && (
        <>
          {cs.product.yourPrice} {formatCheckoutPrice(net, money)} {cs.product.excludingVat}
        </>
      )}
    </span>
  );
};

export const CartItemsTable = ({ showHeader = false }: { showHeader?: boolean }) => {
  const cs = useDictionary();
  const money = useMoney();
  const { cart, dispatch } = useCart();
  const quote = useCartQuote();

  const verified =
    quote?.enabled !== true ||
    (quote.status === "ready" && quote.quote?.canCheckout === true && !quote.quote.priceChanged);
  // While a changed cart is re-quoted, a line keeps the prices OntOS last confirmed for it, marked as updating (the
  // summary's rule, useServerTotals): never blank, never presented as confirmed. A new line has no confirmed price.
  const lastQuote = quote?.status === "checking" ? quote.lastQuote : null;
  const lastConfirmedLines =
    lastQuote?.canCheckout === true && !lastQuote.priceChanged ? lastQuote.cart.lines : [];
  const confirmedLine = (line: CartLine): { line: CartLine; updating: boolean } | null => {
    if (verified) {
      return { line, updating: false };
    }
    const last = lastConfirmedLines.find(
      (candidate) => cartLineKey(candidate) === cartLineKey(line),
    );
    return last === undefined ? null : { line: last, updating: true };
  };
  const linePrice = (line: CartLine) => {
    if (line.cut !== undefined && line.cutQuote === undefined) {
      return cs.cart.priceCheckNote;
    }
    const confirmed = confirmedLine(line);
    const total = confirmed === null ? null : getLineTotal(confirmed.line);
    return total === null ? "—" : formatCheckoutPrice(total, money);
  };
  const tableStyle: CSSProperties & { "--sf-cart-max-quantity-characters": number } = {
    "--sf-cart-max-quantity-characters": Math.max(
      2,
      ...cart.lines.map((line) => quantityCharacterFormat.format(line.quantity).length),
    ),
  };

  return (
    <div className="@container/sf-cart min-w-0 font-medium" data-sf-cart-items style={tableStyle}>
      <Table
        appearance="line"
        aria-label={cs.cart.itemsLabel}
        className="table-auto @max-sf-cart-wide/sf-cart:block @max-sf-cart-wide/sf-cart:[&_thead]:sr-only @max-sf-cart-wide/sf-cart:[&_tbody]:grid @max-sf-cart-wide/sf-cart:[&_td]:block @max-sf-cart-wide/sf-cart:[&_td]:w-auto! @max-sf-cart-wide/sf-cart:[&_td]:min-w-0 @max-sf-cart-wide/sf-cart:[&_td]:p-0! @max-sf-cart-wide/sf-cart:[&_td:first-child]:col-span-2 @max-sf-cart-wide/sf-cart:[&_td:last-child]:justify-self-end @max-sf-cart-narrow/sf-cart:[&_td:nth-child(2)]:col-span-2 @max-sf-cart-narrow/sf-cart:[&_td:nth-child(3)]:col-span-2 @max-sf-cart-narrow/sf-cart:[&_td:nth-child(3)]:justify-self-start"
        size="sm"
      >
        <Table.Header
          className={`${showHeader ? "" : "sr-only "}[&_th]:text-(length:--sf-cart-secondary-size)`}
        >
          <Table.Row>
            <Table.ColumnHeader scope="col">{cs.cart.item}</Table.ColumnHeader>
            <Table.ColumnHeader scope="col" style={{ width: "var(--sf-cart-stock-width)" }}>
              {cs.cart.availability}
            </Table.ColumnHeader>
            <Table.ColumnHeader
              align="center"
              scope="col"
              style={{ width: "var(--sf-cart-quantity-width)" }}
            >
              {cs.cart.quantity}
            </Table.ColumnHeader>
            <Table.ColumnHeader
              align="end"
              scope="col"
              style={{ width: "var(--sf-cart-price-width)" }}
            >
              {cs.cart.price}
            </Table.ColumnHeader>
            <Table.ColumnHeader
              align="end"
              scope="col"
              style={{ width: "var(--sf-cart-remove-width)" }}
            >
              <span className="sr-only">{cs.cart.remove}</span>
            </Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {cart.lines.map((line) => (
            <Table.Row
              className="@max-sf-cart-wide/sf-cart:grid @max-sf-cart-wide/sf-cart:grid-cols-[minmax(0,1fr)_auto] @max-sf-cart-wide/sf-cart:items-center @max-sf-cart-wide/sf-cart:gap-(--sf-cart-row-gap) @max-sf-cart-wide/sf-cart:py-(--dimension-16)"
              key={cartLineKey(line)}
            >
              <Table.Cell>
                <div className="sf-cart-row-content">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-(--sf-cart-detail-gap) gap-y-1 whitespace-normal">
                    <Link
                      as={StoreLink}
                      className="min-w-0 wrap-anywhere text-inherit no-underline"
                      href={`/produkt/${line.slug}`}
                      size="current"
                    >
                      {formatCartProductName(line.name)}
                    </Link>
                    {line.variantLabel !== undefined && line.variantLabel !== "" && (
                      <span className="wrap-anywhere text-(length:--sf-cart-secondary-size) text-(--color-fg-secondary)">
                        {line.variantLabel}
                      </span>
                    )}
                    {line.cut === undefined && line.yourPrice && (
                      <YourPrice confirmed={confirmedLine(line)} />
                    )}
                    {quote?.status === "ready" &&
                      lineMessages(line, quote.lineIssues(line.productId, line.variantId)).map((issue) => (
                        <span
                          className="basis-full wrap-anywhere text-(length:--sf-cart-secondary-size) text-(--color-danger)"
                          key={issue.message}
                        >
                          {issue.message}
                        </span>
                      ))}
                  </div>
                </div>
              </Table.Cell>
              <Table.Cell style={{ width: "var(--sf-cart-stock-width)" }}>
                <div className="sf-cart-row-content">
                  <LineAvailability line={line} quote={quote} />
                </div>
              </Table.Cell>
              <Table.Cell align="center" style={{ width: "var(--sf-cart-quantity-width)" }}>
                {line.cut === undefined ? (
                  <CartQuantity line={line} />
                ) : (
                  <span>{formatCartCut(line.cut, money.locale)}</span>
                )}
              </Table.Cell>
              <Table.Cell align="end" style={{ width: "var(--sf-cart-price-width)" }}>
                <div
                  aria-busy={confirmedLine(line)?.updating === true}
                  className="sf-cart-row-content min-w-0 justify-end @max-sf-cart-wide/sf-cart:justify-start @max-sf-cart-wide/sf-cart:text-left"
                  data-sf-line-price={priceState(confirmedLine(line))}
                >
                  <strong
                    className={`whitespace-normal font-(weight:--sf-cart-price-weight) transition-opacity ${confirmedLine(line)?.updating === true ? "opacity-60" : ""}`}
                  >
                    {linePrice(line)}
                  </strong>
                  {confirmedLine(line)?.updating === true && (
                    <span className="sr-only">{cs.checkout.totalsNote.updating}</span>
                  )}
                </div>
              </Table.Cell>
              <Table.Cell align="end" style={{ width: "var(--sf-cart-remove-width)" }}>
                <div className="sf-cart-row-content justify-end">
                  <ActionIcon
                    aria-label={cs.cart.removeItem(
                      line.cut === undefined
                        ? (line.variantLabel ?? line.name)
                        : `${line.variantLabel ?? line.name}, ${formatCartCut(line.cut, money.locale)}`,
                    )}
                    icon="token-icon-sf-checkout-remove"
                    onClick={() => dispatch({ lineKey: cartLineKey(line), type: "remove" })}
                    size="md"
                  />
                </div>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      <CartRemovalNotice />
    </div>
  );
};
