"use client";
// The message area and the cart's own messages. `cart-notifications.tsx` loads this file; do not import it directly.
import StoreLink from "@/components/store-link";
import { useEffect, useId } from "react";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Toaster, toaster } from "@techsio/ui-kit/molecules/toast";
import { formatQuantity, getMaximumOrderQuantity } from "@/features/cart/cart-state";
import type { Dictionary } from "@/i18n";
import { useDictionary } from "@/ontos/market-context";
import { useCart } from "./cart-provider";

const feedbackCopy = (
  { kind, line, quantity }: NonNullable<ReturnType<typeof useCart>["feedback"]>,
  toast: Dictionary["cart"]["toast"],
) => {
  if (kind === "limited") {
    return {
      detail: getMaximumOrderQuantity(line) > 0 ? toast.alreadyAtMaximum : toast.checkAvailability,
      title: toast.limitedTitle,
    };
  }
  const amount = formatQuantity(quantity);
  return kind === "restored"
    ? { detail: toast.restored(amount, line.unit), title: toast.restoredTitle }
    : { detail: toast.added(amount, line.unit), title: toast.addedTitle };
};

export const CartToasts = () => {
  const owner = useId();
  const feedbackId = `sf-cart-feedback-${owner}`;
  const { feedback } = useCart();
  const {
    cart: { toast },
    notifications,
  } = useDictionary();

  useEffect(() => {
    let active = true;
    // The UI kit synchronously flushes its store; update it outside React's commit phase.
    queueMicrotask(() => {
      if (!active) {
        return;
      }
      if (!feedback) {
        toaster.remove(feedbackId);
        return;
      }
      const { kind, limited, line } = feedback;
      const { detail, title } = feedbackCopy(feedback, toast);
      toaster.create({
        description: (
          <div className="grid gap-3" data-sf-cart-notification>
            <p className="wrap-anywhere">{line.variantLabel ?? line.name}</p>
            <p>{detail}</p>
            {kind !== "limited" && limited && <p>{toast.partiallyAdded}</p>}
            <LinkButton
              as={StoreLink}
              href="/kosik"
              onClick={() => toaster.dismiss(feedbackId)}
              severity="primary"
              size="sm"
            >
              {toast.viewCart}
            </LinkButton>
          </div>
        ),
        duration: 6000,
        id: feedbackId,
        title,
        type: kind === "limited" || limited ? "warning" : "success",
      });
    });
    return () => {
      active = false;
    };
  }, [feedback, feedbackId, toast]);

  useEffect(
    () => () => {
      queueMicrotask(() => toaster.remove(feedbackId));
    },
    [feedbackId],
  );

  return (
    <Toaster
      closeLabel={notifications.close}
      label={notifications.label}
      loadingLabel={notifications.loading}
    />
  );
};
