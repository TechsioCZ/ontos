"use client";

import StoreLink from "@/components/store-link";
import { useId, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Link } from "@techsio/ui-kit/atoms/link";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Table } from "@techsio/ui-kit/organisms/table";
import { CartRemovalNotice } from "@/features/cart/cart-notifications";
import { useCart } from "@/features/cart/cart-provider";
import {
  cartLineKey,
  formatCartCut,
  getLineNet,
  getLineTotal,
  getMaximumOrderQuantity,
  getPriceRise,
  stockSplit,
  typedOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { useStockLimit } from "@/features/cart/stock-limit";
import { formatCheckoutPrice } from "./checkout-format";
import { formatCartProductName } from "./cart-product-name";
import { hasVerifiedPrices } from "@/ontos/cart-quote";
import { useCartQuote } from "@/ontos/cart-revalidation";
import type { CartQuoteState } from "@/ontos/cart-revalidation";
import { displayedAmounts } from "@/lib/product-price";
import { formatPrice } from "@/lib/format";
import { useBackorders, useDictionary, useMarket, useMoney } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { showsWarehouseDetails, stockStatusLabel } from "@/lib/product-stock";

interface QuoteLineIssueBelowPackage {
  firstOrderableQuantity: number;
  stockOnHand: number;
  unit: string;
}

/** A blocked line in the shop's stock words where the issue is a stock state, else the issue's own short name. */
const blockedLabel = (
  cs: Dictionary,
  { belowPackage, code }: { belowPackage?: QuoteLineIssueBelowPackage; code: string },
  showExactStock: boolean,
) => {
  if (code === "AVAILABILITY_UNKNOWN") {
    return stockStatusLabel(cs, "unknown");
  }
  if (code === "OUT_OF_STOCK") {
    if (!showExactStock) {
      return belowPackage !== undefined && belowPackage.stockOnHand > 0
        ? cs.product.partialStock
        : cs.product.onOrder;
    }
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
  const backorders = useBackorders();
  const channel = useMarket();
  const showExactStock = showsWarehouseDetails(channel);
  const { locale } = useMoney();
  const base =
    "text-(length:--sf-cart-secondary-size) font-(weight:--sf-cart-primary-weight) uppercase";
  if (line.cut !== undefined && line.cutQuote === undefined) {
    return <StatusText status="warning">{cs.cart.lineState.unchecked}</StatusText>;
  }
  if (quote?.enabled === true && quote.status !== "ready") {
    return (
      <span className={`${base} text-(--color-fg-secondary)`} data-sf-line-state="unverified">
        {quote.status === "error" ? cs.cart.lineState.unchecked : cs.cart.lineState.checking}
      </span>
    );
  }
  const [issue] = quote?.enabled === true ? quote.lineIssues(line.productId, line.variantId) : [];
  if (issue !== undefined) {
    return (
      <span className={`${base} text-(--color-danger)`} data-sf-line-state="blocked">
        {blockedLabel(cs, issue, showExactStock)}
      </span>
    );
  }
  const split = stockSplit(line);
  if (backorders && line.cut === undefined && split.backordered > 0) {
    if (!showExactStock) {
      return (
        <StatusText data-sf-line-state="backorder" size="sm" status="warning">
          {split.available > 0 ? cs.product.partialStock : cs.product.onOrder}
        </StatusText>
      );
    }
    const format = (count: number) => count.toLocaleString(locale, { maximumFractionDigits: 6 });
    return (
      <StatusText data-sf-line-state="backorder" size="sm" status="warning">
        {cs.cart.backorder(format(split.available), format(split.backordered), line.unit)}
      </StatusText>
    );
  }
  return (
    <span className={`${base} text-(--color-fg-status-success)`} data-sf-line-state="verified">
      {stockStatusLabel(cs, "in-stock")}
    </span>
  );
};

const CartQuantity = ({ line }: { line: CartLine }) => {
  const cs = useDictionary();
  const { locale } = useMoney();
  const id = useId();
  const { dispatch } = useCart();
  const [draftQuantity, setDraftQuantity] = useState<number | null>(null);
  const [adjustedFrom, setAdjustedFrom] = useState<number | null>(null);
  const typing = useRef(false);
  const backorders = useBackorders();
  const maximum = getMaximumOrderQuantity(line, backorders);
  const [stockLimited, trackStockLimit] = useStockLimit(maximum);
  const step = line.quantityStep ?? line.minimumQuantity;
  const formatQuantity = (quantity: number) =>
    quantity.toLocaleString(locale, { maximumFractionDigits: 6 });
  const atLimit =
    !backorders && maximum > 0 && Math.max(line.quantity, draftQuantity ?? 0) >= maximum;
  const commit = (quantity: number) =>
    dispatch({
      productId: line.productId,
      quantity,
      type: "set-quantity",
      variantId: line.variantId,
    });
  const commitDraft = () => {
    if (draftQuantity === 0) {
      dispatch({ lineKey: cartLineKey(line), type: "remove" });
      return;
    }
    if (draftQuantity !== null) {
      const quantity = typedOrderQuantity(line, draftQuantity, backorders);
      if (quantity !== undefined) {
        if (quantity !== line.quantity) {
          commit(quantity);
        }
        if (quantity !== draftQuantity) {
          setAdjustedFrom(draftQuantity);
        }
      }
    }
    setDraftQuantity(null);
  };
  let quantityCopy = line.unit;
  if (adjustedFrom !== null) {
    quantityCopy = cs.cart.quantityAdjusted(
      formatQuantity(adjustedFrom),
      formatQuantity(line.quantity),
      line.unit,
    );
  } else if (step !== 1) {
    quantityCopy = cs.cart.quantityStep(formatQuantity(step), line.unit);
  }
  const quantityStyle: CSSProperties & { "--sf-cart-quantity-characters": number } = {
    "--sf-cart-quantity-characters": Math.max(
      2,
      quantityCharacterFormat.format(
        draftQuantity === null || Number.isNaN(draftQuantity) ? line.quantity : draftQuantity,
      ).length,
    ),
  };
  return (
    <div data-sf-cart-line-quantity>
      <NumericInput
        allowMouseWheel={false}
        clampValueOnBlur={false}
        formatOptions={{ maximumFractionDigits: 6 }}
        id={id}
        locale="cs-CZ"
        max={maximum}
        min={typedOrderQuantity(line, line.minimumQuantity, backorders) ?? line.minimumQuantity}
        onBlur={commitDraft}
        onChange={(quantity) => {
          // An emptied field reports NaN. Keep it as the draft, so the field stays empty while the shopper retypes;
          // blur then restores the cart quantity.
          setDraftQuantity(quantity);
          setAdjustedFrom(null);
          trackStockLimit(quantity);
          // Steppers commit immediately; a valid prefix of a typed value ("1" in "1,5 ks") must not.
          if (!typing.current && typedOrderQuantity(line, quantity, backorders) === quantity) {
            commit(quantity);
          }
          typing.current = false;
        }}
        size="sm"
        step={step}
        value={draftQuantity ?? line.quantity}
      >
        <NumericInput.Control data-sf-cart-quantity style={quantityStyle}>
          <NumericInput.DecrementTrigger
            aria-label={cs.cart.decrementQuantityOf(line.variantLabel ?? line.name)}
            icon="token-icon-minus"
          />
          <NumericInput.Input
            aria-describedby={`${id}-quantity-details`}
            aria-label={cs.cart.quantityOf(line.variantLabel ?? line.name)}
            onInputCapture={() => {
              typing.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitDraft();
              }
            }}
          />
          <NumericInput.IncrementTrigger
            aria-label={cs.cart.incrementQuantityOf(line.variantLabel ?? line.name)}
            icon="token-icon-plus"
            title={
              atLimit ? cs.cart.quantityStockLimit(formatQuantity(maximum), line.unit) : undefined
            }
          />
        </NumericInput.Control>
      </NumericInput>
      {stockLimited ? (
        // A new announced element (not the details changing role), so assistive tech reads it out.
        <StatusText
          data-sf-cart-quantity-details
          id={`${id}-quantity-details`}
          key="stock-limit"
          size="sm"
          status="warning"
        >
          {backorders
            ? cs.cart.orderLimit(formatQuantity(maximum), line.unit)
            : cs.cart.quantityStockLimit(formatQuantity(maximum), line.unit)}
        </StatusText>
      ) : (
        <StatusText
          data-sf-cart-quantity-details
          id={`${id}-quantity-details`}
          key={adjustedFrom === null ? "details" : "adjusted"}
          size="sm"
          status={adjustedFrom === null ? undefined : "warning"}
        >
          <span data-sf-cart-quantity-copy>
            <span>{quantityCopy}</span>
            {atLimit && (
              <span className="sr-only">
                {cs.cart.quantityStockLimit(formatQuantity(maximum), line.unit)}
              </span>
            )}
          </span>
        </StatusText>
      )}
    </div>
  );
};

interface ConfirmedLine {
  line: CartLine;
  /** The price OntOS confirmed for an earlier cart, shown while the current one is re-quoted. */
  updating: boolean;
}

/** A price OntOS last confirmed for an earlier cart, shown dimmed while the current one is re-quoted. */
const updatingClass = "opacity-60";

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
  const showDecimals = useBackorders();
  const net = confirmed?.line.priceExcludingVatMinor;
  const shown = confirmed !== null && net !== undefined;
  return (
    <span
      aria-busy={confirmed?.updating === true}
      aria-hidden={!shown}
      className={`min-h-[1lh] basis-full text-(length:--sf-cart-secondary-size) text-(--color-fg-secondary) transition-opacity ${confirmed?.updating === true ? updatingClass : ""}`}
      data-sf-your-price={shown ? priceState(confirmed) : undefined}
    >
      {shown && (
        <>
          {cs.product.yourPrice}{" "}
          {showDecimals ? formatPrice(net, money) : formatCheckoutPrice(net, money)}{" "}
          {cs.product.excludingVat}
        </>
      )}
    </span>
  );
};

