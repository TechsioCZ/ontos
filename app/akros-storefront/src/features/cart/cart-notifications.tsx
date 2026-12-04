"use client";

import StoreLink from "@/components/store-link";
import { useEffect, useId } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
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

export const CartNotifications = () => {
  const owner = useId();
  const feedbackId = `sf-cart-feedback-${owner}`;
  const removalId = `sf-cart-removal-${owner}`;
  const { dismissRemove, feedback, purchaseError, removedItem, undoRemove } = useCart();
  const dictionary = useDictionary();
  const { toast } = dictionary.cart;
  const { notifications } = dictionary;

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

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) {
        return;
      }
      if (!removedItem) {
        toaster.remove(removalId);
        return;
      }
      const { id, line } = removedItem;
      toaster.create({
        id: removalId,
        title: toast.removedTitle,
        type: "info",
        // Undo remains available until explicitly dismissed or replaced by another removal.
        description: (
          <div className="grid gap-3" data-sf-cart-notification>
            <p className="wrap-anywhere">{line.variantLabel ?? line.name}</p>
            <p>
              {formatQuantity(line.quantity)} {line.unit}
            </p>
            <Button onClick={() => undoRemove(id)} severity="primary" size="sm">
              {toast.undo}
            </Button>
          </div>
        ),
        duration: Infinity,
        onStatusChange: ({ src, status }) => {
          if (status === "dismissing" && (src === "user" || src === "keyboard")) {
            dismissRemove(id);
          }
        },
      });
    });
    return () => {
      active = false;
    };
  }, [removedItem, removalId, undoRemove, dismissRemove, toast]);

  useEffect(
    () => () => {
      queueMicrotask(() => {
        toaster.remove(feedbackId);
        toaster.remove(removalId);
      });
    },
    [feedbackId, removalId],
  );

  return (
    <>
      <Toaster
        closeLabel={notifications.close}
        label={notifications.label}
        loadingLabel={notifications.loading}
      />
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
