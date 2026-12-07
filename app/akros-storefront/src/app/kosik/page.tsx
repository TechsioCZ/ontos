import type { Metadata } from "next";
import { CartContent } from "@/features/cart/cart-content";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { cart } = await getDictionary();
  return { title: cart.title };
};

const CartPage = () => <CartContent />;

export default CartPage;
