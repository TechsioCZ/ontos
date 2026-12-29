import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { parseCartRecords, parseCsv } from "@/features/cart/cart-file";
import { addCartItems, createEmptyCart, stockSplit } from "@/features/cart/cart-state";
import { readCartXlsx, toXlsx } from "@/features/cart/cart-xlsx";
import { cs } from "@/i18n/cs";
import { resolveCartImport } from "@/ontos/cart-import";
import { projectProducts } from "@/ontos/catalog-projection";
import type { readCartProducts as readCart, readProducts as search } from "@/ontos/catalog-server";
import { assertCart } from "@/ontos/quote";

const variant = (
  sku: string,
  minimumQuantity = 50,
  sourceOrderMultiple = 50,
  packageQuantity = 500,
  unit = "ks",
) => ({
  availability: "IN_STOCK",
  grossPriceMinor: 242,
  id: `variant-${sku}`,
  minimumQuantity,
  name: sku,
  packageQuantity,
  priceMinor: 200,
  priceTiers: [
    { minimumQuantity: 1, priceExcludingVatMinor: 200, priceMinor: 242 },
    { minimumQuantity: 150, priceExcludingVatMinor: 100, priceMinor: 121 },
  ],
  sku,
  sourceOrderMultiple,
  stockOnHand: 120,
  unit,
});

// Only the two catalogue reads are substituted. Search identifies a variant; the fresh read supplies its terms.
const catalog = (variants: ReturnType<typeof variant>[], fresh = variants) => {
  const product = {
    id: "family",
    name: "Spojovací materiál",
    slug: "family",
    variantSummary: {
      count: variants.length,
      minGrossPriceMinor: 242,
      stockOnHand: 120,
      units: ["ks"],
    },
    vatRate: 21,
  };
  const byCode = new Map(variants.map((item) => [item.sku, item]));
  const readProducts = rstest.fn<typeof search>(async ({ q }) => {
    const hit = byCode.get(q?.toUpperCase() ?? "");
    if (!hit) {
      return projectProducts({ products: [] });
    }
    const { priceTiers: _tiers, sourceOrderMultiple: _step, ...offer } = hit;
    const searchMatch = { kind: "single", variant: { ...offer, currency: "CZK" } };
    return projectProducts({ products: [{ ...product, searchMatch }] });
  });
  const readCartProducts: typeof readCart = async (lines) => {
    const ids = new Set(lines.map((line) => line.variantId));
    const variantRecords = fresh.filter((item) => ids.has(item.id));
    return projectProducts({ products: [{ ...product, variantRecords }] });
  };
  return { readCartProducts, readProducts };
};

