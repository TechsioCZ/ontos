"use client";
import { formatMarketAmount } from "./price-props";

import { useEffect, useRef, useState } from "react";
import NextImage from "next/image";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Image } from "@techsio/ui-kit/atoms/image";
import { Link } from "@techsio/ui-kit/atoms/link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { Popover } from "@techsio/ui-kit/molecules/popover";
import { PriceBlock } from "@techsio/ui-kit/molecules/price-block";
import { TotalsSummary } from "@techsio/ui-kit/molecules/totals-summary";
import type { Dictionary } from "@/i18n";
import type { CartQuote } from "@/ontos/cart-quote";
import { publicImage } from "@/ontos/catalog-model";
import { useCart } from "./cart-provider";
import { CartQuoteFeedback } from "./cart-quote-feedback";
import { displayedCartQuote } from "./cart-quote-state";
import {
  cartLineKey,
  cartQuantityMaximum,
  cartQuantityMinimum,
  cartQuantityStep,
} from "./cart-state";
import type { CartEntry } from "./cart-state";
import {
  cartIssueText,
  cartEntryWithStock,
  hasInvalidCartDraft,
  issuesForCartEntry,
  invalidCartQuantityText,
  quantityDraftForEntry,
  reconcileQuantityDrafts,
  removeQuantityDraft,
  validCartQuantity,
} from "./cart-validation";
import type { QuantityDraft, QuantityDrafts } from "./cart-validation";
import { miniCartState } from "./header-panel-state";
import { useCartQuote } from "./use-cart-quote";

const noEntries: readonly CartEntry[] = [];
const cartCountFormats = {
  cs: new Intl.NumberFormat("cs", { maximumSignificantDigits: 15 }),
  en: new Intl.NumberFormat("en", { maximumSignificantDigits: 15 }),
};
const cartCount = (entries: readonly CartEntry[], locale: string) => {
  const quantity = entries.reduce((total, entry) => total + entry.quantity, 0);
  const label = cartCountFormats[locale === "en" ? "en" : "cs"].format(quantity);
  return { badge: quantity > 99 ? "99+" : label, label };
};

const MiniCartTrigger = ({
  count,
  state,
  title,
}: {
  count: ReturnType<typeof cartCount>;
  state: ReturnType<typeof miniCartState>;
  title: string;
}) => (
  <Popover.Trigger
    aria-label={state === "filled" ? `${title} (${count.label})` : title}
    className="n1-header-touch-target"
    severity="tertiary"
    size="current"
    unstyled
  >
    <span className="relative inline-flex">
      <Image alt="" as={NextImage} height={28} size="custom" src="/brand/cart.svg" width={28} />
      {state === "filled" && (
        <span className="n1-cart-count absolute -right-2 -top-2 grid min-h-5 min-w-5">
          <Badge aria-hidden="true" severity="primary" size="sm">
            {count.badge}
          </Badge>
        </span>
      )}
    </span>
    <span aria-atomic="true" aria-live="polite" className="sr-only">
      {state === "filled" || state === "empty" ? `${title}: ${count.label}` : ""}
    </span>
  </Popover.Trigger>
);
const remainingStock = (entry: CartEntry, dictionary: Dictionary, locale: string) => {
  const quantity = entry.stockQuantity;
  if (quantity === undefined || quantity === null || quantity <= 0 || quantity >= 5) {
    return null;
  }
  return dictionary.shopping.stockRemaining
    .replace("{quantity}", cartCountFormats[locale === "en" ? "en" : "cs"].format(quantity))
    .replace("{unit}", () => entry.unit);
};

