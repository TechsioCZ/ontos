"use client";

import StoreLink from "@/components/store-link";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { Link } from "@techsio/ui-kit/atoms/link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Popover } from "@techsio/ui-kit/molecules/popover";
import { PriceBlock } from "@techsio/ui-kit/molecules/price-block";

import { useCart } from "./cart-provider";

import type { Dictionary } from "@/i18n";
import { useDictionary, useMoney } from "@/ontos/market-context";
import { cartLineKey, formatQuantity, getLineTotal } from "@/features/cart/cart-state";
import { isValidQuantity, quantityRule } from "@/features/cart/order-quantity";
import { formatCheckoutPrice } from "@/features/checkout/checkout-format";

const getItemCountLabel = (cs: Dictionary, count: number) => {
  const lastDigit = count % 10;
  const lastTwoDigits = count % 100;

  if (lastDigit === 1 && lastTwoDigits !== 11) {
    return `${count} ${cs.cart.miniCart.itemSingular}`;
  }
  if (lastDigit >= 2 && lastDigit <= 4 && (lastTwoDigits < 12 || lastTwoDigits > 14)) {
    return `${count} ${cs.cart.miniCart.itemFew}`;
  }
  return `${count} ${cs.cart.miniCart.itemPlural}`;
};

export const MiniCart = () => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLAnchorElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { cart, itemCount, ready } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const itemCountLabel = getItemCountLabel(cs, itemCount);
  const triggerLabel = ready
    ? `${cs.header.cart}, ${itemCountLabel}`
    : `${cs.header.cart}, ${cs.cart.loading}`;

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const closePreview = () => {
    cancelClose();
    setOpen(false);
  };

  const openPreview = () => {
    cancelClose();
    setOpen(true);
  };

  const scheduleClose = () => {
    cancelClose();
    // Allow crossing the gap between the link and its portalled preview.
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (
        triggerRef.current?.contains(document.activeElement) !== true &&
        contentRef.current?.contains(document.activeElement) !== true
      ) {
        setOpen(false);
      }
    }, 200);
  };

  useEffect(
    () => () => {
      if (closeTimer.current !== null) {
        clearTimeout(closeTimer.current);
      }
    },
    [],
  );

  return (
    <Popover
      autoFocus={false}
      border={false}
      closeOnEscape
      closeOnInteractOutside
      gutter={17}
      ids={{ content: `${id}-content`, trigger: `${id}-trigger` }}
      onEscapeKeyDown={() => {
        if (contentRef.current?.contains(document.activeElement) === true) {
          triggerRef.current?.focus();
        }
      }}
      onOpenChange={({ open: nextOpen }) => {
        cancelClose();
        setOpen(nextOpen);
      }}
      open={open}
      placement="bottom-end"
      restoreFocus={false}
      shadow={false}
    >
      <Popover.Anchor className="inline-flex shrink-0">
        <LinkButton
          aria-controls={open ? `${id}-content` : undefined}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={triggerLabel}
          as={StoreLink}
          className="sf-header__cart-trigger w-(--sf-header-cart-width) shrink-0 max-lg:w-16"
          data-state={open ? "open" : "closed"}
          href="/kosik"
          id={`${id}-trigger`}
          onBlur={(event) => {
            if (contentRef.current?.contains(event.relatedTarget) !== true) {
              closePreview();
            }
          }}
          onClick={closePreview}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) {
              openPreview();
            }
          }}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") {
              openPreview();
            }
          }}
          onPointerLeave={scheduleClose}
          ref={triggerRef}
          severity="primary"
          size="sm"
        >
          <strong className="shrink-0 whitespace-nowrap text-md leading-tight font-medium uppercase max-lg:hidden">
            {cs.header.cart}
          </strong>
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <Icon icon="token-icon-cart-button" size="2xl" />
            <Badge
              aria-live="polite"
              className="sf-header__cart-count absolute -top-1 -right-1 h-5 min-w-5 leading-none"
              severity="secondary"
              size="sm"
            >
              {String(itemCount)}
            </Badge>
          </span>
        </LinkButton>
      </Popover.Anchor>

      <Popover.Positioner className="z-70 max-w-[calc(100vw-var(--dimension-32))]">
        <Popover.Content
          className="max-h-[min(70vh,540px)] w-[min(var(--dimension-container-3xl),calc(100vw-var(--dimension-32)))] overflow-y-auto shadow-md max-md:w-[calc(100vw-var(--dimension-32))]"
          data-sf-mini-cart
          onBlur={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget) &&
              triggerRef.current?.contains(event.relatedTarget) !== true
            ) {
              closePreview();
            }
          }}
          onFocus={cancelClose}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
          ref={contentRef}
        >
          <Popover.Title className="sr-only">{cs.cart.miniCart.title}</Popover.Title>
          <Link
            as={StoreLink}
            className="block text-inherit no-underline"
            href="/kosik"
            onClick={closePreview}
            size="current"
          >
            {!ready && (
              <span className="grid min-h-28 place-content-center gap-2 p-6 text-center">
                {cs.cart.loading}
              </span>
            )}
            {ready && cart.lines.length === 0 && (
              <span className="grid min-h-28 place-content-center gap-2 p-6 text-center">
                <span>{cs.cart.empty}</span>
                <strong>{cs.cart.miniCart.openCart}</strong>
              </span>
            )}
            {ready && cart.lines.length > 0 && (
              <div className="grid">
                {cart.lines.map((line) => {
                  const lineTotal = getLineTotal(line);
                  return (
                    <div
                      className="grid min-h-14 grid-cols-[minmax(72px,auto)_minmax(0,1fr)_auto] items-center gap-3 px-4 py-1 text-sm leading-tight uppercase max-md:grid-cols-[minmax(56px,auto)_minmax(0,1fr)] max-md:gap-x-3 max-md:gap-y-2"
                      key={cartLineKey(line)}
                    >
                      <strong className="whitespace-nowrap">
                        {line.cut ? (
                          <span className="grid gap-0.5 normal-case">
                            <span>{cs.cart.miniCart.cutPieces(line.cut.pieceCount)}</span>
                            <span className="text-xs font-normal">
                              {cs.cart.miniCart.cutLength(
                                line.cut.cutLengthMm.toLocaleString(money.locale),
                              )}
                            </span>
                          </span>
                        ) : (
                          `${formatQuantity(line.quantity, money.locale)} ${line.unit}`
                        )}
                      </strong>
                      <span className="grid min-w-0 gap-0.5">
                        <span className="truncate">{line.name}</span>
                        {(line.variantLabel ?? "") !== "" && (
                          <span className="truncate text-xs font-normal">{line.variantLabel}</span>
                        )}
                        {line.cut === undefined &&
                          !isValidQuantity(quantityRule(line), line.quantity) && (
                            <span
                              className="text-xs font-normal normal-case text-(--color-danger)"
                              data-sf-mini-cart-quantity-issue=""
                            >
                              {cs.quantity.invalid(
                                formatQuantity(line.quantity, money.locale),
                                line.unit,
                              )}
                            </span>
                          )}
                      </span>
                      {(!line.cut || line.cutQuote) && line.priceMinor > 0 && lineTotal !== null ? (
                        <PriceBlock
                          amountLabel={formatCheckoutPrice(lineTotal, money)}
                          className="whitespace-nowrap normal-case max-md:col-start-2"
                          state="known"
                        />
                      ) : (
                        <PriceBlock
                          className="max-md:col-start-2"
                          label={cs.cart.priceCheckNote}
                          state="on-request"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Link>
        </Popover.Content>
      </Popover.Positioner>
    </Popover>
  );
};
