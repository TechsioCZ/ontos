import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "@rstest/core";

import { HeaderAccount } from "@/components/header-account";
import { RefusedSession } from "@/components/refused-session";

import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { renderStorefront, StorefrontProviders } from "../support/storefront";
import { testMarket } from "../support/market-fixture";
import { browserAt, serveHttp } from "../support/http";

let network: Awaited<ReturnType<typeof serveHttp>>;
let accountState: string;
let navigations: string[];

const unexpected = (): never => {
  throw new Error("Unexpected navigation in the header account test");
};
const router = {
  back: unexpected,
  bfcacheId: "header-account",
  forward: unexpected,
  prefetch: unexpected,
  push: unexpected,
  refresh: () => {
    navigations.push("refresh");
  },
  replace: (href: string) => {
    navigations.push(href);
  },
};

beforeEach(async () => {
  navigations = [];
  network = await serveHttp(async (request) => {
    if (request.method === "POST") {
      const body = await request.text();
      return body === JSON.stringify({ operation: "logout" })
        ? new Response(null, { status: 204 })
        : Response.json({ message: "Unexpected" }, { status: 400 });
    }
    return Response.json({ account: null, state: accountState });
  });
  browserAt(`${network.origin}/cs`);
});

afterEach(async () => {
  cleanup();
  await network.close();
});

const header = (refused = false) => (
  <AppRouterContext.Provider value={router}>
    <PathnameContext.Provider value="/cs">
      <HeaderAccount />
      <RefusedSession refused={refused} />
    </PathnameContext.Provider>
  </AppRouterContext.Provider>
);

it("offers sign-in to a visitor nobody signed in as", async () => {
  accountState = "anonymous";
  renderStorefront(header());
  await waitFor(() => expect(network.requests).toHaveLength(1));
  expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/prihlaseni");
  expect(screen.queryByRole("button")).toBeNull();
});

const sessionShown = () => screen.getByRole("link").dataset.sfHeaderSession;

it("says at once that the visitor of a guest's document is a guest, without asking", () => {
  accountState = "authenticated";
  document.body.dataset.sfGuest = "";
  renderStorefront(header());
  expect(sessionShown()).toBe("anonymous");
  expect(network.requests).toHaveLength(0);
});

it("never says that a visitor it could not read is a guest", async () => {
  accountState = "unreadable";
  renderStorefront(header());
  expect(sessionShown()).toBeUndefined();
  await waitFor(() => expect(network.requests).toHaveLength(1));
  await network.idle();
  expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/prihlaseni");
  expect(sessionShown()).toBeUndefined();
});

it("shows a signed-in person whose registration is not finished, and signs them out with their data", async () => {
  accountState = "enrollment";
  window.localStorage.setItem("akros-demo-cart-v3:cz", "[1]");
  const user = userEvent.setup();
  renderStorefront(header());
  // Not "Přihlášení": the person is signed in, only not a customer yet.
  const registration = await waitFor(() => {
    expect(screen.getByRole("button")).toBeTruthy();
    return screen.getByRole("link");
  });
  expect(registration.getAttribute("href")).toBe("/cs/dokonceni-registrace");
  expect(document.querySelector('a[href="/cs/prihlaseni"]')).toBeNull();
  await user.click(screen.getByRole("button"));
  await waitFor(() => expect(navigations).toEqual(["/cs/prihlaseni", "refresh"]));
  expect(network.requests.map((request) => request.method)).toEqual(["GET", "POST"]);
  expect(window.localStorage.getItem("akros-demo-cart-v3:cz")).toBeNull();
});

it("shows a customer their account and a sign-out", async () => {
  accountState = "authenticated";
  renderStorefront(header());
  const account = await waitFor(() => {
    expect(screen.getByRole("button")).toBeTruthy();
    return screen.getByRole("link");
  });
  expect(account.getAttribute("href")).toBe("/cs/muj-ucet");
  expect(screen.getByRole("button")).toBeTruthy();
});

it("names the company only to its signed-in buyer", async () => {
  const buyer = {
    ...testMarket,
    brand: "akros",
    business: true,
    companyName: "První čestná s.r.o.",
  } as const;
  accountState = "authenticated";
  render(<StorefrontProviders market={buyer}>{header()}</StorefrontProviders>);
  expect(screen.queryByText(buyer.companyName)).toBeNull();
  await waitFor(() => expect(screen.getByText(buyer.companyName)).toBeTruthy());
  cleanup();
  accountState = "anonymous";
  render(<StorefrontProviders market={buyer}>{header()}</StorefrontProviders>);
  await waitFor(() => expect(sessionShown()).toBe("anonymous"));
  expect(screen.queryByText(buyer.companyName)).toBeNull();
});

it("stops showing a customer once a page was priced for a refused session", async () => {
  accountState = "authenticated";
  const { rerender } = renderStorefront(header());
  await waitFor(() => expect(screen.getByRole("button")).toBeTruthy());
  // The session ended while the shop was open; the next page shows a guest's prices.
  accountState = "anonymous";
  rerender(header());
  expect(network.requests).toHaveLength(1);
  rerender(header(true));
  await waitFor(() => expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/prihlaseni"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(network.requests).toHaveLength(2);
});
