"use client";
import StoreLink from "@/components/store-link";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { useRouter } from "next/navigation";
import {
  useDictionary,
  useMarketCountries,
  useStoreHref,
  useStorePathname,
} from "@/ontos/market-context";
import { Steps, useSteps } from "@techsio/ui-kit/molecules/steps";
import { ProductGrid } from "@/components/product-grid";
import { Schema } from "effect";
import { CatalogProductSummarySchema } from "@/ontos/catalog-types";
import type { CatalogProductSummary } from "@/ontos/catalog-types";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useCart } from "@/features/cart/cart-provider";
import { CartNavigation } from "@/features/cart/cart-content";
import { CartSelector } from "@/features/cart/cart-selector";
import { checkoutSteps, getReachableStep } from "@/features/checkout/checkout-state";
import { useCheckout } from "./checkout-provider";
import { useCartQuote } from "@/ontos/cart-revalidation";
import { CheckoutSummary } from "./checkout-summary";
import { placedOrderHref } from "./placed-order";

const UnconfirmedOrder = () => {
  const cs = useDictionary();
  const { completeOrder, storageError } = useCheckout();
  const router = useRouter();
  const storeHref = useStoreHref();
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const confirmOrder = async () => {
    if (sendingRef.current) {
      return;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      const order = await completeOrder();
      if (order) {
        router.push(storeHref(placedOrderHref(order.orderId, order.redirectUrl)));
      }
    } catch (error) {
      sendingRef.current = false;
      setSending(false);
      throw error;
    }
    sendingRef.current = false;
    setSending(false);
  };
  return (
    <section
      aria-label={cs.checkout.unconfirmed.label}
      className="order-1 grid gap-4 rounded-sm bg-(--color-base) p-6"
    >
      <h1 className="font-bold">{cs.checkout.unconfirmed.title}</h1>
      <p>{cs.checkout.unconfirmed.description}</p>
      {storageError && (
        <p className="text-sm text-(--color-danger)" role="alert">
          {storageError}
        </p>
      )}
      <Button
        disabled={sending}
        onClick={() => {
          void confirmOrder();
        }}
        type="button"
      >
        {sending ? cs.checkout.unconfirmed.checking : cs.checkout.unconfirmed.confirm}
      </Button>
    </section>
  );
};

const CheckoutStepContent = ({
  children,
  reachable,
  step,
}: {
  children: ReactNode;
  reachable: number | null;
  step: number;
}) => {
  const cs = useDictionary();
  const { hasUnconfirmedOrder, methodsError, ready, retryMethods, submitted } = useCheckout();
  if (submitted) {
    // The order is placed and its confirmation is opening: the emptied cart must not flip the step.
    return <output className="block py-12 text-center">{cs.checkout.review.opening}</output>;
  }
  if (hasUnconfirmedOrder && step === 3) {
    return null;
  }
  if (reachable === null && methodsError !== "") {
    // A deep link past delivery waits for the first list; when it failed, the shopper can ask again.
    return (
      <div className="grid justify-items-center gap-3 py-12 text-center" role="alert">
        <p>{methodsError}</p>
        <Button onClick={retryMethods} severity="secondary" size="sm" type="button">
          {cs.checkout.delivery.retry}
        </Button>
      </div>
    );
  }
  if (!ready || reachable !== step) {
    return <output className="block py-12 text-center">{cs.cart.loading}</output>;
  }
  return (
    <Steps.Content className="order-1 min-w-0" index={step}>
      {children}
    </Steps.Content>
  );
};

const canAdvanceWithQuote = (quote: ReturnType<typeof useCartQuote>) =>
  quote?.canContinue !== false &&
  (quote?.enabled !== true ||
    (quote.status === "ready" && quote.quote?.canCheckout === true && !quote.quote.priceChanged));

