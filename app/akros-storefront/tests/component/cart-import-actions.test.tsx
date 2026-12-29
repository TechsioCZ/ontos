import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CartCollection } from "@/features/cart/cart-collection";
import { CART_FILE_MAX_ROWS, parseCsv } from "@/features/cart/cart-file";
import type { CartFileRow } from "@/features/cart/cart-file";
import { CartFileActions } from "@/features/cart/cart-file-actions";
import { prepareAkrosCartImport } from "@/features/cart/cart-import-resolution";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { getLineNet } from "@/features/cart/cart-state";
import type { CartLine, CartState } from "@/features/cart/cart-state";
import { toXlsx } from "@/features/cart/cart-xlsx";
import { MarketProvider } from "@/ontos/market-context";
import { browserAt, serveHttp } from "../support/http";
import { testMarket } from "../support/market-fixture";

const line = (sku: string, quantity: number): CartLine => ({
  imageAlt: sku,
  imageSrc: "/synthetic.png",
  minimumQuantity: 1,
  name: `Item ${sku}`,
  priceExcludingVatMinor: 200,
  priceMinor: 242,
  productId: "fixture",
  quantity,
  sku,
  slug: "fixture",
  stockCount: 120,
  unit: "ks",
  variantId: `variant-${sku}`,
  vatRate: 21,
});
const original: CartState = { lines: [line("A", 100)], version: 3 };
const other = { cart: { lines: [line("C", 3)], version: 3 as const }, id: "second", name: "Dílna" };
const collection = {
  activeCartId: "first",
  carts: [{ cart: original, id: "first", name: "Montáž" }, other],
};

const preview = (rows: CartFileRow[]) => ({
  items: rows.filter(({ code }) => code !== "X").map(({ code, quantity }) => line(code, quantity)),
  rows: rows.map(({ code, quantity, row }) => ({
    code,
    quantity: code === "X" ? 0 : quantity,
    requested: quantity,
    rows: [row],
    status: code === "X" ? ("unknown" as const) : ("ok" as const),
    unit: "ks",
  })),
});

const quote = (cart: CartState) =>
  Response.json({
    canCheckout: true,
    cart: {
      ...cart,
      lines: cart.lines.map((item) =>
        item.quantity >= 250
          ? {
              ...item,
              priceExcludingVatMinor: 150,
              priceMinor: 182,
              quantityPriceFrom: 250,
              yourPrice: true,
            }
          : item,
      ),
    },
    issues: [],
    priceChanged: false,
  });

const Probe = () => {
  const { activeCartId, dispatch, ready, selectCart } = useCart();
  return (
    <>
      <button data-testid="switch" onClick={() => selectCart("second")} type="button">
        {ready ? activeCartId : "loading"}
      </button>
      <button
        data-testid="edit"
        onClick={() =>
          dispatch({
            productId: "fixture",
            quantity: 101,
            type: "set-quantity",
            variantId: "variant-A",
          })
        }
        type="button"
      >
        Edit
      </button>
      <CartFileActions />
    </>
  );
};
const showCart = async (
  business = true,
  accountBacked = true,
  brand: "akros" | "sroubshop" = "akros",
) => {
  render(
    <MarketProvider market={{ ...testMarket, brand, business, live: [] }}>
      <CartProvider accountBacked={accountBacked} storage={null}>
        <Probe />
      </CartProvider>
    </MarketProvider>,
  );
  await screen.findByText(accountBacked ? "first" : "default");
};
const open = async () => {
  await showCart();
  fireEvent.click(screen.getByRole("button", { name: /Importovat soubor/u }));
  await screen.findByRole("textbox");
};
const paste = (value: string) => {
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Zkontrolovat seznam" }));
};
const replace = () => screen.getByRole("button", { name: /Nahradit celý/u });
const merge = () => screen.getByRole("button", { name: /Přidat platné/u });
const chooseReplace = () => fireEvent.click(screen.getByRole("radio", { name: /Nahradit celý/u }));
const upload = (file: File) =>
  fireEvent.change(screen.getByLabelText("Soubor CSV nebo XLSX"), { target: { files: [file] } });

let server: Awaited<ReturnType<typeof serveHttp>>;
let saves: CartCollection[];
let requests: CartFileRow[][];
let proposals: CartState[];
let delayed: PromiseWithResolvers<Response> | null;
let reply: (cart: CartState) => Response | Promise<Response>;