/** The quantity break OntOS confirmed the line's unit price at ("Množstevní cena od 1 000 ks"); nothing without one. */
const QuantityPrice = ({ confirmed }: { confirmed: ConfirmedLine | null }) => {
  const cs = useDictionary();
  const money = useMoney();
  const from = confirmed?.line.quantityPriceFrom;
  if (confirmed === null || from === undefined) {
    return null;
  }
  return (
    <span
      aria-busy={confirmed.updating}
      className={`basis-full text-(length:--sf-cart-secondary-size) text-(--color-success) transition-opacity ${confirmed.updating ? updatingClass : ""}`}
      data-sf-quantity-price={priceState(confirmed)}
    >
      {cs.cart.quantityPriceFrom(from.toLocaleString(money.locale), confirmed.line.unit)}
    </span>
  );
};

/** The shop raised the line's price since the customer last changed the cart; the cart already charges the new one. */
const PriceRise = ({ line, quote }: { line: CartLine; quote: CartQuoteState | null }) => {
  const cs = useDictionary();
  const money = useMoney();
  const business = useMarket()?.business === true;
  const previous = quote?.previousLine(line);
  const rise = previous === undefined ? null : getPriceRise(previous, line, business);
  if (rise === null) {
    return null;
  }
  const now = formatPrice(rise.to, money);
  return (
    <output className="basis-full" data-sf-price-rise>
      <StatusText size="sm" status="warning">
        {cs.cart.priceRaised(
          formatPrice(rise.from, money),
          business ? `${now} ${cs.product.excludingVat}` : now,
          line.quantity.toLocaleString(money.locale, { maximumFractionDigits: 6 }),
          line.unit,
        )}
      </StatusText>
    </output>
  );
};

