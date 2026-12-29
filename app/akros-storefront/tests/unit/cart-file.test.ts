import { resolveObjectURL } from "node:buffer";
import { afterEach, describe, expect, it } from "@rstest/core";
import { fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { CART_FILE_MAX_ROWS, decodeCartFile, parseCsv, toCsv } from "@/features/cart/cart-file";
import { CartFileActions } from "@/features/cart/cart-file-actions";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { readCartXlsx } from "@/features/cart/cart-xlsx";
import { cs } from "@/i18n/cs";
import { MarketProvider } from "@/ontos/market-context";
import { browserAt, serveHttp } from "../support/http";
import { testMarket } from "../support/market-fixture";

// Read the browser's blob during the click, before the storefront revokes its object URL.
const download = async (button: HTMLElement) => {
  const file = Promise.withResolvers<ArrayBuffer>();
  const save = (event: MouseEvent) => {
    const link = document.querySelector<HTMLAnchorElement>("a[download]");
    if (!link || link !== event.target) {
      return;
    }
    event.preventDefault();
    const blob = resolveObjectURL(link.href);
    if (blob) {
      file.resolve(blob.arrayBuffer());
    } else {
      file.reject(new Error("Missing cart download"));
    }
  };
  document.addEventListener("click", save);
  try {
    fireEvent.click(button);
    return await file.promise;
  } finally {
    document.removeEventListener("click", save);
  }
};

const Downloads = () => {
  const { selectCart } = useCart();
  return createElement(
    "section",
    null,
    createElement(CartFileActions),
    createElement("button", { onClick: () => selectCart("other"), type: "button" }, "Dílna"),
  );
};

describe("active cart downloads", () => {
  const line = {
    dealerDiscount: { baseNetMinor: 900, bps: 2500 },
    imageAlt: "Profil",
    imageSrc: "/profil.png",
    minimumQuantity: 1,
    name: "Profil",
    priceMinor: 817,
    productId: "family",
    quantity: 2,
    sku: "00Ž-A",
    slug: "profil",
    stockCount: 600,
    unit: "m",
    variantId: "a",
  };
  afterEach(() => {
    localStorage.removeItem("akros-demo-cart-v3:active");
    localStorage.removeItem("akros-demo-cart-v3:other");
  });

  it.each(["akros", "sroubshop"] as const)(
    "exports only the active %s cart in both formats",
    async (brand) => {
      const active = {
        lines: [
          line,
          {
            ...line,
            ean: "0000000000017",
            quantity: 500,
            sku: "00Ž-B",
            unit: "ks",
            variantId: "b",
          },
        ],
        version: 3,
      };
      const other = { lines: [{ ...line, sku: "C", variantId: "c" }], version: 3 };
      const business = brand === "akros";
      const server = await serveHttp((request) => {
        if (new URL(request.url).pathname !== "/api/ontos/carts") {
          return new Response(null, { status: 404 });
        }
        if (request.method === "POST") {
          return Response.json({ revision: 1 });
        }
        return Response.json({
          collection: {
            activeCartId: "active",
            carts: [
              { cart: active, id: "active", name: "Montáž" },
              { cart: other, id: "other", name: "Dílna" },
            ],
          },
          customerAccountId: "fixture",
          marketId: testMarket.marketId,
          revision: 0,
        });
      });
      browserAt(server.origin);
      if (!business) {
        localStorage.setItem("akros-demo-cart-v3:other", JSON.stringify(other));
        localStorage.setItem("akros-demo-cart-v3:active", JSON.stringify(active));
      }
      const cart = {
        accountBacked: business,
        children: createElement(Downloads),
        storageScope: "active",
      };
      const storefront = {
        children: createElement(CartProvider, cart),
        market: { ...testMarket, brand, business, live: [] },
      };
      const view = render(createElement(MarketProvider, storefront));
      try {
        const csv = await download(
          await view.findByRole("button", { name: cs.cart.file.exportCsv }),
        );
        const xlsx = await download(view.getByRole("button", { name: cs.cart.file.exportXlsx }));
        const rows =
          brand === "akros"
            ? [
                ["kód", "počet"],
                ["00Ž-A", "2"],
                ["00Ž-B", "500"],
              ]
            : [
                ["kód", "název", "množství", "jednotka"],
                ["00Ž-A", "Profil", "2", "m"],
                ["00Ž-B", "Profil", "500", "ks"],
              ];
        expect(decodeCartFile(csv)).toBe(`${rows.map((row) => row.join(";")).join("\r\n")}\r\n`);
        const sheet = readCartXlsx(new Uint8Array(xlsx));
        expect(sheet.kind === "read" && sheet.records.map(({ cells }) => cells)).toEqual(rows);
        if (business) {
          fireEvent.click(view.getByRole("button", { name: "Dílna" }));
          const otherCsv = await download(
            view.getByRole("button", { name: cs.cart.file.exportCsv }),
          );
          const otherSheet = readCartXlsx(
            new Uint8Array(
              await download(view.getByRole("button", { name: cs.cart.file.exportXlsx })),
            ),
          );
          expect(decodeCartFile(otherCsv)).toBe("kód;počet\r\nC;2\r\n");
          expect(
            otherSheet.kind === "read" && otherSheet.records.map(({ cells }) => cells),
          ).toEqual([
            ["kód", "počet"],
            ["C", "2"],
          ]);
        }
      } finally {
        view.unmount();
        await server.close();
      }
    },
  );
});

describe("cart CSV export", () => {
  it("round-trips the full AKROS row limit as SKUs and decimal sales quantities only", () => {
    const lines = Array.from({ length: CART_FILE_MAX_ROWS }, (_, index) => ({
      name: "Profil",
      quantity: index === 0 ? 0.000001 : 1.234567,
      sku: index === 0 ? "00012345678901234567" : `00Ž-${index}`,
      unit: "m",
    }));
    const csv = toCsv(lines, "akros", "cs-CZ");
    expect(csv.split("\r\n").slice(0, 3)).toEqual([
      "\uFEFFkód;počet",
      "00012345678901234567;0,000001",
      "00Ž-1;1,234567",
    ]);
    expect(parseCsv(decodeCartFile(new TextEncoder().encode(csv)))).toStrictEqual({
      invalid: [],
      rows: lines.map(({ quantity, sku }, index) => ({ code: sku, quantity, row: index + 2 })),
      truncated: false,
    });
  });

  it("quotes separators and guards formula-like AKROS codes without changing their identity", () => {
    const codes = ['=A;"Ž"', "+A", "-B", "@C"];
    const lines = codes.map((sku) => ({ name: "Profil", quantity: 1, sku, unit: "m" }));
    const csv = toCsv(lines, "akros", "cs-CZ");
    expect(csv).toBe(`\uFEFFkód;počet\r\n"'=A;""Ž""";1\r\n'+A;1\r\n'-B;1\r\n'@C;1\r\n`);
    expect(parseCsv(csv).rows.map(({ code }) => code)).toEqual(codes);
  });

  it("writes a BOM, semicolons, CRLF, RFC 4180 quotes and a decimal comma", () => {
    const csv = toCsv(
      [
        {
          name: 'Šroub "A2"; nerez',
          quantity: 1250.5,
          sku: "10093300020008",
          unit: "ks",
          variantLabel: "M 2 x 8",
        },
        { name: "=HYPERLINK(1)", quantity: 3, sku: "-X", unit: "m" },
      ],
      cs.cart.file.header,
      "cs-CZ",
    );
    expect(csv.codePointAt(0)).toBe(0xfe_ff);
    const lines = csv.slice(1).split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("");
    expect(lines[1].split('""')).toHaveLength(3);
    expect(lines[1].split(";").at(-2)).toBe("1250,5");
    expect(
      lines[2]
        .split(";")
        .slice(0, 2)
        .map((cell) => cell[0]),
    ).toEqual(["'", "'"]);
    expect(parseCsv(csv)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "10093300020008", quantity: 1250.5, row: 2 },
        { code: "-X", quantity: 3, row: 3 },
      ],
      truncated: false,
    });
  });

  it("reads its own export back", () => {
    const csv = toCsv(
      [
        { name: "Matice; M6", quantity: 0.25, sku: "ABC-1", unit: "kg" },
        { name: "Podložka", quantity: 2, sku: "-X", unit: "ks" },
      ],
      cs.cart.file.header,
      "cs-CZ",
    );
    expect(parseCsv(csv)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "ABC-1", quantity: 0.25, row: 2 },
        { code: "-X", quantity: 2, row: 3 },
      ],
      truncated: false,
    });
  });
});

