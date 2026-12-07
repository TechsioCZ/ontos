/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const Product = Schema.Struct({
  detail: Schema.Struct({
    variants: Schema.Array(Schema.Struct({ id: Schema.String, sku: Schema.String })),
  }),
  id: Schema.String,
  slug: Schema.String,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ products: Schema.Array(Product) })),
);
const catalog = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const product = catalog.products.find(
  (p) => p.slug === "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
);
assert.ok(product !== undefined);
const [a, b] = product.detail.variants;
assert.ok(a !== undefined && b !== undefined);
const key = "akros-demo-favorites-v1";
const refs = [a, b].map((v) => ({
  productId: product.id,
  productSlug: product.slug,
  variantId: v.id,
}));
/** @param {import("playwright-core").Locator} locator The unique element whose rendered text is asserted. */
const renderedText = async (locator) => {
  const texts = await locator.allInnerTexts();
  assert.equal(texts.length, 1, "Expected one rendered text element");
  const [text] = texts;
  assert.ok(text !== undefined);
  return text;
};
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  /** @param {number} width The viewport exercised in sequence on the same page. */
  const checkWidth = async (width) => {
    await page.setViewportSize({ height: 1000, width });
    await page.evaluate(
      ({ references, storageKey }) => localStorage.setItem(storageKey, JSON.stringify(references)),
      { references: refs, storageKey: key },
    );
    await page.goto(`${base}/oblibene`);
    const cards = page.locator("[data-account-products] article");
    await cards.first().waitFor();
    assert.equal(await cards.count(), 2);
    /**
     * @param {number} index The saved card's position.
     * @param {(typeof Product.Type.detail.variants)[number]} variant The exact expected variant.
     */
    const checkCard = async (index, variant) => {
      const href = await cards
        .nth(index)
        .locator(".sf-product-card__name-link")
        .getAttribute("href");
      assert.ok(href !== null);
      assert.equal(new URL(href, base).searchParams.get("variantIds"), variant.id);
      assert.match(await renderedText(cards.nth(index)), new RegExp(variant.sku, "u"));
    };
    await checkCard(0, a);
    await checkCard(1, b);
    await cards.first().locator(".sf-product-card__name-link").click();
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    assert.equal(await page.locator("#product-variants tbody tr").count(), 1);
    assert.match(
      await renderedText(page.locator("#product-variants tbody")),
      new RegExp(a.sku, "u"),
    );
    await page.reload();
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    assert.equal(await page.locator("#product-variants tbody tr").count(), 1);
    await page.goto(`${base}/oblibene`);
    await cards.first().waitFor();
    await cards.first().locator(".sf-product-card__favorite").click();
    await cards.first().waitFor();
    assert.equal(await cards.count(), 1);
    assert.match(await renderedText(cards.first()), new RegExp(b.sku, "u"));
    await page.reload();
    await cards.first().waitFor();
    assert.equal(await cards.count(), 1);
    await cards.first().locator(".sf-product-card__favorite").click();
    await page.locator("[data-favorites-empty]").waitFor();
  };
  await checkWidth(1920);
  await checkWidth(1440);
  await checkWidth(1280);
  await checkWidth(1101);
  await checkWidth(1100);
  await checkWidth(1024);
  await checkWidth(1023);
  await checkWidth(768);
  await checkWidth(761);
  await checkWidth(760);
  await checkWidth(640);
  await checkWidth(639);
  await checkWidth(390);
  await checkWidth(320);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Favorites routing: exact links, selected rows/reload, independent removal and empty state at 14 widths passed.\n",
  );
} finally {
  await browser.close();
}
