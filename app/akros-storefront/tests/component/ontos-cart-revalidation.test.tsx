import { settleBrowser } from "../support/browser";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, it, expect, vi } from "vitest";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import { CartNavigation } from "@/features/cart/cart-content";
import { CartItemsTable } from "@/features/checkout/cart-items-table";
import type { CartState } from "@/features/cart/cart-state";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

const cart: CartState = {
  lines: [
    {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 200,
      name: "Vruty",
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
  vi.useRealTimers();
  if (network) {
    await network.idle();
    await network.close();
    network = null;
  }
});
it("discloses old/new unit, line and cart totals BEFORE acceptance and changes nothing until clicked", async () => {
  const quoted = { ...cart, lines: [{ ...cart.lines[0], priceMinor: 122 }] };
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
    await vi.advanceTimersByTimeAsync(ms);
  });
};

it("uses a slow quote only until its original deadline and starts the missed refresh without overlap", async () => {
  const arrived = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const refreshing = Promise.withResolvers<null>();
  const confirm = Promise.withResolvers<null>();
  network = await serveHttp(async () => {
    if (network?.requests.length === 1) {
      arrived.resolve(null);
      await release.promise;
    } else {
      refreshing.resolve(null);
      await confirm.promise;
    }
    return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
  });
  browserAt(network.origin);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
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
    await advance(9470);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(network.requests).toHaveLength(1);
    expect(screen.getByRole<HTMLButtonElement>("button", next).disabled).toBe(true);
    release.resolve(null);
    await settleBrowser();
    expect(screen.getByRole("link", next)).toBeTruthy();
    await advance(279);
    expect(screen.getByRole("link", next)).toBeTruthy();
    await advance(1);
    expect(screen.getByRole<HTMLButtonElement>("button", next).disabled).toBe(true);
    await refreshing.promise;
    confirm.resolve(null);
    await network.idle();
    expect(screen.getByRole("link", next)).toBeTruthy();
    expect(network.requests).toHaveLength(2);
  } finally {
    release.resolve(null);
    confirm.resolve(null);
  }
});

it("discards an expired response even when the browser has not run the abort timer", async () => {
  const arrived = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  network = await serveHttp(async () => {
    if (network?.requests.length === 1) {
      arrived.resolve(null);
      await release.promise;
      const stale = { ...cart, lines: [{ ...cart.lines[0], stockCount: 400 }] };
      return Response.json({ canCheckout: true, cart: stale, issues: [], priceChanged: false });
    }
    return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
  });
  browserAt(network.origin);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
    vi.setSystemTime(Date.now() + 9750);
    release.resolve(null);
    await network.idle();
    expect(JSON.parse(screen.getByLabelText("Ceny").textContent ?? "null")).toEqual(cart);
    const next = { name: "Vybrat dopravu a platbu" };
    expect(screen.getByRole<HTMLButtonElement>("button", next).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    await advance(1);
    await network.idle();
    expect(screen.getByRole("link", next)).toBeTruthy();
    expect(network.requests).toHaveLength(2);
  } finally {
    release.resolve(null);
  }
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
    expect(blockedLine.priceExcludingVatMinor).toBeUndefined();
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
