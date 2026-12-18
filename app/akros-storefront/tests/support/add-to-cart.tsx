import { useCart } from "@/features/cart/cart-provider";
import type { CartItemSnapshot } from "@/features/cart/cart-state";
import { useDictionary } from "@/ontos/market-context";

/** Adds a fixed quantity in one click: a harness for cart behaviour, apart from the shop's quantity control. */
export const AddToCartButton = ({
  item,
  quantity = 1,
}: {
  item: CartItemSnapshot;
  quantity?: number;
}) => {
  const { adding, addItem, ready } = useCart();
  const text = useDictionary().actions.addToCart;
  return (
    <button
      aria-disabled={adding}
      aria-label={`${text}: ${item.variantLabel ?? item.name}`}
      disabled={!ready}
      onClick={() => {
        void addItem(item, quantity);
      }}
      type="button"
    >
      {text}
    </button>
  );
};