const CartTransfer = ({ line }: { line: CartLine }) => {
  const { activeCartId, carts, ready, transfer } = useCart();
  const copy = useDictionary().checkout.selector;
  const [selected, setSelected] = useState("");
  const [failed, setFailed] = useState(false);
  const targets = carts.filter((entry) => entry.id !== activeCartId);
  if (!targets.length) {
    return null;
  }
  const target = targets.find((entry) => entry.id === selected) ?? targets[0];
  const send = (move: boolean) => {
    const ok = transfer(line, target.id, move);
    setFailed(!ok);
    if (ok) {
      setSelected("");
    }
  };
  return (
    <div className="flex basis-full flex-wrap items-center gap-2 text-(length:--sf-cart-secondary-size)">
      <select
        aria-label={`${copy.target}: ${line.name}`}
        className="max-w-full rounded-sm border p-1"
        onChange={(event) => {
          setSelected(event.target.value);
          setFailed(false);
        }}
        value={selected}
      >
        <option value="">{copy.target}…</option>
        {targets.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
          </option>
        ))}
      </select>
      {selected === target.id && (
        <>
          <Button
            appearance="outline"
            disabled={!ready}
            onClick={() => send(false)}
            severity="secondary"
            size="sm"
            type="button"
          >
            {copy.copy}
          </Button>
          <Button disabled={!ready} onClick={() => send(true)} size="sm" type="button">
            {copy.move}
          </Button>
        </>
      )}
      {failed && <span role="alert">{copy.transferFailed}</span>}
    </div>
  );
};

export const CartItemsTable = ({ showHeader = false }: { showHeader?: boolean }) => {
  const cs = useDictionary();
  const money = useMoney();
  const { cart, dispatch } = useCart();
  const channel = useMarket();
  const quote = useCartQuote();

  const verified =
    quote?.enabled !== true ||
    (quote.status === "ready" && quote.quote !== null && hasVerifiedPrices(quote.quote));
  // While a changed cart is re-quoted, a line keeps the prices OntOS last confirmed for it, marked as updating (the
  // summary's rule, useServerTotals): never blank, never presented as confirmed. A new line has no confirmed price.
  const lastQuote = quote?.status === "checking" ? quote.lastQuote : null;
  const lastConfirmedLines =
    lastQuote !== null && hasVerifiedPrices(lastQuote) ? lastQuote.cart.lines : [];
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
    if (total === null || confirmed === null) {
      return "—";
    }
    if (channel?.brand !== "akros") {
      return formatCheckoutPrice(total, money);
    }
    const amounts = displayedAmounts(
      total,
      getLineNet(confirmed.line) ?? undefined,
      channel,
      cs,
      money,
    );
    return (
      <>
        {amounts.primary}
        <small className="block font-normal text-fg-secondary">{amounts.secondary}</small>
      </>
    );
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
                    <PriceRise line={line} quote={quote} />
                    {line.cut === undefined && line.yourPrice && (
                      <YourPrice confirmed={confirmedLine(line)} />
                    )}
                    {line.cut === undefined && <QuantityPrice confirmed={confirmedLine(line)} />}
                    <CartTransfer line={line} />
                    {quote?.status === "ready" &&
                      quote.lineIssues(line.productId, line.variantId).map((issue) => (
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
                    className={`whitespace-normal font-(weight:--sf-cart-price-weight) transition-opacity ${confirmedLine(line)?.updating === true ? updatingClass : ""}`}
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
