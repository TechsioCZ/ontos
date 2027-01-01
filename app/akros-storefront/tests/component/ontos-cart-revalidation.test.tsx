import { settleBrowser } from "../support/browser";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, it, expect, rstest } from "@rstest/core";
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
const deliveryLink = () => document.querySelector('a[href$="/kosik/doprava-platba"]');
const blockedDelivery = () =>
  document.querySelector<HTMLButtonElement>('button[aria-describedby="cart-continue-blocked"]');
const Harness = () => {
  const { cart: current, dispatch } = useCart();
  return (
    <>
      <button
        data-testid="load"
        onClick={() => dispatch({ cart, type: "revalidate" })}
        type="button"
      >
        Načíst
      </button>
      <data data-testid="cart" value={JSON.stringify(current)} />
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
  await user.click(screen.getByTestId("load"));
  const changes = await screen.findByRole("alert");
  expect(within(changes).getAllByRole("listitem")).toHaveLength(1);
  await settleBrowser();
  expect(JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines[0].priceMinor).toBe(
    121,
  );
  await user.click(within(screen.getByRole("alert")).getByRole("button"));
  await waitFor(() =>
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines[0].priceMinor).toBe(
      122,
    ),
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
  await user.click(screen.getByTestId("load"));
  await screen.findByRole("alert");
  expect(blockedDelivery()?.disabled).toBe(true);
  await user.click(within(screen.getByRole("alert")).getByRole("button"));
  await waitFor(() => expect(deliveryLink()).not.toBeNull());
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

  try {
    render(
      <CartProvider storage={null}>
        <CartQuoteProvider>
          <Harness />
          <CartNavigation />
        </CartQuoteProvider>
      </CartProvider>,
    );
    fireEvent.click(screen.getByTestId("load"));
    await advance(100);
    await arrived.promise;
    // Past the old 8 s browser limit, with the check still waiting for its answer.
    await advance(10_000);
    expect(blockedDelivery()?.disabled).toBe(true);
    rstest.useRealTimers();
    release.resolve(null);
    await network.idle();
    await waitFor(() => expect(deliveryLink()).toBeTruthy());
    expect(network.requests).toHaveLength(1);
  } finally {
    release.resolve(null);
  }
});

const Requantify = () => {
  const { dispatch } = useCart();
  return (
    <button
      data-testid="requantify"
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
    await user.click(screen.getByTestId("load"));
    await firstArrived.promise;
    await user.click(screen.getByTestId("requantify"));
    // The browser aborted the superseded check.
    await network.aborts[0];
    await waitFor(() => expect(deliveryLink()).not.toBeNull());
  } finally {
    firstHeld.resolve(null);
  }
  await network.idle();
  expect(deliveryLink()).toBeTruthy();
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
  await user.click(screen.getByTestId("load"));
  await screen.findByRole("alert");
  await settleBrowser();
  expect(within(screen.getByRole("table")).getByText("Dostupnost nelze ověřit")).toBeTruthy();
  expect(blockedDelivery()?.disabled).toBe(true);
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
              priceExcludingVatMinor: changePrice ? 101 : 100,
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
    await user.click(screen.getByTestId("load"));
    const input = await screen.findByRole("spinbutton");
    await waitFor(() => expect(input.getAttribute("aria-valuemin")).toBe("20"));
    expect(input.getAttribute("aria-valuemax")).toBe("80");
    const [blockedLine] = JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines;
    expect(blockedLine.quantity).toBe(200);
    expect(blockedLine.priceMinor).toBe(121);
    expect(blockedLine.priceExcludingVatMinor).toBe(100);
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(changePrice ? 2 : 1);
    expect(alerts.filter((alert) => within(alert).queryByRole("button"))).toHaveLength(
      changePrice ? 1 : 0,
    );
    expect(blockedDelivery()?.disabled).toBe(true);

    await user.clear(input);
    await user.type(input, "80");
    await user.tab();
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines[0].quantity).toBe(
        80,
      ),
    );
    await waitFor(() =>
      expect(
        changePrice ? within(screen.getByRole("alert")).getByRole("button") : deliveryLink(),
      ).not.toBeNull(),
    );
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines[0].priceMinor).toBe(
      121,
    );
    expect(blockedDelivery()?.disabled ?? false).toBe(changePrice);
    if (changePrice) {
      await user.click(within(screen.getByRole("alert")).getByRole("button"));
    }
    await waitFor(() => expect(deliveryLink()).not.toBeNull());
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value).lines[0].quantity).toBe(
      80,
    );
    await settleBrowser();
  },
);

const shownCart = (): CartState => JSON.parse(screen.getByTestId<HTMLDataElement>("cart").value);
const withLine = (quoted: CartState, change: Partial<CartState["lines"][number]>): CartState => ({
  ...quoted,
  lines: quoted.lines.map((line) => ({ ...line, ...change })),
});
const refused = (quoted: CartState) => ({
  canCheckout: false,
  cart: quoted,
  issues: ["Vruty: skladem je pouze 150 ks."],
  priceChanged: false,
  totals: null,
});
const LoadCart = ({ next }: { next: CartState }) => {
  const { dispatch } = useCart();
  return (
    <button
      data-testid="load-next"
      onClick={() => dispatch({ cart: next, type: "revalidate" })}
      type="button"
    >
      Načíst jiný košík
    </button>
  );
};

