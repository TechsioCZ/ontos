"use client";

import { useState } from "react";
import { ProductCard } from "@techsio/ui-kit/molecules/product-card";

import { useCart } from "./cart-provider";
import { OrderQuantityField, usePurchaseTotal } from "./order-quantity-field";
import { formatOrderQuantity, quantityRule } from "./order-quantity";
import { useDictionary, useMoney } from "@/ontos/market-context";
import type { CartItemSnapshot } from "@/features/cart/cart-state";

/** A card's quick add: the shared quantity control and a button that says how much it adds. */
export const AddToCartButton = ({ item }: { item: CartItemSnapshot }) => {
  const { adding, addItem, ready } = useCart();
  const cs = useDictionary();
  const { locale } = useMoney();
  const rule = quantityRule(item);
  const [quantity, setQuantity] = useState(rule.minimum);
  const totalFor = usePurchaseTotal(item);
  const text = cs.quantity.addToCart(formatOrderQuantity(quantity, locale, rule), item.unit);
  return (
    <OrderQuantityField
      action={
        <ProductCard.Button
          action="cart"
          aria-disabled={adding}
          aria-label={`${text}: ${item.variantLabel ?? item.name}`}
          className="sf-quantity__buy"
          // Until the cart is restored in the browser, the server-rendered button has no click handler.
          disabled={!ready || rule.maximum <= 0}
          onClick={() => {
            void addItem(item, quantity);
          }}
        >
          {text}
        </ProductCard.Button>
      }
      label={item.variantLabel ?? item.name}
      layout="stack"
      onValueChange={setQuantity}
      rule={rule}
      startsAtMinimum
      totalFor={totalFor}
      value={quantity}
    />
  );
};
