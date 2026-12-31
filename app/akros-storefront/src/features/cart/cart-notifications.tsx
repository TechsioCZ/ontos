"use client";

import dynamic from "next/dynamic";
import { Suspense, useEffect, useState } from "react";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Button } from "@techsio/ui-kit/atoms/button";
import { formatQuantity, salesUnitLabel } from "@/features/cart/cart-state";
import { useDictionary } from "@/ontos/market-context";
import { useCart } from "./cart-provider";

export const CartRemovalNotice = () => {
  const { dismissRemove, removedItem, undoRemove } = useCart();
  const {
    cart: { toast },
    notifications,
  } = useDictionary();
  if (!removedItem) {
    return null;
  }
  const { id, line } = removedItem;
  return (
    <div className="flex flex-wrap items-center gap-3 py-3 text-sm" data-sf-cart-notification>
      <output className="min-w-0 basis-48 grow wrap-anywhere">
        <strong>{toast.removedTitle}</strong> {line.variantLabel ?? line.name} (
        {formatQuantity(line.quantity)} {salesUnitLabel(line.unit, line.quantity)})
      </output>
      <Button onClick={() => undoRemove(id)} severity="primary" size="sm" type="button">
        {toast.undo}
      </Button>
      <ActionIcon
        aria-label={notifications.close}
        icon="token-icon-toast-close"
        onClick={() => dismissRemove(id)}
        severity="neutral"
        size="md"
        type="button"
      />
    </div>
  );
};

const NoMessageArea = () => null;
/** If its download fails, the page keeps working without messages instead of showing the error page. */
const MessageArea = dynamic(async () => {
  const area = await import("./cart-toasts").catch(() => null);
  return area?.CartToasts ?? NoMessageArea;
});

const activity = ["pointermove", "pointerdown", "keydown", "focusin"];

/**
 * True from the visitor's first activity on the page. Every message answers an action, so the message area is loaded
 * then: screen readers find its live region in place before the message. A message that is faster waits in the kit's
 * store and shows once the area is there, whichever component sent it.
 */
const useVisitorActive = () => {
  const [active, setActive] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    const start = () => {
      stop.abort();
      setActive(true);
    };
    for (const event of activity) {
      window.addEventListener(event, start, { capture: true, signal: stop.signal });
    }
    return () => stop.abort();
  }, []);
  return active;
};

export const CartNotifications = () => {
  const { feedback, purchaseError } = useCart();
  const active = useVisitorActive();
  return (
    <>
      {(active || feedback) && (
        <Suspense fallback={null}>
          <MessageArea />
        </Suspense>
      )}
      {purchaseError && (
        <p
          className="fixed bottom-4 right-4 z-50 max-w-md rounded border border-(--color-danger) bg-(--color-base) p-4 shadow-lg"
          role="alert"
        >
          {purchaseError}
        </p>
      )}
    </>
  );
};