const MiniCartLine = ({
  dictionary: d,
  draft,
  entry,
  issues,
  locale,
  onDraft,
  onRemove,
  onSaved,
  priceConfirmed,
}: {
  dictionary: Dictionary;
  draft: QuantityDraft | undefined;
  entry: CartEntry;
  issues: CartQuote["issues"];
  locale: string;
  onDraft: (draft: QuantityDraft) => void;
  onRemove: () => void;
  onSaved: () => void;
  priceConfirmed: boolean;
}) => {
  const cart = useCart();
  const currency = cart?.scope?.currency;
  if (currency === undefined) {
    return null;
  }
  const value = draft?.value ?? String(entry.quantity);
  const stockLabel = remainingStock(entry, d, locale);
  const maximum = cartQuantityMaximum(entry.stockQuantity, entry.packageQuantity);
  // Stepping down from the first package stops there instead of reaching an off-package minimum.
  const minimum = cartQuantityMinimum(entry.minimumQuantity, entry.packageQuantity);
  const invalid = !validCartQuantity(
    Number(value),
    entry.minimumQuantity,
    entry.packageQuantity,
    maximum,
  );
  const inputId = `mini-cart-${encodeURIComponent(cartLineKey(entry))}`;
  const image = publicImage(entry.image ?? undefined, cart?.imageHosts ?? []);
  const href = `/${locale}/produkt/${encodeURIComponent(entry.slug)}`;
  const target =
    entry.variantId === undefined
      ? href
      : `${href}?${new URLSearchParams({ variantId: entry.variantId })}`;
  const issueMessages = [
    ...new Set(
      issues.map((issue) => cartIssueText(issue.code, d.shopping.issues, d.shopping.rejected)),
    ),
  ];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-start gap-3 max-n1-compact:flex-wrap pointer-coarse:flex-wrap">
        {image !== null && (
          <div className="relative h-16 w-16 shrink-0">
            <Image alt="" as={NextImage} fill objectFit="contain" sizes="64px" src={image} />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <Link as={NextLink} className="block truncate" href={target} size="sm" title={entry.name}>
            {entry.name}
          </Link>
          <p className="truncate text-xs">{entry.variantName}</p>
          {priceConfirmed ? (
            <PriceBlock
              amountLabel={d.priceExcludingVat.replace("{amount}", () =>
                formatMarketAmount(entry.expectedUnitPriceMinor, locale, currency, "fixed"),
              )}
              className="n1-mini-cart-price"
              state="known"
            />
          ) : (
            <span className="text-xs text-fg-secondary">{d.shopping.priceUnconfirmed}</span>
          )}
          {stockLabel !== null && <p className="text-xs text-danger">{stockLabel}</p>}
        </div>
        <div className="n1-mini-cart-quantity pointer-coarse:n1-mini-cart-quantity-touch w-23 shrink-0 self-center max-n1-compact:order-last max-n1-compact:w-full pointer-coarse:order-last pointer-coarse:w-full">
          <NumericInput
            allowOverflow={false}
            clampValueOnBlur
            className="ml-auto w-23 pointer-coarse:w-32"
            density="compact"
            disabled={cart === null}
            id={inputId}
            invalid={invalid || draft?.saveError === true}
            locale={locale}
            max={Math.max(minimum, maximum)}
            min={minimum}
            onValueChange={({ value: next }) => {
              const quantity = Number(next);
              const valid = validCartQuantity(
                quantity,
                entry.minimumQuantity,
                entry.packageQuantity,
                maximum,
              );
              const saved = valid && (cart?.update(entry, quantity) ?? false);
              onDraft({
                quantity: saved ? quantity : entry.quantity,
                saveError: valid && !saved,
                value: next,
              });
              if (saved) {
                onSaved();
              }
            }}
            size="sm"
            step={cartQuantityStep(entry.packageQuantity)}
            value={value}
          >
            <div className="flex items-center">
              <div className="flex h-8 w-7 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11">
                <NumericInput.DecrementTrigger
                  appearance="outline"
                  aria-label={d.shopping.decreaseQuantity}
                  block
                  icon="token-icon-minus"
                  iconSize="md"
                  severity="secondary"
                />
              </div>
              <NumericInput.Control className="min-w-0 flex-1">
                <NumericInput.Input
                  aria-describedby={`${inputId}-feedback`}
                  aria-label={`${d.quantity}: ${entry.name}`}
                  className="text-center"
                />
              </NumericInput.Control>
              <div className="flex h-8 w-7 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11">
                <NumericInput.IncrementTrigger
                  appearance="outline"
                  aria-label={d.shopping.increaseQuantity}
                  block
                  icon="token-icon-plus"
                  iconSize="md"
                  severity="secondary"
                />
              </div>
            </div>
          </NumericInput>
        </div>
        <div className="flex h-7 w-7 shrink-0 self-center">
          <Button
            appearance="ghost"
            aria-label={`${d.shopping.remove}: ${entry.name}`}
            block
            icon="token-icon-trash"
            iconSize="sm"
            onClick={onRemove}
            severity="secondary"
            size="current"
          />
        </div>
      </div>
      <div className="text-sm" id={`${inputId}-feedback`}>
        {invalid && <p>{invalidCartQuantityText(Number(value), entry, d)}</p>}
        {draft?.saveError === true && <p>{d.shopping.addFailed}</p>}
        {issueMessages.map((message) => (
          <p key={message}>{message}</p>
        ))}
      </div>
    </div>
  );
};

const MiniCartTotals = ({
  currency,
  dictionary: d,
  displayed,
  locale,
}: {
  currency: string;
  dictionary: Dictionary;
  displayed: CartQuote | null;
  locale: string;
}) => {
  let net = d.shopping.unresolved;
  let vat = d.shopping.unresolved;
  let total = d.shopping.unresolved;
  if (displayed !== null && displayed.totalMinor !== null && displayed.totalVatMinor !== null) {
    total = formatMarketAmount(displayed.totalMinor, locale, currency, "fixed");
    net = formatMarketAmount(
      displayed.totalMinor - displayed.totalVatMinor,
      locale,
      currency,
      "fixed",
    );
    vat = formatMarketAmount(displayed.totalVatMinor, locale, currency, "fixed");
  }
  return (
    <TotalsSummary
      className="n1-mini-cart-totals"
      rows={[
        { id: "net", label: d.shopping.net, value: net },
        { id: "shipping", label: d.shopping.shipping, value: d.shopping.chooseShipping },
        { id: "vat", label: d.shopping.vat, value: vat },
      ]}
      totalLabel={d.checkout.total}
      totalValue={total}
    />
  );
};

const MiniCartCheckoutAction = ({
  dictionary: d,
  locale,
  onContinue,
  onRetry,
  pending,
  ready,
  unavailable,
}: {
  dictionary: Dictionary;
  locale: string;
  onContinue: () => void;
  onRetry: () => void;
  pending: boolean;
  ready: boolean;
  unavailable: boolean;
}) => {
  if (ready) {
    return (
      <LinkButton
        appearance="solid"
        as={NextLink}
        block
        href={`/${locale}/pokladna`}
        onClick={onContinue}
        prefetch
        severity="secondary"
        size="md"
      >
        {d.shopping.checkout}
      </LinkButton>
    );
  }
  if (unavailable) {
    return (
      <Button appearance="solid" block onClick={onRetry} severity="secondary" size="md">
        {d.shopping.retryQuote}
      </Button>
    );
  }
  return (
    <Button
      appearance="solid"
      block
      disabled
      isLoading={pending}
      loadingText={d.loadingPrice}
      severity="secondary"
      size="md"
    >
      {d.shopping.checkout}
    </Button>
  );
};

const MiniCartStatus = ({
  dictionary: d,
  onClear,
  onContinue,
  onRefresh,
  state,
}: {
  dictionary: Dictionary;
  onClear: () => void;
  onContinue: () => void;
  onRefresh: () => void;
  state: Exclude<ReturnType<typeof miniCartState>, "filled">;
}) => (
  <div className="flex flex-col items-center gap-3 text-center">
    <Image alt="" as={NextImage} height={24} size="custom" src="/brand/cart-empty.svg" width={24} />
    {state === "empty" && (
      <>
        <p className="text-md leading-n1-copy font-medium">{d.shopping.emptyPreview}</p>
        <p className="text-sm leading-n1-copy text-fg-secondary">
          {d.shopping.emptyPreviewDescription}
        </p>
      </>
    )}
    {state === "loading" && <output>{d.shopping.loading}</output>}
    {state === "unavailable" && <p>{d.shopping.scopeUnavailable}</p>}
    {state === "error" && (
      <>
        <p role="alert">{d.shopping.storageError}</p>
        <Button appearance="outline" onClick={onClear} severity="secondary" size="sm">
          {d.shopping.clear}
        </Button>
      </>
    )}
    {state === "unavailable" && (
      <Button appearance="outline" onClick={onRefresh} severity="secondary" size="sm">
        {d.contact.retry}
      </Button>
    )}
    <Button
      appearance="solid"
      block
      density="compact"
      onClick={onContinue}
      severity="secondary"
      size="sm"
    >
      {d.shopping.continueShopping}
    </Button>
  </div>
);

/** A real scoped local selection; missing owner context never masquerades as an empty cart. */
export const MiniCart = ({
  dictionary: d,
  locale,
  onOpenChange,
  open,
}: {
  dictionary: Dictionary;
  locale: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) => {
  const cart = useCart();
  const router = useRouter();
  const state = miniCartState(cart);
  const entries = cart?.entries ?? noEntries;
  const count = cartCount(entries, locale);
  const [storedDrafts, setStoredDrafts] = useState<QuantityDrafts>({});
  const drafts = reconcileQuantityDrafts(storedDrafts, entries);
  if (drafts !== storedDrafts) {
    setStoredDrafts(drafts);
  }
  const quote = useCartQuote(open);
  const invalid = hasInvalidCartDraft(
    drafts,
    entries.map((entry) =>
      cartEntryWithStock(
        entry,
        quote.stocks,
        quote.state === "ready" && quote.result?.stocks !== undefined,
      ),
    ),
  );
  const [removal, setRemoval] = useState(0);
  const [mutationError, setMutationError] = useState(false);
  // Opening checkout can retain the exact selection's totals during refresh.
  // Checkout independently verifies prices and stock before submitting an order.
  const displayed = displayedCartQuote(quote, invalid || mutationError);
  const canCheckout = displayed !== null;
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (removal > 0 && document.activeElement === document.body) {
      heading.current?.focus();
    }
  }, [removal]);
  const continueShopping = () => onOpenChange(false);
  return (
    <Popover
      border
      onOpenChange={({ open: next }) => onOpenChange(next)}
      open={open}
      placement="bottom-end"
      shadow={false}
      size="sm"
    >
      <MiniCartTrigger count={count} state={state} title={d.cart} />
      <Popover.Positioner>
        <Popover.Content className="n1-header-popover">
          <Popover.Arrow />
          <div className="flex w-n1-header-panel-content max-w-full flex-col gap-4">
            <Popover.Title ref={heading} tabIndex={-1}>
              {d.cart}
              {state === "filled" ? ` (${count.label})` : ""}
            </Popover.Title>
            {state === "filled" && cart?.scope && (
              <>
                {entries.map((entry) => (
                  <MiniCartLine
                    dictionary={d}
                    draft={quantityDraftForEntry(drafts, entry)}
                    entry={cartEntryWithStock(
                      entry,
                      quote.stocks,
                      quote.state === "ready" && quote.result?.stocks !== undefined,
                    )}
                    issues={issuesForCartEntry(quote.result?.issues ?? [], entry)}
                    key={cartLineKey(entry)}
                    locale={locale}
                    onDraft={(draft) =>
                      setStoredDrafts((previous) => ({ ...previous, [cartLineKey(entry)]: draft }))
                    }
                    onRemove={() => {
                      const removed = cart.remove(entry);
                      setMutationError(!removed);
                      if (removed) {
                        setStoredDrafts((previous) => removeQuantityDraft(previous, entry));
                        setRemoval((value) => value + 1);
                      }
                    }}
                    onSaved={() => setMutationError(false)}
                    priceConfirmed={canCheckout}
                  />
                ))}
                <CartQuoteFeedback dictionary={d} invalid={invalid} quote={quote} />
                {mutationError && <p role="alert">{d.shopping.addFailed}</p>}
                {quote.state === "scope-mismatch" && (
                  <Button
                    appearance="outline"
                    onClick={() => router.refresh()}
                    severity="secondary"
                    size="sm"
                  >
                    {d.contact.retry}
                  </Button>
                )}
                <hr className="border-0 border-t border-border-secondary" />
                <MiniCartTotals
                  currency={cart.scope.currency}
                  dictionary={d}
                  displayed={displayed}
                  locale={locale}
                />
                <div className="flex flex-col gap-3">
                  <MiniCartCheckoutAction
                    dictionary={d}
                    locale={locale}
                    onContinue={continueShopping}
                    onRetry={() => quote.verify()}
                    pending={quote.state === "pending"}
                    ready={canCheckout}
                    unavailable={quote.state === "unavailable"}
                  />
                  <Button
                    appearance="outline"
                    block
                    density="compact"
                    onClick={continueShopping}
                    severity="secondary"
                    size="sm"
                  >
                    {d.shopping.continueShopping}
                  </Button>
                </div>
              </>
            )}
            {state !== "filled" && (
              <MiniCartStatus
                dictionary={d}
                onClear={() => cart?.clear()}
                onContinue={continueShopping}
                onRefresh={() => router.refresh()}
                state={state}
              />
            )}
          </div>
        </Popover.Content>
      </Popover.Positioner>
    </Popover>
  );
};