// Only the synthetic loopback fixture is used; no storefront, customer or owner services.
describe("AKROS active cart import", () => {
  beforeEach(async () => {
    requests = [];
    saves = [];
    proposals = [];
    delayed = null;
    reply = quote;
    server = await serveHttp(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/ontos/carts") {
        if (request.method === "GET") {
          return Response.json({
            collection,
            customerAccountId: "fixture",
            marketId: testMarket.marketId,
            revision: 0,
          });
        }
        const { command } = await request.json();
        saves.push(command.collection);
        return Response.json({ revision: saves.length });
      }
      if (path === "/api/ontos/cart/import") {
        const { rows } = await request.json();
        requests.push(rows);
        if (rows[0].code === "SLOW" && delayed) {
          return await delayed.promise;
        }
        return Response.json(preview(rows));
      }
      if (path === "/api/ontos/cart") {
        const { cart } = await request.json();
        proposals.push(cart);
        return await reply(cart);
      }
      return new Response(null, { status: 404 });
    });
    browserAt(server.origin);
  });
  afterEach(async () => {
    delayed?.resolve(new Response(null, { status: 503 }));
    cleanup();
    await server.idle();
    await server.close();
  });

  it.each([
    ["csv", "merge"],
    ["csv", "replace"],
    ["xlsx", "merge"],
    ["xlsx", "replace"],
  ])(
    "CSV-09: %s %s saves the quoted active cart once and leaves the other cart alone",
    async (format, mode) => {
      await open();
      expect(screen.getByRole("radio", { name: /Přidat k/u })).toHaveProperty("checked", true);
      if (mode === "replace") {
        chooseReplace();
      }
      const data = format === "csv" ? "kód;počet\nB;450" : toXlsx([line("B", 450)], "akros");
      upload(new File([data], `list.${format}`));
      await screen.findByText("450 ks");
      expect(requests).toEqual([[{ code: "B", quantity: 450, row: 2 }]]);
      expect(saves).toHaveLength(0);
      expect(proposals).toHaveLength(0);
      if (mode === "replace") {
        expect(replace()).toHaveProperty("disabled", true);
        fireEvent.click(screen.getByRole("checkbox", { name: /Montáž/u }));
        fireEvent.click(replace());
      } else {
        fireEvent.click(merge());
      }
      await waitFor(() => expect(saves).toHaveLength(1));
      const expected = mode === "merge" ? [line("A", 100), line("B", 450)] : [line("B", 450)];
      expect(proposals).toEqual([{ lines: expected, version: 3 }]);
      const [saved] = saves;
      expect(saved.activeCartId).toBe("first");
      expect(saved.carts[1]).toEqual(other);
      expect(saved.carts[0].cart.lines).toMatchObject([
        ...(mode === "merge" ? [line("A", 100)] : []),
        { priceExcludingVatMinor: 150, quantity: 450, sku: "B", yourPrice: true },
      ]);
    },
  );

  it("KOS-06: pasting adds 200 to 100 before recipient repricing, and keeps other SKUs separate", async () => {
    await open();
    paste("A\t200\nB\t15");
    await screen.findByText("200 ks");
    fireEvent.click(merge());
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(proposals[0].lines).toEqual([line("A", 300), line("B", 15)]);
    const { lines } = saves[0].carts[0].cart;
    expect(lines).toMatchObject([
      { quantity: 300, quantityPriceFrom: 250, sku: "A" },
      { quantity: 15, sku: "B" },
    ]);
    expect(getLineNet(lines[0])).toBe(45_000);
  });

  it("clears the previous confirmation and never substitutes a partial or truncated replacement", async () => {
    await open();
    chooseReplace();
    paste("B;450");
    fireEvent.click(await screen.findByRole("checkbox"));
    expect(replace()).toHaveProperty("disabled", false);
    paste("B;450\nX;1\nC;-1");
    await screen.findByText("Neznámý kód");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(replace()).toHaveProperty("disabled", true);
    paste("B;450\n".repeat(CART_FILE_MAX_ROWS + 1));
    expect(screen.getByRole("alert").textContent).toContain("více než");
    upload(new File(["kód;počet\n"], "empty.csv"));
    await screen.findByText(/nejsou žádné/u);
    expect(replace()).toHaveProperty("disabled", true);
    expect(requests).toHaveLength(2);
    expect(saves).toHaveLength(0);
  });

  it("retires an older lookup after switching from a pasted list to a file", async () => {
    await open();
    delayed = Promise.withResolvers();
    paste("SLOW;30");
    await waitFor(() => expect(requests).toHaveLength(1));
    upload(new File(["B;450"], "new.csv"));
    await screen.findByText("450 ks");
    delayed.resolve(Response.json(preview(requests[0])));
    await server.idle();
    expect(screen.queryByText("30 ks")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "");
    fireEvent.click(merge());
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(proposals[0].lines).toEqual([line("A", 100), line("B", 450)]);
  });

  it.each(["switch", "edit", "source", "close"])(
    "ignores an outstanding replacement quote after %s",
    async (change) => {
      await open();
      const pending = Promise.withResolvers<Response>();
      delayed = pending;
      reply = () => pending.promise;
      chooseReplace();
      paste("B;450");
      fireEvent.click(await screen.findByRole("checkbox"));
      fireEvent.click(replace());
      await waitFor(() => expect(proposals).toHaveLength(1));
      expect(saves).toHaveLength(0);
      if (change === "source") {
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "A;50" } });
      } else if (change === "close") {
        fireEvent.click(screen.getByRole("button", { name: "Zrušit" }));
      } else {
        fireEvent.click(screen.getByTestId(change));
      }
      pending.resolve(quote(proposals[0]));
      await server.idle();
      if (change === "switch" || change === "edit") {
        expect(saves).toHaveLength(1);
        expect(saves[0].activeCartId).toBe(change === "switch" ? "second" : "first");
        expect(saves[0].carts[0].cart.lines).toEqual([line("A", change === "edit" ? 101 : 100)]);
        expect(saves[0].carts[1]).toEqual(other);
      } else {
        expect(saves).toHaveLength(0);
      }
    },
  );

  it.each(["unavailable", "partial", "outage", "price changed", "quantity changed"])(
    "leaves the original cart intact on quote failure: %s",
    async (fault) => {
      await open();
      reply = (cart) => {
        if (fault === "outage") {
          return new Response(null, { status: 503 });
        }
        const lines = fault === "partial" ? cart.lines.slice(1) : [...cart.lines];
        if (fault === "quantity changed") {
          lines[0] = { ...lines[0], quantity: 1 };
        }
        return Response.json({
          canCheckout: fault !== "unavailable",
          cart: { ...cart, lines },
          issues: fault === "unavailable" ? ["unavailable"] : [],
          priceChanged: fault === "price changed",
        });
      };
      chooseReplace();
      paste("B;450\nC;3");
      fireEvent.click(await screen.findByRole("checkbox"));
      fireEvent.click(replace());
      await screen.findByRole("alert");
      expect(replace()).toHaveProperty("disabled", true);
      expect(proposals).toHaveLength(1);
      expect(saves).toHaveLength(0);
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
  ])(
    "hides every AKROS file action for business=%s and accountBacked=%s",
    async (business, accountBacked) => {
      await showCart(business, accountBacked);
      expect(screen.queryByRole("button", { name: /Importovat|Stáhnout košík/u })).toBeNull();
      expect(document.querySelector("[data-sf-cart-file-actions]")).toBeNull();
    },
  );

  it("leaves the other storefront's file-only merge unchanged", async () => {
    await showCart(false, false, "sroubshop");
    fireEvent.click(screen.getByRole("button", { name: "Importovat ze souboru" }));
    await screen.findByLabelText("Soubor CSV nebo XLSX");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });
});