beforeEach(() => {
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
});
afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("AKROS cart import", () => {
  it.each(["CSV", "XLSX"])(
    "keeps 95 variants and reports the five unknown rows in a 100-row %s",
    async (format) => {
      const data = Array.from({ length: 100 }, (_, index) => ({
        name: "Šroub",
        quantity: index === 0 ? 101 : 100,
        sku: `00Š-${index + 1}`,
        unit: "ks",
      }));
      const known = data.filter((_, index) => (index + 1) % 20 !== 0);
      const source = catalog(known.map(({ sku }) => variant(sku)));
      const parse = () => {
        if (format === "CSV") {
          return parseCsv(
            ["kód;počet", ...data.map(({ quantity, sku }) => `${sku};${quantity}`)].join("\n"),
          );
        }
        const workbook = readCartXlsx(toXlsx(data, cs.cart.file.header));
        if (workbook.kind !== "read") {
          throw new Error(workbook.reason);
        }
        return parseCartRecords(workbook.records);
      };
      const file = parse();
      expect(file).toMatchObject({ invalid: [], truncated: false });
      const { items, rows } = await resolveCartImport(file.rows, {}, source);
      expect(rows.filter((row) => row.status === "unknown")).toMatchObject(
        [20, 40, 60, 80, 100].map((n) => ({ code: `00Š-${n}`, rows: [n + 1] })),
      );
      expect(rows[0]).toMatchObject({
        limit: 50,
        quantity: 150,
        reason: "multiple",
        requested: 101,
        status: "adjusted",
      });
      const { cart, notices } = addCartItems(createEmptyCart(), items, true);
      expect(notices).toEqual([]);
      expect(cart.lines.map(({ sku }) => sku)).toEqual(known.map(({ sku }) => sku));
      assertCart(cart);
      expect(cart.lines[0]).toMatchObject({ priceExcludingVatMinor: 100, quantity: 150 });
      expect(stockSplit(cart.lines[0])).toEqual({ available: 120, backordered: 30 });
    },
  );

  it("rounds from zero across a 20-row list without using the physical pack as the step", async () => {
    const inputs = [1, 49, 50, 51, 100, 101, 30, 31, 40, 41];
    const expected = [50, 50, 50, 100, 100, 150, 40, 40, 40, 60];
    const variants = inputs.map((_, index) =>
      index < 6 ? variant(`C${index}`) : variant(`D${index}`, 30, 20, 200),
    );
    const file = parseCsv(
      variants.flatMap(({ sku }, index) => [`${sku};${inputs[index]}`, `${sku};0`]).join("\n"),
    );
    expect(file.invalid.map(({ row }) => row)).toEqual(inputs.map((_, index) => 2 * (index + 1)));
    const { rows } = await resolveCartImport(file.rows, {}, catalog(variants));
    expect(rows.map(({ requested }) => requested)).toEqual(inputs);
    expect(rows.map(({ quantity }) => quantity)).toEqual(expected);
    expect(rows.map(({ status }) => status)).toEqual(
      inputs.map((value, index) => (value === expected[index] ? "ok" : "adjusted")),
    );
  });

  it("sums tab-separated duplicates before applying each variant's step, independently of packs", async () => {
    const source = catalog([
      variant("A"),
      variant("D", 30, 20, 200),
      variant("BOX", 100, 1, 500),
      variant("M", 0.1, 0.1, 2, "m"),
      variant("MISMATCH", 100, 100, 250),
    ]);
    const file = parseCsv(
      "kód\tpočet\nA\t60\nD\t41\na\t40\nBOX\t1000\nM\t0,1\nM\t0,2\nMISMATCH\t250",
    );
    const { rows } = await resolveCartImport(file.rows, {}, source);
    expect(rows).toMatchObject([
      { code: "A", quantity: 100, rows: [2, 4], status: "ok" },
      { code: "D", limit: 20, quantity: 60, reason: "multiple", requested: 41 },
      { code: "BOX", quantity: 1000, status: "ok" },
      { code: "M", quantity: 0.3, status: "ok" },
      { code: "MISMATCH", limit: 100, quantity: 300, reason: "multiple", requested: 250 },
    ]);
    expect(source.readProducts).toHaveBeenCalledTimes(5);
  });

  it("isolates malformed rows and does not lose valid duplicates to fractional pieces", async () => {
    const source = catalog([variant("A")]);
    const file = parseCsv("kód;počet\nA;60\nA;49,5\nA;0\nA;x\nA;-4\n;2\nA;40\nA;0,5");
    expect(file.invalid.map(({ row }) => row)).toEqual([4, 5, 6, 7]);
    const { items, rows } = await resolveCartImport(file.rows, {}, source);
    expect(items).toMatchObject([{ priceExcludingVatMinor: 200, quantity: 100, sku: "A" }]);
    expect(rows).toMatchObject([
      { code: "A", quantity: 100, requested: 100, rows: [2, 8], status: "ok" },
      { code: "A", quantity: 0, requested: 49.5, rows: [3], status: "invalid" },
      { code: "A", quantity: 0, requested: 0.5, rows: [9], status: "invalid" },
    ]);
  });

  it("does not add another SKU when the cached match has changed in the fresh catalogue", async () => {
    const source = catalog([variant("OLD")], [{ ...variant("NEW"), id: "variant-OLD" }]);
    const result = await resolveCartImport(parseCsv("OLD;100").rows, {}, source);
    expect(result).toMatchObject({ items: [], rows: [{ code: "OLD", status: "unknown" }] });
  });
});