it.each([
  { checks: 2, quantity: 400, scope: "a newer cart" },
  { checks: 3, quantity: 200, scope: "the same cart asked about again" },
])(
  "does not let a late confirmation unlock the refusal of $scope",
  async ({ checks, quantity }) => {
    const firstArrived = Promise.withResolvers<null>();
    const firstHeld = Promise.withResolvers<null>();
    const asked: number[] = [];
    network = await serveHttp(async (request) => {
      const { cart: posted }: { cart: CartState } = await request.json();
      asked.push(posted.lines[0].quantity);
      const check = asked.length;
      if (check === 1) {
        firstArrived.resolve(null);
        await firstHeld.promise;
        return Response.json(confirmed(withLine(posted, { stockCount: 5000 })));
      }
      return Response.json(
        check === checks ? refused(withLine(posted, { stockCount: 150 })) : confirmed(posted),
      );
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
      await user.click(screen.getByTestId("load"));
      await firstArrived.promise;
      await user.click(screen.getByTestId("requantify"));
      await network.aborts[0];
      if (checks === 3) {
        await waitFor(() => expect(deliveryLink()).not.toBeNull());
        await user.click(screen.getByTestId("load"));
      }
      await screen.findByRole("alert");
    } finally {
      firstHeld.resolve(null);
    }
    await network.idle();
    expect(blockedDelivery()?.disabled).toBe(true);
    expect(shownCart()).toEqual(withLine(cart, { quantity, stockCount: 150 }));
    expect(asked).toHaveLength(checks);
  },
);

// A failed check carries no authority, whatever its body says.
const tampered = withLine(cart, {
  lengthMm: 5000,
  minimumQuantity: 1,
  parcelWeightGrams: 9000,
  priceExcludingVatMinor: 1,
  priceMinor: 1,
  quantity: 1,
  quantityStep: 1,
  stockCount: 1,
});
it.each([
  {
    answer: () => Response.json(confirmed(tampered), { status: 503 }),
    failure: "an unavailable owner",
  },
  {
    answer: () => Response.json(confirmed(tampered), { status: 401 }),
    failure: "a refused session",
  },
  {
    answer: () => Response.json({ ...confirmed(tampered), canCheckout: "true" }),
    failure: "a malformed verdict",
  },
  { answer: () => new Response("{"), failure: "a broken answer" },
])(
  "keeps quantities, prices, limits and measurements through $failure and stays blocked",
  async ({ answer }) => {
    const original = withLine(cart, { lengthMm: 500, parcelWeightGrams: 1000 });
    network = await serveHttp(answer);
    browserAt(network.origin);
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <CartQuoteProvider>
          <Harness />
          <LoadCart next={original} />
          <CartNavigation />
        </CartQuoteProvider>
      </CartProvider>,
    );
    await user.click(screen.getByTestId("load-next"));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    await settleBrowser();
    expect(shownCart()).toEqual(original);
    expect(blockedDelivery()?.disabled).toBe(true);
  },
);

it.each([false, true])(
  "takes only each line's own limits and measurements from a reordered refusal (price changed: %s)",
  async (priceChanged) => {
    const [line] = cart.lines;
    const short = { ...line, lengthMm: 500, parcelWeightGrams: 1000 };
    const long = { ...short, quantity: 400, sku: "L", variantId: "w", variantLabel: "5 × 80" };
    const shortLimits = {
      lengthMm: 1010,
      minimumQuantity: 20,
      parcelWeightGrams: 2000,
      quantityStep: 20,
      stockCount: 95,
    };
    const longLimits = {
      lengthMm: 700,
      minimumQuantity: 50,
      parcelWeightGrams: 3000,
      quantityStep: 50,
      stockCount: 150,
    };
    const unaccepted = { priceExcludingVatMinor: 101, priceMinor: 122, quantity: 50 };
    network = await serveHttp(() =>
      Response.json({
        ...refused({
          lines: [
            { ...long, ...longLimits, ...unaccepted },
            { ...short, ...shortLimits, ...unaccepted },
          ],
          version: 3,
        }),
        priceChanged,
      }),
    );
    browserAt(network.origin);
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <CartQuoteProvider>
          <Harness />
          <LoadCart next={{ lines: [short, long], version: 3 }} />
          <CartNavigation />
        </CartQuoteProvider>
      </CartProvider>,
    );
    await user.click(screen.getByTestId("load-next"));
    await waitFor(() => expect(shownCart().lines[0]?.stockCount).toBe(95));
    await settleBrowser();
    expect(shownCart()).toEqual({
      lines: [
        { ...short, ...shortLimits },
        { ...long, ...longLimits },
      ],
      version: 3,
    });
    expect(blockedDelivery()?.disabled).toBe(true);
  },
);

it("neither accepts a changed price on a failed refresh nor unlocks checkout by the acceptance alone", async () => {
  const held = Promise.withResolvers<null>();
  const prices: number[] = [];
  network = await serveHttp(async (request) => {
    const { cart: posted }: { cart: CartState } = await request.json();
    prices.push(posted.lines[0].priceMinor);
    if (prices.length === 1) {
      return Response.json({
        ...refused(withLine(posted, { priceExcludingVatMinor: 101, priceMinor: 122 })),
        issues: [],
        priceChanged: true,
      });
    }
    if (prices.length === 2) {
      return new Response("owner unavailable", { status: 503 });
    }
    await held.promise;
    return Response.json(confirmed(posted));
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
  try {
    await user.click(screen.getByTestId("load"));
    await screen.findByRole("button", { name: "Přijmout nové ceny" });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await network.idle();
    expect(prices).toEqual([121, 121]);
    expect(shownCart()).toEqual(cart);
    expect(blockedDelivery()?.disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Přijmout nové ceny" }));
    await waitFor(() => expect(prices).toEqual([121, 121, 122]));
    expect(blockedDelivery()?.disabled).toBe(true);
  } finally {
    held.resolve(null);
  }
  await waitFor(() => expect(deliveryLink()).not.toBeNull());
  expect(shownCart()).toEqual(withLine(cart, { priceExcludingVatMinor: 101, priceMinor: 122 }));
});
