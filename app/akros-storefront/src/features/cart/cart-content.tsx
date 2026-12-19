"use client";
import StoreLink from "@/components/store-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { useCartQuote } from "@/ontos/cart-revalidation";
import { CartRemovalNotice } from "@/features/cart/cart-notifications";
import { useCart } from "./cart-provider";
import { CartItemsTable } from "@/features/checkout/cart-items-table";
import { CartServices } from "@/features/checkout/cart-services";
import { useDictionary } from "@/ontos/market-context";
import { CartFileActions } from "./cart-file-actions";
import { CartWeight } from "./cart-weight";

export const CartContent = () => {
  const cs = useDictionary();
  const { cart, ready } = useCart();
  if (!ready) {
    return <output>{cs.cart.loading}</output>;
  }
  if (!cart.lines.length) {
    return (
      <section className="grid justify-items-center gap-6 rounded-sm bg-(--color-base) px-6 py-12 text-center">
        <h1 className="text-lg font-medium">{cs.cart.title}</h1>
        <p>{cs.cart.empty}</p>
        <CartRemovalNotice />
        <CartFileActions />
        <LinkButton
          as={StoreLink}
          href="/kategorie/nerezovy-spojovaci-material"
          severity="primary"
          size="sm"
        >
          {cs.actions.backToCatalog}
        </LinkButton>
      </section>
    );
  }
  return (
    <section aria-labelledby="cart-title" className="sf-checkout-panel">
      <h1 className="sf-checkout-section-heading" id="cart-title">
        {cs.cart.itemsTitle}
      </h1>
      <CartItemsTable />
      <CartFileActions />
      <CartWeight />
      <CartServices />
    </section>
  );
};

export const CartNavigation = () => {
  const cs = useDictionary();
  const quote = useCartQuote();
  const blocked = quote ? !quote.canContinue : false;
  return (
    <div className="sf-checkout-actions" data-sf-cart-navigation>
      <LinkButton
        as={StoreLink}
        className="sf-checkout-back"
        data-sf-checkout-action
        href="/"
        severity="secondary"
        size="sm"
        uppercase
      >
        {cs.cart.backToShop}
      </LinkButton>
      {blocked ? (
        <div className="sf-checkout-next">
          <Button
            aria-describedby="cart-continue-blocked"
            data-sf-checkout-action
            disabled
            severity="primary"
            size="sm"
            type="button"
            uppercase
          >
            {cs.cart.chooseDelivery}
          </Button>
          <p
            className={
              quote?.status === "checking" ? "sr-only" : "text-xs text-(--color-fg-secondary)"
            }
            id="cart-continue-blocked"
          >
            {quote?.blockedReason}
          </p>
        </div>
      ) : (
        <div className="sf-checkout-next">
          <LinkButton
            as={StoreLink}
            data-sf-checkout-action
            href="/kosik/doprava-platba"
            severity="primary"
            size="sm"
            uppercase
          >
            {cs.cart.chooseDelivery}
          </LinkButton>
        </div>
      )}
    </div>
  );
};
