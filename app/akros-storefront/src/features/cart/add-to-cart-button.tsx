"use client";

import { ProductCard } from "@techsio/ui-kit/molecules/product-card";

import { useCart } from "./cart-provider";
import { useDictionary } from "@/ontos/market-context";
import type { CartItemSnapshot } from "@/features/cart/cart-state";

export const AddToCartButton = ({
  item,
  label,
  quantity = 1,
}: {
  item: CartItemSnapshot;
  label?: string;
  quantity?: number;
}) => {
  const { adding, addItem, ready } = useCart();
  const dictionary = useDictionary();
  const text = label ?? dictionary.actions.addToCart;

  return (
    <ProductCard.Button
      action="cart"
      aria-disabled={adding}
      aria-label={`${text}: ${item.variantLabel ?? item.name}`}
      // Until the cart is restored in the browser, the server-rendered button has no click handler.
      disabled={!ready}
      onClick={() => {
        void addItem(item, quantity);
      }}
    >
      {text}
    </ProductCard.Button>
  );
};
