import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import type { ReactNode } from "react";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { CheckoutLayout } from "@/features/checkout/checkout-layout";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";

const CartLayout = ({ children }: { children: ReactNode }) => (
  <div className="min-h-screen bg-(--color-base)">
    <SiteHeader />
    <main>
      <CheckoutProvider>
        <CartQuoteProvider>
          <CartRevalidation />
          <CheckoutLayout>{children}</CheckoutLayout>
        </CartQuoteProvider>
      </CheckoutProvider>
    </main>
    <SiteFooter />
  </div>
);

export default CartLayout;