const CheckoutNavigation = ({ step }: { step: number }) => {
  const cs = useDictionary();
  const quote = useCartQuote();
  const router = useRouter();
  const storeHref = useStoreHref();
  const { cart } = useCart();
  const {
    accountEmail,
    accountReady,
    chooseGuestCheckout,
    guestCheckout,
    hasUnconfirmedOrder,
    ready,
  } = useCheckout();
  const cartBlocked = !canAdvanceWithQuote(quote);
  if (!ready || cart.lines.length === 0 || hasUnconfirmedOrder || step !== 0) {
    return null;
  }
  if (!accountReady) {
    return <output>{cs.checkout.verifyingLogin}</output>;
  }
  if (accountEmail !== null || guestCheckout) {
    return <CartNavigation />;
  }
  return (
    <section
      aria-labelledby="checkout-choice"
      className="order-3 mt-6 grid gap-3 rounded-sm bg-(--color-base) p-6"
    >
      <h2 className="font-bold" id="checkout-choice">
        {cs.checkout.chooser.title}
      </h2>
      <p>{cs.checkout.chooser.description}</p>
      <div className="sf-checkout-actions">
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
        <div className="sf-checkout-next">
          <Button
            aria-describedby={cartBlocked ? "checkout-choice-blocked" : undefined}
            data-sf-checkout-action
            disabled={cartBlocked}
            onClick={() => {
              chooseGuestCheckout();
              router.push(storeHref(checkoutSteps[1].href));
            }}
            severity="primary"
            size="sm"
            type="button"
            uppercase
          >
            {cs.checkout.chooser.withoutAccount}
          </Button>
          <div data-sf-checkout-account-links>
            <StoreLink href="/prihlaseni?returnTo=%2Fkosik">{cs.checkout.chooser.signIn}</StoreLink>
            <StoreLink href="/registrace?returnTo=%2Fkosik">
              {cs.checkout.chooser.createAccount}
            </StoreLink>
          </div>
        </div>
      </div>
      {cartBlocked && (
        <p className="text-xs text-(--color-fg-secondary)" id="checkout-choice-blocked">
          {quote?.blockedReason}
        </p>
      )}
    </section>
  );
};

const isCards = Schema.is(Schema.mutable(Schema.Array(CatalogProductSummarySchema)));

// A recommendation can price hundreds of variants through the same portal as the cart.
// Give the first quote priority, then keep the cards mounted across quantity changes.
const CheckoutRecommendations = ({ step }: { step: number }) => {
  const cs = useDictionary();
  const [recommendations, setRecommendations] = useState<CatalogProductSummary[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch("/api/ontos/checkout/recommendations", {
          cache: "no-store",
          headers: marketRequestHeaders(),
          signal: controller.signal,
        });
        if (response.ok) {
          const cards: unknown = await response.json();
          if (!controller.signal.aborted && isCards(cards)) {
            setRecommendations(cards);
          }
        }
      } catch {
        // An interrupted or unavailable catalog leaves this optional section out.
      }
    };
    void load();
    return () => controller.abort();
  }, []);
  if (recommendations.length === 0) {
    return null;
  }
  return (
    <section
      aria-labelledby="checkout-recommendations"
      className="sf-checkout-recommendations"
      data-sf-checkout-recommendations={checkoutSteps[step].key}
    >
      <h2
        className={step === 1 ? "sr-only" : "sf-checkout-recommendations-heading"}
        id="checkout-recommendations"
      >
        {cs.checkout.recommendationsTitle}
      </h2>
      <ProductGrid action="detail" columns="checkout" products={recommendations} />
    </section>
  );
};

// A deep link past delivery waits for the first verified shipping list.
const reachableCheckoutStep = (
  canCheckout: boolean,
  step: number,
  cart: ReturnType<typeof useCart>["cart"],
  draft: ReturnType<typeof useCheckout>["draft"],
  methods: ReturnType<typeof useCheckout>["methods"] | null,
  paymentMethods: ReturnType<typeof useCheckout>["paymentMethods"],
  countries: readonly string[],
): number | null => {
  if (!canCheckout || cart.lines.length === 0) {
    return 0;
  }
  if (methods === null && step > 1) {
    return null;
  }
  return getReachableStep(step, cart, draft, methods ?? [], paymentMethods, countries);
};

