import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HeaderSearch } from "@/components/header-search";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import type { RemoteSearchResponse } from "@/ontos/search-suggestions";
import { testMarket } from "../support/market-fixture";

const retail: ClientMarket = { ...testMarket, brand: "akros", business: false };
const business = { ...retail, business: true };
const router = {
  ...publicAppRouterInstance,
  push: rstest.fn<typeof publicAppRouterInstance.push>(),
};
const header = (market: ClientMarket) => (
  <AppRouterContext.Provider value={router}>
    <MarketProvider market={market}>
      <HeaderSearch />
    </MarketProvider>
  </AppRouterContext.Provider>
);
const answer: RemoteSearchResponse = {
  categories: [{ id: "c", name: "DIN", slug: "din", trail: "" }],
  content: [{ kind: "article", name: "DIN guide", path: "/blog/din" }],
  items: [
    {
      currency: "CZK",
      hasVariants: false,
      imageSrc: "/akros/products/product-02.jpg",
      name: "DIN 933",
      priceIsFrom: false,
      priceMinor: 12_100,
      productId: "p",
      slug: "din-933",
      stockLabel: "Skladem",
      stockTone: "in-stock",
    },
  ],
  total: 1,
};

// Deliberately allow an aborted transport to finish after the next search has started.
const searches: PromiseWithResolvers<RemoteSearchResponse>[] = [];
beforeEach(() => {
  window.happyDOM.setURL("https://storefront.invalid/cs");
  window.happyDOM.settings.fetch.interceptor = {
    async beforeAsyncRequest({ request, window: browser }) {
      const path = new URL(request.url).pathname;
      if (path === "/api/ontos/account") {
        return browser.Response.json({ state: "authenticated" });
      }
      if (path !== "/api/ontos/search") {
        throw new Error(`Unexpected request: ${path}`);
      }
      const search = Promise.withResolvers<RemoteSearchResponse>();
      searches.push(search);
      return browser.Response.json(await search.promise);
    },
  };
});
afterEach(() => {
  cleanup();
  searches.length = 0;
  window.happyDOM.settings.fetch.interceptor = null;
});
const reply = async (index: number, body: RemoteSearchResponse) => {
  await waitFor(() => expect(searches.length).toBeGreaterThan(index));
  await act(async () => searches[index].resolve(body));
};

it("drops retail products, totals and content immediately when the same query changes channel", async () => {
  const user = userEvent.setup();
  const view = render(header(retail));
  await user.type(screen.getByRole("combobox"), "din");
  await reply(0, answer);
  expect(await screen.findAllByRole("option")).toHaveLength(3);
  expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/vyhledavani?q=din");
  view.rerender(header(business));
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  expect(screen.queryByRole("link")).toBeNull();
  await reply(1, {
    items: [{ ...answer.items[0], priceExcludesVat: true, priceMinor: 10_000 }],
    total: 1,
  });
  const refreshed = await screen.findByRole("option");
  expect(refreshed.textContent).toContain("100,00");
});

it("ignores a late business response after a market switch and a late retail response after clearing", async () => {
  const user = userEvent.setup();
  const view = render(header(business));
  const input = screen.getByRole("combobox");
  await user.type(input, "din");
  await waitFor(() => expect(searches).toHaveLength(1));
  view.rerender(header(retail));
  await reply(0, { items: [{ ...answer.items[0], name: "Business only" }], total: 1 });
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  await waitFor(() => expect(searches).toHaveLength(2));
  await user.clear(input);
  await user.type(input, "din");
  await reply(1, answer);
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  await reply(2, { items: [], total: 0 });
  expect(await screen.findByRole("link")).toBeTruthy();
  expect(screen.queryAllByRole("option")).toHaveLength(0);
});

it("does not offer business search history in a different market of the same session", async () => {
  const user = userEvent.setup();
  const view = render(header(business));
  const input = screen.getByRole("combobox");
  await user.type(input, "din933{Enter}");
  await user.clear(input);
  await user.tab();
  await user.click(input);
  const recent = await screen.findByRole("option");
  expect(recent.textContent).toBe("din933");
  view.rerender(header({ ...business }));
  expect(screen.getByRole("option").textContent).toBe("din933");
  view.rerender(header(retail));
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  await user.tab();
  await user.click(input);
  expect(screen.queryAllByRole("option")).toHaveLength(0);
});

it("keeps the last hits in place while the next word loads, without their total", async () => {
  const user = userEvent.setup();
  render(header(retail));
  const input = screen.getByRole("combobox");
  await user.type(input, "di");
  await reply(0, answer);
  expect(await screen.findAllByRole("option")).toHaveLength(3);
  await user.type(input, "n");
  await waitFor(() => expect(searches).toHaveLength(2));
  expect(screen.getAllByRole("option")).toHaveLength(3);
  expect(screen.queryByRole("link")).toBeNull();
  await reply(1, { items: answer.items, total: 7 });
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
  expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/vyhledavani?q=din");
});