it("merges valid lines of a mixed list but refuses unmatched, unavailable or partial replacements", () => {
  const file = parseCsv("B;450\nX;1");
  const mixed = preview(file.rows);
  expect(prepareAkrosCartImport(original, file, mixed, "merge")?.lines).toEqual([
    line("A", 100),
    line("B", 450),
  ]);
  expect(prepareAkrosCartImport(original, file, mixed, "replace")).toBeNull();
  expect(
    prepareAkrosCartImport(original, file, preview(file.rows.slice(0, 1)), "replace"),
  ).toBeNull();
  const one = parseCsv("B;450");
  expect(
    prepareAkrosCartImport(
      original,
      one,
      { ...preview(one.rows), items: [line("C", 450)] },
      "replace",
    ),
  ).toBeNull();
  expect(
    prepareAkrosCartImport(
      original,
      one,
      { ...preview(one.rows), items: [{ ...line("B", 450), priceMinor: 0 }] },
      "replace",
    ),
  ).toBeNull();
  expect(original.lines).toEqual([line("A", 100)]);
});

it("accepts a fully accounted duplicate group and its reviewed rounding without silently limiting a merge", () => {
  const file = parseCsv("A;60\nA;41");
  const adjusted = {
    items: [{ ...line("A", 150), quantityStep: 50 }],
    rows: [{ code: "A", quantity: 150, requested: 101, rows: [1, 2], status: "adjusted" as const }],
  };
  expect(prepareAkrosCartImport(original, file, adjusted, "replace")?.lines).toEqual(
    adjusted.items,
  );
  expect(prepareAkrosCartImport(original, file, adjusted, "merge")?.lines).toEqual([
    { ...line("A", 250), quantityStep: 50 },
  ]);
  const full = { ...original, lines: [line("A", 1_000_000)] };
  expect(prepareAkrosCartImport(full, file, adjusted, "merge")).toBeNull();
});