describe("cart CSV import", () => {
  it("keeps header-like SKUs and isolates quantities outside the import contract", () => {
    expect(parseCsv("SKU-001;0,25\n00012;0.0000001\n00012;1,75")).toStrictEqual({
      invalid: [{ code: "00012", row: 2 }],
      rows: [
        { code: "SKU-001", quantity: 0.25, row: 1 },
        { code: "00012", quantity: 1.75, row: 3 },
      ],
      truncated: false,
    });
  });

  it("reads headerless comma files with LF and quoted cells", () => {
    expect(parseCsv('A1,10\n"B,2","1 000"\n\nC3,x\n,5\n').rows).toStrictEqual([
      { code: "A1", quantity: 10, row: 1 },
      { code: "B,2", quantity: 1000, row: 2 },
    ]);
    expect(parseCsv("A1,10\nC3,x\n,5\n").invalid).toStrictEqual([
      { code: "C3", row: 2 },
      { code: "", row: 3 },
    ]);
  });

  it("finds named columns in any order and counts lines inside quotes", () => {
    const file = 'poznámka;Množství;KÓD\r\n"dva\r\nřádky";2,5;X1\r\n';
    expect(parseCsv(file).rows).toStrictEqual([{ code: "X1", quantity: 2.5, row: 2 }]);
    expect(parseCsv("sku\tqty\nY\t4\n").rows).toStrictEqual([{ code: "Y", quantity: 4, row: 2 }]);
  });

  it("decodes a windows-1250 file that Czech Excel saved, and UTF-8 as UTF-8", () => {
    const file = "kód;název;množství;jednotka\r\nA1;Šroub;100;ks\r\n";
    // The same text as Czech Excel saves it: windows-1250, one byte per letter.
    const cp1250 = Uint8Array.from(
      file,
      (char) => ({ á: 0xe1, í: 0xed, ó: 0xf3, Š: 0x8a, ž: 0x9e })[char] ?? char.codePointAt(0) ?? 0,
    );
    const decoded = decodeCartFile(cp1250);
    expect(decoded).toBe(file);
    expect(parseCsv(decoded)).toMatchObject({
      invalid: [],
      rows: [{ code: "A1", quantity: 100, row: 2 }],
    });
    expect(decodeCartFile(new TextEncoder().encode(`\uFEFF${file}`))).toBe(file);
  });

  it("reads at most the row cap", () => {
    const file = Array.from({ length: CART_FILE_MAX_ROWS + 1 }, (_, index) => `C${index};1`).join(
      "\n",
    );
    const parsed = parseCsv(file);
    expect(parsed.rows).toHaveLength(CART_FILE_MAX_ROWS);
    expect(parsed.truncated).toBe(true);
  });
});
