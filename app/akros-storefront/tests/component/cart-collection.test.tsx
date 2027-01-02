import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { startCartDocument } from "@/features/account/header-session";
import { OPENING_QUOTE_HEADER, requestedChoices } from "@/lib/opening-quote";
import { prepareAccountCarts } from "@/features/cart/account-carts";
import { CartProvider, SessionCartProvider, useCart } from "@/features/cart/cart-provider";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import type { CartCollection } from "@/features/cart/cart-collection";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

const item = {
  imageAlt: "Fixture",
  imageSrc: "/bolt.png",
  minimumQuantity: 1,
  name: "Fixture",
  priceMinor: 100,
  productId: "fixture",
  sku: "F",
  slug: "fixture",
  stockCount: 20,
  unit: "ks",
};
const Probe = () => {
  const {
    activeCartId,
    addCart,
    cart,
    carts,
    dispatch,
    ready: cartReady,
    removeCart,
    renameCart,
    selectCart,
    transfer,
  } = useCart();
  const { accountReady, draft, methods, ready, updateDraft } = useCheckout();
  return (
    <>
      <input data-testid="Active" readOnly type="hidden" value={activeCartId} />
      <input data-testid="Quantity" readOnly type="hidden" value={cart.lines[0]?.quantity ?? 0} />
      <input data-testid="Email" readOnly type="hidden" value={ready ? draft.email : "loading"} />
      <input data-testid="cart-count" readOnly type="hidden" value={carts.length} />
      <input
        data-testid="Checkout reads"
        readOnly
        type="hidden"
        value={accountReady && methods.length > 0 ? "complete" : "loading"}
      />
      {carts.map((entry) => (
        <button
          data-testid={`cart-${entry.id}`}
          key={entry.id}
          onClick={() => selectCart(entry.id)}
          type="button"
        >
          {entry.name}
        </button>
      ))}
      <button
        data-testid="add-item"
        onClick={() => dispatch({ item, quantity: 2, type: "add" })}
        type="button"
      >
        Add item
      </button>
      <button data-testid="rename" onClick={() => renameCart("commission", "Stavba")} type="button">
        Rename
      </button>
      <button
        data-testid="copy"
        onClick={() => {
          transfer(cart.lines[0], "commission", false);
        }}
        type="button"
      >
        Copy
      </button>
      <button
        data-testid="move"
        onClick={() => {
          transfer(cart.lines[0], "commission", true);
        }}
        type="button"
      >
        Move
      </button>
      <button
        data-testid="create-cart"
        disabled={!cartReady}
        onClick={() => addCart("Third")}
        type="button"
      >
        Create cart
      </button>
      <button data-testid="delete-active" onClick={() => removeCart(activeCartId)} type="button">
        Delete active
      </button>
      <button
        data-testid="change-email"
        onClick={() => updateDraft((value) => ({ ...value, email: "changed@example.com" }))}
        type="button"
      >
        Change email
      </button>
    </>
  );
};
const waitForCheckoutReads = () =>
  waitFor(() =>
    expect(screen.getByTestId<HTMLInputElement>("Checkout reads").value).toBe("complete"),
  );

const renderCarts = async () => {
  const view = renderStorefront(
    <CartProvider accountBacked>
      <CheckoutProvider>
        <Probe />
      </CheckoutProvider>
    </CartProvider>,
  );
  await waitForCheckoutReads();
  return view;
};
let persisted: CartCollection | null = null;
let revision = 0;
let admissionResponse: Promise<Response> | null = null;
let network: Awaited<ReturnType<typeof serveHttp>>;
const calls = (path: string) => network.requests.filter((r) => new URL(r.url).pathname === path);
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  persisted = null;
  revision = 0;
  admissionResponse = null;
  // Checkout reads are incidental here; storage and cart selection remain the tested boundary.
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/carts") {
      if (request.method === "POST") {
        const body = await request.json();
        if (body.expectedRevision !== revision) {
          return new Response(null, { status: 409 });
        }
        persisted = body.command.collection;
        revision += 1;
        return Response.json({ revision });
      }
      return Response.json({
        collection: persisted ?? undefined,
        customerAccountId: "customer",
        marketId: "50000000-0000-4000-8000-000000000001",
        revision,
      });
    }
    if (request.method === "GET" && path === "/api/ontos/checkout") {
      return Response.json({
        paymentMethods: [
          {
            id: "CASH_ON_DELIVERY",
            priceMinor: 0,
            shippingMethodIds: ["collection"],
            title: "Dobírka (platba při převzetí)",
          },
        ],
        shippingMethods: [{ id: "collection", priceMinor: 0, title: "Osobní odběr" }],
      });
    }
    if (request.method === "GET" && path === "/api/ontos/account") {
      return admissionResponse
        ? await admissionResponse
        : Response.json({ account: null, state: "anonymous" });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(network.origin);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({ lines: [{ ...item, quantity: 5 }], version: 3 }),
  );
});

