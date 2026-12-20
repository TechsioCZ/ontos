import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "@rstest/core";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { CheckoutSummary } from "@/features/checkout/checkout-summary";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

const ChangeQuantity = () => {
  const { dispatch } = useCart();
  return (
    <button
      onClick={() => dispatch({ productId: "washer", quantity: 2, type: "set-quantity" })}
      type="button"
    >
      Změnit množství
    </button>
  );
};

it("keeps the last confirmed amounts while repricing and hides them after a failed quote", async () => {
  const reprice = Promise.withResolvers<null>();
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/account") {
      return Response.json({ account: null });
    }
    if (pathname === "/api/ontos/checkout") {
      return Response.json({ shippingMethods: [] });
    }
    if (pathname !== "/api/ontos/cart") {
      return new Response(null, { status: 404 });
    }
    const { cart }: { cart: CartState } = await request.json();
    if (cart.lines[0].quantity === 2) {
      await reprice.promise;
      return Response.json({}, { status: 503 });
    }
    return Response.json({
      canCheckout: true,
      cart,
      issues: [],
      priceChanged: false,
      totals: { netMinor: 10_000, shippingMinor: null, totalMinor: 12_100, totalVatMinor: 2100 },
    });
  });
  try {
    browserAt(`${network.origin}/kosik`);
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [
          {
            imageAlt: "",
            imageSrc: "",
            minimumQuantity: 1,
            name: "Podložka",
            priceExcludingVatMinor: 10_000,
            priceMinor: 12_100,
            productId: "washer",
            quantity: 1,
            sku: "W",
            slug: "washer",
            stockCount: 5,
            unit: "ks",
            vatRate: 21,
          },
        ],
        version: 3,
      }),
    );
    renderStorefront(
      <CartProvider>
        <CheckoutProvider>
          <CartQuoteProvider>
            <CheckoutSummary />
            <ChangeQuantity />
          </CartQuoteProvider>
        </CheckoutProvider>
      </CartProvider>,
    );
    const summary = screen.getByRole("complementary", { name: "Shrnutí" });
    const view = within(summary);
    await view.findByText("100 Kč");
    const terms = view.getAllByRole("term");
    const values = view.getAllByRole("definition");
    expect(values.map((value) => value.textContent)).toEqual([
      "121 Kč",
      "Bude vybráno",
      "21 Kč",
      "100 Kč",
      "121 Kč",
    ]);
    const note = () => summary.querySelector("p")?.textContent;
    expect(note()).toBe("DPH a částky bez daně spočítal OntOS při ověření košíku.");
    const expectMasked = () => {
      expect(terms.every((term) => term.isConnected)).toBe(true);
      expect(values.every((value) => value.isConnected)).toBe(true);
      expect(values.map((value) => value.textContent)).toEqual([
        "—",
        "Bude vybráno",
        "—",
        "—",
        "—",
      ]);
    };
    fireEvent.click(screen.getByRole("button", { name: "Změnit množství" }));
    // While the new quote is fetched, the last confirmed amounts stay, marked as updating: no dashes, no zeros.
    expect(values.map((value) => value.textContent)).toEqual([
      "121 Kč",
      "Bude vybráno",
      "21 Kč",
      "100 Kč",
      "121 Kč",
    ]);
    expect(summary.getAttribute("aria-busy")).toBe("true");
    expect(summary.dataset.sfCheckoutSummary).toBe("updating");
    expect(note()).toBe("Aktualizuji částky podle OntOS…");
    reprice.resolve(null);
    await waitFor(() => expect(summary.getAttribute("aria-busy")).toBe("false"));
    expectMasked();
  } finally {
    reprice.resolve(null);
    cleanup();
    await network.idle();
    await network.close();
  }
});
