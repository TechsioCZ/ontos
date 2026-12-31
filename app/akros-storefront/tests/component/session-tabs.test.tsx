import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SessionRefresh } from "@/features/account/session-refresh";
import { SessionCartProvider, useCart } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

const cartKey = "akros-demo-cart-v3";
const draftKey = "sf-checkout-v2";
const cartOf = (name: string): CartState => ({
  lines: [
    {
      imageAlt: name,
      imageSrc: "/bolt.png",
      minimumQuantity: 1,
      name,
      priceMinor: 100,
      productId: name,
      quantity: 1,
      sku: name,
      slug: name,
      stockCount: 20,
      unit: "ks",
    },
  ],
  version: 3,
});
const saveDraft = (note: string) => {
  sessionStorage.setItem(
    draftKey,
    JSON.stringify({ draft: { ...createCheckoutDraft(), note }, version: 1 }),
  );
};

let person: string | null;
/** Who signs in elsewhere at the moment this tab asks for its carts. */
let cartPerson: string | null;
let network: Awaited<ReturnType<typeof serveHttp>>;
let renewals: string[];
let shown: string[];
const calls = (method: string, path: string) =>
  network.requests.filter(
    (request) => request.method === method && new URL(request.url).pathname === path,
  );

const unexpected = (): never => {
  throw new Error("Unexpected navigation");
};
const router = {
  back: unexpected,
  bfcacheId: "session-tabs",
  forward: unexpected,
  prefetch: unexpected,
  push: unexpected,
  refresh: () => {
    renewals.push("refresh");
  },
  replace: unexpected,
};
const reload = () => {
  renewals.push("reload");
};

const Probe = () => {
  const { cart, ready } = useCart();
  const { accountEmail, draft } = useCheckout();
  const line = `${accountEmail ?? "-"}|${ready ? (cart.lines[0]?.name ?? "empty") : "loading"}|${draft.note}`;
  shown.push(line);
  return <output data-testid="page">{line}</output>;
};
const page = () => screen.getByTestId("page").textContent;
const open = () =>
  renderStorefront(
    <AppRouterContext.Provider value={router}>
      <SessionCartProvider hasPortalCookie={person !== null} storageScope="">
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
        <SessionRefresh reload={reload} />
      </SessionCartProvider>
    </AppRouterContext.Provider>,
  );
const comeBack = () => {
  shown = [];
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
};

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  delete document.body.dataset.sfGuest;
  person = "a";
  cartPerson = null;
  renewals = [];
  shown = [];
  network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/account") {
      return Response.json(
        person === null
          ? { account: null, state: "anonymous" }
          : { account: { email: `${person}@example.invalid`, id: person }, state: "authenticated" },
      );
    }
    if (pathname === "/api/ontos/carts" && request.method === "GET") {
      person = cartPerson ?? person;
      return person === null
        ? new Response(null, { status: 401 })
        : Response.json({
            collection: {
              activeCartId: "default",
              carts: [{ cart: cartOf(`cart-${person}`), id: "default", name: "Test" }],
            },
            customerAccountId: person,
            marketId: "50000000-0000-4000-8000-000000000001",
            revision: 1,
          });
    }
    return new Response("Not needed here", { status: 503 });
  });
  browserAt(network.origin);
});
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});

it("takes one customer's cart and address away before another one's appear", async () => {
  saveDraft("a's address");
  open();
  await waitFor(() => expect(page()).toBe("a@example.invalid|cart-a|a's address"));
  person = "b";
  comeBack();
  await waitFor(() => expect(page()).toBe("b@example.invalid|cart-b|"));
  // Nothing of a was ever drawn beside b, and nothing of a was saved for b.
  expect(shown.filter((line) => line.startsWith("b@") && /cart-a|a's address/u.test(line))).toEqual(
    [],
  );
  expect(calls("POST", "/api/ontos/carts")).toEqual([]);
  expect(sessionStorage.getItem(draftKey) ?? "").not.toContain("a's address");
  expect(renewals).toEqual(["reload"]);
});

it("after a sign-out elsewhere shows the next guest's own cart and leaves it stored", async () => {
  saveDraft("a's address");
  open();
  await waitFor(() => expect(page()).toBe("a@example.invalid|cart-a|a's address"));
  person = null;
  localStorage.setItem(cartKey, JSON.stringify(cartOf("guest")));
  comeBack();
  await waitFor(() => expect(page()).toBe("-|guest|"));
  await network.idle();
  expect(localStorage.getItem(cartKey)).toContain("guest");
  expect(renewals).toEqual(["reload"]);
});

it("keeps what the same customer typed, and leaves the page alone", async () => {
  saveDraft("a's address");
  open();
  await waitFor(() => expect(page()).toBe("a@example.invalid|cart-a|a's address"));
  comeBack();
  await waitFor(() => expect(calls("GET", "/api/ontos/account")).toHaveLength(2));
  await act(async () => {
    await network.idle();
  });
  expect(page()).toBe("a@example.invalid|cart-a|a's address");
  expect(calls("GET", "/api/ontos/carts")).toHaveLength(1);
  expect(renewals).toEqual([]);
});

it("keeps a guest's address when they signed in elsewhere, and has the prices made for them", async () => {
  person = null;
  document.body.dataset.sfGuest = "";
  saveDraft("typed as a guest");
  open();
  await waitFor(() => expect(page()).toBe("-|empty|typed as a guest"));
  person = "a";
  comeBack();
  await waitFor(() => expect(page()).toBe("a@example.invalid|cart-a|typed as a guest"));
  expect(renewals).toEqual(["refresh"]);
});

it.each([null, "b"])(
  "drops the address of the customer before when the page is loaded anew for %s",
  async (next) => {
    saveDraft("a's address");
    const view = open();
    await waitFor(() => expect(page()).toBe("a@example.invalid|cart-a|a's address"));
    view.unmount();
    person = next;
    if (next === null) {
      document.body.dataset.sfGuest = "";
    }
    open();
    await waitFor(() =>
      expect(page()).toBe(next === null ? "-|empty|" : "b@example.invalid|cart-b|"),
    );
    // The document was already made for the person it was requested by.
    expect(renewals).toEqual([]);
  },
);

it("never shows a cart that belongs to somebody else than the header, and finds out who it is", async () => {
  document.body.dataset.sfGuest = "";
  person = null;
  open();
  await waitFor(() => expect(page()).toBe("-|empty|"));
  person = "a";
  cartPerson = "b";
  comeBack();
  await waitFor(() => expect(page()).toBe("b@example.invalid|cart-b|"));
  expect(shown.filter((line) => line.startsWith("a@") && line.includes("cart-b"))).toEqual([]);
});