describe("named demo carts", () => {
  it("admits the header with one cart GET without replacing the document subtree", async () => {
    document.body.dataset.sfCartAdmission = "";
    try {
      renderStorefront(
        <SessionCartProvider storageScope="">
          <span data-testid="stable" />
        </SessionCartProvider>,
      );
      const child = screen.getByTestId("stable");
      await waitFor(() => expect(revision).toBe(1));
      expect(screen.getByTestId("stable")).toBe(child);
      expect(calls("/api/ontos/account")).toHaveLength(0);
      expect(calls("/api/ontos/carts").map(({ method }) => method)).toEqual(["GET", "POST"]);
    } finally {
      delete document.body.dataset.sfCartAdmission;
    }
  });
  it("starts both cart page reads before hydration and only merges after mount", async () => {
    admissionResponse = Promise.resolve(
      Response.json({
        account: { email: "verified@example.test", id: "customer" },
        state: "authenticated",
      }),
    );
    const draft = { deliveryId: "PPL", paymentMethodId: "card" };
    sessionStorage.setItem("sf-checkout-v2:cs:one", JSON.stringify({ draft }));
    browserAt(`${network.origin}/cs/kosik`);
    document.body.dataset.sfCartQuote = "";
    const marker = document.createElement("span");
    marker.dataset.staffSession = "";
    document.body.append(marker);
    try {
      await import("@/instrumentation-client");
      await waitFor(() => expect(network.requests).toHaveLength(2));
      await network.idle();
      expect(revision).toBe(0);
      const [get] = calls("/api/ontos/carts");
      expect(get.headers.get("x-akros-market-locale")).toBe("cs");
      expect(requestedChoices(get.headers.get(OPENING_QUOTE_HEADER))).toEqual({ one: draft });
      renderStorefront(
        <SessionCartProvider storageScope="">
          <span />
        </SessionCartProvider>,
      );
      startCartDocument();
      await waitFor(() => expect(revision).toBe(1));
      expect(calls("/api/ontos/account")).toHaveLength(1);
      expect(calls("/api/ontos/carts").map(({ method }) => method)).toEqual(["GET", "POST"]);
    } finally {
      marker.remove();
      delete document.body.dataset.sfCartQuote;
    }
  });

  it("does not start a guest, missing or different staff session and drops a hidden document's reads", async () => {
    const marker = document.createElement("span");
    marker.dataset.staffSession = "";
    document.body.append(marker);
    try {
      startCartDocument();
      document.body.dataset.sfCartQuote = "";
      marker.remove();
      startCartDocument();
      marker.dataset.staffSession = "other";
      document.body.append(marker);
      startCartDocument();
      await network.idle();
      expect(network.requests).toHaveLength(0);
      marker.dataset.staffSession = "";
      admissionResponse = Promise.resolve(
        Response.json({ account: { id: "customer" }, state: "authenticated" }),
      );
      startCartDocument();
      startCartDocument();
      await waitFor(() => expect(network.requests).toHaveLength(2));
      await network.idle();
      window.dispatchEvent(new Event("pagehide"));
      admissionResponse = null;
      renderStorefront(
        <SessionCartProvider storageScope="">
          <span />
        </SessionCartProvider>,
      );
      await waitFor(() => expect(network.requests).toHaveLength(4));
      await network.idle();
      expect(calls("/api/ontos/carts").map(({ method }) => method)).toEqual(["GET", "GET"]);
      expect(revision).toBe(0);
    } finally {
      marker.remove();
      delete document.body.dataset.sfCartQuote;
    }
  });

  it("overlaps cart hydration with one admission shared by checkout and the header", async () => {
    const admission = Promise.withResolvers<Response>();
    admissionResponse = admission.promise;
    document.body.dataset.sfCartQuote = "";
    renderStorefront(
      <SessionCartProvider storageScope="">
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
      </SessionCartProvider>,
    );
    try {
      await waitFor(() => expect(calls("/api/ontos/carts")).toHaveLength(1));
      expect(revision).toBe(0);
    } finally {
      admission.resolve(
        Response.json({
          account: { email: "verified@example.test", id: "customer" },
          state: "authenticated",
        }),
      );
    }
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Email").value).toBe("verified@example.test"),
    );
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5"));
    expect(calls("/api/ontos/account")).toHaveLength(1);
    expect(calls("/api/ontos/carts").map(({ method }) => method)).toEqual(["GET", "POST"]);
  });

  it("reads carts during admission, then merges only after the same account is proved", async () => {
    const admission = Promise.withResolvers<string | null>();
    const controller = new AbortController();
    prepareAccountCarts({ accountId: admission.promise, signal: controller.signal });
    await waitFor(() => expect(network.requests).toHaveLength(1));
    const view = await renderCarts();
    expect(revision).toBe(0);
    expect(localStorage.getItem("akros-demo-cart-v3")).not.toBeNull();
    admission.resolve("customer");
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5"));
    expect(revision).toBe(1);
    expect(
      network.requests
        .filter((request) => new URL(request.url).pathname === "/api/ontos/carts")
        .map(({ method }) => method),
    ).toEqual(["GET", "POST"]);
    view.unmount();
    await renderCarts();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5"));
    expect(revision).toBe(1);
  });

  it.each(["other", null])(
    "does not consume the guest draft for a different or unproven account (%s)",
    async (id) => {
      prepareAccountCarts({ accountId: Promise.resolve(id), signal: new AbortController().signal });
      await renderCarts();
      await network.idle();
      expect(revision).toBe(0);
      expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("0");
      expect(localStorage.getItem("akros-demo-cart-v3")).not.toBeNull();
    },
  );

  it("migrates the existing cart, isolates contents and restores the active cart after remount", async () => {
    const user = userEvent.setup();
    const view = await renderCarts();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5"));
    await user.click(screen.getByTestId("cart-commission"));
    await waitForCheckoutReads();
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("0");
    await user.click(screen.getByTestId("add-item"));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("2"));
    await user.click(screen.getByTestId("cart-default"));
    await waitForCheckoutReads();
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5");
    await user.click(screen.getByTestId("cart-commission"));
    await waitForCheckoutReads();
    await waitFor(() => {
      expect(persisted?.activeCartId).toBe("commission");
      expect(localStorage.getItem("akros-demo-cart-v3")).toBeNull();
    });
    localStorage.clear();
    view.unmount();
    await renderCarts();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Active").value).toBe("commission"),
    );
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("2");
  });

  it("creates an empty cart, restores a surviving cart when deleting and keeps the last cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    // The guest placeholder is also called "default". The real selector enables Create only after hydration.
    const create = screen.getByTestId<HTMLButtonElement>("create-cart");
    await waitFor(() => expect(create.disabled).toBe(false));
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5");
    expect(screen.getByTestId<HTMLInputElement>("cart-count").value).toBe("2");
    await user.click(create);
    await waitForCheckoutReads();
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("0");
    expect(screen.getByTestId<HTMLInputElement>("cart-count").value).toBe("3");
    await user.click(screen.getByTestId("delete-active"));
    await waitForCheckoutReads();
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5");
    await user.click(screen.getByTestId("delete-active"));
    await waitForCheckoutReads();
    expect(screen.getByTestId<HTMLInputElement>("Active").value).toBe("commission");
    await user.click(screen.getByTestId("delete-active"));
    expect(screen.getByTestId<HTMLInputElement>("cart-count").value).toBe("1");
  });

  it("persists a rename and moves the original into a copy without clearing another cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    await screen.findByTestId("cart-commission");
    await user.click(screen.getByTestId("rename"));
    await user.click(screen.getByTestId("copy"));
    expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("5");
    await user.click(screen.getByTestId("move"));
    await waitFor(() => expect(persisted?.carts[0].cart.lines).toEqual([]));
    expect(persisted?.carts[1].name).toBe("Stavba");
    expect(persisted?.carts[1].cart.lines[0].quantity).toBe(10);
  });

  it("reads the shipping offer once while the account's own active cart arrives", async () => {
    persisted = {
      activeCartId: "commission",
      carts: [
        { cart: { lines: [], version: 3 }, id: "default", name: "Default" },
        { cart: { lines: [], version: 3 }, id: "commission", name: "Commission" },
      ],
    };
    localStorage.clear();
    await renderCarts();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Active").value).toBe("commission"),
    );
    await waitForCheckoutReads();
    await network.idle();
    expect(calls("/api/ontos/checkout")).toHaveLength(1);
  });
  it("keeps the checkout draft separate for each cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Email").value).not.toBe("loading"),
    );
    const original = screen.getByTestId<HTMLInputElement>("Email").value;
    await user.click(screen.getByTestId("change-email"));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Email").value).toBe("changed@example.com"),
    );
    await user.click(screen.getByTestId("cart-commission"));
    await waitForCheckoutReads();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Email").value).toBe(original));
    await user.click(screen.getByTestId("cart-default"));
    await waitForCheckoutReads();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("Email").value).toBe("changed@example.com"),
    );
  });

  it("merges the guest into the active account cart once, leaving the other cart intact", async () => {
    const cart = { lines: [{ ...item, quantity: 2 }], version: 3 as const };
    persisted = {
      activeCartId: "site",
      carts: [
        { cart, id: "other", name: "Jiný" },
        { cart, id: "site", name: "Stavba" },
      ],
    };
    const view = await renderCarts();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("7"));
    expect(persisted.carts[0].cart.lines[0].quantity).toBe(2);
    view.unmount();
    await renderCarts();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Quantity").value).toBe("7"));
    expect(revision).toBe(1);
  });
});
