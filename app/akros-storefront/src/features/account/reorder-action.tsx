"use client";

import { useEffect, useId, useRef, useState } from "react";
import NextLink from "next/link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { dismissMessage, removeMessage, showMessage } from "@/components/messages";
import { useCart } from "@/features/cart/cart-provider";
import type { Dictionary } from "@/i18n";
import { useBackorders, useDictionary, useStoreHref } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { parseReorderResolution, prepareReorder } from "./reorder";
import type { ReorderResult } from "./reorder";

export type { ReorderResult } from "./reorder";

/** A service that owns line resolution, availability and updating the given cart (tests, future OntOS action). */
export type RepeatOrder = (orderId: string, cartId: string) => Promise<ReorderResult>;
const notificationId = "sf-reorder-feedback";

const showResult = (
  cs: Dictionary,
  cartHref: string,
  orderNumber: string,
  result: ReorderResult,
) => {
  const occurrences = new Map<string, number>();
  const notices = result.notices.map((notice) => {
    const occurrence = occurrences.get(notice) ?? 0;
    occurrences.set(notice, occurrence + 1);
    return { id: JSON.stringify([notice, occurrence]), notice };
  });
  showMessage({
    description: (
      <div className="grid gap-(--dimension-12)" data-sf-cart-notification>
        <p>{cs.account.reorder.added(result.addedLines)}</p>
        {result.addedLines > 0 && <p>{cs.account.reorder.currentPrices}</p>}
        {result.notices.length > 0 && (
          <ul className="grid gap-(--dimension-8) wrap-anywhere">
            {notices.map(({ id, notice }) => (
              <li key={id}>{notice}</li>
            ))}
          </ul>
        )}
        {result.addedLines > 0 && (
          <LinkButton
            appearance="outline"
            as={NextLink}
            href={cartHref}
            onClick={() => dismissMessage(notificationId)}
            prefetch={false}
            severity="primary"
            size="sm"
          >
            {cs.account.reorder.goToCart}
          </LinkButton>
        )}
      </div>
    ),
    duration: result.notices.length ? Infinity : 6000,
    id: notificationId,
    title: cs.account.reorder.resultTitle(orderNumber),
    type: result.notices.length || result.addedLines === 0 ? "warning" : "success",
  });
};

const resolveOrder = async (orderId: string) => {
  const response = await fetch("/api/ontos/account/reorder", {
    body: JSON.stringify({ orderId }),
    cache: "no-store",
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error("Repeat order was not resolved");
  }
  const resolution = parseReorderResolution(await response.json());
  if (!resolution) {
    throw new Error("Repeat order was not resolved");
  }
  return resolution;
};

/**
 * „Objednat znovu“: puts the exact variants of a saved OntOS order into the active cart at current prices.
 * Other carts and unrelated lines stay untouched; the cart quote re-checks prices and stock in OntOS.
 */
export const ReorderAction = ({
  lineCount,
  orderId,
  orderNumber,
  repeatOrder,
}: {
  /** Lines of the saved order; an order without lines cannot be repeated. */
  lineCount?: number;
  orderId: string;
  orderNumber: string;
  repeatOrder?: RepeatOrder;
}) => {
  const cs = useDictionary();
  const backorders = useBackorders();
  const storeHref = useStoreHref();
  const { activeCartId, cart, dispatch, ready } = useCart();
  const latestCart = useRef(cart);
  useEffect(() => {
    latestCart.current = cart;
  }, [cart]);
  const available = lineCount !== 0;
  const id = useId();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const reorder = async () => {
    if (repeatOrder) {
      showResult(cs, storeHref("/kosik"), orderNumber, await repeatOrder(orderId, activeCartId));
    } else {
      const resolution = await resolveOrder(orderId);
      // Word the outcome against the cart the reducer will extend (it may have changed while loading).
      const prepared = prepareReorder(latestCart.current, resolution, cs, backorders);
      if (prepared.items.length) {
        dispatch({ items: prepared.items, type: "reorder" });
      }
      showResult(cs, storeHref("/kosik"), orderNumber, prepared.result);
    }
  };
  const repeat = async () => {
    if (!available || !ready || busy.current) {
      return;
    }
    busy.current = true;
    setPending(true);
    removeMessage(notificationId);
    await reorder()
      .catch(() => {
        showMessage({
          description: cs.account.reorder.retry,
          duration: Infinity,
          id: notificationId,
          title: cs.account.reorder.failed,
          type: "error",
        });
      })
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  };
  return (
    <div className="sf-reorder-action">
      <Button
        aria-describedby={available ? undefined : id}
        aria-label={cs.account.reorder.actionLabel(orderNumber)}
        disabled={!available || !ready}
        isLoading={pending}
        loadingText={cs.account.reorder.pending}
        onClick={(event) => {
          if (event.detail < 2) {
            void repeat();
          }
        }}
        severity="primary"
        size="sm"
        type="button"
      >
        {cs.account.reorder.action}
      </Button>
      {!available && (
        <span className="sr-only" id={id}>
          {cs.account.reorder.unavailable}
        </span>
      )}
    </div>
  );
};
