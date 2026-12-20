import { settleBrowser } from "../support/browser";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, it, expect, rstest } from "@rstest/core";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import { CartNavigation } from "@/features/cart/cart-content";
import { CartItemsTable } from "@/features/checkout/cart-items-table";
import type { CartState } from "@/features/cart/cart-state";
import { cs } from "@/i18n/cs";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

const cart: CartState = {
  lines: [
    {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 200,
      name: "Vruty",
      priceExcludingVatMinor: 100,
      priceMinor: 121,
      productId: "p",
      quantity: 200,
      quantityStep: 200,
      sku: "S",
      slug: "p",
      stockCount: 1000,
      unit: "ks",
      variantId: "v",
      variantLabel: "3,5 × 16",
      vatRate: 21,
    },
  ],
  version: 3,
};
const Harness = () => {
  const { cart: current, dispatch } = useCart();
  return (
    <>
      <button onClick={() => dispatch({ cart, type: "revalidate" })} type="button">
        Načíst
      </button>
      <output aria-label="Ceny">{JSON.stringify(current)}</output>
      <CartRevalidation />
    </>
  );
};
let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
afterEach(async () => {
  cleanup();
  rstest.useRealTimers();
  if (network) {
    await network.idle();
    await network.close();
    network = null;
  }
});
it("discloses old/new unit, line and cart totals BEFORE acceptance and changes nothing until clicked", async () => {
  const quoted = {
    ...cart,
    lines: [{ ...cart.lines[0], priceExcludingVatMinor: 101, priceMinor: 122 }],
  };
  network = await serveHttp((request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/ontos/cart") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return Response.json({ canCheckout: false, cart: quoted, issues: [], priceChanged: true });
  });
  browserAt(network.origin);
  const user = userEvent.setup();
  render(
    <CartProvider storage={null}>
      <CartQuoteProvider>
        <Harness />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Načíst" }));
  await screen.findByRole("button", { name: "Přijmout nové ceny" });
  await settleBrowser();
  expect(screen.getByText(/Za ks:/u).textContent).toMatch(/1,21[^→]*→.*1,22/u);
  expect(screen.getByText(/Za 200 ks:/u).textContent).toMatch(/242[^→]*→.*244/u);
  expect(screen.getByText(/Celkem za zboží:/u).textContent).toMatch(/242[^→]*→.*244/u);
  expect(JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines[0].priceMinor).toBe(
    121,
  );
  await user.click(screen.getByRole("button", { name: "Přijmout nové ceny" }));
  await waitFor(() =>
    expect(
      JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines[0].priceMinor,
    ).toBe(122),
  );
});

it("shows an explicit error with 'Zkusit znovu' and keeps the continue action disabled until a quote succeeds", async () => {
  let attempts = 0;
  network = await serveHttp((request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/ontos/cart") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    attempts += 1;
    if (attempts === 1) {
      return Response.json({ message: "Spojení s OntOS se nepodařilo." }, { status: 503 });
    }
    return Response.json({
      canCheckout: true,
      cart,
      issues: [],
      lineIssues: [],
      priceChanged: false,
      totals: { netMinor: 20_000, shippingMinor: null, totalMinor: 24_200, totalVatMinor: 4200 },
    });
  });
  browserAt(network.origin);
  const user = userEvent.setup();
  render(
    <CartProvider storage={null}>
      <CartQuoteProvider>
        <Harness />
        <CartNavigation />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Načíst" }));
  await screen.findByText(/Ceny a dostupnost se teď nepodařilo ověřit/u);
  expect(screen.getByText("Aktuální ceny a dostupnost z OntOS")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Vybrat dopravu a platbu" }).disabled,
  ).toBe(true);
  await user.click(screen.getByRole("button", { name: "Zkusit znovu" }));
  await screen.findByText("Ceny, množství a dostupnost byly ověřeny v OntOS.");
  expect(screen.getByRole("link", { name: "Vybrat dopravu a platbu" })).toBeTruthy();
});

const advance = async (ms: number) => {
  await act(async () => {
    await rstest.advanceTimersByTimeAsync(ms);
  });
};

const confirmed = (quoted: CartState) => ({
  canCheckout: true,
  cart: quoted,
  issues: [],
  priceChanged: false,
  totals: { netMinor: 20_000, shippingMinor: null, totalMinor: 24_200, totalVatMinor: 4200 },
});

// Under parallel load STABLE took longer than the browser's old 8 s limit: the browser aborted its newest check, the
// Shell logged the relayed read as "All fibers interrupted without error" (HTTP 499) and the shopper saw an outage.
it("waits for a slow check instead of abandoning it as an outage, and shows its answer", async () => {
  const arrived = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  network = await serveHttp(async () => {
    arrived.resolve(null);
    await release.promise;
    return Response.json(confirmed(cart));
  });
  browserAt(network.origin);
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const next = { name: "Vybrat dopravu a platbu" };
  try {
    render(
      <CartProvider storage={null}>
        <CartQuoteProvider>
          <Harness />
          <CartNavigation />
        </CartQuoteProvider>
      </CartProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Načíst" }));
    await advance(100);
    await arrived.promise;
    // Past the old 8 s browser limit, with the check still waiting for its answer.
    await advance(10_000);
    expect(screen.getByText("Ověřuji aktuální cenu a dostupnost v OntOS…")).toBeTruthy();
    expect(screen.queryByText(/Ceny a dostupnost se teď nepodařilo ověřit/u)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", next).disabled).toBe(true);
    rstest.useRealTimers();
    release.resolve(null);
    await network.idle();
    await waitFor(() => expect(screen.getByRole("link", next)).toBeTruthy());
    expect(network.requests).toHaveLength(1);
  } finally {
    release.resolve(null);
  }
});

const Requantify = () => {
  const { dispatch } = useCart();
  return (
    <button
      onClick={() =>
        dispatch({
          cart: { ...cart, lines: cart.lines.map((line) => ({ ...line, quantity: 400 })) },
          type: "revalidate",
        })
      }
      type="button"
    >
      Změnit množství
    </button>
  );
};

it("drops a check a newer cart replaced without an error, and shows the newest answer", async () => {
  const firstArrived = Promise.withResolvers<null>();
  const firstHeld = Promise.withResolvers<null>();
  network = await serveHttp(async (request) => {
    const { cart: posted }: { cart: CartState } = await request.json();
    if (posted.lines[0]?.quantity === 200) {
      firstArrived.resolve(null);
      // The superseded check answers only after the newer one did, as the outage its abort became on STABLE.
      await firstHeld.promise;
      return Response.json({ message: "OntOS je nedostupný." }, { status: 503 });
    }
    return Response.json(confirmed(posted));
  });
  browserAt(network.origin);
  const user = userEvent.setup();
  render(
    <CartProvider storage={null}>
      <CartQuoteProvider>
        <Harness />
        <Requantify />
        <CartNavigation />
      </CartQuoteProvider>
    </CartProvider>,
  );
  try {
    await user.click(screen.getByRole("button", { name: "Načíst" }));
    await firstArrived.promise;
    await user.click(screen.getByRole("button", { name: "Změnit množství" }));
    // The browser aborted the superseded check.
    await network.aborts[0];
    await screen.findByRole("link", { name: "Vybrat dopravu a platbu" });
  } finally {
    firstHeld.resolve(null);
  }
  await network.idle();
  expect(screen.getByRole("link", { name: "Vybrat dopravu a platbu" })).toBeTruthy();
  expect(screen.queryByText(/Ceny a dostupnost se teď nepodařilo ověřit/u)).toBeNull();
  expect(screen.queryByText(cs.cart.quote.refreshFailed)).toBeNull();
});

it("marks a blocked line with its unavailable state and names the variant", async () => {
  const message = "Vruty (3,5 × 16): dostupnost nelze ověřit, objednávku proto nelze dokončit.";
  network = await serveHttp((request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/ontos/cart") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return Response.json({
      canCheckout: false,
      cart,
      issues: [message],
      lineIssues: [{ code: "AVAILABILITY_UNKNOWN", message, productId: "p", variantId: "v" }],
      priceChanged: false,
      totals: null,
    });
  });
  browserAt(network.origin);
  const user = userEvent.setup();
  render(
    <CartProvider storage={null}>
      <CartQuoteProvider>
        <Harness />
        <CartItemsTable />
        <CartNavigation />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Načíst" }));
  await screen.findByText("Objednávku teď nelze dokončit");
  await settleBrowser();
  expect(screen.getByText("Dostupnost nelze ověřit")).toBeTruthy();
  expect(screen.queryByText("Skladem")).toBeNull();
  expect(screen.getAllByText(message).length).toBeGreaterThan(0);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Vybrat dopravu a platbu" }).disabled,
  ).toBe(true);
});

it.each([false, true])(
  "refreshes a blocked cart's sales limits so 200 can be corrected to 80 without accepting a changed price (%s)",
  async (changePrice: boolean) => {
    const message = "Vruty (3,5 × 16): skladem je pouze 95 ks.";
    network = await serveHttp(async (request) => {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/api/ontos/cart") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      const { cart: requested } = await request.json();
      const [line] = requested.lines;
      const insufficientStock = line.quantity > 95;
      const priceMinor = changePrice ? 122 : 121;
      const priceChanged = line.priceMinor !== priceMinor;
      return Response.json({
        canCheckout: !insufficientStock && !priceChanged,
        cart: {
          ...requested,
          lines: [
            {
              ...line,
              minimumQuantity: 20,
              priceExcludingVatMinor: 101,
              priceMinor,
              quantityStep: 20,
              stockCount: 95,
            },
          ],
        },
        issues: insufficientStock ? [message] : [],
        lineIssues: insufficientStock
          ? [{ code: "INSUFFICIENT_STOCK", message, productId: "p", variantId: "v" }]
          : [],
        priceChanged,
      });
    });
    browserAt(network.origin);
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <CartQuoteProvider>
          <Harness />
          <CartItemsTable />
          <CartNavigation />
        </CartQuoteProvider>
      </CartProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Načíst" }));
    const input = await screen.findByRole("spinbutton");
    await waitFor(() => expect(input.getAttribute("aria-valuemin")).toBe("20"));
    expect(input.getAttribute("aria-valuemax")).toBe("80");
    const [blockedLine] = JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines;
    expect(blockedLine.quantity).toBe(200);
    expect(blockedLine.priceMinor).toBe(121);
    expect(blockedLine.priceExcludingVatMinor).toBe(100);
    await screen.findByText("Objednávku teď nelze dokončit");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Vybrat dopravu a platbu" }).disabled,
    ).toBe(true);

    await user.clear(input);
    await user.type(input, "80");
    await user.tab();
    await waitFor(() =>
      expect(
        JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines[0].quantity,
      ).toBe(80),
    );
    await screen.findByRole(changePrice ? "button" : "link", {
      name: changePrice ? "Přijmout nové ceny" : "Vybrat dopravu a platbu",
    });
    expect(
      JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines[0].priceMinor,
    ).toBe(121);
    expect(
      screen.queryByRole<HTMLButtonElement>("button", { name: "Vybrat dopravu a platbu" })
        ?.disabled ?? false,
    ).toBe(changePrice);
    if (changePrice) {
      await user.click(screen.getByRole("button", { name: "Přijmout nové ceny" }));
    }
    await screen.findByRole("link", { name: "Vybrat dopravu a platbu" });
    expect(JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null").lines[0].quantity).toBe(
      80,
    );
    await settleBrowser();
  },
);
