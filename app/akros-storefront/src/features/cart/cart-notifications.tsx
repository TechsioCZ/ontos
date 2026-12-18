"use client";

import StoreLink from "@/components/store-link";
import { useEffect, useId } from "react";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Toaster, toaster } from "@techsio/ui-kit/molecules/toast";
import { formatQuantity } from "@/features/cart/cart-state";
import { quantityRule } from "@/features/cart/order-quantity";
import type { Dictionary } from "@/i18n";
import { useDictionary, useMoney } from "@/ontos/market-context";
import { useCart } from "./cart-provider";

const feedbackCopy = (
  { kind, line, quantity }: NonNullable<ReturnType<typeof useCart>["feedback"]>,
  toast: Dictionary["cart"]["toast"],
  locale: string,
) => {
  if (kind === "limited") {
    return {
      detail: quantityRule(line).maximum > 0 ? toast.alreadyAtMaximum : toast.checkAvailability,
      title: toast.limitedTitle,
    };
  }
  const amount = formatQuantity(quantity, locale);
  return kind === "restored"
    ? { detail: toast.restored(amount, line.unit), title: toast.restoredTitle }
    : { detail: toast.added(amount, line.unit), title: toast.addedTitle };
};

export const CartRemovalNotice = () => {
  const { dismissRemove, removedItem, undoRemove } = useCart();
  const { locale } = useMoney();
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
        {formatQuantity(line.quantity, locale)} {line.unit})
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

export const CartNotifications = () => {
  const owner = useId();
  const feedbackId = `sf-cart-feedback-${owner}`;
  const { feedback, purchaseError } = useCart();
  const dictionary = useDictionary();
  const { locale } = useMoney();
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
      const { detail, title } = feedbackCopy(feedback, toast, locale);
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
  }, [feedback, feedbackId, locale, toast]);

  useEffect(
    () => () => {
      queueMicrotask(() => toaster.remove(feedbackId));
    },
    [feedbackId],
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