export const CheckoutLayout = ({ children }: { children: ReactNode }) => {
  const cs = useDictionary();
  const countries = useMarketCountries();
  const quote = useCartQuote();
  const pathname = useStorePathname();
  const router = useRouter();
  const storeHref = useStoreHref();
  const { cart } = useCart();
  const pendingCut = cart.lines.some(
    (line) => line.cut !== undefined && line.cutQuote === undefined,
  );
  const {
    accountEmail,
    accountReady,
    draft,
    guestCheckout,
    hasUnconfirmedOrder,
    methods,
    methodsLoaded,
    paymentMethods,
    ready,
    sending,
    storageError,
    submitted,
  } = useCheckout();
  const canAdvance = !pendingCut && canAdvanceWithQuote(quote);
  const canCheckout = !pendingCut && (accountEmail !== null || guestCheckout);
  const step = Math.max(
    0,
    checkoutSteps.findIndex((item) => item.href === pathname),
  );
  const showCartDetails = ready && !hasUnconfirmedOrder && cart.lines.length > 0 && step < 3;
  const reachable = reachableCheckoutStep(
    canCheckout,
    step,
    cart,
    draft,
    methodsLoaded ? methods : null,
    paymentMethods,
    countries,
  );
  const steps = useSteps({
    count: 4,
    onStepChange: ({ step: next }) => {
      if (next > step && !canAdvance) {
        return;
      }
      router.push(
        storeHref(
          checkoutSteps[
            canCheckout
              ? getReachableStep(next, cart, draft, methods, paymentMethods, countries)
              : 0
          ].href,
        ),
      );
    },
    step,
  });
  useEffect(() => {
    if (
      ready &&
      accountReady &&
      reachable !== null &&
      !submitted &&
      !hasUnconfirmedOrder &&
      reachable !== step
    ) {
      router.replace(storeHref(checkoutSteps[reachable].href));
    }
  }, [ready, accountReady, reachable, router, step, submitted, hasUnconfirmedOrder, storeHref]);
  return (
    <div
      className="bg-(--color-fill-surface) px-(--sf-checkout-page-gutter) pt-(--sf-checkout-padding-top) pb-(--sf-checkout-padding-bottom) font-medium leading-(--sf-checkout-body-leading) text-(--sf-checkout-ink)"
      data-sf-checkout
    >
      <Steps.RootProvider appearance="subtle" size="md" value={steps}>
        <div
          className="mx-auto grid w-full max-w-(--sf-checkout-content-width) items-start gap-(--dimension-24) 2xl:grid-cols-[minmax(0,1fr)_var(--sf-checkout-sidebar-width)]"
          data-sf-checkout-body
        >
          <div className="contents min-w-0 2xl:block">
            <Steps.List aria-label={cs.checkout.stepsLabel} data-sf-checkout-steps>
              {checkoutSteps.map((item, index) => (
                <Steps.Item index={index} key={item.href}>
                  <Steps.Trigger
                    disabled={
                      !ready ||
                      sending ||
                      (!canCheckout && index > 0) ||
                      (index > step && !canAdvance) ||
                      getReachableStep(index, cart, draft, methods, paymentMethods, countries) !==
                        index
                    }
                  >
                    <Steps.Indicator>
                      <Steps.Number />
                    </Steps.Indicator>
                    <Steps.Title data-sf-checkout-step-title>
                      {cs.checkout.steps[item.key]}
                    </Steps.Title>
                  </Steps.Trigger>
                  <Steps.Separator />
                </Steps.Item>
              ))}
            </Steps.List>
            {storageError && step !== 3 && !hasUnconfirmedOrder && (
              <p className="mb-4 text-sm text-(--color-danger)" role="alert">
                {storageError}
              </p>
            )}
            {ready && hasUnconfirmedOrder && <UnconfirmedOrder />}
            <CheckoutStepContent reachable={reachable} step={step}>
              {children}
            </CheckoutStepContent>
            <CheckoutNavigation step={step} />
            {showCartDetails && quote?.lastQuote && <CheckoutRecommendations step={step} />}
          </div>
          {ready && (
            <div className="order-2 grid min-w-0 gap-(--dimension-16) 2xl:order-none">
              <CartSelector />
              {showCartDetails && !pendingCut && <CheckoutSummary />}
            </div>
          )}
        </div>
      </Steps.RootProvider>
    </div>
  );
};
