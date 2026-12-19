"use client";

import { useState } from "react";
import { ActionIcon } from "@techsio/ui-kit/atoms/action-icon";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { RadioGroup } from "@techsio/ui-kit/molecules/radio-group";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { FormInput } from "@/components/form-controls";
import type { NamedCart } from "@/features/cart/cart-collection";
import { useCart } from "./cart-provider";
import { useDictionary } from "@/ontos/market-context";

export const CartSelector = () => {
  const cs = useDictionary();
  const { accountBacked, activeCartId, addCart, carts, ready, removeCart, renameCart, selectCart } =
    useCart();
  const [dialog, setDialog] = useState<"create" | { rename: NamedCart } | NamedCart | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  if (!accountBacked) {
    return null;
  }
  const rename =
    dialog !== null && dialog !== "create" && "rename" in dialog ? dialog.rename : null;
  const editing = dialog === "create" || rename !== null;
  const editLabel = rename ? cs.checkout.selector.rename : cs.checkout.selector.add;
  const create = () => {
    if (!name.trim()) {
      setError(cs.checkout.selector.nameMissing);
      return;
    }
    if (
      carts.some(
        (cart) =>
          cart.id !== rename?.id &&
          cart.name.toLocaleLowerCase("cs-CZ") === name.trim().toLocaleLowerCase("cs-CZ"),
      )
    ) {
      setError(cs.checkout.selector.nameTaken);
      return;
    }
    if (rename) {
      renameCart(rename.id, name);
    } else {
      addCart(name);
    }
    setDialog(null);
  };
  return (
    <section
      aria-labelledby="cart-selector-title"
      className="@container/cart-selector rounded-sm bg-base p-(--sf-checkout-panel-padding)"
      data-sf-cart-selector
    >
      <h2
        className="mb-(--dimension-32) flex items-center gap-(--dimension-16) text-(length:--sf-checkout-heading-size) leading-(--sf-checkout-heading-leading) font-medium"
        id="cart-selector-title"
      >
        <span className="flex size-(--dimension-45) shrink-0 items-center justify-center text-(length:--sf-checkout-cart-glyph-size)">
          <Icon icon="token-icon-sf-checkout-cart" size="current" />
        </span>
        {cs.checkout.selector.title}
      </h2>
      <RadioGroup
        name="active-cart"
        onValueChange={(value) => {
          if (value !== null && value !== "") {
            selectCart(value);
          }
        }}
        size="sm"
        value={activeCartId}
      >
        <RadioGroup.Label className="sr-only">{cs.checkout.selector.active}</RadioGroup.Label>
        <RadioGroup.ItemGroup>
          {carts.map((cart) => (
            <div
              className="flex min-w-0 items-center justify-between gap-(--dimension-8)"
              key={cart.id}
            >
              <RadioGroup.Item className="min-w-0 flex-1" value={cart.id}>
                <RadioGroup.ItemHiddenInput />
                <RadioGroup.ItemControl />
                <RadioGroup.ItemContent>
                  <RadioGroup.ItemText className="wrap-anywhere leading-(--sf-checkout-heading-leading)! font-bold">
                    {cart.name}
                  </RadioGroup.ItemText>
                </RadioGroup.ItemContent>
              </RadioGroup.Item>
              <Button
                appearance="ghost"
                aria-label={`${cs.checkout.selector.rename} ${cart.name}`}
                disabled={!ready}
                onClick={() => {
                  setName(cart.name);
                  setError("");
                  setDialog({ rename: cart });
                }}
                severity="secondary"
                size="sm"
              >
                {cs.checkout.selector.rename}
              </Button>
              <ActionIcon
                aria-label={cs.checkout.selector.removeAria(cart.name)}
                disabled={!ready || carts.length === 1}
                icon="token-icon-sf-checkout-remove"
                onClick={() => setDialog(cart)}
                size="md"
              />
            </div>
          ))}
        </RadioGroup.ItemGroup>
      </RadioGroup>
      <Button
        appearance="outline"
        block
        className="mt-(--dimension-24)"
        data-sf-checkout-action
        disabled={!ready || carts.length >= 30}
        onClick={() => {
          setName("");
          setError("");
          setDialog("create");
        }}
        severity="secondary"
        size="sm"
        uppercase
      >
        {cs.checkout.selector.add}
      </Button>
      <Dialog
        actions={
          <>
            <Button appearance="outline" onClick={() => setDialog(null)} severity="secondary">
              {cs.checkout.selector.cancel}
            </Button>
            <Button
              onClick={() => {
                if (editing) {
                  create();
                } else if (dialog && "id" in dialog) {
                  removeCart(dialog.id);
                  setDialog(null);
                }
              }}
              severity={editing ? "primary" : "danger"}
            >
              {editing ? editLabel : cs.checkout.selector.remove}
            </Button>
          </>
        }
        customTrigger
        description={
          dialog !== null && dialog !== "create" && "id" in dialog
            ? cs.checkout.selector.removeDescription(dialog.name)
            : undefined
        }
        onOpenChange={({ open }) => {
          if (!open) {
            setDialog(null);
          }
        }}
        open={dialog !== null}
        role={editing ? "dialog" : "alertdialog"}
        size="sm"
        title={editing ? editLabel : cs.checkout.selector.removeTitle}
      >
        {editing && (
          <FormInput
            helpText={error}
            id="new-cart-name"
            label={cs.checkout.selector.name}
            maxLength={80}
            onChange={(event) => {
              setName(event.target.value);
              setError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                create();
              }
            }}
            required
            validateStatus={error ? "error" : "default"}
            value={name}
          />
        )}
      </Dialog>
    </section>
  );
};
